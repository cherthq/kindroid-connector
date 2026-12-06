import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomBytes, randomUUID, verify } from 'node:crypto';
import { Hono } from 'hono';
import { TurnService, type TurnRecord } from '../src/kindroid/turns.js';
import { MemoryStore } from '../src/store.js';
import { Sealer, fieldAad } from '../src/seal.js';
import type { Binding, CallRecord } from '../src/models.js';

const services: TurnService[] = [];
afterEach(async () => { for (const service of services.splice(0)) await service.close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

async function fixture(options: { paired?: boolean; fetch?: typeof fetch; ttl?: number; callId?: string } = {}) {
  const store = new MemoryStore(); const seal = new Sealer(new Map([[1, randomBytes(32)]]));
  const bindingId = randomUUID(); const callId = options.callId ?? randomUUID(); const appInstanceId = randomUUID();
  const token = randomBytes(32).toString('hex'); const authorization = `Bearer ${token}`;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const webhook = `https://in.kinusercontent.com/${randomUUID()}`;
  const binding: Binding = { id: bindingId, projectId: randomUUID(), projectName: 'Test', lineId: randomUUID(),
    grant: 'sealed-grant', phone: 'sealed-phone', line: 'sealed-line', ownerDigest: 'owner-digest', voice: 'connector', kinId: 'selected-kin',
    status: 'ready', updatedAt: Date.now(), pairingGeneration: 1,
    pairing: { appToken: seal.seal(token, fieldAad(bindingId, 'appToken')), tokenDigest: seal.digest(token, 'app-token'),
      privateKey: seal.seal(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), fieldAad(bindingId, 'privateKey')),
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(), expiresAt: Date.now() + 60_000,
      ...(options.paired === false ? {} : { appInstanceId, webhook: seal.seal(webhook, fieldAad(bindingId, 'webhook')), webhookDigest: seal.digest(webhook, 'app-webhook') }),
    } };
  const call = { id: callId, bindingId, requestId: randomUUID(), state: 'active', terminal: false, roomName: 'test', callerDigest: 'caller', direction: 'inbound', createdAt: Date.now(), expiresAt: Date.now() + 300_000, scope: {} } as CallRecord;
  await store.put('bindings', binding); await store.put('calls', call);
  const deliveries: Array<{ envelope: { payload: string; signature: string }; payload: Record<string, unknown> }> = [];
  let notified = deferred<void>();
  const fetchImpl: typeof fetch = async (input, init) => {
    expect(input).toBe(webhook); expect(init?.redirect).toBe('error');
    const envelope = JSON.parse(String(init?.body)) as { payload: string; signature: string };
    expect(verify(null, Buffer.from(envelope.payload), publicKey, Buffer.from(envelope.signature, 'base64url'))).toBe(true);
    deliveries.push({ envelope, payload: JSON.parse(Buffer.from(envelope.payload, 'base64url').toString()) as Record<string, unknown> });
    notified.resolve();
    return options.fetch ? options.fetch(input, init) : new Response(null, { status: 202 });
  };
  const service = new TurnService({ store, seal, fetch: fetchImpl, turnTtlMs: options.ttl }); services.push(service);
  async function start(signal?: AbortSignal, voice: 'connector' | 'native' = 'connector') {
    notified = deferred<void>();
    const iterator = service.stream(bindingId, callId, 'A private user message.', voice, signal)[Symbol.asyncIterator]();
    const first = iterator.next(); void first.catch(() => {});
    await notified.promise;
    const payload = deliveries.at(-1)!.payload;
    const turnId = payload.turnId as string;
    const identity = { bindingId, callId, generation: 1, kinId: binding.kinId!, appInstanceId };
    return { iterator, first, payload, turnId, identity,
      claim: () => service.claim(authorization, turnId, identity),
      event: (sequence: number, value: Record<string, unknown>) => service.event(authorization, turnId, { ...identity, sequence, ...value }),
    };
  }
  return { service, store, seal, binding, bindingId, callId, appInstanceId, authorization, webhook, deliveries, start };
}

describe('durable production Kindroid turns', () => {
  it('supports actual relay opaque call IDs without weakening turn UUID validation', async () => {
    const f = await fixture({ callId: 'call_live-123' }); const run = await f.start();
    expect(run.payload.callId).toBe('call_live-123'); await run.claim();
    await run.event(0, { type: 'phrase', text: 'Opaque call reply.' }); await run.first;
    const ending = run.iterator.next(); await run.event(1, { type: 'complete' }); expect((await ending).done).toBe(true);
  });
  it('streams ordered authenticated phrases, persists only keyed digests and clears the active turn', async () => {
    const f = await fixture(); const run = await f.start();
    expect(run.payload.callId).toBe(f.callId);
    expect(await run.claim()).toEqual({ execute: true });
    expect(await run.claim()).toEqual({ execute: false });
    await run.event(0, { type: 'phrase', text: 'A private reply.' });
    expect(await run.first).toEqual({ done: false, value: { type: 'phrase', text: 'A private reply.' } });
    const ending = run.iterator.next();
    await run.event(1, { type: 'complete' }); expect((await ending).done).toBe(true);
    expect((await f.store.get<Binding>('bindings', f.bindingId))?.kindroidBlockedTurnId).toBeUndefined();
    const stored = JSON.stringify(await f.store.list('turns'));
    expect(stored).not.toContain('A private user message'); expect(stored).not.toContain('A private reply');
    expect(f.deliveries).toHaveLength(1);
  });

  it('accepts identical event retry without replay and refuses gaps/conflicting duplicates', async () => {
    const f = await fixture(); const run = await f.start(); await run.claim();
    await expect(run.event(1, { type: 'phrase', text: 'Gap.' })).rejects.toThrow('event_out_of_order');
    const event = { type: 'phrase', text: 'Exactly once.' };
    await run.event(0, event); await run.first;
    expect(await run.event(0, event)).toEqual({ ok: true, duplicate: true });
    await expect(run.event(0, { ...event, text: 'Different.' })).rejects.toThrow('event_conflict');
    const ending = run.iterator.next(); await run.event(1, { type: 'complete' }); expect((await ending).done).toBe(true);
    expect((await f.store.get<TurnRecord>('turns', run.turnId))?.phraseCount).toBe(1);
  });

  it('rejects cross-call, wrong token and changed pairing before a claim', async () => {
    const f = await fixture(); const run = await f.start();
    await expect(f.service.claim(f.authorization, run.turnId, { ...run.identity, callId: randomUUID() })).rejects.toThrow('turn_identity_mismatch');
    await expect(f.service.claim('Bearer wrong', run.turnId, run.identity)).rejects.toThrow('unauthorized');
    await f.store.mutate<Binding>('bindings', f.bindingId, binding => ({ ...binding, pairingGeneration: 2 }));
    await expect(run.claim()).rejects.toThrow('turn_identity_mismatch');
    await f.service.close(); await expect(run.first).rejects.toThrow();
  });

  it('stops interrupted playback while settling the old chat before accepting another utterance', async () => {
    const f = await fixture(); const abort = new AbortController(); const run = await f.start(abort.signal); await run.claim();
    abort.abort(); expect((await run.first).done).toBe(true);
    await run.event(0, { type: 'phrase', text: 'This must never play.' });
    expect((await f.store.get<Binding>('bindings', f.bindingId))?.kindroidBlockedTurnId).toBe(run.turnId);
    await run.event(1, { type: 'complete' });
    const next = await f.start(); expect(f.deliveries).toHaveLength(2); expect(next.turnId).not.toBe(run.turnId);
    await next.claim(); await next.event(0, { type: 'phrase', text: 'Fresh reply.' }); expect((await next.first).value).toEqual({ type: 'phrase', text: 'Fresh reply.' });
    const ending = next.iterator.next(); await next.event(1, { type: 'complete' }); await ending;
  });

  it('cancels an unclaimed queued turn immediately and denies its later claim', async () => {
    const f = await fixture(); const abort = new AbortController(); const run = await f.start(abort.signal);
    abort.abort(); expect((await run.first).done).toBe(true);
    const next = await f.start();
    await expect(run.claim()).rejects.toThrow('turn_unavailable');
    expect((await f.store.get<TurnRecord>('turns', run.turnId))?.state).toBe('cancelled');
    await next.claim(); await next.event(0, { type: 'phrase', text: 'Only the new turn may send.' }); await next.first;
    const ending = next.iterator.next(); await next.event(1, { type: 'complete' }); await ending;
  });

  it('never replays late old-call media into a replacement call', async () => {
    const f = await fixture(); const run = await f.start(); await run.claim();
    await f.store.mutate<CallRecord>('calls', f.callId, call => ({ ...call, terminal: true, state: 'ended' }));
    await f.service.cancelCall(f.callId); expect((await run.first).done).toBe(true);
    await run.event(0, { type: 'phrase', text: 'Old call only.' }); await run.event(1, { type: 'complete' });
    expect((await f.store.get<TurnRecord>('turns', run.turnId))?.playbackCancelled).toBe(true);
    await expect(run.claim()).rejects.toThrow('call_ended');
  });

  it('keeps ambiguous dispatch blocked and does not automatically resend after recovery', async () => {
    const f = await fixture({ fetch: async () => { throw new Error('uncertain network'); } }); const run = await f.start();
    await expect(run.first).rejects.toThrow('dispatch_uncertain');
    expect(f.deliveries).toHaveLength(1);
    const replacement = new TurnService({ store: f.store, seal: f.seal, fetch: async () => { throw new Error('must not dispatch'); } }); services.push(replacement);
    await replacement.recover();
    await expect(replacement.stream(f.bindingId, f.callId, 'Do not resend.', 'connector')[Symbol.asyncIterator]().next()).rejects.toThrow('turn_requires_reconciliation');
    await expect(replacement.claim(f.authorization, run.turnId, run.identity)).rejects.toThrow('stale_turn');
  });

  it('recovery invalidates callbacks for a previously running turn', async () => {
    const f = await fixture(); const run = await f.start(); await run.claim();
    const replacement = new TurnService({ store: f.store, seal: f.seal }); services.push(replacement); await replacement.recover();
    await expect(replacement.event(f.authorization, run.turnId, { ...run.identity, sequence: 0, type: 'phrase', text: 'stale' })).rejects.toThrow('stale_turn');
    expect((await f.store.get<TurnRecord>('turns', run.turnId))?.state).toBe('uncertain');
    await f.service.close(); await expect(run.first).rejects.toThrow();
  });

  it('distinguishes rejected sends from uncertainty and never retries either', async () => {
    for (const [code, expected] of [['rate_limited', 'error'], ['stream_error', 'uncertain']] as const) {
      const f = await fixture(); const run = await f.start(); await run.claim();
      await run.event(0, { type: 'error', code }); await expect(run.first).rejects.toThrow(code);
      expect((await f.store.get<TurnRecord>('turns', run.turnId))?.state).toBe(expected);
      expect(!!(await f.store.get<Binding>('bindings', f.bindingId))?.kindroidBlockedTurnId).toBe(expected === 'uncertain');
      expect(f.deliveries).toHaveLength(1);
    }
  });

  it('returns native MP3 in memory and never stores audio content in durable records', async () => {
    const f = await fixture(); const run = await f.start(undefined, 'native'); await run.claim();
    const bytes = Buffer.from('ID3private-native-audio');
    await run.event(0, { type: 'audio', mimeType: 'audio/mpeg', base64: bytes.toString('base64') });
    expect((await run.first).value).toEqual({ type: 'audio', bytes });
    const ending = run.iterator.next(); await run.event(1, { type: 'complete' }); await ending;
    const rows = JSON.stringify(await f.store.list('turns'));
    expect(rows).not.toContain(bytes.toString('base64')); expect(rows).not.toContain('private-native-audio');
  });

  it('binds exact registration once, rejects replacements and expired enrollment', async () => {
    const f = await fixture({ paired: false });
    const request = { appInstanceId: f.appInstanceId, kinId: f.binding.kinId, webhookUrl: f.webhook };
    expect(await f.service.register(f.authorization, request)).toEqual({ ok: true, bindingId: f.bindingId, generation: 1 });
    expect(await f.service.register(f.authorization, request)).toEqual({ ok: true, bindingId: f.bindingId, generation: 1 });
    await expect(f.service.register(f.authorization, { ...request, appInstanceId: randomUUID() })).rejects.toThrow('already_paired');
    await expect(f.service.register(f.authorization, { ...request, webhookUrl: 'https://evil.example/webhook' })).rejects.toThrow('invalid_webhook');
    const expired = await fixture({ paired: false });
    await expired.store.mutate<Binding>('bindings', expired.bindingId, binding => { binding.pairing!.expiresAt = 0; return binding; });
    await expect(expired.service.register(expired.authorization, { ...request, appInstanceId: expired.appInstanceId, webhookUrl: expired.webhook })).rejects.toThrow('enrollment_expired');
  });

  it('guards application routes against browser-origin requests and excessive input', async () => {
    const f = await fixture(); const app = f.service.appRoutes();
    expect((await app.request('/v1/apps/register', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
    const response = await app.request('/v1/apps/register', { method: 'POST', headers: { authorization: f.authorization, 'content-type': 'application/json' }, body: JSON.stringify({ padding: 'x'.repeat(9000) }) });
    expect(response.status).toBe(413); expect(await response.json()).toEqual({ error: 'body_too_large' });
    const mounted = new Hono(); mounted.route('/', app); mounted.get('/setup', c => c.text('Setup page'));
    const page = await mounted.request('/setup'); expect(page.status).toBe(200); expect(await page.text()).toBe('Setup page');
  });
});

describe('atomic store transactions', () => {
  it('rolls back all changes on error, rejects async callbacks and undeclared records', async () => {
    const store = new MemoryStore(); await store.put('turns', { id: 'a', count: 1 });
    await expect(store.transaction([{ collection: 'turns', id: 'a' }], tx => { tx.put('turns', { id: 'a', count: 2 }); throw new Error('stop'); })).rejects.toThrow('stop');
    expect((await store.get('turns', 'a'))?.count).toBe(1);
    await expect(store.transaction([{ collection: 'turns', id: 'a' }], tx => tx.get('turns', 'other'))).rejects.toThrow('undeclared_transaction_key');
    await expect(store.transaction([{ collection: 'turns', id: 'a' }], async () => undefined)).rejects.toThrow('async_transaction_not_allowed');
  });
});

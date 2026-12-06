import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { Calls, type CallsConfig } from '../src/calls.js';
import { MemoryStore } from '../src/store.js';
import { Sealer, fieldAad } from '../src/seal.js';
import { silentLogger } from '../src/log.js';
import { identities, type PreparedRoom } from '../src/media/rooms.js';
import type { Binding, CallRecord } from '../src/models.js';
import type { SetupService } from '../src/setup.js';
import type { Incoming, Cancel, Lifecycle } from '../src/chert/protocol.js';
import { ChertError } from '../src/chert/control.js';
import type { VoiceCallSpec } from '../src/voice/session.js';
import { TurnService } from '../src/kindroid/turns.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition_not_reached');
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(realTurns = false) {
  const store = new MemoryStore();
  const seal = new Sealer(new Map([[1, Buffer.alloc(32, 7)]]));
  const bindingId = randomUUID(); const owner = '+15555550101';
  const binding: Binding = {
    id: bindingId, projectId: randomUUID(), projectName: 'Test project', lineId: randomUUID(),
    grant: 'sealed-grant', phone: seal.seal(owner, fieldAad(bindingId, 'phone')),
    line: seal.seal('+15555550999', fieldAad(bindingId, 'line')), ownerDigest: seal.digest(owner, 'owner'),
    voice: 'connector', kinId: 'test-kin', kinName: 'Test Kin', status: 'ready', updatedAt: Date.now(), pairingGeneration: 1,
    pairing: { appToken: 'sealed-token', tokenDigest: 'digest', privateKey: 'sealed-key', publicKey: 'public-key',
      expiresAt: Date.now() + 60_000, appInstanceId: randomUUID(), webhook: 'sealed-webhook' },
    scope: { project_id: '', line_id: '', binding_id: randomUUID(), binding_epoch: 1, instance_id: randomUUID(), connection_generation: 1, session_mode: 'byor' },
  };
  binding.scope!.project_id = binding.projectId; binding.scope!.line_id = binding.lineId;
  const appToken = 'synthetic-app-token-for-call-integration';
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  binding.pairing!.appToken = seal.seal(appToken, fieldAad(bindingId, 'appToken'));
  binding.pairing!.tokenDigest = seal.digest(appToken, 'app-token');
  binding.pairing!.privateKey = seal.seal(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), fieldAad(bindingId, 'privateKey'));
  binding.pairing!.publicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  binding.pairing!.webhook = seal.seal('https://in.kinusercontent.com/test-call-app', fieldAad(bindingId, 'webhook'));
  await store.put('bindings', binding);
  const remoteCallId = randomUUID();
  const control = {
    lines: vi.fn(async () => [{ id: binding.lineId, status: 'available', supports_audio: true, current_call_id: null as string | null }]),
    allowance: vi.fn(async () => ({ shared: true, minutes_left: 5 })),
    callReadiness: vi.fn(async (): Promise<'waiting' | 'ready' | 'terminal'> => 'waiting'),
    policy: vi.fn(async () => ({ enabled: true })),
    callback: vi.fn(async (_token: string, _input: unknown): Promise<{ status: string; call_id?: string; reason?: string }> => ({ status: 'dialing', call_id: remoteCallId })),
    callbackStatus: vi.fn(async (_token: string, _requestId: string): Promise<{ status: string; call_id?: string }> => ({ status: 'pending' })),
  };
  const setup = { control, token: vi.fn(async () => 'scoped-token'), cleanupCall: vi.fn(async (_bindingId: string, _callId: string) => ({ terminal: true })) };
  const roomFor = (id: string): PreparedRoom => ({ ...identities(id), livekitUrl: 'wss://room.example.test', participantToken: 'bridge-token', agentToken: 'agent-token', agentIdentity: 'agent' });
  const rooms = { create: vi.fn(async (input: { callId: string; expiresAt: number; serverNow?: () => number }) => roomFor(input.callId)), delete: vi.fn(async (_name: string) => {}) };
  const end = deferred<string>();
  const handle = { joined: Promise.resolve(), ended: end.promise, greet: vi.fn(), notice: vi.fn(), bridgeSeen: () => true, metrics: () => ({}), end: vi.fn(async (reason: string) => { end.resolve(reason); }) };
  const voice = { prewarm: vi.fn(async () => {}), start: vi.fn((_spec: VoiceCallSpec) => handle) };
  const turns = { stream: vi.fn(async function* (_binding: string, _call: string, _text: string, _voice: string, _signal?: AbortSignal) { yield { type: 'phrase' as const, text: 'A reply.' }; }), cancelCall: vi.fn(async (_id: string) => {}) };
  const appDeliveries: Array<Record<string, unknown>> = [];
  const actualTurns = realTurns ? new TurnService({ store, seal, fetch: async (_url, init) => {
    const envelope = JSON.parse(String(init?.body));
    const payload = JSON.parse(Buffer.from(envelope.payload, 'base64url').toString()) as Record<string, unknown>;
    appDeliveries.push(payload);
    const identity = { bindingId: payload.bindingId, callId: payload.callId, generation: payload.generation, kinId: payload.kinId, appInstanceId: payload.appInstanceId };
    const claim = await actualTurns!.claim(`Bearer ${appToken}`, payload.turnId as string, identity);
    expect(claim.execute).toBe(true);
    await actualTurns!.event(`Bearer ${appToken}`, payload.turnId as string, { ...identity, sequence: 0, type: 'phrase', text: 'Integrated Kin reply.' });
    await actualTurns!.event(`Bearer ${appToken}`, payload.turnId as string, { ...identity, sequence: 1, type: 'complete' });
    return new Response(null, { status: 202 });
  } }) : undefined;
  const config: CallsConfig = { enabled: true, pilotProjects: new Set([binding.projectId]), outboundEnabled: true, maxSeconds: 180, observeGraceMs: 100 };
  const calls = new Calls(store, setup as unknown as SetupService, seal, rooms, voice, actualTurns ?? turns as unknown as TurnService, config, silentLogger);
  cleanups.push(async () => { await calls.stop(); await actualTurns?.close(); });
  function offer(): Incoming {
    const now = Date.now(); return { ...binding.scope!, v: 1, message_id: randomUUID(), type: 'call.incoming', call_id: randomUUID(), request_id: randomUUID(),
      integration_revision_id: randomUUID(), from: { type: 'phone_number', value: owner }, created_at: now, sent_at: now,
      deadline_at: now + 10_000, prepare_deadline_at: now + 9000, remaining_ms: 10_000,
      resource_expires_at: now + 180_000, media: { audio: true, video: false } };
  }
  const cancel = (f: Incoming): Cancel => ({ ...binding.scope!, v: 1, message_id: randomUUID(), type: 'call.cancel', call_id: f.call_id, request_id: f.request_id, call_version: 1, terminal: true, reason: 'caller_cancelled' });
  const record = (id: string) => store.get<CallRecord>('calls', id);
  return { store, seal, binding, owner, remoteCallId, control, setup, roomFor, rooms, handle, voice, turns, actualTurns, appDeliveries, config, calls, offer, cancel, record };
}

describe('inbound Kindroid call bridge', () => {

  it('does not replay an accepted offer after the project leaves the call pilot', async () => {
    const f=await fixture();const offer=f.offer();
    expect((await f.calls.incoming(f.binding.id,offer)).action).toBe('accept');
    f.config.pilotProjects=new Set();
    expect((await f.calls.incoming(f.binding.id,offer)).action).toBe('decline');
    expect(f.rooms.create).toHaveBeenCalledOnce();
  });

  it('rejects a project removed while media is joining', async () => {
    const f=await fixture();const joined=deferred<void>(); f.handle.joined=joined.promise;
    const incoming=f.calls.incoming(f.binding.id,f.offer());
    await until(()=>f.voice.start.mock.calls.length===1);
    f.config.pilotProjects=new Set();joined.resolve();
    expect((await incoming).action).toBe('decline');
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });

  it.each(['disabled','nonpilot'])('rejects new and repeated outbound requests when %s', async reason => {
    const f=await fixture();const requestId=randomUUID();
    await f.calls.requestCallback(f.binding.id,requestId);
    await until(()=>f.control.callback.mock.calls.length===1);
    if(reason==='disabled')f.config.enabled=false;else f.config.pilotProjects=new Set();
    await expect(f.calls.requestCallback(f.binding.id,requestId)).rejects.toThrow('forbidden');
    await expect(f.calls.requestCallback(f.binding.id,randomUUID())).rejects.toThrow('forbidden');
    expect(f.control.callback).toHaveBeenCalledOnce();
  });

  it('never dials when a project leaves the pilot while outbound media joins', async () => {
    const f=await fixture();const joined=deferred<void>();f.handle.joined=joined.promise;
    const requestId=randomUUID();await f.calls.requestCallback(f.binding.id,requestId);
    await until(()=>f.voice.start.mock.calls.length===1);
    f.config.pilotProjects=new Set();joined.resolve();
    await until(async()=>!!(await f.record(requestId))?.terminal);
    expect(f.control.callback).not.toHaveBeenCalled();
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });

  it.each(['wrong owner', 'missing owner', 'video', 'wrong scope', 'disabled', 'nonpilot', 'empty pilot', 'no minutes'])('rejects %s before allocating media', async (reason) => {
    const f = await fixture(); const offer = f.offer();
    if (reason === 'nonpilot') f.config.pilotProjects = new Set([randomUUID()]);
    if (reason === 'empty pilot') f.config.pilotProjects = new Set();
    if (reason === 'wrong owner') offer.from = { type: 'phone_number', value: '+15555550102' };
    if (reason === 'missing owner') offer.from = null;
    if (reason === 'video') offer.media.video = true;
    if (reason === 'wrong scope') offer.project_id = randomUUID();
    if (reason === 'disabled') f.config.enabled = false;
    if (reason === 'no minutes') f.control.allowance.mockResolvedValue({ shared: true, minutes_left: 0 });
    expect((await f.calls.incoming(f.binding.id, offer)).action).toBe('decline');
    expect(f.rooms.create).not.toHaveBeenCalled(); expect(f.voice.start).not.toHaveBeenCalled();
  });

  it('prepares once, rebases a replay, and carries voice turns with the same call and abort signal', async () => {
    const f = await fixture(); const offer = f.offer();
    const decision = await f.calls.incoming(f.binding.id, offer);
    expect(decision.action).toBe('accept'); expect(f.handle.greet).not.toHaveBeenCalled();
    const replay = await f.calls.incoming(f.binding.id, { ...offer, connection_generation: 2, message_id: randomUUID() });
    expect(replay.action).toBe('accept'); expect(replay.connection_generation).toBe(2);
    expect(f.rooms.create).toHaveBeenCalledOnce(); expect(f.voice.start).toHaveBeenCalledOnce();
    const abort = new AbortController(); const spec = f.voice.start.mock.calls[0]![0];
    const replies = []; for await (const value of spec.reply('A finalized utterance.', abort.signal)) replies.push(value);
    expect(replies).toEqual([{ type: 'phrase', text: 'A reply.' }]);
    expect(f.turns.stream).toHaveBeenCalledWith(f.binding.id, offer.call_id, 'A finalized utterance.', 'connector', abort.signal);
    await f.calls.end(offer.call_id, 'test_end');
    expect(f.turns.cancelCall).toHaveBeenCalledWith(offer.call_id);
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, offer.call_id);
    expect(f.rooms.delete).toHaveBeenCalledOnce();
    expect((await f.record(offer.call_id))?.terminal).toBe(true);
  });

  it('greets only after Chert readiness and ignores a foreign lifecycle event', async () => {
    const f = await fixture(); const offer = f.offer(); f.control.callReadiness.mockResolvedValue('ready');
    await f.calls.incoming(f.binding.id, offer); await until(() => f.handle.greet.mock.calls.length === 1);
    const event: Lifecycle = { ...f.binding.scope!, v: 1, type: 'call.lifecycle', message_id: randomUUID(), event_id: randomUUID(), cursor: 1,
      call_version: 1, transition: 'ended', call_id: offer.call_id, request_id: randomUUID() };
    await f.calls.lifecycle(event); expect((await f.record(offer.call_id))?.terminal).toBe(false);
    await f.calls.lifecycle({ ...event, request_id: offer.request_id });
    expect((await f.record(offer.call_id))?.terminal).toBe(true);
    expect(f.handle.greet).toHaveBeenCalledOnce();
  });

  it('persists conversation-free voice measurements once when cleaning up the call', async () => {
    const f = await fixture(); const offer = f.offer();
    const metrics = { turns: 2, interruptions: 1, reply_audio_estimate_p50_ms: 3210, kindroid_p50_ms: 2100 };
    f.handle.metrics = vi.fn(() => metrics);
    await f.calls.incoming(f.binding.id, offer);
    await f.calls.end(offer.call_id, 'test_end');
    await f.calls.end(offer.call_id, 'duplicate_terminal');
    expect((await f.record(offer.call_id))?.metrics).toEqual(metrics);
    expect(f.handle.metrics).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).toHaveBeenCalledOnce();
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });

  it('cancels preparation and cleans a room that arrives after cancellation', async () => {
    const f = await fixture(); const offer = f.offer(); const room = deferred<PreparedRoom>();
    f.rooms.create.mockImplementation(() => room.promise);
    const acceptance = f.calls.incoming(f.binding.id, offer);
    await until(() => f.rooms.create.mock.calls.length === 1);
    await f.calls.cancel(f.cancel(offer)); room.resolve(f.roomFor(offer.call_id));
    expect((await acceptance).action).toBe('decline');
    expect(f.voice.start).not.toHaveBeenCalled();
    expect((await f.record(offer.call_id))?.terminal).toBe(true);
    expect(f.rooms.delete).toHaveBeenLastCalledWith(identities(offer.call_id).roomName);
  });

  it('rejects acceptance if pairing is revoked while the voice joins', async () => {
    const f = await fixture(); const offer = f.offer(); const joined = deferred<void>(); f.handle.joined = joined.promise;
    const acceptance = f.calls.incoming(f.binding.id, offer);
    await until(() => f.voice.start.mock.calls.length === 1);
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => ({ ...b, status: 'disconnecting', pairingGeneration: b.pairingGeneration + 1 }));
    joined.resolve(); expect((await acceptance).action).toBe('decline');
    expect(f.handle.greet).not.toHaveBeenCalled(); expect((await f.record(offer.call_id))?.terminal).toBe(true);
  });
});

describe('outbound Kindroid callbacks', () => {
  it('deduplicates concurrent callback actions and dials only once after media is ready', async () => {
    const f = await fixture(); const requestId = randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => f.calls.requestCallback(f.binding.id, requestId)));
    expect(results.every((r) => r.request_id === requestId)).toBe(true);
    await until(() => f.control.callback.mock.calls.length === 1);
    expect(f.rooms.create).toHaveBeenCalledOnce(); expect(f.voice.start).toHaveBeenCalledOnce();
    const input = f.control.callback.mock.calls[0]![1] as Record<string, unknown>;
    expect(input.request_id).toBe(requestId); expect(input.binding_id).toBe(f.binding.scope!.binding_id);
    expect(input).not.toHaveProperty('to'); expect(input).not.toHaveProperty('destination');
    await until(async () => (await f.record(requestId))?.preparing === false);
    await f.calls.end(requestId, 'test_end');
    await f.calls.requestCallback(f.binding.id, requestId);
    expect(f.control.callback).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, f.remoteCallId);
    expect((await f.record(requestId))?.terminal).toBe(true);
  });

  it('enforces off before allocating a callback room', async () => {
    const f = await fixture(); f.control.policy.mockResolvedValue({ enabled: false });
    await expect(f.calls.requestCallback(f.binding.id)).rejects.toThrow('outbound_disabled');
    expect(f.rooms.create).not.toHaveBeenCalled(); expect(f.control.callback).not.toHaveBeenCalled();
  });

  it('does not dial after disconnect during voice preparation', async () => {
    const f = await fixture(); const joined = deferred<void>(); f.handle.joined = joined.promise;
    const result = await f.calls.requestCallback(f.binding.id);
    await until(() => f.voice.start.mock.calls.length === 1);
    await f.store.mutate<Binding>('bindings', f.binding.id, (b) => ({ ...b, status: 'disconnecting', pairingGeneration: b.pairingGeneration + 1 }));
    await f.calls.disconnect(f.binding.id); joined.resolve();
    await until(async () => (await f.record(result.request_id))?.terminal === true);
    expect(f.control.callback).not.toHaveBeenCalled(); expect(f.handle.greet).not.toHaveBeenCalled();
  });

  it('reconciles an ambiguous dial without submitting it again and then cleans its real call ID', async () => {
    const f = await fixture(); f.control.callback.mockRejectedValue(new ChertError('network', undefined, 'lost_response'));
    const result = await f.calls.requestCallback(f.binding.id);
    await until(async () => (await f.record(result.request_id))?.dialUncertain === true);
    await f.calls.requestCallback(f.binding.id, result.request_id);
    f.control.callbackStatus.mockResolvedValue({ status: 'dialing', call_id: f.remoteCallId });
    await f.calls.retryCleanup();
    expect(f.control.callback).toHaveBeenCalledOnce(); expect(f.control.callbackStatus).toHaveBeenCalledWith('scoped-token', result.request_id);
    await f.calls.end(result.request_id, 'disconnected');
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, f.remoteCallId);
    expect((await f.record(result.request_id))?.terminal).toBe(true);
  });

  it('a denied callback ends its room without redialing or waiting for a remote call ID', async () => {
    const f = await fixture(); f.control.callback.mockResolvedValue({ status: 'denied', reason: 'quiet_hours' });
    const result = await f.calls.requestCallback(f.binding.id);
    await until(async () => (await f.record(result.request_id))?.terminal === true);
    expect(f.rooms.delete).toHaveBeenCalledOnce(); expect(f.control.callback).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).not.toHaveBeenCalled();
    await f.calls.requestCallback(f.binding.id, result.request_id); expect(f.control.callback).toHaveBeenCalledOnce();
  });

  it('crash recovery retains an uncertain dial until status lookup can identify and end it', async () => {
    const f = await fixture(); f.control.callback.mockRejectedValue(new ChertError('network', undefined, 'lost_response'));
    const result = await f.calls.requestCallback(f.binding.id);
    await until(async () => (await f.record(result.request_id))?.preparing === false);
    await f.calls.recover(); expect((await f.record(result.request_id))?.terminal).toBe(false);
    expect((await f.record(result.request_id))?.state).toBe('cleanup');
    f.control.callbackStatus.mockResolvedValue({ status: 'active', call_id: f.remoteCallId });
    await f.calls.retryCleanup();
    expect(f.control.callback).toHaveBeenCalledOnce();
    expect(f.setup.cleanupCall).toHaveBeenCalledWith(f.binding.id, f.remoteCallId);
    expect((await f.record(result.request_id))?.terminal).toBe(true);
  });
});

describe('call bridge with the real durable turn service', () => {
  it.each(['inbound', 'outbound'])('carries a %s call through authenticated app callbacks and cleans up', async (direction) => {
    const f = await fixture(true); f.control.callReadiness.mockResolvedValue('ready');
    let callId: string;
    if (direction === 'inbound') {
      const offer = f.offer(); callId = offer.call_id;
      expect((await f.calls.incoming(f.binding.id, offer)).action).toBe('accept');
    } else {
      callId = (await f.calls.requestCallback(f.binding.id)).request_id;
      await until(async () => (await f.record(callId))?.preparing === false);
    }
    await until(() => f.handle.greet.mock.calls.length === 1);
    const spec = f.voice.start.mock.calls[0]![0];
    const result = []; for await (const value of spec.reply('A complete synthetic caller turn.', new AbortController().signal)) result.push(value);
    expect(result).toEqual([{ type: 'phrase', text: 'Integrated Kin reply.' }]);
    expect(f.appDeliveries).toHaveLength(1);
    expect(f.appDeliveries[0]?.callId).toBe(callId);
    expect(f.appDeliveries[0]?.kinId).toBe('test-kin');
    expect((await f.store.list('turns'))[0]?.state).toBe('complete');
    await f.calls.end(callId, 'test_hangup');
    expect((await f.record(callId))?.terminal).toBe(true);
    expect(f.rooms.delete).toHaveBeenCalledOnce();
  });
});

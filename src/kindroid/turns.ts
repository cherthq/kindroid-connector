import { createHash, randomUUID, sign, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Binding, CallRecord, VoiceMode } from '../models.js';
import { Sealer, fieldAad } from '../seal.js';
import type { RecordKey, RecordValue, Store, StoreTransaction } from '../store.js';

export type TurnOutput = { type: 'phrase'; text: string } | { type: 'audio'; bytes: Buffer };
type State = 'created' | 'dispatching' | 'running' | 'complete' | 'error' | 'uncertain' | 'cancelled';
export interface TurnRecord extends RecordValue {
  id: string; bindingId: string; callId: string; generation: number; kinId: string; appInstanceId: string;
  ownerId: string; voice: VoiceMode; state: State; createdAt: number; expiresAt: number;
  /** Missing purpose denotes a legacy call turn. Message replies are sealed for durable delivery recovery. */
  purpose?: 'call' | 'message'; reply?: string;
  requestDigest: string; events: Array<{ digest: string; type: string; at: number }>;
  phraseCount: number; characters: number; audioBytes: number; playbackCancelled: boolean;
  claimedAt?: number; firstPhraseAt?: number; audioAt?: number; endedAt?: number; errorCode?: string;
}
export class KindroidTurnError extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); }
}
const requireState: (ok: unknown, code: string, status?: number) => asserts ok = (ok, code, status = 409) => {
  if (!ok) throw new KindroidTurnError(code, status);
};
const id = z.string().uuid();
const callIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const kinId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const identity = z.object({ bindingId: id, callId: callIdSchema, generation: z.number().int().positive(), kinId, appInstanceId: id });
const errors = z.enum(['rate_limited', 'subscription', 'authentication', 'upstream_error', 'stream_error', 'transport_error', 'native_voice_error', 'runtime_error']);
const base = identity.extend({ sequence: z.number().int().min(0).max(999) });
const eventSchema = z.discriminatedUnion('type', [
  base.extend({ type: z.literal('phrase'), text: z.string().trim().min(1).max(8000) }).strict(),
  base.extend({ type: z.literal('audio'), mimeType: z.literal('audio/mpeg'), base64: z.string().max(5_592_408) }).strict(),
  base.extend({ type: z.literal('complete') }).strict(),
  base.extend({ type: z.literal('error'), code: errors }).strict(),
]);
type TurnEvent = z.infer<typeof eventSchema>;
const ACTIVE = new Set<State>(['created', 'dispatching', 'running']);
const SAFE_ERRORS = new Set(['rate_limited', 'subscription', 'authentication', 'native_voice_error']);
const tokenEqual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

class OutputQueue {
  readonly values: TurnOutput[] = [];
  private notify?: () => void;
  private ended = false;
  private error?: Error;
  detached = false;
  get full() { return this.values.length >= 256; }
  push(value: TurnOutput) {
    if (this.ended || this.detached) return;
    requireState(!this.full, 'consumer_backpressure', 503);
    this.values.push(value); this.notify?.(); this.notify = undefined;
  }
  end(error?: Error) { this.ended = true; this.error = error; if (error) this.values.length = 0; this.notify?.(); this.notify = undefined; }
  detach() { this.detached = true; this.values.length = 0; this.end(); }
  async *read() {
    while (true) {
      const value = this.values.shift();
      if (value) { yield value; continue; }
      if (this.ended) { if (this.error) throw this.error; return; }
      await new Promise<void>(resolve => { this.notify = resolve; });
    }
  }
}
interface Pending { queue: OutputQueue; settled: Promise<void>; resolve: () => void; timer: ReturnType<typeof setTimeout>; callId: string; purpose?: 'call'|'message' }
export interface TurnServiceOptions {
  store: Store; seal: Sealer; fetch?: typeof fetch; now?: () => number; turnTtlMs?: number;
  registered?: (bindingId: string) => Promise<void>;
}

export class TurnService {
  private readonly ownerId = randomUUID();
  private readonly pending = new Map<string, Pending>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly ttl: number;
  private closing = false;
  constructor(private readonly options: TurnServiceOptions) {
    this.fetchImpl = options.fetch ?? fetch; this.now = options.now ?? Date.now;
    this.ttl = options.turnTtlMs ?? 120_000;
    if (!Number.isSafeInteger(this.ttl) || this.ttl < 1 || this.ttl > 120_000) throw new Error('invalid_turn_ttl');
  }
  private keys(turn: Pick<TurnRecord, 'id' | 'bindingId' | 'callId' | 'purpose'>): RecordKey[] {
    return [{ collection: 'bindings', id: turn.bindingId }, ...(turn.purpose === 'message' ? [] : [{ collection: 'calls' as const, id: turn.callId }]), { collection: 'turns', id: turn.id }];
  }
  private async callbackKeys(turnId: string, bindingId: string, callId: string) {
    const turn = await this.options.store.get<TurnRecord>('turns', turnId);
    requireState(turn?.bindingId === bindingId && turn.callId === callId, 'turn_identity_mismatch', 403);
    return this.keys(turn);
  }
  private binding(tx: StoreTransaction, bindingId: string, ready = true) {
    const binding = tx.get<Binding>('bindings', bindingId);
    requireState(binding?.pairing && binding.kinId && !['disconnecting', 'disconnected', 'paused'].includes(binding.status), 'pairing_disabled', 410);
    if (ready) requireState(binding.status === 'ready' && binding.pairing.appInstanceId && binding.pairing.webhook, 'not_ready');
    return binding;
  }
  async authenticate(authorization: string | undefined, expectedBindingId?: string): Promise<Binding> {
    requireState(typeof authorization === 'string' && authorization.startsWith('Bearer ') && authorization.length < 1024, 'unauthorized', 401);
    const digest = this.options.seal.digest(authorization.slice(7), 'app-token');
    const bindings = expectedBindingId ? [await this.options.store.get<Binding>('bindings', expectedBindingId)] : await this.options.store.list<Binding>('bindings');
    const binding = bindings.find(b => b?.pairing && tokenEqual(b.pairing.tokenDigest, digest));
    requireState(binding?.pairing && !['disconnecting', 'disconnected', 'paused'].includes(binding.status), 'unauthorized', 401);
    return binding;
  }
  private checkToken(current: Binding, authenticated: Binding) {
    requireState(current.pairing && authenticated.pairing && current.pairingGeneration === authenticated.pairingGeneration && tokenEqual(current.pairing.tokenDigest, authenticated.pairing.tokenDigest), 'unauthorized', 401);
  }
  async register(authorization: string | undefined, raw: unknown) {
    const parsed = z.object({ appInstanceId: id, kinId, webhookUrl: z.string().max(2048) }).strict().parse(raw);
    const url = new URL(parsed.webhookUrl);
    requireState(url.protocol === 'https:' && url.hostname === 'in.kinusercontent.com' && !url.username && !url.password && !url.port && !url.search && !url.hash && url.pathname !== '/', 'invalid_webhook', 400);
    const authenticated = await this.authenticate(authorization);
    const webhookDigest = this.options.seal.digest(url.href, 'app-webhook');
    const result = await this.options.store.transaction([{ collection: 'bindings', id: authenticated.id }], tx => {
      const binding = this.binding(tx, authenticated.id, false); this.checkToken(binding, authenticated);
      requireState(binding.kinId === parsed.kinId, 'wrong_kin', 403);
      const pairing = binding.pairing!;
      if (pairing.appInstanceId) requireState(pairing.appInstanceId === parsed.appInstanceId && pairing.webhookDigest === webhookDigest, 'already_paired');
      else {
        requireState(pairing.expiresAt > this.now(), 'enrollment_expired', 410);
        pairing.appInstanceId = parsed.appInstanceId;
        pairing.webhook = this.options.seal.seal(url.href, fieldAad(binding.id, 'webhook'));
        pairing.webhookDigest = webhookDigest;
        binding.updatedAt = this.now(); tx.put('bindings', binding);
      }
      return { ok: true, bindingId: binding.id, generation: binding.pairingGeneration };
    });
    await this.options.registered?.(authenticated.id);
    return result;
  }
  private context(tx: StoreTransaction, turnId: string, authenticated: Binding, input: z.infer<typeof identity>) {
    const binding = this.binding(tx, authenticated.id, false); this.checkToken(binding, authenticated);
    const turn = tx.get<TurnRecord>('turns', turnId);
    requireState(turn && turn.ownerId === this.ownerId && turn.expiresAt > this.now(), 'stale_turn', 410);
    requireState(turn.bindingId === binding.id && input.bindingId === binding.id && turn.callId === input.callId && turn.generation === input.generation && turn.generation === binding.pairingGeneration && turn.kinId === input.kinId && binding.kinId === input.kinId && turn.appInstanceId === input.appInstanceId && binding.pairing!.appInstanceId === input.appInstanceId, 'turn_identity_mismatch', 403);
    const call = turn.purpose === 'message' ? undefined : tx.get<CallRecord>('calls', turn.callId);
    if (turn.purpose !== 'message') requireState(call?.bindingId === binding.id, 'wrong_call', 403);
    return { binding, turn, call };
  }
  async claim(authorization: string | undefined, turnId: string, raw: unknown) {
    id.parse(turnId); const input = identity.strict().parse(raw);
    const authenticated = await this.authenticate(authorization, input.bindingId);
    return this.options.store.transaction(await this.callbackKeys(turnId, input.bindingId, input.callId), tx => {
      const { binding, turn, call } = this.context(tx, turnId, authenticated, input);
      if (turn.purpose !== 'message') requireState(call && !call.terminal && ['accepted', 'active'].includes(call.state) && call.expiresAt > this.now(), 'call_ended', 410);
      if (['running', 'complete', 'error'].includes(turn.state)) return { execute: false };
      requireState(turn.state === 'dispatching' && !turn.playbackCancelled && (turn.purpose === 'message' || call?.kindroidTurnId === turn.id) && binding.kindroidBlockedTurnId === turn.id, 'turn_unavailable');
      turn.state = 'running'; turn.claimedAt = this.now(); tx.put('turns', turn);
      return { execute: true };
    });
  }
  private clear(tx: StoreTransaction, binding: Binding, call: CallRecord | undefined, turn: TurnRecord) {
    if (binding.kindroidBlockedTurnId === turn.id) { delete binding.kindroidBlockedTurnId; tx.put('bindings', binding); }
    if (call?.kindroidTurnId === turn.id) { delete call.kindroidTurnId; tx.put('calls', call); }
  }
  async event(authorization: string | undefined, turnId: string, raw: unknown) {
    id.parse(turnId); const input = eventSchema.parse(raw);
    const authenticated = await this.authenticate(authorization, input.bindingId);
    let output: TurnOutput | undefined;
    if (input.type === 'phrase') output = { type: 'phrase', text: input.text };
    if (input.type === 'audio') {
      requireState(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.base64), 'invalid_audio', 400);
      const bytes = Buffer.from(input.base64, 'base64');
      requireState(bytes.length > 2 && bytes.length <= 4 * 1024 * 1024 && (bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)), 'invalid_audio', 400);
      output = { type: 'audio', bytes };
    }
    const eventDigest = this.options.seal.digest(JSON.stringify(input), 'turn-event');
    const result = await this.options.store.transaction(await this.callbackKeys(turnId, input.bindingId, input.callId), tx => {
      const { binding, turn, call } = this.context(tx, turnId, authenticated, input);
      const existing = turn.events[input.sequence];
      if (existing) { requireState(existing.digest === eventDigest, 'event_conflict'); return { duplicate: true, state: turn.state, emit: false }; }
      requireState(turn.state === 'running', 'turn_unavailable');
      requireState(input.sequence === turn.events.length, 'event_out_of_order');
      const emit = !!output && !turn.playbackCancelled && (turn.purpose === 'message' || (call && !call.terminal && ['accepted', 'active'].includes(call.state) && call.kindroidTurnId === turn.id));
      if (emit) requireState(this.pending.has(turn.id) && !this.pending.get(turn.id)!.queue.full, 'consumer_unavailable', 503);
      if (input.type === 'phrase') {
        requireState(turn.voice === 'connector' && turn.characters + input.text.length <= 50_000, 'reply_too_large', 413);
        if (turn.purpose === 'message') {
          const previous = turn.reply ? this.options.seal.open(turn.reply, fieldAad(turn.id, 'reply')) : '';
          turn.reply = this.options.seal.seal(previous ? `${previous} ${input.text}` : input.text, fieldAad(turn.id, 'reply'));
        }
        turn.phraseCount += 1; turn.characters += input.text.length; turn.firstPhraseAt ??= this.now();
      } else if (input.type === 'audio') {
        requireState(turn.voice === 'native' && turn.audioBytes === 0, 'voice_mismatch');
        turn.audioBytes = (output as { type: 'audio'; bytes: Buffer }).bytes.length; turn.audioAt = this.now();
      } else if (input.type === 'complete') {
        requireState(turn.voice === 'connector' ? turn.phraseCount > 0 : turn.audioBytes > 0, 'empty_reply');
        turn.state = 'complete'; turn.endedAt = this.now(); this.clear(tx, binding, call, turn);
      } else {
        turn.errorCode = input.code; turn.endedAt = this.now();
        turn.state = SAFE_ERRORS.has(input.code) ? 'error' : 'uncertain';
        if (turn.state === 'error') this.clear(tx, binding, call, turn);
      }
      turn.events.push({ digest: eventDigest, type: input.type, at: this.now() }); tx.put('turns', turn);
      return { duplicate: false, state: turn.state, emit };
    });
    const pending = this.pending.get(turnId);
    if (!result.duplicate && result.emit && output) pending?.queue.push(output);
    if (['complete', 'error', 'uncertain'].includes(result.state)) this.finish(turnId, result.state === 'complete' ? undefined : new KindroidTurnError(input.type === 'error' ? input.code : 'turn_failed'));
    return { ok: true, duplicate: result.duplicate };
  }
  private finish(turnId: string, error?: Error) {
    const pending = this.pending.get(turnId);
    if (!pending) return;
    clearTimeout(pending.timer); pending.queue.end(error); pending.resolve();
    this.pending.delete(turnId);
  }
  private async markUncertain(turnId: string, code: string) {
    const known = await this.options.store.get<TurnRecord>('turns', turnId);
    if (!known) return;
    await this.options.store.transaction(this.keys(known), tx => {
      const turn = tx.get<TurnRecord>('turns', turnId);
      if (!turn || !ACTIVE.has(turn.state)) return;
      turn.state = 'uncertain'; turn.errorCode = code; turn.endedAt = this.now(); tx.put('turns', turn);
    });
    this.finish(turnId, new KindroidTurnError(code));
  }
  private async detach(turnId: string) {
    const pending = this.pending.get(turnId); pending?.queue.detach();
    const known = await this.options.store.get<TurnRecord>('turns', turnId);
    if (!known) return;
    const cancelledBeforeClaim = await this.options.store.transaction(this.keys(known), tx => {
      const turn = tx.get<TurnRecord>('turns', turnId); if (!turn || !ACTIVE.has(turn.state)) return false;
      turn.playbackCancelled = true;
      // No app may send to main chat without the durable claim. Cancelling
      // that authorization under the same locks safely releases an unclaimed
      // turn, even if its webhook is already queued in Kindroid.
      if (turn.state === 'created' || turn.state === 'dispatching') {
        const binding = tx.get<Binding>('bindings', turn.bindingId)!;
        const call = turn.purpose === 'message' ? undefined : tx.get<CallRecord>('calls', turn.callId);
        turn.state = 'cancelled'; turn.endedAt = this.now(); this.clear(tx, binding, call, turn);
        tx.put('turns', turn); return true;
      }
      tx.put('turns', turn); return false;
    });
    if (cancelledBeforeClaim) this.finish(turnId);
  }
  private async waitForPrior(bindingId: string, signal?: AbortSignal) {
    while (true) {
      signal?.throwIfAborted();
      const binding = await this.options.store.get<Binding>('bindings', bindingId);
      requireState(binding, 'binding_missing', 404);
      if (!binding.kindroidBlockedTurnId) return;
      const pending = this.pending.get(binding.kindroidBlockedTurnId);
      requireState(pending, 'turn_requires_reconciliation');
      if (!signal) await pending.settled;
      else await new Promise<void>((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(new KindroidTurnError('turn_cancelled')); };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) { abort(); return; }
        void pending.settled.then(() => { signal.removeEventListener('abort', abort); resolve(); });
      });
    }
  }
  async *stream(bindingId: string, callId: string, text: string, voice: VoiceMode, signal?: AbortSignal): AsyncIterable<TurnOutput> {
    requireState(!this.closing, 'service_closing', 503);
    id.parse(bindingId); callIdSchema.parse(callId); z.string().trim().min(1).max(8000).parse(text);
    z.enum(['connector', 'native']).parse(voice);
    await this.waitForPrior(bindingId, signal); signal?.throwIfAborted(); requireState(!this.closing, 'service_closing', 503);
    const turnId = randomUUID();
    const created = await this.options.store.transaction(this.keys({ id: turnId, bindingId, callId }), tx => {
      const binding = this.binding(tx, bindingId);
      const call = tx.get<CallRecord>('calls', callId);
      requireState(call?.bindingId === bindingId && !call.terminal && ['accepted', 'active'].includes(call.state) && call.expiresAt > this.now(), 'call_unavailable');
      requireState(!binding.kindroidBlockedTurnId && !call.kindroidTurnId, 'turn_in_progress');
      const turn: TurnRecord = { id: turnId, bindingId, callId, generation: binding.pairingGeneration, kinId: binding.kinId!, appInstanceId: binding.pairing!.appInstanceId!, ownerId: this.ownerId,
        voice, state: 'created', createdAt: this.now(), expiresAt: Math.min(this.now() + this.ttl, call.expiresAt), requestDigest: this.options.seal.digest(text, 'turn-input'),
        events: [], phraseCount: 0, characters: 0, audioBytes: 0, playbackCancelled: false };
      binding.kindroidBlockedTurnId = turnId; call.kindroidTurnId = turnId;
      tx.put('bindings', binding); tx.put('calls', call); tx.put('turns', turn);
      return { binding, turn };
    });
    yield* this.execute(created, text, signal);
  }
  private async *execute(created: {binding: Binding; turn: TurnRecord}, text: string, signal?: AbortSignal): AsyncIterable<TurnOutput> {
    const { id: turnId, callId } = created.turn;
    const queue = new OutputQueue();
    let resolve!: () => void; const settled = new Promise<void>(done => { resolve = done; });
    const timer = setTimeout(() => { void this.markUncertain(turnId, 'turn_timeout').catch(() => this.finish(turnId, new KindroidTurnError('store_unavailable', 503))); }, Math.max(1, created.turn.expiresAt - this.now()));
    timer.unref(); this.pending.set(turnId, { queue, settled, resolve, timer, callId, purpose: created.turn.purpose });
    const abort = () => { void this.detach(turnId).catch(() => this.finish(turnId, new KindroidTurnError('store_unavailable', 503))); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    void this.dispatch(created.turn, created.binding, text, signal).catch(async () => {
      const turn = await this.options.store.get<TurnRecord>('turns', turnId);
      if (turn && ['created', 'dispatching'].includes(turn.state)) await this.markUncertain(turnId, 'dispatch_uncertain');
    }).catch(() => this.finish(turnId, new KindroidTurnError('store_unavailable', 503)));
    try { for await (const output of queue.read()) { if (signal?.aborted) break; yield output; } }
    finally { signal?.removeEventListener('abort', abort); if (this.pending.has(turnId)) await this.detach(turnId); }
  }
  /** Stable message ID is the turn ID. Replays never dispatch another main-chat send. */
  async *streamMessage(bindingId: string, messageId: string, text: string, signal?: AbortSignal): AsyncIterable<TurnOutput> {
    id.parse(bindingId); id.parse(messageId); z.string().trim().min(1).max(8000).parse(text);
    requireState(!this.closing, 'service_closing', 503);
    const digest = this.options.seal.digest(text, 'turn-input');
    const checkExisting = (turn: TurnRecord | undefined) => {
      if (!turn) return;
      requireState(turn.bindingId === bindingId && turn.purpose === 'message' && turn.requestDigest === digest, 'message_conflict');
      throw new KindroidTurnError(turn.state === 'complete' ? 'message_already_processed' : 'message_requires_reconciliation');
    };
    checkExisting(await this.options.store.get<TurnRecord>('turns', messageId));
    await this.waitForPrior(bindingId, signal); signal?.throwIfAborted();
    requireState(!this.closing, 'service_closing', 503);
    const created = await this.options.store.transaction(this.keys({ id: messageId, bindingId, callId: messageId, purpose: 'message' }), tx => {
      checkExisting(tx.get<TurnRecord>('turns', messageId));
      const binding = this.binding(tx, bindingId, false);
      requireState(binding.pairing?.appInstanceId && binding.pairing.webhook, 'not_paired');
      requireState(!binding.activeCallId, 'call_in_progress');
      requireState(!binding.kindroidBlockedTurnId, 'turn_in_progress');
      const turn: TurnRecord = { id: messageId, bindingId, callId: messageId, purpose: 'message', generation: binding.pairingGeneration,
        kinId: binding.kinId!, appInstanceId: binding.pairing.appInstanceId, ownerId: this.ownerId, voice: 'connector', state: 'created',
        createdAt: this.now(), expiresAt: this.now() + this.ttl, requestDigest: digest, events: [], phraseCount: 0, characters: 0, audioBytes: 0, playbackCancelled: false };
      binding.kindroidBlockedTurnId = messageId; tx.put('bindings', binding); tx.put('turns', turn);
      return { binding, turn };
    });
    yield* this.execute(created, text, signal);
  }
  async messageResult(bindingId: string, messageId: string): Promise<{state:'complete';text:string}|{state:'pending'|'uncertain'|'failed';code?:string}|undefined> {
    id.parse(bindingId); id.parse(messageId);
    const turn = await this.options.store.get<TurnRecord>('turns', messageId);
    if (!turn) return undefined;
    requireState(turn.bindingId === bindingId && turn.purpose === 'message', 'message_conflict');
    if (turn.state === 'complete') {
      requireState(turn.reply, 'message_result_missing');
      return { state: 'complete', text: this.options.seal.open(turn.reply, fieldAad(turn.id, 'reply')) };
    }
    return { state: ACTIVE.has(turn.state) ? 'pending' : turn.state === 'uncertain' ? 'uncertain' : 'failed', code: turn.errorCode };
  }
  private async dispatch(known: TurnRecord, binding: Binding, text: string, signal?: AbortSignal) {
    const execute = await this.options.store.transaction(this.keys(known), tx => {
      const current = this.binding(tx, binding.id, known.purpose !== 'message'); const turn = tx.get<TurnRecord>('turns', known.id)!;
      const call = known.purpose === 'message' ? undefined : tx.get<CallRecord>('calls', known.callId);
      requireState(current.pairingGeneration === known.generation && current.pairing!.appInstanceId === known.appInstanceId, 'pairing_changed');
      if (signal?.aborted || turn.playbackCancelled || call?.terminal || turn.expiresAt <= this.now()) {
        turn.state = 'cancelled'; turn.endedAt = this.now(); this.clear(tx, current, call, turn); tx.put('turns', turn); return false;
      }
      requireState(turn.state === 'created', 'turn_unavailable'); turn.state = 'dispatching'; tx.put('turns', turn); return true;
    });
    if (!execute) { this.finish(known.id); return; }
    const payload = Buffer.from(JSON.stringify({ v: 1, type: 'turn', bindingId: known.bindingId, callId: known.callId, turnId: known.id, kinId: known.kinId,
      appInstanceId: known.appInstanceId, generation: known.generation, nonce: randomUUID(), issuedAt: known.createdAt, expiresAt: known.expiresAt, text, voice: known.voice })).toString('base64url');
    const key = this.options.seal.open(binding.pairing!.privateKey, fieldAad(binding.id, 'privateKey'));
    const signature = sign(null, Buffer.from(payload), key).toString('base64url');
    const webhook = this.options.seal.open(binding.pairing!.webhook!, fieldAad(binding.id, 'webhook'));
    const response = await this.fetchImpl(webhook, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload, signature }), signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    if (!response.ok) {
      // A claim is stronger evidence than a lost/negative transport acknowledgement.
      const turn = await this.options.store.get<TurnRecord>('turns', known.id);
      if (turn?.state === 'dispatching') await this.markUncertain(known.id, 'dispatch_uncertain');
    }
  }
  async cancelCall(callId: string) {
    for (const [turnId, pending] of this.pending) if (pending.purpose !== 'message' && pending.callId === callId) await this.detach(turnId);
  }
  async recover() {
    for (const turn of await this.options.store.list<TurnRecord>('turns')) if (turn.transport !== 'direct-demo' && ACTIVE.has(turn.state)) await this.markUncertain(turn.id, 'restart_requires_reconciliation');
  }
  /** Only invoke after an authorized owner/operator has inspected actual chat history. Never resends. */
  async reconcile(bindingId: string, turnId: string) {
    const known = await this.options.store.get<TurnRecord>('turns', turnId);
    requireState(known?.bindingId === bindingId, 'turn_missing', 404);
    await this.options.store.transaction(this.keys(known), tx => {
      const binding = tx.get<Binding>('bindings', bindingId)!; const call = known.purpose === 'message' ? undefined : tx.get<CallRecord>('calls', known.callId); const turn = tx.get<TurnRecord>('turns', turnId)!;
      requireState(turn.state === 'uncertain' && turn.expiresAt <= this.now(), 'turn_not_reconcilable');
      turn.state = 'cancelled'; turn.endedAt = this.now(); this.clear(tx, binding, call, turn); tx.put('turns', turn);
    });
    this.finish(turnId);
  }
  async close() {
    this.closing = true;
    for (const turnId of [...this.pending.keys()]) await this.markUncertain(turnId, 'shutdown_requires_reconciliation');
  }
  appRoutes() {
    const app = new Hono();
    app.use('/v1/*', async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (c.req.header('origin')) return c.json({ error: 'browser_origin_not_allowed' }, 403);
      if (!/^application\/json(?:;|$)/i.test(c.req.header('content-type') ?? '')) return c.json({ error: 'json_required' }, 415);
      if (c.req.header('content-encoding')) return c.json({ error: 'encoding_not_supported' }, 415);
      await this.authenticate(c.req.header('authorization'));
      await next();
    });
    const read = async (request: Request, max: number) => {
      requireState(!request.headers.get('content-length') || Number(request.headers.get('content-length')) <= max, 'body_too_large', 413);
      const chunks: Uint8Array[] = []; let size = 0;
      if (request.body) for await (const chunk of request.body) { size += chunk.length; requireState(size <= max, 'body_too_large', 413); chunks.push(chunk); }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    };
    app.post('/v1/apps/register', async c => c.json(await this.register(c.req.header('authorization'), await read(c.req.raw, 8192))));
    app.post('/v1/turns/:turnId/claim', async c => c.json(await this.claim(c.req.header('authorization'), c.req.param('turnId'), await read(c.req.raw, 8192))));
    app.post('/v1/turns/:turnId/events', async c => c.json(await this.event(c.req.header('authorization'), c.req.param('turnId'), await read(c.req.raw, 6 * 1024 * 1024))));
    app.onError((error, c) => {
      const status = error instanceof KindroidTurnError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError ? 400 : 503;
      return c.json({ error: error instanceof KindroidTurnError ? error.code : status === 400 ? 'invalid_request' : 'unavailable' }, status as 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 503);
    });
    return app;
  }
}

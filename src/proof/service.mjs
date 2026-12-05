import { randomUUID } from 'node:crypto';
import { authorized, check, digest, kinId as validateKinId, object, ProofError,
  signEnvelope, signingKey, uuid, validateEvent, validateWebhookUrl } from './protocol.mjs';

const ACTIVE = new Set(['dispatching', 'waiting', 'running']);
const TTL = 120_000;
const MAX_BODY = 6 * 1024 * 1024;

async function body(req, limit = 32_768) {
  check(req.headers['content-type']?.split(';')[0].trim() === 'application/json', 'json_required', 415);
  check(!req.headers['content-encoding'], 'encoding_not_supported', 415);
  const length = Number(req.headers['content-length']);
  check(!Number.isFinite(length) || length <= limit, 'body_too_large', 413);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= limit, 'body_too_large', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ProofError('invalid_json'); }
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function summary(turn, now) {
  return {
    turnId: turn.turnId, callId: turn.callId, voice: turn.voice,
    state: ACTIVE.has(turn.state) && turn.expiresAt <= now ?
      (turn.claimedAt === undefined ? 'expired' : 'uncertain') : turn.state,
    createdAt: turn.createdAt, expiresAt: turn.expiresAt, eventCount: turn.events.length,
    phraseCount: turn.phraseCount, characterCount: turn.characterCount,
    audioBytes: turn.audioBytes ?? 0,
    timingBasis: 'receiver_dispatch_to_callback_not_audible_latency',
    ...(turn.claimedAt === undefined ? {} : { claimMs: turn.claimedAt - turn.createdAt }),
    ...(turn.firstPhraseAt === undefined ? {} : { firstPhraseMs: turn.firstPhraseAt - turn.createdAt }),
    ...(turn.audioAt === undefined ? {} : { nativeUploadMs: turn.audioAt - turn.createdAt }),
    ...(turn.endedAt === undefined ? {} : { endedMs: turn.endedAt - turn.createdAt }),
    ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
  };
}

export async function createProofService({ store, privateKey, operatorToken, appToken, bindingId,
  kinId, fetch: fetchImpl = globalThis.fetch, now = Date.now }) {
  uuid(bindingId); validateKinId(kinId);
  check(typeof operatorToken === 'string' && operatorToken.length >= 32, 'invalid_operator_token');
  check(typeof appToken === 'string' && appToken.length >= 32 && appToken !== operatorToken, 'invalid_app_token');
  const key = signingKey(privateKey);
  // Changing a key or identity must not silently revive/rebind old state.
  const identity = digest(JSON.stringify([bindingId, kinId, operatorToken, appToken, privateKey]));
  await store.transact(state => {
    check(!state.identity || state.identity === identity, 'store_identity_changed', 409);
    if (!state.identity) Object.assign(state, { identity, bindingId, kinId, registration: null,
      revoked: false, generation: 0, turns: {} });
    state.generation += 1;
    state.callId = randomUUID();
    for (const turn of Object.values(state.turns)) {
      if (ACTIVE.has(turn.state)) { turn.state = 'uncertain'; turn.endedAt = now(); }
      delete turn.audio;
    }
  });
  let closing = false;
  const pending = new Set();
  const aborters = new Set();

  function available(state) { check(!state.revoked, 'pairing_revoked', 410); }
  function current(state, turn) {
    available(state);
    check(turn && turn.generation === state.generation && turn.callId === state.callId,
      'stale_turn', 409);
    check(turn.expiresAt > now(), 'turn_expired', 410);
  }
  function context(state, turn, input) {
    current(state, turn);
    check(input.bindingId === bindingId && input.kinId === kinId &&
      input.callId === turn.callId && input.generation === turn.generation &&
      input.appInstanceId === state.registration?.appInstanceId, 'identity_mismatch', 403);
  }
  function invalidate(state, terminal) {
    for (const turn of Object.values(state.turns)) {
      if (ACTIVE.has(turn.state) || turn.state === 'uncertain') { turn.state = terminal; turn.endedAt = now(); }
      delete turn.audio;
    }
    state.generation += 1; state.callId = randomUUID();
  }
  async function dispatch(turnId, envelope, webhookUrl) {
    const controller = new AbortController();
    aborters.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15_000);
    timeout.unref();
    try {
      // Consent may have been revoked between persistence and dispatch scheduling.
      const state = store.read(); const turn = state.turns[turnId];
      current(state, turn);
      check(turn.state === 'dispatching', 'stale_turn', 409);
      const response = await fetchImpl(webhookUrl, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(envelope),
        signal: controller.signal });
      // Webhook responses are acknowledgements only, never a source of reply text.
      await response.body?.cancel();
      await store.transact(next => {
        const saved = next.turns[turnId];
        if (saved?.state === 'dispatching') {
          saved.state = response.ok ? 'waiting' : 'uncertain';
          if (!response.ok) saved.endedAt = now();
        }
      });
    } catch {
      await store.transact(next => {
        const saved = next.turns[turnId];
        // A claim/callback is stronger evidence than a missing delivery acknowledgement.
        if (saved?.state === 'dispatching') { saved.state = 'uncertain'; saved.endedAt = now(); }
      });
    } finally { clearTimeout(timeout); aborters.delete(controller); }
  }
  function launch(turnId, envelope, webhookUrl) {
    const work = dispatch(turnId, envelope, webhookUrl).catch(() => {
      // A failed durable store is fail-closed; never retry an external dispatch.
      closing = true;
    });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }

  async function route(req, res) {
    check(!closing, 'unavailable', 503);
    const url = new URL(req.url, 'http://proof.invalid');
    check(!url.search, 'query_not_supported');
    const path = url.pathname;
    if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
    const isOperator = path.startsWith('/operator/');
    const isApp = path.startsWith('/v1/');
    check(isOperator || isApp, 'not_found', 404);
    check(authorized(req.headers.authorization, isOperator ? operatorToken : appToken),
      isOperator ? 'not_found' : 'unauthorized', isOperator ? 404 : 401);
    check(!req.headers.origin, 'browser_origin_not_allowed', 403);

    if (isOperator && req.method === 'GET' && path === '/operator/status') {
      const state = store.read();
      return send(res, 200, { bindingId, kinId, registered: !!state.registration, revoked: state.revoked,
        generation: state.generation, callId: state.callId,
        turns: Object.values(state.turns).map(turn => summary(turn, now())),
        capabilities: { faceTime: false, dialing: false, production: false } });
    }
    if (isApp && req.method === 'POST' && path === '/v1/apps/register') {
      const input = object(await body(req), ['appInstanceId', 'kinId', 'webhookUrl']);
      uuid(input.appInstanceId); validateKinId(input.kinId);
      const webhookUrl = validateWebhookUrl(input.webhookUrl);
      await store.transact(state => {
        available(state);
        check(input.kinId === kinId, 'identity_mismatch', 403);
        const prior = state.registration;
        check(!prior || (prior.appInstanceId === input.appInstanceId && prior.webhookUrl === webhookUrl),
          'already_paired', 409);
        state.registration = { appInstanceId: input.appInstanceId, webhookUrl };
      });
      return send(res, 200, { ok: true, bindingId });
    }
    if (isOperator && req.method === 'POST' && path === '/operator/turns') {
      const input = object(await body(req), ['text', 'voice']);
      check(typeof input.text === 'string' && input.text.trim().length > 0 && input.text.length <= 8000);
      check(input.voice === 'connector' || input.voice === 'native');
      const requestId = uuid(req.headers['idempotency-key']);
      const requestDigest = digest(JSON.stringify([input.text, input.voice]));
      const result = await store.transact(state => {
        available(state);
        check(state.registration, 'not_paired', 409);
        const prior = Object.values(state.turns).find(turn => turn.requestId === requestId);
        if (prior) {
          check(prior.requestDigest === requestDigest, 'idempotency_conflict', 409);
          return { turn: prior, replay: true };
        }
        for (const turn of Object.values(state.turns)) {
          if (turn.expiresAt <= now()) {
            if (ACTIVE.has(turn.state)) {
              turn.state = turn.claimedAt === undefined ? 'expired' : 'uncertain'; turn.endedAt = now();
            }
          }
        }
        check(!Object.values(state.turns).some(turn => ACTIVE.has(turn.state) ||
          turn.state === 'uncertain'), 'turn_in_progress', 409);
        check(Object.keys(state.turns).length < 500, 'proof_capacity_reached', 409);
        // Only the latest experiment's native audio is retained. Download before starting another.
        for (const turn of Object.values(state.turns)) delete turn.audio;
        const createdAt = now();
        const turn = { turnId: randomUUID(), callId: state.callId, generation: state.generation,
          requestId, requestDigest, createdAt, expiresAt: createdAt + TTL, voice: input.voice,
          state: 'dispatching', events: [], phraseCount: 0, characterCount: 0 };
        state.turns[turn.turnId] = turn;
        const payload = { v: 1, type: 'turn', bindingId, kinId, callId: turn.callId,
          turnId: turn.turnId, generation: turn.generation, appInstanceId: state.registration.appInstanceId,
          nonce: randomUUID(), issuedAt: createdAt, expiresAt: turn.expiresAt, text: input.text, voice: input.voice };
        return { turn, replay: false, envelope: signEnvelope(payload, key), webhookUrl: state.registration.webhookUrl };
      });
      if (!result.replay) launch(result.turn.turnId, result.envelope, result.webhookUrl);
      return send(res, 202, { turnId: result.turn.turnId, callId: result.turn.callId,
        state: result.turn.state, duplicate: result.replay });
    }
    if (isOperator && req.method === 'POST' && ['/operator/cancel', '/operator/revoke'].includes(path)) {
      object(await body(req), []);
      await store.transact(state => {
        if (path === '/operator/revoke') { state.revoked = true; state.registration = null; }
        invalidate(state, 'cancelled');
      });
      for (const controller of aborters) controller.abort();
      return send(res, 200, { ok: true });
    }
    const match = /^\/v1\/turns\/([^/]+)\/(claim|events)$/.exec(path);
    if (isApp && req.method === 'POST' && match) {
      const turnId = uuid(match[1]);
      const input = await body(req, match[2] === 'events' ? MAX_BODY : 32_768);
      if (match[2] === 'claim') {
        object(input, ['bindingId', 'callId', 'generation', 'kinId', 'appInstanceId']);
        const execute = await store.transact(state => {
          const turn = state.turns[turnId]; context(state, turn, input);
          if (['running', 'complete', 'error'].includes(turn.state)) return false;
          check(['dispatching', 'waiting'].includes(turn.state), 'turn_unavailable', 409);
          turn.state = 'running'; turn.claimedAt = now();
          return true;
        });
        return send(res, 200, { execute });
      }
      const event = validateEvent(input);
      const eventDigest = digest(JSON.stringify(event));
      const duplicate = await store.transact(state => {
        const turn = state.turns[turnId]; context(state, turn, input);
        const prior = turn.events[input.sequence];
        if (prior) { check(prior.digest === eventDigest, 'event_conflict', 409); return true; }
        check(turn.state === 'running', 'turn_unavailable', 409);
        check(input.sequence === turn.events.length, 'event_out_of_order', 409);
        if (event.type === 'phrase') {
          check(turn.voice === 'connector', 'voice_mismatch', 409);
          check(turn.characterCount + event.text.length <= 50_000, 'reply_too_large', 413);
          turn.characterCount += event.text.length; turn.phraseCount += 1;
          turn.firstPhraseAt ??= now();
        } else if (event.type === 'audio') {
          check(turn.voice === 'native' && !turn.audio, 'voice_mismatch', 409);
          turn.audio = event.base64; turn.audioBytes = Buffer.from(event.base64, 'base64').length;
          turn.audioAt = now();
        } else if (event.type === 'complete') {
          check(turn.voice === 'native' ? !!turn.audio : turn.phraseCount > 0, 'empty_reply', 409);
          turn.state = 'complete'; turn.endedAt = now();
        } else {
          turn.state = 'error'; turn.errorCode = event.code; turn.endedAt = now(); delete turn.audio;
        }
        turn.events.push({ digest: eventDigest, type: event.type, receivedAt: now() });
        return false;
      });
      return send(res, 200, { ok: true, duplicate });
    }
    const detail = /^\/operator\/turns\/([^/]+)(\/audio)?$/.exec(path);
    if (isOperator && req.method === 'GET' && detail) {
      const state = store.read(); const turn = state.turns[uuid(detail[1])];
      check(turn, 'not_found', 404);
      if (!detail[2]) return send(res, 200, summary(turn, now()));
      current(state, turn); check(turn.audio && turn.state === 'complete', 'not_found', 404);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Disposition': 'attachment; filename="reply.mp3"' });
      return res.end(Buffer.from(turn.audio, 'base64'));
    }
    throw new ProofError('not_found', 404);
  }
  return {
    handler(req, res) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('Referrer-Policy', 'no-referrer');
      void route(req, res).catch(error => {
        if (res.headersSent) { res.destroy(); return; }
        send(res, error instanceof ProofError ? error.status : 503,
          { error: error instanceof ProofError ? error.code : 'unavailable' });
      });
    },
    async close() {
      closing = true;
      for (const controller of aborters) controller.abort();
      await Promise.all(pending);
      await store.close();
    },
  };
}

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { phrasesFromStream } from './stream.mjs';
import { UUID, validateConfig, validateWebhookUrl, verifyEnvelope } from './protocol.mjs';

const INSTANCE_FILE = 'chert-instance.json';
const PAIRING_FILE = 'chert-pairing.json';
const INBOX = /^inbox\/[A-Za-z0-9_.-]+\.json$/;
const AUDIO_LIMIT = 4 * 1024 * 1024;
const PREVIEW_FILE = 'native-preview.json';
const PREVIEW_TEXT = 'Hello. This is a sample of the voice you will hear when native Kin voice is selected for your Chert calls.';
function safeMediaPath(path) {
  return typeof path === 'string' && /^media\/[A-Za-z0-9_./-]+\.mp3$/.test(path) && !path.split('/').includes('..');
}

export function parseFileList(output) {
  return output.trim() ? output.trim().split('\n').map((line) => {
    const match = /^(\d+)\t([^\r\n]+)$/.exec(line);
    if (!match) throw new Error('invalid_file_list');
    return { size: Number(match[1]), path: match[2] };
  }) : [];
}

async function attachedKin(adapter, config) {
  const kins = JSON.parse(await adapter.kin(['kins', '--json']));
  if (!Array.isArray(kins) || kins.length !== 1 || kins[0]?.id !== config.kinId) throw new Error('wrong_attached_kin');
}

async function instanceId(adapter, create = false) {
  const files = parseFileList(await adapter.kin(['files', 'ls']));
  if (files.some(({ path }) => path === INSTANCE_FILE)) {
    const data = JSON.parse(await adapter.kin(['files', 'get', INSTANCE_FILE]));
    if (!UUID.test(data.appInstanceId)) throw new Error('invalid_instance');
    return data.appInstanceId;
  }
  if (!create) throw new Error('not_paired');
  const id = randomUUID();
  await adapter.kin(['files', 'put', INSTANCE_FILE], JSON.stringify({ appInstanceId: id }));
  // A completed write is required before exposing a registration to Chert.
  return id;
}

function identity(turn) {
  const { bindingId, callId, generation, kinId, appInstanceId } = turn;
  return { bindingId, callId, generation, kinId, appInstanceId };
}

async function smallJson(response) {
  const contentType = response.headers.get('content-type') ?? '';
  if (!/^application\/json(?:;|$)/i.test(contentType) || !response.body) throw new Error('invalid_connector_response');
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > 8_192) throw new Error('oversized_connector_response');
    chunks.push(chunk);
  }
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_connector_response');
  return value;
}

async function post(adapter, config, path, body) {
  const response = await adapter.fetch(`${config.connectorOrigin}${path}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: 'Bearer {{secret:chert}}', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('connector_rejected');
  return smallJson(response);
}

function statusCode(status) {
  return status === 429 ? 'rate_limited' : status === 403 ? 'subscription' : status === 401 ? 'authentication' : 'upstream_error';
}

async function executeTurn(turn, adapter, config) {
  await attachedKin(adapter, config);
  const base = `/v1/turns/${turn.turnId}`;
  const claim = await post(adapter, config, `${base}/claim`, identity(turn));
  if (claim.execute === false) return;
  if (claim.execute !== true) throw new Error('invalid_claim');
  if (turn.expiresAt <= adapter.now()) throw new Error('expired_turn');
  let sequence = 0;
  let terminal = false;
  const event = async (data) => {
    const result = await post(adapter, config, `${base}/events`, { ...identity(turn), sequence, ...data });
    if (result.ok !== true) throw new Error('invalid_event_ack');
    sequence += 1;
  };
  let errorCode = 'transport_error';
  try {
    // The durable claim is never repeated into another send. HTTP errors,
    // disconnects and process loss all require operator reconciliation.
    const response = await adapter.fetch('https://api.kindroid.ai/v1/send-message', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.max(1, turn.expiresAt - adapter.now())),
      headers: { authorization: 'Bearer {{secret:kindroid}}', 'content-type': 'application/json' },
      body: JSON.stringify({ ai_id: config.kinId, message: turn.text, stream: true }),
    });
    if (!response.ok) { errorCode = statusCode(response.status); throw new Error('upstream_rejected'); }
    errorCode = 'stream_error';
    const phrases = [];
    for await (const text of phrasesFromStream(response.body)) {
      if (turn.expiresAt <= adapter.now()) throw new Error('expired_turn');
      if (turn.voice === 'connector') await event({ type: 'phrase', text });
      else phrases.push(text);
    }
    if (turn.voice === 'native') {
      errorCode = 'native_voice_error';
      const directory = await adapter.mkdtemp();
      let remotePath;
      try {
        const outputFile = join(directory, 'reply.mp3');
        if (turn.expiresAt <= adapter.now()) throw new Error('expired_turn');
        const text = phrases.join(' ');
        // The official CLI recognizes flags anywhere, including its first
        // argument. Leading whitespace keeps an exact flag-like reply as text;
        // guard a single dash too, since short flags such as -h also parse.
        remotePath = (await adapter.kin(['say', text.startsWith('-') ? ` ${text}` : text, '--kin', config.kinId, '--out', outputFile])).trim();
        if (turn.expiresAt <= adapter.now()) throw new Error('expired_turn');
        const bytes = await adapter.readFile(outputFile);
        if (!bytes.length || bytes.length > AUDIO_LIMIT) throw new Error('invalid_audio_size');
        await event({ type: 'audio', mimeType: 'audio/mpeg', base64: bytes.toString('base64') });
      } finally {
        await adapter.rm(directory);
        if (remotePath && /^[A-Za-z0-9_.\/-]+\.mp3$/.test(remotePath) && !remotePath.split('/').includes('..') && !remotePath.startsWith('/')) await adapter.kin(['files', 'rm', remotePath]);
      }
    }
    await event({ type: 'complete' });
    terminal = true;
  } catch {
    // Best effort only: a lost callback acknowledgement makes sequence state
    // uncertain. The receiver refuses conflicts rather than replaying speech.
    if (!terminal) await event({ type: 'error', code: errorCode }).catch(() => {});
    throw new Error('turn_failed');
  }
}

function deliveryEnvelope(raw) {
  const delivery = JSON.parse(raw);
  if (delivery.content_type && !/^application\/json(?:;|$)/i.test(delivery.content_type)) throw new Error('invalid_delivery');
  if (typeof delivery.body === 'string') return JSON.parse(delivery.body);
  if (delivery.body && typeof delivery.body === 'object') return delivery.body;
  if (typeof delivery.body_base64 === 'string') return JSON.parse(Buffer.from(delivery.body_base64, 'base64').toString('utf8'));
  throw new Error('invalid_delivery');
}

export async function runApp(trigger, { config, adapter }) {
  let failed = false;
  let successSummary = 'Chert request completed.';
  let failureSummary = 'Chert request could not complete.';
  try {
    validateConfig(config);
    if (trigger?.trigger === 'action' && trigger.action === 'pair') {
      if (trigger.group || (trigger.kin && trigger.kin !== config.kinId)) throw new Error('wrong_context');
      await attachedKin(adapter, config);
      const appInstanceId = await instanceId(adapter, true);
      const webhookUrl = validateWebhookUrl((await adapter.kin(['address', 'turns'])).trim());
      const result = await post(adapter, config, '/v1/apps/register', { appInstanceId, kinId: config.kinId, webhookUrl });
      if (result.ok !== true || result.bindingId !== config.bindingId) throw new Error('invalid_registration');
      if (Number.isSafeInteger(result.generation) && result.generation > 0) {
        await adapter.kin(['files', 'put', PAIRING_FILE], JSON.stringify({ bindingId: config.bindingId, generation: result.generation }));
      }
    } else if (trigger?.trigger === 'action' && trigger.action === 'preview_native_voice') {
      failureSummary = 'The native voice sample could not be generated. Audio credits may have been used. No chat message was sent.';
      if (trigger.group || (trigger.kin && trigger.kin !== config.kinId) || !trigger.input || Object.keys(trigger.input).length !== 0) throw new Error('wrong_context');
      await attachedKin(adapter, config);
      let previous;
      try { previous = JSON.parse(await adapter.kin(['files', 'get', PREVIEW_FILE])); } catch { /* first preview has no prior file */ }
      // Fixed text only: a preview must neither mutate main chat nor synthesize
      // text supplied by a remote caller. The button explicitly discloses cost.
      const path = (await adapter.kin(['say', PREVIEW_TEXT, '--kin', config.kinId])).trim();
      if (!safeMediaPath(path)) throw new Error('invalid_preview_path');
      const saved = parseFileList(await adapter.kin(['files', 'ls', 'media'])).find(file => file.path === path);
      if (!saved || saved.size < 3 || saved.size > AUDIO_LIMIT) {
        await adapter.kin(['files', 'rm', path]).catch(() => {});
        throw new Error('invalid_preview_size');
      }
      await adapter.kin(['files', 'put', PREVIEW_FILE], JSON.stringify({ path, kinId: config.kinId, createdAt: adapter.now() }));
      if (safeMediaPath(previous?.path) && previous.path !== path) await adapter.kin(['files', 'rm', previous.path]).catch(() => {});
      successSummary = 'Your native Kin voice sample is ready in this app panel. Audio credits were used. No chat message was sent.';
    } else if (trigger?.trigger === 'action' && trigger.action === 'call_my_person') {
      failureSummary = 'The call request could not be confirmed. Do not retry automatically.';
      if (trigger.group || (trigger.kin && trigger.kin !== config.kinId) || !trigger.input || Object.keys(trigger.input).length !== 0) throw new Error('wrong_context');
      await attachedKin(adapter, config);
      const appInstanceId = await instanceId(adapter);
      const pairing = JSON.parse(await adapter.kin(['files', 'get', PAIRING_FILE]));
      if (pairing.bindingId !== config.bindingId || !Number.isSafeInteger(pairing.generation) || pairing.generation < 1) throw new Error('not_paired_for_calls');
      // KIN_RUN is runtime identity, never a credential. Hash it into a UUID so a
      // repeated platform run cannot silently create a new dial idempotency key.
      if (typeof adapter.runId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(adapter.runId)) throw new Error('missing_run_identity');
      const bytes = createHash('sha256').update(`${config.bindingId}:${pairing.generation}:${adapter.runId}`).digest().subarray(0, 16);
      bytes[6] = (bytes[6] & 0x0f) | 0x50; bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = bytes.toString('hex');
      const requestId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      const requestFile = `call-request-${requestId}.json`;
      const resultFile = `call-result-${requestId}.json`;
      const known = parseFileList(await adapter.kin(['files', 'ls'])).some(({ path }) => path === requestFile);
      let result;
      if (known) {
        result = JSON.parse(await adapter.kin(['files', 'get', resultFile]));
        if (result.requestId !== requestId || !result.status) throw new Error('call_request_uncertain');
      } else {
        // Persist before the network side effect. A crash or lost acknowledgement
        // leaves this request uncertain and is never retried by the app.
        await adapter.kin(['files', 'put', requestFile], JSON.stringify({ requestId }));
        result = await post(adapter, config, '/v1/callbacks', { bindingId: config.bindingId, appInstanceId, generation: pairing.generation, requestId });
        if (!['preparing', 'claimed', 'accepted', 'active', 'cleanup', 'ended'].includes(result.status)) throw new Error('invalid_call_status');
        // A distinct file also avoids Kindroid's per-file write throttle.
        await adapter.kin(['files', 'put', resultFile], JSON.stringify({ requestId, status: result.status }));
      }
      const summaries = {
        preparing: 'Your call was requested and is being prepared. It is not confirmed ringing yet.',
        claimed: 'Your call request was received. It is not confirmed ringing yet.',
        accepted: 'The call request was accepted. This does not confirm the person answered.',
        active: 'The call is reported active.',
        cleanup: 'The call is ending. Do not redial automatically.',
        ended: 'The call attempt ended. This does not confirm the person answered. Do not redial automatically.',
      };
      if (!summaries[result.status]) throw new Error('invalid_call_status');
      successSummary = known ? `This request was already submitted. Its last recorded result was: ${summaries[result.status]}` : summaries[result.status];
    } else if (trigger?.trigger === 'inbound' && trigger.id === 'turns' && INBOX.test(trigger.file)) {
      const pending = parseFileList(await adapter.kin(['files', 'ls', 'inbox']));
      const paths = [...new Set([trigger.file, ...pending.filter(({ path }) => INBOX.test(path)).map(({ path }) => path)])].slice(0, 1000);
      let appInstanceId;
      try { appInstanceId = await instanceId(adapter); } catch { failed = true; }
      for (const path of paths) {
        try {
          const raw = await adapter.kin(['files', 'get', path]);
          if (Buffer.byteLength(raw) > 1_048_576) throw new Error('oversized_delivery');
          const turn = verifyEnvelope(deliveryEnvelope(raw), { config, appInstanceId, now: adapter.now() });
          await executeTurn(turn, adapter, config);
        } catch { failed = true; }
        finally { await adapter.kin(['files', 'rm', path]).catch(() => { failed = true; }); }
      }
    } else throw new Error('unsupported_trigger');
  } catch { failed = true; }
  finally {
    await adapter.kin(failed ? ['end', '--failed', failureSummary] : ['end', successSummary]);
  }
  return { ok: !failed };
}

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { phrasesFromStream } from './stream.mjs';
import { UUID, validateConfig, validateWebhookUrl, verifyEnvelope } from './protocol.mjs';

const INSTANCE_FILE = 'chert-instance.json';
const INBOX = /^inbox\/[A-Za-z0-9_.-]+\.json$/;
const AUDIO_LIMIT = 4 * 1024 * 1024;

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
  try {
    validateConfig(config);
    if (trigger?.trigger === 'action' && trigger.action === 'pair') {
      if (trigger.group || (trigger.kin && trigger.kin !== config.kinId)) throw new Error('wrong_context');
      await attachedKin(adapter, config);
      const appInstanceId = await instanceId(adapter, true);
      const webhookUrl = validateWebhookUrl((await adapter.kin(['address', 'turns'])).trim());
      const result = await post(adapter, config, '/v1/apps/register', { appInstanceId, kinId: config.kinId, webhookUrl });
      if (result.ok !== true || result.bindingId !== config.bindingId) throw new Error('invalid_registration');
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
    await adapter.kin(failed ? ['end', '--failed', 'Chert proof could not complete.'] : ['end', 'Chert proof completed.']);
  }
  return { ok: !failed };
}

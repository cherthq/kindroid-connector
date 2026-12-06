import { createPublicKey, verify } from 'node:crypto';
import { isIP } from 'node:net';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FIELDS = ['v', 'type', 'bindingId', 'callId', 'turnId', 'kinId', 'appInstanceId', 'generation', 'nonce', 'issuedAt', 'expiresAt', 'text', 'voice'];
const B64URL = /^[A-Za-z0-9_-]+$/;

export function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('invalid_config');
  if (Object.keys(config).sort().join() !== ['bindingId', 'connectorOrigin', 'kinId', 'verificationKey'].sort().join()) throw new Error('invalid_config');
  const url = new URL(config.connectorOrigin);
  if (url.protocol !== 'https:' || url.origin !== config.connectorOrigin || url.username || url.password || url.port || isIP(url.hostname) || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.local') || !url.hostname.includes('.')) throw new Error('invalid_origin');
  if (!UUID.test(config.bindingId) || typeof config.kinId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(config.kinId)) throw new Error('invalid_config');
  const key = createPublicKey(config.verificationKey);
  if (key.asymmetricKeyType !== 'ed25519' || !config.verificationKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('invalid_key');
  return config;
}

export function validateWebhookUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'in.kinusercontent.com' || url.username || url.password || url.port || url.search || url.hash || url.pathname === '/') throw new Error('invalid_webhook');
  return url.href;
}

export function verifyEnvelope(envelope, { config, appInstanceId, now = Date.now() }) {
  validateConfig(config);
  if (!envelope || Object.keys(envelope).sort().join() !== 'payload,signature') throw new Error('invalid_envelope');
  const { payload, signature } = envelope;
  if (typeof payload !== 'string' || payload.length > 100_000 || !B64URL.test(payload) || typeof signature !== 'string' || !B64URL.test(signature)) throw new Error('invalid_envelope');
  const bytes = Buffer.from(payload, 'base64url');
  const signatureBytes = Buffer.from(signature, 'base64url');
  if (bytes.toString('base64url') !== payload || signatureBytes.toString('base64url') !== signature || signatureBytes.length !== 64 || !verify(null, Buffer.from(payload, 'ascii'), config.verificationKey, signatureBytes)) throw new Error('invalid_signature');
  const turn = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!turn || Object.keys(turn).sort().join() !== [...FIELDS].sort().join()) throw new Error('invalid_turn');
  for (const field of ['bindingId', 'turnId', 'appInstanceId', 'nonce']) if (typeof turn[field] !== 'string' || !UUID.test(turn[field])) throw new Error('invalid_turn');
  if (typeof turn.callId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(turn.callId)) throw new Error('invalid_turn');
  if (turn.v !== 1 || turn.type !== 'turn' || turn.bindingId !== config.bindingId || turn.kinId !== config.kinId || turn.appInstanceId !== appInstanceId) throw new Error('wrong_binding');
  if (!Number.isSafeInteger(turn.generation) || turn.generation < 1 || !Number.isSafeInteger(turn.issuedAt) || !Number.isSafeInteger(turn.expiresAt) || turn.expiresAt <= turn.issuedAt || turn.expiresAt - turn.issuedAt > 120_000 || turn.issuedAt > now + 5_000 || turn.expiresAt <= now) throw new Error('invalid_expiry');
  if (typeof turn.text !== 'string' || !turn.text.trim() || turn.text.length > 8_000 || !['connector', 'native'].includes(turn.voice)) throw new Error('invalid_turn');
  return turn;
}

import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export class ProofError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const ERROR_CODES = new Set(['rate_limited', 'subscription', 'authentication', 'upstream_error',
  'stream_error', 'transport_error', 'native_voice_error', 'runtime_error']);
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
export function check(condition, code = 'invalid_request', status = 400) {
  if (!condition) throw new ProofError(code, status);
}
export function object(value, fields) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).every(key => fields.includes(key)));
  return value;
}
export function uuid(value) { check(typeof value === 'string' && UUID.test(value)); return value; }
export function kinId(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)); return value;
}
export function digest(value) { return createHash('sha256').update(value).digest('hex'); }
export function authorized(header, token) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return timingSafeEqual(createHash('sha256').update(header.slice(7)).digest(),
    createHash('sha256').update(token).digest());
}
export function validateWebhookUrl(value) {
  check(typeof value === 'string' && value.length <= 2048, 'invalid_webhook');
  let url;
  try { url = new URL(value); } catch { throw new ProofError('invalid_webhook'); }
  check(url.protocol === 'https:' && url.hostname === 'in.kinusercontent.com' && !url.port &&
    !url.username && !url.password && !url.search && !url.hash && url.pathname.length > 1,
  'invalid_webhook');
  return url.href;
}
export function validateOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new ProofError('invalid_origin'); }
  check(url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    url.pathname === '/' && !url.search && !url.hash && url.hostname.includes('.') &&
    !url.hostname.endsWith('.localhost') && !url.hostname.endsWith('.local') &&
    !isIP(url.hostname), 'invalid_origin');
  return url.origin;
}
export function signingKey(pem) {
  const key = createPrivateKey(pem);
  check(key.asymmetricKeyType === 'ed25519', 'invalid_signing_key');
  return key;
}
export function publicKey(pem) {
  return createPublicKey(signingKey(pem)).export({ type: 'spki', format: 'pem' });
}
export function signEnvelope(payload, key) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { payload: encoded, signature: sign(null, Buffer.from(encoded), key).toString('base64url') };
}
export function validateEvent(body) {
  object(body, ['bindingId', 'callId', 'generation', 'kinId', 'appInstanceId', 'sequence',
    'type', 'text', 'code', 'mimeType', 'base64']);
  uuid(body.bindingId); uuid(body.callId); uuid(body.appInstanceId); kinId(body.kinId);
  check(Number.isSafeInteger(body.generation) && body.generation > 0);
  check(Number.isSafeInteger(body.sequence) && body.sequence >= 0 && body.sequence < 1000);
  const common = ['bindingId', 'callId', 'generation', 'kinId', 'appInstanceId', 'sequence', 'type'];
  if (body.type === 'phrase') {
    object(body, [...common, 'text']);
    check(typeof body.text === 'string' && body.text.trim().length > 0 && body.text.length <= 8000);
    return { type: body.type, text: body.text };
  }
  if (body.type === 'audio') {
    object(body, [...common, 'mimeType', 'base64']);
    check(body.mimeType === 'audio/mpeg' && typeof body.base64 === 'string');
    check(body.base64.length <= Math.ceil(MAX_AUDIO_BYTES / 3) * 4);
    const audio = Buffer.from(body.base64, 'base64');
    check(audio.length > 2 && audio.length <= MAX_AUDIO_BYTES && audio.toString('base64') === body.base64);
    check(audio.subarray(0, 3).toString() === 'ID3' || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0),
      'invalid_audio');
    return { type: body.type, mimeType: body.mimeType, base64: body.base64 };
  }
  if (body.type === 'error') {
    object(body, [...common, 'code']); check(ERROR_CODES.has(body.code));
    return { type: body.type, code: body.code };
  }
  check(body.type === 'complete'); object(body, common);
  return { type: body.type };
}

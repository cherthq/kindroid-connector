import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { validateConfig, validateWebhookUrl, verifyEnvelope } from '../app/protocol.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const config = { connectorOrigin: 'https://proof.example.com', bindingId: randomUUID(), kinId: 'kin-1', verificationKey: publicKey.export({ type: 'spki', format: 'pem' }) };
const now = 1_800_000_000_000;
const turn = { v: 1, type: 'turn', bindingId: config.bindingId, callId: randomUUID(), turnId: randomUUID(), kinId: config.kinId,
  appInstanceId: randomUUID(), generation: 1, nonce: randomUUID(), issuedAt: now, expiresAt: now + 120_000, text: 'A test turn.', voice: 'connector' };
function envelope(value) {
  const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
  return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') };
}
const options = { config, appInstanceId: turn.appInstanceId, now };

test('accepts signed, scoped, expiring envelope and exact public config', () => {
  assert.equal(validateConfig(config), config);
  assert.deepEqual(verifyEnvelope(envelope(turn), options), turn);
});

test('accepts the relay opaque call ID contract while rejecting path injection', () => {
  const opaque = { ...turn, callId: 'call_live-123' };
  assert.deepEqual(verifyEnvelope(envelope(opaque), options), opaque);
  assert.throws(() => verifyEnvelope(envelope({ ...turn, callId: '../another-call' }), options));
});

test('rejects altered signature, payload, extra fields and noncanonical encoding', () => {
  const signed = envelope(turn);
  assert.throws(() => verifyEnvelope({ ...signed, signature: 'A'.repeat(86) }, options));
  assert.throws(() => verifyEnvelope({ ...signed, payload: envelope({ ...turn, text: 'Altered' }).payload }, options));
  assert.throws(() => verifyEnvelope({ ...signed, url: 'https://evil.example' }, options));
  assert.throws(() => verifyEnvelope({ ...signed, payload: `${signed.payload}=` }, options));
  assert.throws(() => verifyEnvelope(envelope({ ...turn, destination: '+15551234567' }), options));
});

test('rejects expired, overly long, future, malformed and wrongly scoped turns', () => {
  const patches = [
    { expiresAt: now }, { issuedAt: now + 5_001 }, { expiresAt: now + 120_001 },
    { issuedAt: null }, { generation: 1.5 }, { generation: 0 }, { turnId: '../../escape' },
    { bindingId: randomUUID() }, { kinId: 'different' }, { appInstanceId: randomUUID() },
    { text: ' ' }, { text: 'x'.repeat(8001) }, { voice: 'unknown' }, { type: 'dial' }, { v: 2 },
  ];
  for (const patch of patches) assert.throws(() => verifyEnvelope(envelope({ ...turn, ...patch }), options), JSON.stringify(patch));
});

test('rejects address substitution and unsafe callback origins', () => {
  for (const connectorOrigin of ['http://proof.example.com', 'https://proof.example.com/path', 'https://u:p@proof.example.com', 'https://proof.example.com:8443', 'https://localhost', 'https://a.localhost', 'https://a.local', 'https://127.0.0.1']) {
    assert.throws(() => validateConfig({ ...config, connectorOrigin }));
  }
  assert.throws(() => validateConfig({ ...config, token: 'secret' }));
  assert.equal(validateWebhookUrl('https://in.kinusercontent.com/abc'), 'https://in.kinusercontent.com/abc');
  for (const url of ['https://in.kinusercontent.com/', 'https://evil.example/abc', 'https://in.kinusercontent.com@evil.example/a', 'https://in.kinusercontent.com/a?q=x', 'https://in.kinusercontent.com/a#f', 'https://in.kinusercontent.com:8443/a', 'http://in.kinusercontent.com/a']) assert.throws(() => validateWebhookUrl(url));
});

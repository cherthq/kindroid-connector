import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, randomBytes, randomUUID, verify } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProofService } from '../src/proof/service.mjs';
import { openProofStore } from '../src/proof/store.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, { transport, directory, sealKey, clock } = {}) {
  const ownDirectory = !directory;
  directory ??= await mkdtemp(join(tmpdir(), 'kindroid-proof-test-'));
  sealKey ??= randomBytes(32);
  const bindingId = randomUUID();
  const appInstanceId = randomUUID();
  const kinId = 'kin-proof-test';
  const operatorToken = randomBytes(32).toString('hex');
  const appToken = randomBytes(32).toString('hex');
  const sent = [];
  let time = Date.now();
  const now = clock ?? (() => time);
  const store = await openProofStore({ directory, sealKey });
  const options = { store, privateKey, operatorToken, appToken, bindingId, kinId, now,
    fetch: async (url, options) => {
      sent.push({ url: String(url), ...options });
      if (transport) return transport(url, options);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };
  const service = await createProofService(options);
  const server = createServer(service.handler);
  const origin = await listen(server);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  };
  t.after(async () => { await close(); if (ownDirectory) await rm(directory, { recursive: true, force: true }); });
  const request = async (path, { token = operatorToken, body, key, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (key) headers['idempotency-key'] = key;
    const response = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await response.text();
    let json; try { json = JSON.parse(raw); } catch { /* audio or fixed text */ }
    return { status: response.status, headers: response.headers, raw, json };
  };
  const register = (body = {}) => request('/v1/apps/register', { token: appToken, body: { appInstanceId, kinId, webhookUrl: 'https://in.kinusercontent.com/proof-test/turns', ...body } });
  const turn = async (body = {}, key = randomUUID()) => {
    const result = await request('/operator/turns', { body: { text: 'A private test utterance.', voice: 'connector', ...body }, key });
    if (result.status === 202) {
      for (let i = 0; i < 100 && !sent.some((item) => JSON.parse(Buffer.from(JSON.parse(item.body).payload, 'base64url')).turnId === result.json.turnId); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    return result;
  };
  const payload = () => JSON.parse(Buffer.from(JSON.parse(sent.at(-1).body).payload, 'base64url').toString('utf8'));
  const identity = () => {
    const p = payload();
    return { bindingId: p.bindingId, callId: p.callId, generation: p.generation, kinId: p.kinId, appInstanceId: p.appInstanceId };
  };
  const claim = (id = payload().turnId, body = identity()) => request(`/v1/turns/${id}/claim`, { token: appToken, body });
  const event = (body, id = payload().turnId) => request(`/v1/turns/${id}/events`, { token: appToken, body: { ...identity(), ...body } });
  return { directory, sealKey, store, options, sent, request, register, turn, payload, claim, event, identity, close,
    bindingId, appInstanceId, kinId, operatorToken, appToken, advance: (ms) => { time += ms; } };
}

function refused(result) { assert.ok(result.status >= 400 && result.status < 500, `expected refusal, got ${result.status}: ${result.raw}`); }

test('proof health is static, operator endpoints are concealed and roles cannot cross', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/healthz', { token: '' })).status, 200);
  for (const token of ['', 'incorrect', f.appToken]) assert.equal((await f.request('/operator/status', { token })).status, 404);
  refused(await f.request('/v1/apps/register', { token: f.operatorToken, body: { appInstanceId: f.appInstanceId, kinId: f.kinId, webhookUrl: 'https://in.kinusercontent.com/proof-test/turns' } }));
  const result = await f.request('/operator/status');
  assert.equal(result.status, 200);
  assert.ok(!result.raw.includes(f.appToken));
  assert.ok(!result.raw.includes(f.operatorToken));
});

test('registration is repeatable but cannot replace app, Kin or webhook', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.register()).status, 200);
  assert.equal((await f.register()).status, 200);
  refused(await f.register({ appInstanceId: randomUUID() }));
  refused(await f.register({ kinId: 'another-kin' }));
  refused(await f.register({ webhookUrl: 'https://in.kinusercontent.com/different/turns' }));
});

test('registration rejects unsafe or altered webhook origins', async (t) => {
  const f = await fixture(t);
  for (const webhookUrl of [
    'http://in.kinusercontent.com/test', 'https://localhost/test',
    'https://in.kinusercontent.com.attacker.example/test', 'https://user:pass@in.kinusercontent.com/test',
    'https://in.kinusercontent.com:8443/test', 'https://in.kinusercontent.com/test?token=secret',
    'https://in.kinusercontent.com/test#fragment', 'https://in.kinusercontent.com/',
  ]) refused(await f.register({ webhookUrl }));
  assert.equal(f.sent.length, 0);
});

test('turn dispatch requires registration and valid operator input', async (t) => {
  const f = await fixture(t);
  refused(await f.turn());
  await f.register();
  refused(await f.request('/operator/turns', { body: { text: 'test', voice: 'connector' } }));
  refused(await f.turn({ text: '' }));
  refused(await f.turn({ voice: 'unknown' }));
  refused(await f.turn({ text: 'x'.repeat(100_001) }));
  assert.equal(f.sent.length, 0);
});

test('dispatch signs the exact envelope, forbids redirects and reuses an operation on replay', async (t) => {
  const f = await fixture(t);
  await f.register();
  const key = randomUUID();
  const first = await f.turn({}, key);
  assert.equal(first.status, 202);
  assert.equal(f.sent.length, 1);
  const { payload, signature } = JSON.parse(f.sent[0].body);
  assert.equal(verify(null, Buffer.from(payload, 'ascii'), publicKey, Buffer.from(signature, 'base64url')), true);
  assert.equal(f.sent[0].redirect, 'error');
  const p = f.payload();
  assert.equal(p.bindingId, f.bindingId);
  assert.equal(p.kinId, f.kinId);
  assert.equal(p.appInstanceId, f.appInstanceId);
  assert.equal(p.turnId, first.json.turnId);
  assert.ok(p.expiresAt > p.issuedAt && p.expiresAt - p.issuedAt <= 120_000);
  const replay = await f.turn({}, key);
  assert.equal(replay.json.turnId, first.json.turnId);
  assert.equal(f.sent.length, 1);
  refused(await f.turn({ text: 'different input' }, key));
  refused(await f.turn());
  assert.equal(f.sent.length, 1);
});

test('concurrent claims execute only once and reject foreign identity fields', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn();
  const p = f.payload();
  for (const replacement of [{ bindingId: randomUUID() }, { callId: randomUUID() }, { kinId: 'other' }, { appInstanceId: randomUUID() }, { generation: p.generation + 1 }]) {
    refused(await f.claim(p.turnId, { ...f.identity(), ...replacement }));
  }
  const claims = await Promise.all(Array.from({ length: 8 }, () => f.claim()));
  assert.equal(claims.filter((r) => r.json?.execute === true).length, 1);
  assert.equal(claims.filter((r) => r.json?.execute === false).length, 7);
});

test('events require a claim, ordered sequence and identical duplicate bodies', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn();
  refused(await f.event({ sequence: 0, type: 'phrase', text: 'Too soon.' }));
  await f.claim();
  refused(await f.event({ sequence: 1, type: 'phrase', text: 'Gap.' }));
  const body = { sequence: 0, type: 'phrase', text: 'A private reply.' };
  assert.deepEqual((await f.event(body)).json, { ok: true, duplicate: false });
  assert.deepEqual((await f.event(body)).json, { ok: true, duplicate: true });
  refused(await f.event({ ...body, text: 'Conflict.' }));
  assert.equal((await f.event({ sequence: 1, type: 'complete' })).status, 200);
  refused(await f.event({ sequence: 2, type: 'phrase', text: 'Late.' }));
  const result = await f.request(`/operator/turns/${f.payload().turnId}`);
  assert.equal(result.status, 200);
  for (const secret of ['A private reply.', 'A private test utterance.', 'in.kinusercontent.com', f.appToken]) assert.ok(!result.raw.includes(secret));
});

test('oversized phrases, invalid sequences and arbitrary errors are refused', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  for (const body of [
    { sequence: -1, type: 'complete' }, { sequence: 0.5, type: 'complete' },
    { sequence: 0, type: 'phrase', text: 'x'.repeat(8001) },
    { sequence: 0, type: 'error', code: 'secret upstream response' },
  ]) refused(await f.event(body));
  assert.equal((await f.event({ sequence: 0, type: 'error', code: 'stream_error' })).status, 200);
});

test('completion requires content and cumulative replies remain bounded', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  refused(await f.event({ sequence: 0, type: 'complete' }));
  for (let sequence = 0; sequence < 6; sequence += 1) {
    assert.equal((await f.event({ sequence, type: 'phrase', text: 'x'.repeat(8000) })).status, 200);
  }
  refused(await f.event({ sequence: 6, type: 'phrase', text: 'x'.repeat(2001) }));
  assert.equal((await f.event({ sequence: 6, type: 'phrase', text: 'x'.repeat(2000) })).status, 200);
  assert.equal((await f.event({ sequence: 7, type: 'complete' })).status, 200);
});

test('cancel invalidates old callbacks and allows a distinct new turn', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  const oldId = f.payload().turnId;
  const oldIdentity = f.identity();
  assert.equal((await f.request('/operator/cancel', { body: {} })).status, 200);
  refused(await f.claim(oldId, oldIdentity));
  refused(await f.event({ sequence: 0, type: 'phrase', text: 'Late.' }, oldId));
  assert.equal((await f.turn()).status, 202);
  assert.notEqual(f.payload().turnId, oldId);
});

test('revocation is terminal and denies registration, dispatch and callbacks', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  assert.equal((await f.request('/operator/revoke', { body: {} })).status, 200);
  refused(await f.register()); refused(await f.turn()); refused(await f.claim());
  refused(await f.event({ sequence: 0, type: 'complete' }));
});

test('expired turns cannot be claimed or receive callbacks', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  f.advance(120_001);
  refused(await f.claim()); refused(await f.event({ sequence: 0, type: 'complete' }));
});

test('an expired claimed turn blocks new work until explicit operator cancellation', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  const priorId = f.payload().turnId;
  f.advance(120_001);
  refused(await f.turn({ text: 'new experiment' }));
  assert.equal(f.sent.length, 1);
  const status = await f.request(`/operator/turns/${priorId}`);
  assert.equal(status.json.state, 'uncertain');
  await f.request('/operator/cancel', { body: {} });
  assert.equal((await f.turn({ text: 'new experiment' })).status, 202);
  assert.equal(f.sent.length, 2);
});

test('ambiguous delivery remains one dispatch even on operator replay', async (t) => {
  const f = await fixture(t, { transport: async () => { throw new Error('private upstream error'); } });
  await f.register();
  const key = randomUUID();
  const first = await f.turn({}, key);
  assert.equal(f.sent.length, 1);
  const second = await f.turn({}, key);
  assert.equal(f.sent.length, 1);
  assert.ok(!first.raw.includes('private upstream error'));
  assert.ok(!second.raw.includes('private upstream error'));
});

test('non-success dispatch acknowledgments do not cause retries or allow new work', async (t) => {
  const f = await fixture(t, { transport: async () => new Response('private upstream body', { status: 429 }) });
  await f.register();
  const key = randomUUID();
  const created = await f.turn({}, key);
  for (let i = 0; i < 100; i += 1) {
    const status = await f.request(`/operator/turns/${created.json.turnId}`);
    assert.ok(!status.raw.includes('private upstream body'));
    if (status.json.state === 'uncertain') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const status = await f.request(`/operator/turns/${created.json.turnId}`);
  assert.equal(status.json.state, 'uncertain');
  refused(await f.turn({ text: 'another turn' }));
  await f.turn({}, key);
  assert.equal(f.sent.length, 1);
});

test('journal seals private data and grants exclusive process ownership', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  await f.event({ sequence: 0, type: 'phrase', text: 'Unique sensitive test reply.' });
  await assert.rejects(openProofStore({ directory: f.directory, sealKey: f.sealKey }));
  const entries = await readdir(f.directory);
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    const path = join(f.directory, entry);
    const info = await stat(path);
    if (!info.isFile()) continue;
    const disk = await readFile(path, 'utf8');
    for (const secret of ['Unique sensitive test reply.', 'A private test utterance.', 'in.kinusercontent.com', f.appToken, f.operatorToken]) assert.ok(!disk.includes(secret));
    assert.equal(info.mode & 0o077, 0);
  }
});

test('restart rejects stale callbacks and never redispatches uncertain work', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn(); await f.claim();
  const p = f.payload();
  const identity = f.identity();
  await f.close();
  const store = await openProofStore({ directory: f.directory, sealKey: f.sealKey });
  const service = await createProofService({ ...f.options, store });
  const server = createServer(service.handler);
  const origin = await listen(server);
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await service.close(); });
  const response = await fetch(`${origin}/v1/turns/${p.turnId}/events`, { method: 'POST', headers: { authorization: `Bearer ${f.appToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...identity, sequence: 0, type: 'complete' }) });
  assert.ok(response.status >= 400 && response.status < 500);
  assert.equal(f.sent.length, 1);
  const newTurn = () => fetch(`${origin}/operator/turns`, { method: 'POST', headers: {
    authorization: `Bearer ${f.operatorToken}`, 'content-type': 'application/json',
    'idempotency-key': randomUUID(),
  }, body: JSON.stringify({ text: 'new experiment after restart', voice: 'connector' }) });
  assert.equal((await newTurn()).status, 409);
  f.advance(120_001);
  assert.equal((await newTurn()).status, 409);
  assert.equal(f.sent.length, 1);
  const cancel = await fetch(`${origin}/operator/cancel`, { method: 'POST', headers: {
    authorization: `Bearer ${f.operatorToken}`, 'content-type': 'application/json',
  }, body: '{}' });
  assert.equal(cancel.status, 200);
  assert.equal((await newTurn()).status, 202);
});

test('native audio is private, mode-scoped and invalidated on cancellation', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn({ voice: 'native' }); await f.claim();
  refused(await f.event({ sequence: 0, type: 'phrase', text: 'Wrong voice mode.' }));
  refused(await f.event({ sequence: 0, type: 'audio', mimeType: 'audio/mpeg', base64: Buffer.from('not an mp3').toString('base64') }));
  const base64 = Buffer.from('ID3synthetic-test-header').toString('base64');
  assert.equal((await f.event({ sequence: 0, type: 'audio', mimeType: 'audio/mpeg', base64 })).status, 200);
  assert.equal((await f.event({ sequence: 1, type: 'complete' })).status, 200);
  const path = `/operator/turns/${f.payload().turnId}/audio`;
  assert.equal((await f.request(path, { token: f.appToken })).status, 404);
  const audio = await f.request(path);
  assert.equal(audio.status, 200);
  assert.match(audio.headers.get('content-type'), /^audio\/mpeg/);
  assert.equal(audio.headers.get('cache-control'), 'no-store');
  assert.equal(audio.raw, Buffer.from(base64, 'base64').toString());
  await f.request('/operator/cancel', { body: {} });
  refused(await f.request(path));
});

test('a four-million-byte audio upload is accepted without regex stack overflow', async (t) => {
  const f = await fixture(t);
  await f.register(); await f.turn({ voice: 'native' }); await f.claim();
  // This fixture passes the MP3 signature check; it is not an audible MP3 test.
  const bytes = Buffer.alloc(4_000_000); bytes.write('ID3');
  const result = await f.event({ sequence: 0, type: 'audio', mimeType: 'audio/mpeg', base64: bytes.toString('base64') });
  assert.equal(result.status, 200);
  assert.equal((await f.event({ sequence: 1, type: 'complete' })).status, 200);
  const audio = await f.request(`/operator/turns/${f.payload().turnId}/audio`);
  assert.equal(audio.status, 200);
  assert.equal(Buffer.byteLength(audio.raw), bytes.length);
  assert.equal(f.store.read().turns[f.payload().turnId].audioBytes, 4_000_000);
});

test('starting the next experiment removes all earlier retained audio', async (t) => {
  const f = await fixture(t);
  await f.register();
  const completed = [];
  for (let i = 0; i < 3; i += 1) {
    await f.turn({ voice: 'native' }); await f.claim();
    const turnId = f.payload().turnId;
    await f.event({ sequence: 0, type: 'audio', mimeType: 'audio/mpeg', base64: Buffer.from(`ID3test-${i}`).toString('base64') });
    await f.event({ sequence: 1, type: 'complete' });
    const audioTurns = Object.values(f.store.read().turns).filter((turn) => turn.audio);
    assert.equal(audioTurns.length, 1);
    assert.equal(audioTurns[0].turnId, turnId);
    for (const oldId of completed) refused(await f.request(`/operator/turns/${oldId}/audio`));
    completed.push(turnId);
  }
  assert.equal((await f.turn()).status, 202);
  assert.equal(Object.values(f.store.read().turns).filter((turn) => turn.audio).length, 0);
});

test('local HTTP fake app receives signed dispatch and returns authenticated events', async (t) => {
  let f;
  let finish;
  const complete = new Promise((resolve) => { finish = resolve; });
  const fakeApp = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const envelope = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(verify(null, Buffer.from(envelope.payload, 'ascii'), publicKey, Buffer.from(envelope.signature, 'base64url')), true);
      const p = JSON.parse(Buffer.from(envelope.payload, 'base64url'));
      const identity = { bindingId: p.bindingId, callId: p.callId, generation: p.generation, kinId: p.kinId, appInstanceId: p.appInstanceId };
      const claim = await f.request(`/v1/turns/${p.turnId}/claim`, { token: f.appToken, body: identity });
      assert.deepEqual(claim.json, { execute: true });
      for (const event of [{ sequence: 0, type: 'phrase', text: 'A fake runtime reply.' }, { sequence: 1, type: 'complete' }]) {
        const result = await f.request(`/v1/turns/${p.turnId}/events`, { token: f.appToken, body: { ...identity, ...event } });
        assert.equal(result.status, 200);
      }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
      finish({ turnId: p.turnId });
    } catch (error) { res.writeHead(500); res.end(); finish({ error }); }
  });
  const fakeOrigin = await listen(fakeApp);
  t.after(async () => { fakeApp.closeAllConnections(); await new Promise((resolve) => fakeApp.close(resolve)); });
  f = await fixture(t, { transport: (_url, options) => fetch(`${fakeOrigin}/turns`, options) });
  await f.register();
  const start = await f.turn();
  assert.equal(start.status, 202);
  let timeout;
  const result = await Promise.race([complete, new Promise((resolve) => { timeout = setTimeout(() => resolve({ error: new Error('fake app timed out') }), 5000); })]);
  clearTimeout(timeout);
  if (result.error) throw result.error;
  assert.equal(result.turnId, start.json.turnId);
  assert.equal(f.sent.length, 1);
  const status = await f.request(`/operator/turns/${result.turnId}`);
  assert.equal(status.status, 200);
  assert.ok(!status.raw.includes('A fake runtime reply.'));
});

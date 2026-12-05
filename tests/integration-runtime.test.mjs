import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { runApp } from '../app/runtime.mjs';
import { createProofService } from '../src/proof/service.mjs';
import { openProofStore } from '../src/proof/store.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// This is a local integration test, not an installed Kindroid runtime. The real
// receiver HTTP handler, durable store, signatures and app entry logic execute.
// Only the Kindroid CLI/upstream and service-bound secret substitution are fake.
async function harness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'kindroid-app-integration-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bindingId = randomUUID();
  const kinId = 'test-kin';
  const operatorToken = randomBytes(32).toString('hex');
  const appToken = randomBytes(32).toString('hex');
  const origin = 'https://runtime-proof.example.com';
  const webhook = 'https://in.kinusercontent.com/private-test-webhook';
  const config = { connectorOrigin: origin, bindingId, kinId,
    verificationKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const files = new Map();
  const commands = [];
  const appRuns = [];
  const callbacks = [];
  const dispatches = [];
  const upstreamFinished = deferred();
  const firstPhraseAccepted = deferred();
  let streamController;
  let streamClosed = false;
  let upstreamSendCount = 0;
  let fileCounter = 0;
  let localOrigin;
  let service;
  let server;
  let store;

  function finishStream() {
    if (streamController && !streamClosed) {
      streamClosed = true;
      streamController.enqueue(Buffer.from('This is the delayed final sentence.'));
      streamController.close();
      upstreamFinished.resolve();
    }
  }

  const adapter = {
    now: Date.now,
    kin: async (args, input) => {
      commands.push([...args]);
      if (args[0] === 'kins') return JSON.stringify([{ id: kinId }]);
      if (args[0] === 'address') {
        assert.equal(args[1], 'turns');
        return webhook;
      }
      if (args[0] === 'end') return '';
      if (args[0] === 'files') {
        const [, verb, path] = args;
        if (verb === 'ls') return [...files].filter(([file]) => !path || file.startsWith(`${path}/`))
          .map(([file, value]) => `${Buffer.byteLength(value)}\t${file}`).join('\n');
        if (verb === 'get') { assert.ok(files.has(path)); return files.get(path); }
        if (verb === 'put') { files.set(path, input); return ''; }
        if (verb === 'rm') { files.delete(path); return ''; }
      }
      throw new Error('unexpected_fake_cli_command');
    },
    fetch: async (url, init) => {
      assert.equal(init.redirect, 'error');
      if (url === 'https://api.kindroid.ai/v1/send-message') {
        assert.equal(init.headers.authorization, 'Bearer {{secret:kindroid}}');
        assert.equal(upstreamSendCount, 0, 'the upstream message must never be sent twice');
        upstreamSendCount += 1;
        const input = JSON.parse(init.body);
        assert.equal(input.ai_id, kinId);
        assert.equal(input.stream, true);
        return new Response(new ReadableStream({
          start(controller) {
            streamController = controller;
            // Arbitrary whitespace and sentence boundaries arrive in separate
            // chunks. The final sentence stays withheld until the test releases it.
            controller.enqueue(Buffer.from(' \n'));
            controller.enqueue(Buffer.from('This is the first '));
            controller.enqueue(Buffer.from('meaningful sentence. '));
          },
          cancel() { streamClosed = true; upstreamFinished.resolve(); },
        }));
      }
      assert.ok(url.startsWith(`${origin}/v1/`), 'the app can reach only its pinned receiver and Kindroid');
      assert.equal(init.headers.authorization, 'Bearer {{secret:chert}}');
      // Stand in for Kindroid's host-bound token substitution. The production
      // app never sees either actual token; this local adapter owns the test one.
      const response = await fetch(`${localOrigin}${url.slice(origin.length)}`, {
        ...init, headers: { ...init.headers, authorization: `Bearer ${appToken}` },
      });
      if (url.endsWith('/events')) {
        const event = JSON.parse(init.body);
        callbacks.push({ event, status: response.status });
        if (event.type === 'phrase' && response.ok) firstPhraseAccepted.resolve();
      }
      return response;
    },
    mkdtemp: async () => { throw new Error('native_voice_not_used_in_this_test'); },
    readFile: async () => { throw new Error('native_voice_not_used_in_this_test'); },
    rm: async () => { throw new Error('native_voice_not_used_in_this_test'); },
  };

  function deliver(envelope) {
    const file = `inbox/delivery-${++fileCounter}.json`;
    files.set(file, JSON.stringify({ content_type: 'application/json', body: JSON.stringify(envelope) }));
    const result = runApp({ trigger: 'inbound', id: 'turns', file }, { config, adapter });
    appRuns.push(result);
    return result;
  }

  t.after(async () => {
    finishStream();
    await Promise.allSettled(appRuns);
    if (service) await service.close();
    else if (store) await store.close();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await rm(directory, { recursive: true, force: true });
  });

  store = await openProofStore({ directory, sealKey: randomBytes(32) });
  service = await createProofService({ store, privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    operatorToken, appToken, bindingId, kinId,
    fetch: async (url, init) => {
      assert.equal(url, webhook);
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, 'POST');
      const envelope = JSON.parse(init.body);
      dispatches.push(envelope);
      deliver(envelope);
      return new Response(null, { status: 202 });
    },
  });
  server = createServer(service.handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  localOrigin = `http://127.0.0.1:${server.address().port}`;

  async function operator(path, body, extraHeaders = {}) {
    const response = await fetch(`${localOrigin}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json', ...extraHeaders },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }

  assert.deepEqual(await runApp({ trigger: 'action', action: 'pair', input: {} }, { config, adapter }), { ok: true });
  assert.equal((await operator('/operator/status')).body.registered, true);
  return { operator, deliver, finishStream, firstPhraseAccepted, upstreamFinished, dispatches, appRuns, callbacks, files, commands,
    get upstreamSendCount() { return upstreamSendCount; }, get streamClosed() { return streamClosed; } };
}

test('real receiver and app exchange signed turns, stream early, and suppress duplicate delivery', { timeout: 10_000 }, async (t) => {
  const h = await harness(t);
  const created = await h.operator('/operator/turns', { text: 'Please remember this harmless test detail.', voice: 'connector' }, { 'Idempotency-Key': randomUUID() });
  assert.equal(created.status, 202);
  const turnId = created.body.turnId;

  await h.firstPhraseAccepted.promise;
  assert.equal(h.streamClosed, false, 'a phrase callback is acknowledged while the upstream reply is still unfinished');
  const midway = await h.operator(`/operator/turns/${turnId}`);
  assert.equal(midway.body.state, 'running');
  assert.equal(midway.body.phraseCount, 1);
  assert.equal(midway.body.eventCount, 1);
  assert.ok(Number.isFinite(midway.body.firstPhraseMs));
  assert.equal(midway.body.timingBasis, 'receiver_dispatch_to_callback_not_audible_latency');

  h.finishStream();
  await h.upstreamFinished.promise;
  assert.deepEqual(await h.appRuns[0], { ok: true });
  const completed = await h.operator(`/operator/turns/${turnId}`);
  assert.equal(completed.body.state, 'complete');
  assert.equal(completed.body.phraseCount, 2);
  assert.equal(completed.body.eventCount, 3);
  assert.equal(h.upstreamSendCount, 1);

  assert.equal(h.dispatches.length, 1);
  assert.deepEqual(await h.deliver(h.dispatches[0]), { ok: true });
  assert.equal(h.upstreamSendCount, 1);
  assert.equal((await h.operator(`/operator/turns/${turnId}`)).body.eventCount, 3);
  assert.equal([...h.files.keys()].some((path) => path.startsWith('inbox/')), false);
});

test('cancellation between real phrase callbacks rejects late audio text and terminal events', { timeout: 10_000 }, async (t) => {
  const h = await harness(t);
  const created = await h.operator('/operator/turns', { text: 'Test cancelling an unfinished reply.', voice: 'connector' }, { 'Idempotency-Key': randomUUID() });
  assert.equal(created.status, 202);
  await h.firstPhraseAccepted.promise;
  assert.equal(h.streamClosed, false);
  assert.equal((await h.operator('/operator/cancel', {})).status, 200);

  h.finishStream();
  assert.deepEqual(await h.appRuns[0], { ok: false });
  const state = await h.operator(`/operator/turns/${created.body.turnId}`);
  assert.equal(state.body.state, 'cancelled');
  assert.equal(state.body.phraseCount, 1);
  assert.equal(state.body.eventCount, 1);
  assert.deepEqual(h.callbacks.map(({ event, status }) => [event.type, status]), [
    ['phrase', 200], ['phrase', 409], ['error', 409],
  ]);
  assert.equal(h.upstreamSendCount, 1);
  assert.equal([...h.files.keys()].some((path) => path.startsWith('inbox/')), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { runApp, parseFileList } from '../app/runtime.mjs';

function fixture({ voice = 'connector', paired = true, chunks = ['  \n', 'Hello there. ', 'How are you?'], status = 200 } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const config = { connectorOrigin: 'https://proof.example.com', bindingId: randomUUID(), kinId: 'selected-kin', verificationKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const now = 1_800_000_000_000;
  const appInstanceId = randomUUID();
  const turn = { v: 1, type: 'turn', bindingId: config.bindingId, callId: randomUUID(), turnId: randomUUID(), kinId: config.kinId, appInstanceId,
    generation: 1, nonce: randomUUID(), issuedAt: now, expiresAt: now + 120_000, text: 'Private user transcript', voice };
  const envelope = (value = turn) => {
    const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
    return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') };
  };
  const files = new Map(paired ? [['chert-instance.json', JSON.stringify({ appInstanceId })]] : []);
  files.set('inbox/one.json', JSON.stringify({ body: JSON.stringify(envelope()), content_type: 'application/json' }));
  const calls = [];
  const commands = [];
  const removed = [];
  const claimed = new Set();
  const adapter = {
    now: () => now,
    kin: async (args, input) => {
      commands.push([...args]);
      if (args[0] === 'kins') return JSON.stringify([{ id: config.kinId }]);
      if (args[0] === 'address') return 'https://in.kinusercontent.com/proof-address\n';
      if (args[0] === 'files') {
        if (args[1] === 'ls') return [...files].filter(([path]) => !args[2] || path.startsWith(`${args[2]}/`)).map(([path, body]) => `${Buffer.byteLength(body)}\t${path}`).join('\n');
        if (args[1] === 'get') { if (!files.has(args[2])) throw new Error('not_found'); return files.get(args[2]); }
        if (args[1] === 'put') { files.set(args[2], input); return ''; }
        if (args[1] === 'rm') { removed.push(args[2]); files.delete(args[2]); return ''; }
      }
      if (args[0] === 'say') return 'media/reply.mp3\n';
      if (args[0] === 'end') return '';
      throw new Error('unexpected_command');
    },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, init, body });
      if (url.endsWith('/register')) return Response.json({ ok: true, bindingId: config.bindingId });
      if (url.endsWith('/claim')) {
        const execute = !claimed.has(url); claimed.add(url);
        return Response.json({ execute });
      }
      if (url.endsWith('/events')) return Response.json({ ok: true, duplicate: false });
      if (url === 'https://api.kindroid.ai/v1/send-message') return new Response(new ReadableStream({ start(controller) { for (const text of chunks) controller.enqueue(Buffer.from(text)); controller.close(); } }), { status });
      throw new Error('unexpected_network');
    },
    mkdtemp: async () => '/tmp/chert-proof-test',
    readFile: async () => Buffer.from('ID3fake-test-audio'),
    rm: async (path) => removed.push(path),
  };
  return { config, adapter, turn, envelope, files, calls, commands, removed, run: () => runApp({ trigger: 'inbound', id: 'turns', file: 'inbox/one.json' }, { config, adapter }) };
}

test('main-chat streaming round trip claims before one send and emits ordered phrases', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), { ok: true });
  assert.ok(f.calls[0].url.endsWith('/claim'));
  assert.equal(f.calls[1].url, 'https://api.kindroid.ai/v1/send-message');
  assert.deepEqual(f.calls[1].body, { ai_id: f.config.kinId, message: f.turn.text, stream: true });
  const events = f.calls.filter(({ url }) => url.endsWith('/events')).map(({ body }) => body);
  assert.deepEqual(events.map(({ sequence, type, text }) => ({ sequence, type, text })), [
    { sequence: 0, type: 'phrase', text: 'Hello there.' },
    { sequence: 1, type: 'phrase', text: 'How are you?' },
    { sequence: 2, type: 'complete', text: undefined },
  ]);
  for (const { url, init } of f.calls) {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, url.startsWith(f.config.connectorOrigin) ? 'Bearer {{secret:chert}}' : 'Bearer {{secret:kindroid}}');
  }
  assert.ok(f.removed.includes('inbox/one.json'));
  assert.deepEqual(f.commands.at(-1), ['end', 'Chert request completed.']);
});

test('queued duplicate signed delivery is claimed once and cleaned twice', async () => {
  const f = fixture();
  f.files.set('inbox/two.json', f.files.get('inbox/one.json'));
  assert.deepEqual(await f.run(), { ok: true });
  assert.equal(f.calls.filter(({ url }) => url.includes('send-message')).length, 1);
  assert.equal(f.calls.filter(({ url }) => url.endsWith('/claim')).length, 2);
  assert.ok(f.removed.includes('inbox/two.json'));
});

test('invalid signature and expired envelopes never claim or access chat', async () => {
  for (const invalid of ['signature', 'expiry', 'binding']) {
    const f = fixture();
    const envelope = invalid === 'expiry' ? f.envelope({ ...f.turn, expiresAt: f.turn.issuedAt }) : invalid === 'binding' ? f.envelope({ ...f.turn, kinId: 'other' }) : { ...f.envelope(), signature: 'A'.repeat(86) };
    f.files.set('inbox/one.json', JSON.stringify({ body: envelope }));
    assert.deepEqual(await f.run(), { ok: false });
    assert.equal(f.calls.length, 0);
    assert.ok(f.removed.includes('inbox/one.json'));
  }
});

test('unpaired inbound is discarded without external side effects', async () => {
  const f = fixture({ paired: false });
  assert.deepEqual(await f.run(), { ok: false });
  assert.equal(f.calls.length, 0);
  assert.ok(f.removed.includes('inbox/one.json'));
});

test('wrong attached Kin is rejected before claim', async () => {
  const f = fixture();
  const original = f.adapter.kin;
  f.adapter.kin = (args, input) => args[0] === 'kins' ? Promise.resolve(JSON.stringify([{ id: 'other' }])) : original(args, input);
  assert.deepEqual(await f.run(), { ok: false });
  assert.equal(f.calls.length, 0);
});

test('a failed or ambiguous claim never sends a user message', async () => {
  const f = fixture();
  f.adapter.fetch = async (url) => { f.calls.push({ url }); throw new Error('network uncertain'); };
  assert.deepEqual(await f.run(), { ok: false });
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].url.endsWith('/claim'));
});

test('expiry during claim acknowledgement prevents the Kindroid POST', async () => {
  const f = fixture();
  const original = f.adapter.fetch;
  f.adapter.fetch = async (url, init) => {
    const response = await original(url, init);
    if (url.endsWith('/claim')) f.adapter.now = () => f.turn.expiresAt;
    return response;
  };
  assert.deepEqual(await f.run(), { ok: false });
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].url.endsWith('/claim'));
  assert.ok(f.removed.includes('inbox/one.json'));
});

test('oversized and non-JSON claim responses never send a user message', async () => {
  for (const makeResponse of [() => Response.json({ execute: true, padding: 'x'.repeat(8192) }), () => new Response('{"execute":true}')]) {
    const f = fixture();
    f.adapter.fetch = async (url) => { f.calls.push({ url }); return makeResponse(); };
    assert.deepEqual(await f.run(), { ok: false });
    assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].url.endsWith('/claim'));
  }
});

test('a send transport error is reported once without retry or private diagnostics', async () => {
  const f = fixture();
  const original = f.adapter.fetch;
  let sends = 0;
  f.adapter.fetch = async (url, init) => {
    if (url.includes('send-message')) { sends += 1; throw new Error('private remote diagnostic'); }
    return original(url, init);
  };
  assert.deepEqual(await f.run(), { ok: false });
  assert.equal(sends, 1);
  const errors = f.calls.filter(({ body }) => body.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].body.code, 'transport_error');
  assert.ok(!JSON.stringify(f.commands).includes('private remote diagnostic'));
});

test('HTTP status errors are fixed codes and never retried', async () => {
  for (const [status, code] of [[429, 'rate_limited'], [403, 'subscription'], [401, 'authentication'], [500, 'upstream_error']]) {
    const f = fixture({ status });
    assert.deepEqual(await f.run(), { ok: false });
    assert.equal(f.calls.filter(({ url }) => url.includes('send-message')).length, 1);
    assert.equal(f.calls.find(({ body }) => body.type === 'error').body.code, code);
    assert.ok(!f.calls.some(({ body }) => body.type === 'complete'));
  }
});

test('split in-band failure never reaches speech or completion', async () => {
  const f = fixture({ chunks: ['An answer. ', '<<HTTP_', 'ERROR>>private failure'] });
  assert.deepEqual(await f.run(), { ok: false });
  const events = f.calls.filter(({ url }) => url.endsWith('/events')).map(({ body }) => body);
  assert.deepEqual(events.map(({ type }) => type), ['phrase', 'error']);
  assert.equal(events[1].code, 'stream_error');
  assert.ok(!JSON.stringify(events).includes('private failure'));
});

test('native voice synthesizes whole reply once with selected Kin and cleans both copies', async () => {
  const f = fixture({ voice: 'native' });
  assert.deepEqual(await f.run(), { ok: true });
  const speech = f.commands.filter(([command]) => command === 'say');
  assert.deepEqual(speech, [['say', 'Hello there. How are you?', '--kin', 'selected-kin', '--out', '/tmp/chert-proof-test/reply.mp3']]);
  const events = f.calls.filter(({ url }) => url.endsWith('/events')).map(({ body }) => body);
  assert.deepEqual(events.map(({ type }) => type), ['audio', 'complete']);
  assert.equal(events[0].mimeType, 'audio/mpeg');
  assert.equal(Buffer.from(events[0].base64, 'base64').toString(), 'ID3fake-test-audio');
  assert.ok(f.removed.includes('/tmp/chert-proof-test'));
  assert.ok(f.removed.includes('media/reply.mp3'));
});

test('native oversized audio fails, cleans files and never uploads', async () => {
  const f = fixture({ voice: 'native' });
  f.adapter.readFile = async () => Buffer.alloc(4 * 1024 * 1024 + 1);
  assert.deepEqual(await f.run(), { ok: false });
  assert.ok(!f.calls.some(({ body }) => body.type === 'audio'));
  assert.equal(f.calls.find(({ body }) => body.type === 'error').body.code, 'native_voice_error');
  assert.ok(f.removed.includes('media/reply.mp3'));
});

test('native CLI receives flag-like generated words as literal speech text', async () => {
  const f = fixture({ voice: 'native', chunks: ['--audio'] });
  assert.deepEqual(await f.run(), { ok: true });
  assert.equal(f.commands.find(([command]) => command === 'say')[1], ' --audio');
  const short = fixture({ voice: 'native', chunks: ['-h'] });
  assert.deepEqual(await short.run(), { ok: true });
  assert.equal(short.commands.find(([command]) => command === 'say')[1], ' -h');
});

test('user pairing persists random instance before registration and reuses it', async () => {
  const f = fixture({ paired: false });
  const trigger = { trigger: 'action', action: 'pair', input: {} };
  assert.deepEqual(await runApp(trigger, f), { ok: true });
  const first = f.calls[0].body;
  assert.equal(JSON.parse(f.files.get('chert-instance.json')).appInstanceId, first.appInstanceId);
  assert.equal(first.kinId, f.config.kinId);
  assert.deepEqual(await runApp(trigger, f), { ok: true });
  assert.deepEqual(f.calls[1].body, first);
  assert.ok(!f.calls.some(({ url }) => url.includes('send-message')));
});

test('malformed directory output and group pairing fail closed', async () => {
  assert.throws(() => parseFileList('some surprising platform output'));
  const f = fixture();
  assert.deepEqual(await runApp({ trigger: 'action', action: 'pair', group: 'group-id' }, f), { ok: false });
  assert.equal(f.calls.length, 0);
  assert.ok(f.commands.at(-1).includes('--failed'));
});

test('expired native result is discarded after generation', async () => {
  const f = fixture({ voice: 'native' });
  const original = f.adapter.kin;
  f.adapter.kin = async (args, input) => {
    const result = await original(args, input);
    if (args[0] === 'say') f.adapter.now = () => f.turn.expiresAt;
    return result;
  };
  assert.deepEqual(await f.run(), { ok: false });
  assert.ok(!f.calls.some(({ body }) => body.type === 'audio'));
  assert.ok(f.removed.includes('media/reply.mp3'));
});

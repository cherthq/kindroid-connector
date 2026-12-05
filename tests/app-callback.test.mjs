import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { runApp } from '../app/runtime.mjs';

function fixture() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const config = { connectorOrigin: 'https://calling.example.com', bindingId: randomUUID(), kinId: 'kin-1', verificationKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const appInstanceId = randomUUID(); const calls = []; const commands = [];
  const files = new Map([
    ['chert-instance.json', JSON.stringify({ appInstanceId })],
    ['chert-pairing.json', JSON.stringify({ bindingId: config.bindingId, generation: 1 })],
  ]);
  const adapter = {
    runId: randomUUID(), now: Date.now,
    kin: async (args, input) => {
      commands.push(args);
      if (args[0] === 'kins') return JSON.stringify([{ id: config.kinId }]);
      if (args[0] === 'end') return '';
      if (args[0] === 'files' && args[1] === 'ls') return [...files].map(([path, value]) => `${value.length}\t${path}`).join('\n');
      if (args[0] === 'files' && args[1] === 'get') { if (!files.has(args[2])) throw new Error('missing'); return files.get(args[2]); }
      if (args[0] === 'files' && args[1] === 'put') { files.set(args[2], input); return ''; }
      throw new Error('unexpected_cli');
    },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body); calls.push({ url, body, init });
      assert.equal(url, `${config.connectorOrigin}/v1/callbacks`);
      assert.equal(init.redirect, 'error'); assert.equal(init.headers.authorization, 'Bearer {{secret:chert}}');
      assert.ok(files.has(`call-request-${body.requestId}.json`), 'request must be durable before POST');
      return Response.json({ status: 'preparing', request_id: body.requestId });
    },
  };
  const trigger = { trigger: 'action', action: 'call_my_person', kin: config.kinId, input: {} };
  return { config, appInstanceId, adapter, trigger, files, calls, commands, run: () => runApp(trigger, { config, adapter }) };
}

test('Kin callback persists one request, excludes destination, and reports preparation truthfully', async () => {
  const f = fixture(); assert.deepEqual(await f.run(), { ok: true });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(Object.keys(f.calls[0].body).sort(), ['appInstanceId', 'bindingId', 'generation', 'requestId']);
  assert.equal(f.calls[0].body.appInstanceId, f.appInstanceId);
  assert.match(f.commands.at(-1)[1], /not confirmed ringing/);
  assert.deepEqual(await f.run(), { ok: true }); assert.equal(f.calls.length, 1, 'same runtime run must not POST again');
});

test('ambiguous callback is never automatically posted again', async () => {
  const f = fixture(); let attempts = 0;
  f.adapter.fetch = async () => { attempts += 1; throw new Error('lost acknowledgement'); };
  assert.deepEqual(await f.run(), { ok: false }); assert.deepEqual(await f.run(), { ok: false });
  assert.equal(attempts, 1); assert.match(f.commands.at(-1)[2], /Do not retry automatically/);
});

test('requested callback is unavailable to proof-only pairing or wrong Kin/group/destination input', async () => {
  for (const mode of ['proof', 'kin', 'group', 'input', 'run-id']) {
    const f = fixture();
    if (mode === 'proof') f.files.delete('chert-pairing.json');
    if (mode === 'kin') f.trigger.kin = 'other';
    if (mode === 'group') f.trigger.group = 'group-id';
    if (mode === 'input') f.trigger.input = { destination: '+15550000000' };
    if (mode === 'run-id') f.adapter.runId = undefined;
    assert.deepEqual(await f.run(), { ok: false }); assert.equal(f.calls.length, 0);
  }
});

test('ended and denied calls never imply an answer or cause redial', async () => {
  const ended = fixture(); ended.adapter.fetch = async () => Response.json({ status: 'ended' });
  assert.deepEqual(await ended.run(), { ok: true }); assert.match(ended.commands.at(-1)[1], /does not confirm the person answered/);
  const denied = fixture(); let attempts = 0;
  denied.adapter.fetch = async () => { attempts += 1; return Response.json({ error: 'callback_unavailable' }, { status: 409 }); };
  assert.deepEqual(await denied.run(), { ok: false }); assert.deepEqual(await denied.run(), { ok: false }); assert.equal(attempts, 1);
});

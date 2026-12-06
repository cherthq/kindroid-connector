import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Script, createContext } from 'node:vm';
import { runApp } from '../app/runtime.mjs';

function fixture() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const config = { connectorOrigin: 'https://calling.example.com', bindingId: randomUUID(), kinId: 'selected-kin', verificationKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  const files = new Map([['native-preview.json', JSON.stringify({ path: 'media/old.mp3' })], ['media/old.mp3', 'ID3old']]);
  const commands = []; let fetches = 0;
  const adapter = {
    now: () => 1_800_000_000_000,
    kin: async (args, input) => {
      commands.push(args);
      if (args[0] === 'kins') return JSON.stringify([{ id: config.kinId }]);
      if (args[0] === 'say') { files.set('media/new.mp3', 'ID3new preview'); return 'media/new.mp3\n'; }
      if (args[0] === 'end') return '';
      if (args[0] === 'files' && args[1] === 'get') { if (!files.has(args[2])) throw new Error('missing'); return files.get(args[2]); }
      if (args[0] === 'files' && args[1] === 'put') { files.set(args[2], input); return ''; }
      if (args[0] === 'files' && args[1] === 'rm') { files.delete(args[2]); return ''; }
      if (args[0] === 'files' && args[1] === 'ls') return [...files].filter(([path]) => path.startsWith('media/')).map(([path, body]) => `${body.length}\t${path}`).join('\n');
      throw new Error('unexpected');
    },
    fetch: async () => { fetches += 1; throw new Error('preview_must_not_call_chat_or_connector'); },
  };
  const trigger = { trigger: 'action', action: 'preview_native_voice', input: {} };
  return { config, adapter, files, commands, trigger, get fetches() { return fetches; }, run: () => runApp(trigger, { config, adapter }) };
}

test('native preview speaks fixed text with the selected Kin and never sends a chat message', async () => {
  const f = fixture(); assert.deepEqual(await f.run(), { ok: true }); assert.equal(f.fetches, 0);
  const speech = f.commands.filter(([command]) => command === 'say'); assert.equal(speech.length, 1);
  assert.deepEqual(speech[0].slice(2), ['--kin', 'selected-kin']);
  assert.match(speech[0][1], /^Hello\. This is a sample/);
  assert.deepEqual(JSON.parse(f.files.get('native-preview.json')), { path: 'media/new.mp3', kinId: 'selected-kin', createdAt: f.adapter.now() });
  assert.equal(f.files.has('media/old.mp3'), false);
  assert.match(f.commands.at(-1)[1], /Audio credits were used\. No chat message was sent/);
});

test('preview rejects custom text, wrong Kin and unsafe returned media paths', async () => {
  for (const mode of ['input', 'kin', 'path']) {
    const f = fixture();
    if (mode === 'input') f.trigger.input = { text: 'Injected custom speech' };
    if (mode === 'kin') f.trigger.kin = 'another-kin';
    if (mode === 'path') { const kin = f.adapter.kin; f.adapter.kin = (args, input) => args[0] === 'say' ? Promise.resolve('shared/private.mp3') : kin(args, input); }
    assert.deepEqual(await f.run(), { ok: false }); assert.equal(f.fetches, 0);
    assert.equal(JSON.parse(f.files.get('native-preview.json')).path, 'media/old.mp3');
  }
});

test('calling panel requests a user action, loads the saved blob and ignores foreign messages', async () => {
  const html = await readFile(new URL('../app/calling-screen/index.html', import.meta.url), 'utf8');
  assert.match(html, /uses your audio credits and does not send a message/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const listeners = new Map(); const handlers = new Map(); const sent = []; const revoked = [];
  const elements = new Map(['#pair', '#preview', '#sample', '#status'].map(id => [id, { disabled: false, hidden: true, addEventListener: (event, fn) => handlers.set(`${id}:${event}`, fn) }]));
  const parent = { postMessage: value => sent.push(value) };
  const context = createContext({ document: { querySelector: id => elements.get(id) }, parent, Blob,
    window: { addEventListener: (event, fn) => listeners.set(event, fn) },
    URL: { createObjectURL: () => 'blob:test-native-preview', revokeObjectURL: url => revoked.push(url) },
  });
  new Script(script).runInContext(context);
  handlers.get('#preview:click')();
  assert.equal(sent[0].name, 'preview_native_voice');
  listeners.get('message')({ source: {}, data: { kin: 'action', name: 'preview_native_voice', ok: true } });
  assert.equal(sent.length, 1);
  listeners.get('message')({ source: parent, data: { kin: 'action', name: 'preview_native_voice', ok: true } });
  assert.equal(sent[1].path, 'native-preview.json');
  listeners.get('message')({ source: parent, data: { kin: 'files.read', path: 'native-preview.json', body: JSON.stringify({ path: 'media/sample.mp3' }) } });
  assert.equal(sent[2].as, 'blob');
  listeners.get('message')({ source: parent, data: { kin: 'files.read', path: 'media/sample.mp3', body: new Blob(['ID3sample']) } });
  assert.equal(elements.get('#sample').src, 'blob:test-native-preview'); assert.equal(elements.get('#sample').hidden, false);
  assert.match(elements.get('#status').textContent, /Press play/); assert.equal(elements.get('#preview').disabled, false);
  listeners.get('pagehide')(); assert.deepEqual(revoked, ['blob:test-native-preview']);
});

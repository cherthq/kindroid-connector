import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'kindroid-cli-test-'));
  const configPath = join(directory, 'private', 'config.json');
  const env = { ...process.env, PROOF_CONFIG: configPath };
  const run = (name, args = [], extra = {}) => execute(process.execPath, [join(root, 'scripts', `${name}.mjs`), ...args], {
    cwd: root, env: { ...env, ...extra }, timeout: 10_000,
  });
  const initialized = await run('proof-init', ['--kin-id', 'test-kin', '--origin', 'https://proof.example.com']);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, configPath, config, env, run, initialized };
}

test('init creates private files without printing secrets and never overwrites them', async (t) => {
  const f = await fixture(t);
  assert.equal((await stat(f.configPath)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(f.configPath))).mode & 0o777, 0o700);
  assert.notEqual(f.config.operatorToken, f.config.appToken);
  assert.equal(Buffer.from(f.config.sealKey, 'base64').length, 32);
  for (const field of ['operatorToken', 'appToken', 'sealKey', 'privateKey']) assert.ok(!f.initialized.stdout.includes(f.config[field]));
  const original = await readFile(f.configPath, 'utf8');
  await assert.rejects(f.run('proof-init', ['--kin-id', 'other', '--origin', 'https://other.example.com']));
  assert.equal(await readFile(f.configPath, 'utf8'), original);
});

test('generated bundle excludes private credentials and scopes the declared permissions', async (t) => {
  const f = await fixture(t);
  const output = join(f.directory, 'bundle');
  await f.run('proof-bundle', ['--out', output]);
  const names = [];
  async function inspect(directory, prefix = '') {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) await inspect(join(directory, entry.name), `${name}/`);
      else {
        assert.ok(entry.isFile());
        assert.equal((await stat(join(output, name))).mode & 0o777, 0o600);
        names.push(name);
      }
    }
  }
  await inspect(output);
  assert.deepEqual(names.sort(), ['config.json', 'kin.json', 'main.mjs', 'package-lock.json', 'package.json', 'protocol.mjs', 'runtime.mjs', 'screen/index.html', 'stream.mjs']);
  const all = (await Promise.all(names.map((name) => readFile(join(output, name), 'utf8')))).join('\n');
  for (const field of ['operatorToken', 'appToken', 'sealKey', 'privateKey']) assert.ok(!all.includes(f.config[field]));
  assert.ok(!all.includes('BEGIN PRIVATE KEY'));
  const config = JSON.parse(await readFile(join(output, 'config.json'), 'utf8'));
  assert.deepEqual(Object.keys(config).sort(), ['bindingId', 'connectorOrigin', 'kinId', 'verificationKey']);
  assert.match(config.verificationKey, /BEGIN PUBLIC KEY/);
  const manifest = JSON.parse(await readFile(join(output, 'kin.json'), 'utf8'));
  assert.deepEqual(manifest.grants.sort(), [
    'inbound:turns', 'kin:voice', 'net:api.kindroid.ai', 'net:proof.example.com',
    'secret:chert@proof.example.com', 'secret:kindroid@api.kindroid.ai',
  ].sort());
  assert.deepEqual(manifest.actions.map((action) => ({ name: action.name, by: action.by })), [{ name: 'pair', by: ['user'] }]);
  assert.deepEqual(manifest.triggers, [{ on: 'inbound', via: 'webhook', id: 'turns' }]);
  assert.deepEqual(manifest.screens, [{ slot: 'panel', entry: 'screen/index.html', title: 'Private proof' }]);
  assert.equal(await readFile(join(output, 'screen/index.html'), 'utf8'), await readFile(join(root, 'app/screen/index.html'), 'utf8'));
  assert.equal(manifest.run.entry, 'node main.mjs');
  await assert.rejects(f.run('proof-bundle', ['--out', output]));
});

test('pair screen sends one user action and trusts only the parent response', async () => {
  const html = await readFile(join(root, 'app/screen/index.html'), 'utf8');
  const source = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const handlers = {};
  const posted = [];
  const button = { disabled: false, addEventListener: (name, handler) => { handlers[name] = handler; } };
  const status = { textContent: '' };
  const parent = { postMessage: (message, origin) => { posted.push({ message: JSON.parse(JSON.stringify(message)), origin }); } };
  const context = {
    document: { querySelector: (selector) => selector === '#pair' ? button : status },
    window: { addEventListener: (name, handler) => { handlers[name] = handler; } }, parent,
  };
  runInNewContext(source, context);
  assert.equal(posted.length, 0);
  handlers.click(); handlers.click();
  assert.equal(button.disabled, true);
  assert.deepEqual(posted, [{ message: { kin: 'action', name: 'pair', input: {} }, origin: '*' }]);
  handlers.message({ source: {}, data: { kin: 'action', name: 'pair', ok: true } });
  assert.equal(button.disabled, true);
  handlers.message({ source: parent, data: { kin: 'action', name: 'unrelated', ok: true } });
  assert.equal(button.disabled, true);
  handlers.message({ source: parent, data: { kin: 'action', name: 'pair', ok: true } });
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /^Paired\./);
  handlers.click();
  handlers.message({ source: parent, data: { kin: 'action', name: 'pair', ok: false, error: 'private error' } });
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /did not complete/);
  assert.ok(!status.textContent.includes('private error'));
});

test('commands refuse a private config readable by other users', async (t) => {
  const f = await fixture(t);
  await chmod(f.configPath, 0o644);
  await assert.rejects(f.run('proof-bundle', ['--out', join(f.directory, 'bundle')]), (error) => {
    assert.match(error.stderr, /private_config_permissions/);
    assert.ok(!error.stderr.includes(f.config.operatorToken));
    return true;
  });
});

test('operator CLI requires explicit reconciliation before cancel', async (t) => {
  const f = await fixture(t);
  const received = [];
  const server = createServer((req, res) => {
    received.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(f.run('proof-run', ['cancel'], { PROOF_OPERATOR_ORIGIN: origin }),
    (error) => /reconciliation_required/.test(error.stderr));
  assert.equal(received.length, 0);
  await f.run('proof-run', ['cancel', '--reconciled'], { PROOF_OPERATOR_ORIGIN: origin });
  assert.deepEqual(received, [{ method: 'POST', path: '/operator/cancel', authorization: `Bearer ${f.config.operatorToken}` }]);
});

test('receiver entry point starts on loopback and releases its lock on SIGTERM', async (t) => {
  const f = await fixture(t);
  const reserve = createServer();
  await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const processHandle = spawn(process.execPath, [join(root, 'src/proof/main.mjs')], {
    cwd: root, env: { ...f.env, PROOF_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  processHandle.stdout.on('data', (chunk) => { stdout += chunk; });
  processHandle.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => processHandle.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill('SIGKILL'); await exited; });
  for (let i = 0; i < 100 && !stdout.includes('listening'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(stdout, /listening on 127\.0\.0\.1/);
  assert.equal(stderr, '');
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.deepEqual(await health.json(), { ok: true });
  const status = await f.run('proof-run', ['status'], { PROOF_OPERATOR_ORIGIN: `http://127.0.0.1:${port}` });
  assert.equal(JSON.parse(status.stdout).capabilities.dialing, false);
  processHandle.kill('SIGTERM');
  let timer;
  const stopped = await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 5000); })]);
  clearTimeout(timer);
  assert.deepEqual(stopped, { code: 0, signal: null });
  await assert.rejects(stat(join(dirname(f.configPath), 'journal', 'state.lock')), { code: 'ENOENT' });
});

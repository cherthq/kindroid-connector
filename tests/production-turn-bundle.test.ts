import { it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Script } from 'node:vm';
import { appBundle } from '../src/bundle.js';
import type { Binding } from '../src/models.js';

const exec = promisify(execFile);
function binding(): Binding {
  const { publicKey } = generateKeyPairSync('ed25519');
  return { id: randomUUID(), projectId: randomUUID(), projectName: 'Test project', lineId: randomUUID(),
    grant: 'SECRET_GRANT_SENTINEL', phone: 'SECRET_PHONE_SENTINEL', line: 'SECRET_LINE_SENTINEL', ownerDigest: 'SECRET_OWNER_SENTINEL',
    kinId: 'kin-test', kinName: 'Test Kin', voice: 'native', status: 'setup', updatedAt: Date.now(), pairingGeneration: 7,
    pairing: { appToken: 'SECRET_APP_TOKEN_SENTINEL', tokenDigest: 'SECRET_DIGEST_SENTINEL', privateKey: 'SECRET_PRIVATE_KEY_SENTINEL',
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(), expiresAt: Date.now() + 30_000 } };
}

it('exports an installable calling app archive containing only public per-binding config', async () => {
  const selected = binding(); const origin = 'https://kindroid.example.com'; const artifact = await appBundle(selected, origin);
  expect(artifact.filename).toBe('chert-kindroid-app.tar.gz');
  const directory = await mkdtemp(join(tmpdir(), 'kindroid-export-test-'));
  try {
    const archive = join(directory, 'app.tar.gz'); const extracted = join(directory, 'extracted'); await mkdir(extracted); await writeFile(archive, artifact.bytes);
    const listing = (await exec('tar', ['-tzf', archive])).stdout.trim().split('\n');
    expect(listing.every(path => path.startsWith('./') && !path.split('/').includes('..'))).toBe(true);
    await exec('tar', ['-xzf', archive, '-C', extracted]);
    const files = listing.filter(path => !path.endsWith('/')).map(path => path.slice(2));
    expect(files.sort()).toEqual(['INSTALL.md', 'config.json', 'kin.json', 'main.mjs', 'package-lock.json', 'package.json', 'protocol.mjs', 'runtime.mjs', 'screen/index.html', 'stream.mjs'].sort());
    const allText = (await Promise.all(files.map(file => readFile(join(extracted, file), 'utf8')))).join('\n');
    expect(allText).not.toContain('SECRET_'); expect(allText).not.toContain('-----BEGIN PRIVATE KEY-----');
    const config = JSON.parse(await readFile(join(extracted, 'config.json'), 'utf8'));
    expect(config).toEqual({ connectorOrigin: origin, bindingId: selected.id, kinId: selected.kinId, verificationKey: selected.pairing!.publicKey });
    const protocol = await import(pathToFileURL(join(extracted, 'protocol.mjs')).href);
    expect(protocol.validateConfig(config)).toEqual(config);
    const manifest = JSON.parse(await readFile(join(extracted, 'kin.json'), 'utf8'));
    expect(manifest.name).toBe('Chert FaceTime Audio'); expect(manifest.purpose.length).toBeLessThanOrEqual(200);
    expect(manifest.run).toEqual({ entry: 'node main.mjs', timeout: '2m' });
    expect(manifest.triggers).toEqual([{ on: 'inbound', via: 'webhook', id: 'turns' }]);
    expect(manifest.screens[0].entry).toBe('screen/index.html');
    expect(manifest.actions.find((action: { name: string }) => action.name === 'pair').by).toEqual(['user']);
    expect(manifest.actions.find((action: { name: string }) => action.name === 'call_my_person').by).toEqual(['user', 'kin']);
    expect(manifest.actions.find((action: { name: string }) => action.name === 'preview_native_voice').by).toEqual(['user']);
    expect(manifest.grants).toEqual(['net:kindroid.example.com', 'secret:chert@kindroid.example.com', 'net:api.kindroid.ai', 'secret:kindroid@api.kindroid.ai', 'kin:voice', 'inbound:turns']);
    const screen = await readFile(join(extracted, manifest.screens[0].entry), 'utf8');
    expect(screen).toBe(await readFile('app/calling-screen/index.html', 'utf8'));
    expect(screen).not.toContain('proof cannot place');
    for (const match of screen.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new Script(match[1]!)).not.toThrow();
    for (const file of files.filter(file => file.endsWith('.mjs'))) await exec(process.execPath, ['--check', join(extracted, file)]);
    const packageJson = JSON.parse(await readFile(join(extracted, 'package.json'), 'utf8'));
    expect(packageJson.type).toBe('module'); expect(packageJson.engines.node).toBe('>=22');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('rejects bundle origins that the installed app would reject', async () => {
  for (const origin of ['http://example.com', 'https://example.com:8443', 'https://127.0.0.1', 'https://a.local', 'https://a.localhost', 'https://example.com/path', 'https://u:p@example.com']) {
    await expect(appBundle(binding(), origin)).rejects.toThrow('public_https_required');
  }
});

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { publicKey } from '../src/proof/protocol.mjs';
import { readConfig, reportError } from './config.mjs';

try {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  const config = await readConfig();
  const destination = resolve(values.out ?? `artifacts/kin-app-${Date.now()}`);
  // An existing directory is never overwritten; it may contain an installed app's history.
  await mkdir(destination, { recursive: false, mode: 0o700 }).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(resolve(destination, '..'), { recursive: true, mode: 0o700 });
    await mkdir(destination, { mode: 0o700 });
  });
  for (const name of ['main.mjs', 'runtime.mjs', 'protocol.mjs', 'stream.mjs', 'package.json', 'package-lock.json']) {
    const data = await readFile(new URL(`../app/${name}`, import.meta.url));
    await writeFile(join(destination, name), data, { flag: 'wx', mode: 0o600 });
  }
  await mkdir(join(destination, 'screen'), { mode: 0o700 });
  await writeFile(join(destination, 'screen/index.html'),
    await readFile(new URL('../app/screen/index.html', import.meta.url)), { mode: 0o600 });
  const host = new URL(config.connectorOrigin).hostname;
  const manifest = {
    kin: 1, name: 'Chert private voice proof',
    purpose: 'Privately test carrying your chosen Kin’s chat replies and voice to your Chert test receiver. Native voice uses your audio credits. This app cannot place calls.',
    triggers: [{ on: 'inbound', via: 'webhook', id: 'turns' }],
    run: { entry: 'node main.mjs', timeout: '2m' },
    screens: [{ slot: 'panel', entry: 'screen/index.html', title: 'Private proof' }],
    actions: [{ name: 'pair', description: 'Connect this private proof app to your configured Chert receiver.',
      input: { type: 'object', properties: {}, additionalProperties: false }, by: ['user'] }],
    grants: [`net:${host}`, `secret:chert@${host}`, 'net:api.kindroid.ai',
      'secret:kindroid@api.kindroid.ai', 'kin:voice', 'inbound:turns'],
  };
  await writeFile(join(destination, 'kin.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await writeFile(join(destination, 'config.json'), `${JSON.stringify({ connectorOrigin: config.connectorOrigin,
    bindingId: config.bindingId, kinId: config.kinId, verificationKey: publicKey(config.privateKey) }, null, 2)}\n`, { mode: 0o600 });
  console.log(`Private app bundle: ${destination}`);
  console.log('Contains only code and public pairing configuration. It has not been uploaded or installed.');
} catch (error) { reportError(error); }

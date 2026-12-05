import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { kinId, validateOrigin } from '../src/proof/protocol.mjs';
import { configPath, reportError } from './config.mjs';

try {
  const { values } = parseArgs({ options: { 'kin-id': { type: 'string' }, origin: { type: 'string' } } });
  const selectedKin = kinId(values['kin-id']);
  const connectorOrigin = validateOrigin(values.origin);
  const { privateKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const config = { version: 1, bindingId: randomUUID(), kinId: selectedKin, connectorOrigin,
    privateKey, sealKey: randomBytes(32).toString('base64'),
    operatorToken: randomBytes(32).toString('base64url'), appToken: randomBytes(32).toString('base64url') };
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log('Private proof configuration created. Tokens were not printed.');
  console.log('Enter its appToken only in the app’s Chert service-token field. Keep the file private.');
} catch (error) { reportError(error); }

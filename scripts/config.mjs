import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { check, kinId, uuid, validateOrigin } from '../src/proof/protocol.mjs';

export function configPath() { return resolve(process.env.PROOF_CONFIG ?? '.proof/private.json'); }
export async function readConfig(path = configPath()) {
  const info = await stat(path);
  check((info.mode & 0o077) === 0, 'private_config_permissions');
  const config = JSON.parse(await readFile(path, 'utf8'));
  uuid(config.bindingId); kinId(config.kinId);
  validateOrigin(config.connectorOrigin);
  check(config.version === 1 && typeof config.sealKey === 'string' &&
    Buffer.from(config.sealKey, 'base64').length === 32, 'invalid_private_config');
  return config;
}

export function reportError(error) {
  // Do not print stack traces, request bodies, credentials or raw upstream messages.
  // Operator usage errors are safe to show; otherwise a missing --reconciled hides its reason.
  const safe = new Set(['private_config_permissions', 'invalid_private_config', 'invalid_origin',
    'invalid_request', 'proof_store_in_use', 'proof_store_unreadable', 'store_identity_changed',
    'reconciliation_required', 'output_required', 'invalid_command']);
  console.error(safe.has(error.message) ? error.message : 'Proof command failed. Check configuration and the README.');
  process.exitCode = 1;
}

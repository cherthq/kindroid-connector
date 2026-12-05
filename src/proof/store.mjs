import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, rm, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const AAD = Buffer.from('kindroid-private-proof-state-v1');
export async function openProofStore({ directory, sealKey }) {
  if (!Buffer.isBuffer(sealKey) || sealKey.length !== 32) throw new Error('invalid_seal_key');
  directory = resolve(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = join(directory, 'state.sealed');
  const lockPath = join(directory, 'state.lock');
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Never steal a lock: racing stale-PID recovery can create two store owners.
    // After a crash, the operator verifies the old process stopped before removing it.
    throw new Error('proof_store_in_use');
  }
  await lock.writeFile(JSON.stringify({ pid: process.pid }));
  await lock.sync();
  let state = { version: 1 };
  try {
    const sealed = JSON.parse(await readFile(path, 'utf8'));
    if (sealed.version !== 1) throw new Error('unsupported_store_version');
    const decipher = createDecipheriv('aes-256-gcm', sealKey, Buffer.from(sealed.iv, 'base64'));
    decipher.setAAD(AAD); decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    state = JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]));
    if (state.version !== 1) throw new Error('unsupported_store_version');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      await lock.close(); await rm(lockPath, { force: true });
      throw new Error('proof_store_unreadable');
    }
  }
  let tail = Promise.resolve();
  let closed = false;
  let failed = false;
  async function persist(next) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', sealKey, iv);
    cipher.setAAD(AAD);
    const data = Buffer.concat([cipher.update(JSON.stringify(next)), cipher.final()]);
    const sealed = JSON.stringify({ version: 1, iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
    const temp = join(directory, `state-${randomBytes(12).toString('hex')}.tmp`);
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(sealed); await file.sync(); }
    finally { await file.close(); }
    try {
      await rename(temp, path);
      const parent = await open(directory, constants.O_RDONLY);
      try { await parent.sync(); } finally { await parent.close(); }
    } finally { await rm(temp, { force: true }); }
  }
  return {
    read() { if (closed || failed) throw new Error('proof_store_unavailable'); return structuredClone(state); },
    transact(fn) {
      if (closed || failed) return Promise.reject(new Error('proof_store_unavailable'));
      const operation = tail.then(async () => {
        if (failed) throw new Error('proof_store_unavailable');
        const next = structuredClone(state);
        const result = fn(next);
        if (result && typeof result.then === 'function') throw new Error('async_transaction_not_supported');
        try { await persist(next); } catch { failed = true; throw new Error('proof_store_unavailable'); }
        state = next;
        return result;
      });
      tail = operation.catch(() => {});
      return operation;
    },
    async close() {
      if (closed) return;
      closed = true;
      await tail;
      await lock.close();
      await rm(lockPath, { force: true });
    },
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProofStore } from '../src/proof/store.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'kindroid-store-test-'));
  const sealKey = randomBytes(32);
  const stores = [];
  const open = async (key = sealKey) => {
    const store = await openProofStore({ directory, sealKey: key });
    stores.push(store);
    return store;
  };
  t.after(async () => { for (const store of stores) await store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, sealKey, open };
}

test('store serializes concurrent changes and survives close/reopen', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  await Promise.all(Array.from({ length: 20 }, () => store.transact((state) => { state.count = (state.count ?? 0) + 1; })));
  assert.equal(store.read().count, 20);
  const detached = store.read(); detached.count = 1000;
  assert.equal(store.read().count, 20);
  await store.close();
  const reopened = await f.open();
  assert.equal(reopened.read().count, 20);
});

test('a rejected transaction does not commit partial changes', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  await store.transact((state) => { state.count = 1; });
  await assert.rejects(store.transact((state) => { state.count = 99; throw new Error('reject'); }));
  assert.equal(store.read().count, 1);
  await store.transact((state) => { state.count += 1; });
  assert.equal(store.read().count, 2);
});

test('wrong seal key fails closed without erasing existing state', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  await store.transact((state) => { state.count = 42; });
  await store.close();
  await assert.rejects(f.open(randomBytes(32)), /proof_store_unreadable/);
  const reopened = await f.open();
  assert.equal(reopened.read().count, 42);
});

test('modified ciphertext fails authentication instead of resetting state', async (t) => {
  const f = await fixture(t);
  const store = await f.open();
  await store.transact((state) => { state.test = 'private data'; });
  await store.close();
  const path = join(f.directory, 'state.sealed');
  const sealed = JSON.parse(await readFile(path, 'utf8'));
  const bytes = Buffer.from(sealed.data, 'base64'); bytes[0] ^= 1;
  sealed.data = bytes.toString('base64');
  await writeFile(path, JSON.stringify(sealed));
  await assert.rejects(f.open(), /proof_store_unreadable/);
});

test('a leftover lock is never automatically stolen or deleted', async (t) => {
  const f = await fixture(t);
  const lock = join(f.directory, 'state.lock');
  const record = JSON.stringify({ pid: 2147483647 });
  await writeFile(lock, record, { mode: 0o600 });
  await assert.rejects(f.open(), /proof_store_in_use/);
  assert.equal(await readFile(lock, 'utf8'), record);
});

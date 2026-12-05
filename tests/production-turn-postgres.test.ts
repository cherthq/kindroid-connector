import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PostgresStore } from '../src/store.js';
import { migrateConnectorDatabase } from '../src/schema.js';

const run = promisify(execFile);
const binaries = process.env.KINDROID_TEST_POSTGRES_BIN;
// Explicitly opt in to spawning a disposable local database; never reads the
// application's DATABASE_URL or connects to an existing account/database.
describe.skipIf(!binaries)('production turn store against isolated PostgreSQL', () => {
  let directory: string;
  let store: PostgresStore;
  let url: string;
  let started = false;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'kindroid-pg-test-'));
    await run(join(binaries!, 'initdb'), ['-D', join(directory, 'data'), '-A', 'trust', '--no-locale'], { timeout: 30_000 });
    await run(join(binaries!, 'pg_ctl'), ['-D', join(directory, 'data'), '-l', join(directory, 'server.log'), '-o', `-F -k ${directory} -c listen_addresses='' -p 55439`, '-w', 'start'], { timeout: 30_000 });
    started = true;
    url = `postgresql://${encodeURIComponent(userInfo().username)}@localhost/postgres?host=${encodeURIComponent(directory)}&port=55439`;
    await expect(PostgresStore.connect(url)).rejects.toThrow('schema_migration_required');
    await migrateConnectorDatabase(url);
    store = await PostgresStore.connect(url);
  }, 60_000);
  afterAll(async () => {
    await store?.close();
    if (started) await run(join(binaries!, 'pg_ctl'), ['-D', join(directory, 'data'), '-m', 'immediate', '-w', 'stop'], { timeout: 30_000 });
    if (directory) await rm(directory, { recursive: true, force: true });
  }, 60_000);

  it('serializes concurrent creation and modification of a previously absent record', async () => {
    const id = randomUUID();
    await Promise.all(Array.from({ length: 20 }, () => store.transaction([{ collection: 'turns', id }], tx => {
      const previous = tx.get('turns', id);
      tx.put('turns', { id, count: Number(previous?.count ?? 0) + 1 });
    })));
    expect((await store.get('turns', id))?.count).toBe(20);
  });

  it('permits an explicit idempotent migration without replacing a live line holder', async () => {
    await expect(migrateConnectorDatabase(url)).resolves.toBeUndefined();
    await expect(PostgresStore.connect(url)).rejects.toThrow('connector_already_running');
  });

  it('rolls back a multirecord mutation and rejects undeclared writes', async () => {
    const a = randomUUID(); const b = randomUUID();
    await store.put('turns', { id: a, count: 1 });
    await expect(store.transaction([{ collection: 'turns', id: a }, { collection: 'turns', id: b }], tx => {
      tx.put('turns', { id: a, count: 2 }); tx.put('turns', { id: b, count: 3 }); throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect((await store.get('turns', a))?.count).toBe(1); expect(await store.get('turns', b)).toBeUndefined();
    await expect(store.transaction([{ collection: 'turns', id: a }], tx => tx.put('turns', { id: b }))).rejects.toThrow('undeclared_transaction_key');
  });

  it('enforces globally unique app pairing and atomically rolls back a conflicting registration', async () => {
    const a = randomUUID(); const b = randomUUID(); const appInstanceId = randomUUID(); const webhookDigest = randomUUID();
    await store.put('bindings', { id: a, projectId: a, lineId: a, status: 'setup', pairing: { appInstanceId, webhookDigest } });
    await store.put('bindings', { id: b, projectId: b, lineId: b, status: 'setup' });
    const turnId = randomUUID();
    await expect(store.transaction([{ collection: 'bindings', id: b }, { collection: 'turns', id: turnId }], tx => {
      tx.put('bindings', { ...tx.get('bindings', b)!, pairing: { appInstanceId, webhookDigest: randomUUID() } });
      tx.put('turns', { id: turnId, changed: true });
    })).rejects.toThrow();
    expect((await store.get('bindings', b))?.pairing).toBeUndefined(); expect(await store.get('turns', turnId)).toBeUndefined();
  });

  it('admits one concurrent active call and excludes an overlapping connector process', async () => {
    const bindingId = randomUUID();
    await store.put('bindings', { id: bindingId, projectId: bindingId, lineId: bindingId, status: 'ready' });
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimCall({ id: randomUUID(), bindingId, terminal: false })));
    expect(claims.filter(Boolean)).toHaveLength(1);
    await expect(PostgresStore.connect(url)).rejects.toThrow('connector_already_running');
  });

  it('fails closed after losing its lease backend and permits a replacement holder', async () => {
    const original = store;
    const control = new Pool({ connectionString: url, max: 1 });
    let notifications = 0;
    let notify!: () => void;
    const lost = new Promise<void>(resolve => { notify = resolve; });
    original.onLoss(() => { notifications += 1; notify(); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Select only the connector's two-integer advisory lease in this isolated
      // database. Never use a process ID from configuration or another cluster.
      const leases = await control.query<{ pid: number }>(
        "SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=183746 AND objid=22942 AND objsubid=2 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
      );
      expect(leases.rows).toHaveLength(1);
      const killed = await control.query<{ terminated: boolean }>('SELECT pg_terminate_backend($1) AS terminated', [leases.rows[0]!.pid]);
      expect(killed.rows[0]?.terminated).toBe(true);
      await Promise.race([lost, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('lease_loss_listener_timeout')), 5000); })]);
      clearTimeout(timer);
      expect(notifications).toBe(1);

      const id = randomUUID();
      await expect(original.get('turns', id)).rejects.toThrow('store_unavailable');
      await expect(original.list('turns')).rejects.toThrow('store_unavailable');
      await expect(original.put('turns', { id, unauthorizedWrite: true })).rejects.toThrow('store_unavailable');
      await expect(original.transaction([{ collection: 'turns', id }], tx => tx.put('turns', { id }))).rejects.toThrow('store_unavailable');

      // The old Store object and its other pooled connections still exist here;
      // releasing the failed PostgreSQL session must be enough for takeover.
      const replacement = await PostgresStore.connect(url);
      store = replacement;
      expect(await replacement.get('turns', id)).toBeUndefined();
      await replacement.put('turns', { id, replacementWrite: true });
      expect((await replacement.get('turns', id))?.replacementWrite).toBe(true);
      await expect(original.get('turns', id)).rejects.toThrow('store_unavailable');
    } finally {
      clearTimeout(timer);
      await original.close();
      await control.end();
    }
  });
});

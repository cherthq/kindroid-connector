import { Pool, type PoolClient } from "pg";
import { CONNECTOR_SCHEMA_VERSION } from "./schema.js";

export type Collection = "setups" | "bindings" | "calls" | "turns" | "callbacks" | "messages";
export interface RecordValue {
  id: string;
  [key: string]: unknown;
}
export interface RecordKey { collection: Collection; id: string }
export interface StoreTransaction {
  get<T extends RecordValue>(collection: Collection, id: string): T | undefined;
  put<T extends RecordValue>(collection: Collection, value: T): void;
  delete(collection: Collection, id: string): void;
}

function transactionView(keys: RecordKey[], values: Map<string, RecordValue | undefined>) {
  const allowed = new Set(keys.map(key => `${key.collection}:${key.id}`));
  const writes = new Map<string, { key: RecordKey; value?: RecordValue }>();
  function key(collection: Collection, id: string) {
    const name = `${collection}:${id}`;
    if (!allowed.has(name)) throw new Error('undeclared_transaction_key');
    return name;
  }
  const tx: StoreTransaction = {
    get<T extends RecordValue>(collection: Collection, id: string) {
      return structuredClone(values.get(key(collection, id))) as T | undefined;
    },
    put(collection, value) {
      const name = key(collection, value.id);
      values.set(name, structuredClone(value));
      writes.set(name, { key: { collection, id: value.id }, value: structuredClone(value) });
    },
    delete(collection, id) {
      const name = key(collection, id); values.set(name, undefined);
      writes.set(name, { key: { collection, id } });
    },
  };
  return { tx, writes };
}
function sortedKeys(keys: RecordKey[]) {
  if (!keys.length || keys.length > 20) throw new Error('invalid_transaction_keys');
  const unique = new Map(keys.map(key => [`${key.collection}:${key.id}`, key]));
  return [...unique].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, key]) => key);
}
export interface Store {
  /** Atomic short transaction over declared keys, including not-yet-created records. No async callbacks. */
  transaction<T>(keys: RecordKey[], fn: (tx: StoreTransaction) => T): Promise<T>;
  onLoss?(listener: () => void): void;
  get<T extends RecordValue>(
    collection: Collection,
    id: string,
  ): Promise<T | undefined>;
  put<T extends RecordValue>(collection: Collection, value: T): Promise<void>;
  list<T extends RecordValue>(collection: Collection): Promise<T[]>;
  /** Nonterminal calls only, so hot paths do not read every call ever made. */
  openCalls<T extends RecordValue>(): Promise<T[]>;
  /** Whether any call, terminal or not, already accepted this callback digest. */
  callbackSeen(digest: string): Promise<boolean>;
  delete(collection: Collection, id: string): Promise<void>;
  mutate<T extends RecordValue>(
    collection: Collection,
    id: string,
    fn: (value: T) => T,
  ): Promise<T>;
  /** Atomic global call-id dedupe and one nonterminal call per binding; a nonterminal claim needs a ready binding. */
  claimCall<T extends RecordValue>(
    value: T & { bindingId: string; terminal: boolean },
  ): Promise<boolean>;
  saveSetupKey(
    setupId: string,
    bindingId: string,
    sealed: string,
  ): Promise<void>;
  close(): Promise<void>;
}
export class MemoryStore implements Store {
  private readonly rows = new Map<Collection, Map<string, RecordValue>>();
  private table(c: Collection) {
    let rows = this.rows.get(c);
    if (!rows) {
      rows = new Map();
      this.rows.set(c, rows);
    }
    return rows;
  }
  async transaction<T>(requested: RecordKey[], fn: (tx: StoreTransaction) => T): Promise<T> {
    const keys = sortedKeys(requested);
    const values = new Map(keys.map(key => [`${key.collection}:${key.id}`, structuredClone(this.table(key.collection).get(key.id))]));
    const { tx, writes } = transactionView(keys, values);
    const result = fn(tx);
    if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('async_transaction_not_allowed');
    // Match the persistent uniqueness constraints before committing any write.
    const bindings = new Map(this.table('bindings'));
    for (const { key, value } of writes.values()) if (key.collection === 'bindings') {
      if (value) bindings.set(key.id, value); else bindings.delete(key.id);
    }
    const instances = new Set<string>(); const webhooks = new Set<string>();
    for (const binding of bindings.values()) {
      if (binding.status === 'disconnected') continue;
      const pairing = binding.pairing as { appInstanceId?: string; webhookDigest?: string } | undefined;
      if (pairing?.appInstanceId) {
        if (instances.has(pairing.appInstanceId)) throw new Error('pairing_conflict');
        instances.add(pairing.appInstanceId);
      }
      if (pairing?.webhookDigest) {
        if (webhooks.has(pairing.webhookDigest)) throw new Error('pairing_conflict');
        webhooks.add(pairing.webhookDigest);
      }
    }
    for (const { key, value } of writes.values()) {
      if (value) this.table(key.collection).set(key.id, value); else this.table(key.collection).delete(key.id);
    }
    return structuredClone(result);
  }
  async get<T extends RecordValue>(c: Collection, id: string) {
    return structuredClone(this.table(c).get(id)) as T | undefined;
  }
  async put<T extends RecordValue>(c: Collection, v: T) {
    this.table(c).set(v.id, structuredClone(v));
  }
  async list<T extends RecordValue>(c: Collection) {
    return structuredClone([...this.table(c).values()]) as T[];
  }
  async openCalls<T extends RecordValue>() {
    return structuredClone(
      [...this.table("calls").values()].filter((c) => c.terminal === false),
    ) as T[];
  }
  async callbackSeen(digest: string) {
    return [...this.table("calls").values()].some(
      (c) =>
        Array.isArray(c.callbackDigests) && c.callbackDigests.includes(digest),
    );
  }
  async delete(c: Collection, id: string) {
    this.table(c).delete(id);
  }
  async mutate<T extends RecordValue>(
    c: Collection,
    id: string,
    fn: (value: T) => T,
  ) {
    const value = this.table(c).get(id);
    if (!value) throw new Error("record_missing");
    const result = fn(structuredClone(value) as T);
    this.table(c).set(id, structuredClone(result));
    return structuredClone(result);
  }
  async claimCall<T extends RecordValue>(
    v: T & { bindingId: string; terminal: boolean },
  ) {
    if (
      this.table("calls").has(v.id) ||
      (!v.terminal &&
        (this.table("bindings").get(v.bindingId)?.status !== "ready" ||
         this.table("bindings").get(v.bindingId)?.kindroidBlockedTurnId ||
         this.table("bindings").get(v.bindingId)?.activeCallId)) ||
      [...this.table("calls").values()].some(
        (row) => row.bindingId === v.bindingId && row.terminal === false,
      )
    )
      return false;
    if(!v.terminal)this.table('bindings').get(v.bindingId)!.activeCallId=v.id;
    await this.put("calls", v);
    return true;
  }
  async saveSetupKey(setupId: string, bindingId: string, sealed: string) {
    const b = this.table("bindings").get(bindingId);
    const s = this.table("setups").get(setupId);
    if (
      !b ||
      !s ||
      s.bindingId !== bindingId ||
      ["disconnecting", "disconnected"].includes(String(b.status))
    )
      throw new Error("connection_disabled");
    s.pendingKey = sealed;
  }
  async close() {}
}
export class PostgresStore implements Store {
  private lock: PoolClient | undefined;
  private available = true;
  private closing = false;
  private lossListeners: Array<() => void> = [];
  constructor(private readonly pool: Pool) {
    // pg evicts failed idle connections. Handle the event so driver internals and
    // connection options can never reach an uncaught-error dump.
    pool.on("error", () => {});
  }
  onLoss(listener: () => void) {
    this.lossListeners.push(listener);
  }
  private assertAvailable() {
    if (!this.available || this.closing) throw new Error("store_unavailable");
  }

  static async connect(url: string) {
    const s = new PostgresStore(new Pool({ connectionString: url, max: 5 }));
    try {
      await s.initialize();
      return s;
    } catch (error) {
      await s.close();
      throw error;
    }
  }
  private async initialize() {
    // Dedicated session lock prevents overlapping connector processes from stealing relay ownership.
    this.lock = await this.pool.connect();
    this.lock.on("error", () => {
      if (this.closing) return;
      this.available = false;
      for (const listener of this.lossListeners) listener();
    });
    const lock = await this.lock.query(
      "SELECT pg_try_advisory_lock(183746, 22942) AS acquired",
    );
    if (!lock.rows[0]?.acquired) throw new Error("connector_already_running");
    try {
      const schema = await this.pool.query("SELECT version FROM kindroid_connector_schema WHERE singleton=true");
      if (schema.rows[0]?.version !== CONNECTOR_SCHEMA_VERSION) throw new Error("schema_version_mismatch");
    } catch (error) {
      if (error instanceof Error && error.message === "schema_version_mismatch") throw error;
      throw new Error("schema_migration_required");
    }
  }
  async transaction<T>(requested: RecordKey[], fn: (tx: StoreTransaction) => T): Promise<T> {
    this.assertAvailable();
    const keys = sortedKeys(requested);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout='10s'");
      const values = new Map<string, RecordValue | undefined>();
      for (const key of keys) {
        const name = `${key.collection}:${key.id}`;
        // Also lock absent records: two workers cannot both observe a missing
        // turn/callback and each authorize the same external side effect.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 771293))', [name]);
        const row = await client.query('SELECT data FROM kindroid_connector_records WHERE collection=$1 AND id=$2 FOR UPDATE', [key.collection, key.id]);
        values.set(name, row.rows[0]?.data);
      }
      const { tx, writes } = transactionView(keys, values);
      const result = fn(tx);
      if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('async_transaction_not_allowed');
      this.assertAvailable();
      for (const { key, value } of writes.values()) {
        if (value) await client.query('INSERT INTO kindroid_connector_records(collection,id,data) VALUES($1,$2,$3) ON CONFLICT(collection,id) DO UPDATE SET data=EXCLUDED.data', [key.collection, key.id, JSON.stringify(value)]);
        else await client.query('DELETE FROM kindroid_connector_records WHERE collection=$1 AND id=$2', [key.collection, key.id]);
      }
      this.assertAvailable();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK'); throw error;
    } finally { client.release(); }
  }
  async get<T extends RecordValue>(c: Collection, id: string) {
    this.assertAvailable();
    const r = await this.pool.query(
      "SELECT data FROM kindroid_connector_records WHERE collection=$1 AND id=$2",
      [c, id],
    );
    return r.rows[0]?.data as T | undefined;
  }
  async put<T extends RecordValue>(c: Collection, v: T) {
    this.assertAvailable();
    await this.pool.query(
      "INSERT INTO kindroid_connector_records(collection,id,data) VALUES($1,$2,$3) ON CONFLICT(collection,id) DO UPDATE SET data=EXCLUDED.data",
      [c, v.id, JSON.stringify(v)],
    );
  }
  async list<T extends RecordValue>(c: Collection) {
    this.assertAvailable();
    const r = await this.pool.query(
      "SELECT data FROM kindroid_connector_records WHERE collection=$1",
      [c],
    );
    return r.rows.map((row) => row.data as T);
  }
  async openCalls<T extends RecordValue>() {
    this.assertAvailable();
    // Matches the kindroid_one_active_call partial index predicate.
    const r = await this.pool.query(
      "SELECT data FROM kindroid_connector_records WHERE collection='calls' AND data->>'terminal'='false'",
    );
    return r.rows.map((row) => row.data as T);
  }
  async callbackSeen(digest: string) {
    this.assertAvailable();
    const r = await this.pool.query(
      "SELECT 1 FROM kindroid_connector_records WHERE collection='calls' AND data->'callbackDigests' ? $1 LIMIT 1",
      [digest],
    );
    return r.rowCount === 1;
  }
  async delete(c: Collection, id: string) {
    this.assertAvailable();
    await this.pool.query(
      "DELETE FROM kindroid_connector_records WHERE collection=$1 AND id=$2",
      [c, id],
    );
  }
  async mutate<T extends RecordValue>(
    c: Collection,
    id: string,
    fn: (value: T) => T,
  ) {
    this.assertAvailable();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const row = await client.query(
        "SELECT data FROM kindroid_connector_records WHERE collection=$1 AND id=$2 FOR UPDATE",
        [c, id],
      );
      if (!row.rows[0]) throw new Error("record_missing");
      const next = fn(row.rows[0].data as T);
      await client.query(
        "UPDATE kindroid_connector_records SET data=$3 WHERE collection=$1 AND id=$2",
        [c, id, JSON.stringify(next)],
      );
      await client.query("COMMIT");
      return next;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  async claimCall<T extends RecordValue>(
    v: T & { bindingId: string; terminal: boolean },
  ) {
    this.assertAvailable();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Hold the binding row so a disconnect cannot finish between this check and the insert;
      // a call claimed after the grant is revoked could never be cleaned up. Tombstones skip it.
      if (!v.terminal) {
        const b = await client.query(
          "SELECT data FROM kindroid_connector_records WHERE collection='bindings' AND id=$1 FOR UPDATE",
          [v.bindingId],
        );
        if (b.rows[0]?.data.status !== "ready" || b.rows[0]?.data.kindroidBlockedTurnId || b.rows[0]?.data.activeCallId) {
          await client.query("ROLLBACK");
          return false;
        }
      }
      const r = await client.query(
        "INSERT INTO kindroid_connector_records(collection,id,data) VALUES('calls',$1,$2) ON CONFLICT DO NOTHING RETURNING id",
        [v.id, JSON.stringify(v)],
      );
      if(r.rowCount===1&&!v.terminal)await client.query("UPDATE kindroid_connector_records SET data=jsonb_set(data,'{activeCallId}',$2::jsonb) WHERE collection='bindings' AND id=$1",[v.bindingId,JSON.stringify(v.id)]);
      await client.query("COMMIT");
      return r.rowCount === 1;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  async saveSetupKey(setupId: string, bindingId: string, sealed: string) {
    this.assertAvailable();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const row = await client.query(
        "SELECT data FROM kindroid_connector_records WHERE collection='bindings' AND id=$1 FOR SHARE",
        [bindingId],
      );
      if (
        !row.rows[0] ||
        ["disconnecting", "disconnected"].includes(row.rows[0].data.status)
      )
        throw new Error("connection_disabled");
      const r = await client.query(
        "UPDATE kindroid_connector_records SET data=jsonb_set(data,'{pendingKey}',$3::jsonb) WHERE collection='setups' AND id=$1 AND data->>'bindingId'=$2",
        [setupId, bindingId, JSON.stringify(sealed)],
      );
      if (r.rowCount !== 1) throw new Error("session_expired");
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    if (this.lock) {
      const lock = this.lock;
      this.lock = undefined;
      try {
        if (this.available)
          await lock.query("SELECT pg_advisory_unlock(183746,22942)");
      } catch {
        /* Connection loss already released its advisory lock. */
      } finally {
        lock.release(true);
      }
    }
    await this.pool.end();
  }
}
/** Serializes mutations for one local owner. Store's call constraints remain authoritative. */
export class Serial {
  private pending = new Map<string, Promise<unknown>>();
  async run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const before = this.pending.get(id) ?? Promise.resolve();
    const work = before.catch(() => {}).then(fn);
    this.pending.set(id, work);
    try {
      return await work;
    } finally {
      if (this.pending.get(id) === work) this.pending.delete(id);
    }
  }
}

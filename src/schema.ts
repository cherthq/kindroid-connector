import { Pool, type PoolClient } from 'pg';

export const CONNECTOR_SCHEMA_VERSION = 1;
const SCHEMA_V1 = `CREATE TABLE IF NOT EXISTS kindroid_connector_records (
   collection text NOT NULL CHECK (collection IN ('setups','bindings','calls','turns','callbacks')), id text NOT NULL,
   data jsonb NOT NULL, PRIMARY KEY(collection,id));
   CREATE UNIQUE INDEX IF NOT EXISTS kindroid_one_active_call ON kindroid_connector_records ((data->>'bindingId'))
   WHERE collection='calls' AND data->>'terminal'='false';
   CREATE INDEX IF NOT EXISTS kindroid_callback_digests ON kindroid_connector_records USING gin ((data->'callbackDigests'))
   WHERE collection='calls';
   CREATE UNIQUE INDEX IF NOT EXISTS kindroid_one_binding_per_line ON kindroid_connector_records ((data->>'projectId'), (data->>'lineId'))
   WHERE collection='bindings' AND data->>'status'<>'disconnected';
   CREATE UNIQUE INDEX IF NOT EXISTS kindroid_one_binding_per_app ON kindroid_connector_records ((data#>>'{pairing,appInstanceId}'))
   WHERE collection='bindings' AND data->>'status'<>'disconnected' AND data#>>'{pairing,appInstanceId}' IS NOT NULL;
   CREATE UNIQUE INDEX IF NOT EXISTS kindroid_one_binding_per_webhook ON kindroid_connector_records ((data#>>'{pairing,webhookDigest}'))
   WHERE collection='bindings' AND data->>'status'<>'disconnected' AND data#>>'{pairing,webhookDigest}' IS NOT NULL;
   ALTER TABLE kindroid_connector_records ENABLE ROW LEVEL SECURITY;
   REVOKE ALL ON kindroid_connector_records FROM PUBLIC;
   DO $$ BEGIN
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN EXECUTE 'REVOKE ALL ON kindroid_connector_records FROM anon'; END IF;
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE 'REVOKE ALL ON kindroid_connector_records FROM authenticated'; END IF;
   END $$;
CREATE TABLE IF NOT EXISTS kindroid_connector_schema (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), version integer NOT NULL);
ALTER TABLE kindroid_connector_schema ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON kindroid_connector_schema FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN EXECUTE 'REVOKE ALL ON kindroid_connector_schema FROM anon'; END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE 'REVOKE ALL ON kindroid_connector_schema FROM authenticated'; END IF;
END $$;
INSERT INTO kindroid_connector_schema(singleton,version) VALUES(true,1)
ON CONFLICT(singleton) DO NOTHING;`;

/** Explicit migration only. The runtime never creates or alters its own schema. */
export async function migrateConnectorDatabase(url: string): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 1 });
  pool.on('error', () => {});
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    const existing = await client.query("SELECT to_regclass('kindroid_connector_schema') AS table_name");
    if (existing.rows[0]?.table_name) {
      const current = await client.query('SELECT version FROM kindroid_connector_schema WHERE singleton=true');
      if (current.rows[0]?.version === CONNECTOR_SCHEMA_VERSION) return;
      throw new Error('schema_version_mismatch');
    }
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout='30s'");
    // A schema-changing migration must not overlap a running line holder. A
    // current-version no-op above is safe while a service is already running.
    const lock = await client.query('SELECT pg_try_advisory_xact_lock(183746,22942) AS acquired');
    if (!lock.rows[0]?.acquired) throw new Error('connector_already_running');
    await client.query(SCHEMA_V1);
    await client.query('COMMIT');
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client?.release(); await pool.end();
  }
}

import { migrateConnectorDatabase } from './schema.js';

try {
  const database = process.env.DATABASE_URL;
  if (!database) throw new Error('database_url_required');
  await migrateConnectorDatabase(database);
  process.stdout.write('Kindroid connector database schema is ready.\n');
} catch (error) {
  const known = new Set(['database_url_required', 'schema_version_mismatch', 'connector_already_running']);
  const code = error instanceof Error && known.has(error.message) ? error.message : 'database_migration_failed';
  // Never print a database URL, driver connection options or raw SQL errors.
  process.stderr.write(`${code}\n`); process.exitCode = 1;
}

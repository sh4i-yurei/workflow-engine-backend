import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DBOS } from '@dbos-inc/dbos-sdk';
import pg from 'pg';
import { APPLICATION_NAME, APPLICATION_VERSION } from '../db/application.ts';
import { migrationDirectory, readSchemaVersion } from '../db/schema-version.ts';

export async function startEngine({ databaseUrl, migrationsDir }: { databaseUrl: string; migrationsDir?: string }): Promise<void> {
  const migrations = migrationDirectory(migrationsDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations'));
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  let version: number | null;
  try { version = await readSchemaVersion(client); }
  finally { await client.end(); }
  if (version !== migrations.expected) {
    throw new Error(`schema version ${version ?? 'none'} does not match the version this build expects, ${migrations.expected}; run the migration command first`);
  }
  DBOS.setConfig({ name: APPLICATION_NAME, applicationVersion: APPLICATION_VERSION, systemDatabaseUrl: databaseUrl, runMigrations: false });
  await DBOS.launch();
}

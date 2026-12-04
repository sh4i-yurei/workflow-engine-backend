import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DBOS } from '@dbos-inc/dbos-sdk';
import pg from 'pg';
import { readSchemaVersion, type MigrationDirectory } from './schema-version.ts';

export class MigrationFailure extends Error {
  readonly file: string;
  readonly lastApplied: number;
  constructor(file: string, lastApplied: number, cause: Error) {
    super(cause.message);
    this.file = file;
    this.lastApplied = lastApplied;
  }
}
export class NewerSchema extends Error {}

export async function migrateDatabase(url: string, migrations: MigrationDirectory): Promise<number> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    let version = (await readSchemaVersion(client)) ?? 0;
    if (version > migrations.expected) {
      throw new NewerSchema(`database schema version ${version} is newer than this build's migrations, ${migrations.expected}`);
    }
    await DBOS.migrate(url);
    for (const file of migrations.files) {
      if (file.number <= version) continue;
      try {
        await client.query('BEGIN');
        await client.query(readFileSync(path.join(migrations.directory, file.name), 'utf8'));
        await client.query('INSERT INTO engine.schema_version (version, name) VALUES ($1, $2)', [file.number, file.name]);
        await client.query('COMMIT');
        version = file.number;
      } catch (error) {
        throw new MigrationFailure(file.name, version, error as Error);
      }
    }
    return version;
  } finally { await client.end(); }
}

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrationDatabaseUrl, InputError } from '../db/connection.ts';
import { migrationDirectory } from '../db/schema-version.ts';
import { migrateDatabase, MigrationFailure, NewerSchema } from '../db/migrate.ts';

async function main(): Promise<void> {
  try {
    const url = migrationDatabaseUrl();
    const directory = migrationDirectory(process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations'));
    const version = await migrateDatabase(url, directory);
    console.log(`schema version ${version}`);
  } catch (error) {
    if (error instanceof InputError) {
      console.error(error.message);
      process.exitCode = 2;
    } else if (error instanceof MigrationFailure) {
      console.error(`migration ${error.file} failed: ${error.message}`);
      console.log(`schema version ${error.lastApplied}`);
      process.exitCode = 1;
    } else if (error instanceof NewerSchema) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      console.error(`migrate failed: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}

await main();

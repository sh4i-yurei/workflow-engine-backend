import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { InputError } from './connection.ts';

export interface MigrationFile { name: string; number: number; }
export interface MigrationDirectory { directory: string; files: MigrationFile[]; expected: number; }

export function migrationDirectory(directory: string): MigrationDirectory {
  const absolute = path.resolve(directory);
  if (!existsSync(absolute)) throw new InputError(`migrations directory ${absolute} not found`);
  const numbered: Record<number, MigrationFile> = {};
  for (const name of readdirSync(absolute).filter(name => /^\d{4}_.+\.sql$/.test(name))) {
    const number = Number(name.slice(0, 4));
    const previous = numbered[number];
    if (previous) throw new InputError(`migrations ${previous.name} and ${name} share number ${name.slice(0, 4)}`);
    numbered[number] = { name, number };
  }
  const files = Object.values(numbered);
  if (files.length === 0) throw new InputError(`no numbered migrations in ${absolute}`);
  return { directory: absolute, files, expected: files.at(-1)!.number };
}

export async function readSchemaVersion(client: pg.Client): Promise<number | null> {
  try {
    const result = await client.query<{ v: number | null }>('SELECT max(version) AS v FROM engine.schema_version');
    return result.rows[0]!.v;
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return null;
    throw error;
  }
}

import { readFileSync } from 'node:fs';
import path from 'node:path';

export class InputError extends Error {}

export interface DatabaseTarget { host: string; port: string; name: string }

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new InputError(`${name} is not set`);
  return value;
}

export function readCredential(name: string): string {
  const credentialError = `${name} credential not found in $CREDENTIALS_DIRECTORY`;
  let contents: string;
  try {
    contents = readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY!, name), 'utf8');
  } catch {
    throw new InputError(credentialError);
  }
  const value = contents.endsWith('\n') ? contents.slice(0, -1) : contents;
  if (!value) throw new InputError(credentialError);
  return value;
}

export function databaseTarget(): DatabaseTarget {
  return { host: required('ENGINE_DATABASE_HOST'), port: required('ENGINE_DATABASE_PORT'), name: required('ENGINE_DATABASE_NAME') };
}

export function databaseUrl(role: string, password: string, target: DatabaseTarget): string {
  return `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${target.host}:${target.port}/${encodeURIComponent(target.name)}`;
}

export function migrationDatabaseUrl(): string {
  const target = databaseTarget();
  return databaseUrl('engine_migrate', readCredential('engine-migrate-password'), target);
}

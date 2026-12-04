import { readFileSync } from 'node:fs';
import path from 'node:path';

export class InputError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new InputError(`${name} is not set`);
  return value;
}

export function migrationDatabaseUrl(): string {
  const host = required('ENGINE_DATABASE_HOST');
  const port = required('ENGINE_DATABASE_PORT');
  const database = required('ENGINE_DATABASE_NAME');
  const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
  const credentialError = 'engine-migrate-password credential not found in $CREDENTIALS_DIRECTORY';
  let contents: string;
  try {
    contents = readFileSync(path.join(credentialDirectory!, 'engine-migrate-password'), 'utf8');
  } catch {
    throw new InputError(credentialError);
  }
  const password = contents.endsWith('\n') ? contents.slice(0, -1) : contents;
  if (!password) throw new InputError(credentialError);
  return `postgresql://${encodeURIComponent('engine_migrate')}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

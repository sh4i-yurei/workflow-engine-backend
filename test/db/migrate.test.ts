import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startPostgres, type Database, type Server } from './postgres.ts';
import { startEngine } from '../../src/engine/start.ts';
import { DBOS } from '@dbos-inc/dbos-sdk';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
const fixtures = fileURLToPath(new URL('../fixtures/migrations/', import.meta.url));
const defaultRows = readdirSync(migrations).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort().map(name => [Number(name.slice(0, 4)), name]);
const defaultVersion = defaultRows.at(-1)![0];
let server: Server;
const dirs: string[] = [];
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function command(db: Database, directory?: string, env = db.cliEnv()) {
  return spawnSync(process.execPath, [cli, ...(directory === undefined ? [] : [directory])], { cwd: process.cwd(), env, encoding: 'utf8' });
}
function combined(which: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'engine-migrations-'));
  dirs.push(dir);
  for (const file of readdirSync(migrations)) cpSync(path.join(migrations, file), path.join(dir, file));
  for (const file of readdirSync(path.join(fixtures, which))) cpSync(path.join(fixtures, which, file), path.join(dir, file));
  return dir;
}
async function query(db: Database, sql: string) {
  const client = db.superuser();
  await client.connect();
  try { return (await client.query(sql)).rows; }
  finally { await client.end(); }
}

test('first migration and repeated command retain DBOS and version rows', async () => {
  const db = await server.database();
  const first = command(db);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trimEnd().split('\n').at(-1), `schema version ${defaultVersion}`);
  const tables = await query(db, "SELECT schemaname, tablename, tableowner FROM pg_tables WHERE schemaname IN ('dbos', 'engine') ORDER BY schemaname, tablename");
  assert.equal(tables.filter(row => row.schemaname === 'dbos').length, 14);
  assert.ok(tables.filter(row => row.schemaname === 'dbos').every(row => row.tableowner === 'engine_migrate'));
  assert.ok(tables.filter(row => row.schemaname === 'engine').some(row => row.tablename === 'schema_version'));
  assert.ok(tables.filter(row => row.schemaname === 'engine').every(row => row.tableowner === 'engine_migrate'));
  const versions = await query(db, 'SELECT version, name, applied_at FROM engine.schema_version ORDER BY version');
  assert.equal(versions.length, defaultRows.length);
  assert.deepEqual(versions.map(row => [row.version, row.name]), defaultRows);
  const second = command(db);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trimEnd().split('\n').at(-1), `schema version ${defaultVersion}`);
  assert.deepEqual(await query(db, 'SELECT version, name, applied_at FROM engine.schema_version ORDER BY version'), versions);
  assert.deepEqual(await query(db, "SELECT schemaname, tablename, tableowner FROM pg_tables WHERE schemaname IN ('dbos', 'engine') ORDER BY schemaname, tablename"), tables);
});

test('later migration gets default backup read and newer database is refused', async () => {
  const db = await server.database();
  const dir = combined('good');
  const first = command(db, dir);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trimEnd().split('\n').at(-1), 'schema version 900');
  const backup = db.client('engine_backup');
  await backup.connect();
  try { assert.equal((await backup.query('SELECT count(*) AS n FROM engine.later_table')).rows[0].n, '0'); }
  finally { await backup.end(); }
  const second = command(db);
  assert.equal(second.status, 1);
  assert.equal(second.stderr, `database schema version 900 is newer than this build's migrations, ${defaultVersion}\n`);
  assert.equal(second.stdout, '');
  assert.deepEqual((await query(db, 'SELECT version FROM engine.schema_version ORDER BY version')).map(row => row.version), [...defaultRows.map(row => row[0]), 900]);
});

test('failed file rolls back with its version and start refuses it', async () => {
  const db = await server.database();
  const dir = combined('broken');
  const result = command(db, dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /0900_broken\.sql/);
  assert.match(result.stderr, /division by zero/);
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), `schema version ${defaultVersion}`);
  assert.deepEqual((await query(db, 'SELECT version FROM engine.schema_version ORDER BY version')).map(row => row.version), defaultRows.map(row => row[0]));
  assert.equal((await query(db, "SELECT to_regclass('engine.half_made') AS t"))[0].t, null);
  await assert.rejects(startEngine({ databaseUrl: db.url('engine_runtime'), migrationsDir: dir }), { message: `schema version ${defaultVersion} does not match the version this build expects, 900; run the migration command first` });
  assert.equal(DBOS.isInitialized(), false);
});

test('credential without a trailing newline connects with the whole password', async () => {
  const db = await server.database();
  writeFileSync(path.join(db.credentialsDir, 'engine-migrate-password'), db.password('engine_migrate'));
  const result = command(db);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), `schema version ${defaultVersion}`);
  assert.deepEqual((await query(db, 'SELECT version, name FROM engine.schema_version ORDER BY version')).map(row => [row.version, row.name]), defaultRows);
});

test('failed version recording rolls back the whole migration file', async () => {
  const db = await server.database();
  const dir = combined('record-conflict');
  const result = command(db, dir);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'migration 0900_record_conflict.sql failed: duplicate key value violates unique constraint "schema_version_pkey"\n');
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), `schema version ${defaultVersion}`);
  assert.deepEqual((await query(db, 'SELECT version, name FROM engine.schema_version ORDER BY version')).map(row => [row.version, row.name]), defaultRows);
  assert.equal((await query(db, "SELECT to_regclass('engine.record_conflict') AS t"))[0].t, null);
});

test('stray file beside a numbered migration is ignored', async () => {
  const db = await server.database();
  const dir = combined('stray');
  const result = command(db, dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), `schema version ${defaultVersion}`);
  assert.deepEqual((await query(db, 'SELECT version, name FROM engine.schema_version ORDER BY version')).map(row => [row.version, row.name]), defaultRows);
});

test('wrong migration password is reported without disclosing either password', async () => {
  const db = await server.database();
  writeFileSync(path.join(db.credentialsDir, 'engine-migrate-password'), 'wrong-password\n');
  const result = command(db);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'migrate failed: password authentication failed for user "engine_migrate"\n');
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.includes(db.password('engine_migrate')), false);
  assert.equal(result.stderr.includes('wrong-password'), false);
});

test('foreign-owned engine schema denies the migration and start', async () => {
  const db = await server.database();
  await query(db, 'CREATE SCHEMA engine');
  const result = command(db);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'migrate failed: permission denied for schema engine\n');
  await assert.rejects(startEngine({ databaseUrl: db.url('engine_runtime') }), { message: 'permission denied for schema engine' });
});

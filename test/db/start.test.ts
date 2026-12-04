import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DBOS } from '@dbos-inc/dbos-sdk';
import { startEngine } from '../../src/engine/start.ts';
import { startPostgres, type Database, type Server } from './postgres.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
const defaultRows = readdirSync(migrations).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort().map(name => [Number(name.slice(0, 4)), name]);
const defaultVersion = defaultRows.at(-1)![0];
let server: Server;
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); });
const workflow = DBOS.registerWorkflow(async (value: string) => DBOS.runStep(async () => `step:${value}`, { name: 'one-step' }), { name: 'one-workflow' });
function migrate(db: Database) {
  const result = spawnSync(process.execPath, [cli], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}
async function query(db: Database, sql: string) {
  const client = db.superuser(); await client.connect();
  try { return (await client.query(sql)).rows; } finally { await client.end(); }
}

test('first launch and second launch run a workflow without schema change', async () => {
  const db = await server.database();
  migrate(db);
  const tables = await query(db, "SELECT schemaname, tablename, tableowner FROM pg_tables WHERE schemaname IN ('dbos', 'engine') ORDER BY schemaname, tablename");
  try {
    await startEngine({ databaseUrl: db.url('engine_runtime') });
    const handle = await DBOS.startWorkflow(workflow)('a');
    assert.equal(await handle.getResult(), 'step:a');
    const status = await DBOS.getWorkflowStatus(handle.workflowID);
    assert.equal(status?.applicationVersion, '1');
    assert.equal(status?.applicationName, 'workflow-engine-backend');
  } finally { await DBOS.shutdown(); }
  try {
    await startEngine({ databaseUrl: db.url('engine_runtime') });
    const handle = await DBOS.startWorkflow(workflow)('b');
    assert.equal(await handle.getResult(), 'step:b');
  } finally { await DBOS.shutdown(); }
  assert.deepEqual(await query(db, 'SELECT version FROM engine.schema_version ORDER BY version'), defaultRows.map(row => ({ version: row[0] })));
  assert.deepEqual(await query(db, "SELECT schemaname, tablename, tableowner FROM pg_tables WHERE schemaname IN ('dbos', 'engine') ORDER BY schemaname, tablename"), tables);
});

test('missing DBOS tables stay missing with migration disabled and later launch works', async () => {
  const broken = await server.database();
  migrate(broken);
  await query(broken, 'DROP SCHEMA dbos CASCADE');
  await query(broken, 'CREATE SCHEMA dbos AUTHORIZATION engine_migrate');
  await assert.rejects(startEngine({ databaseUrl: broken.url('engine_migrate') }), /configured with runMigrations disabled/);
  assert.deepEqual(await query(broken, "SELECT tablename FROM pg_tables WHERE schemaname = 'dbos'"), []);
  try { await DBOS.shutdown(); } catch { /* A refused launch may leave DBOS uninitialized. */ }
  const good = await server.database(); migrate(good);
  try {
    await startEngine({ databaseUrl: good.url('engine_runtime') });
    const handle = await DBOS.startWorkflow(workflow)('c');
    assert.equal(await handle.getResult(), 'step:c');
  } finally { await DBOS.shutdown(); }
});

test('newer, absent, and empty schema versions reject before DBOS initialization', async () => {
  const newer = await server.database(); migrate(newer);
  await query(newer, "INSERT INTO engine.schema_version (version, name) VALUES (900, 'x')");
  await assert.rejects(startEngine({ databaseUrl: newer.url('engine_runtime') }), { message: `schema version 900 does not match the version this build expects, ${defaultVersion}; run the migration command first` });
  assert.equal(DBOS.isInitialized(), false);
  const absent = await server.database();
  await assert.rejects(startEngine({ databaseUrl: absent.url('engine_runtime') }), { message: `schema version none does not match the version this build expects, ${defaultVersion}; run the migration command first` });
  assert.equal(DBOS.isInitialized(), false);
  const empty = await server.database(); migrate(empty);
  await query(empty, 'DELETE FROM engine.schema_version');
  await assert.rejects(startEngine({ databaseUrl: empty.url('engine_runtime') }), { message: `schema version none does not match the version this build expects, ${defaultVersion}; run the migration command first` });
  assert.equal(DBOS.isInitialized(), false);
});

test('wrong runtime password rejects without initializing DBOS', async () => {
  const db = await server.database(); migrate(db);
  const url = db.url('engine_runtime').replace(encodeURIComponent(db.password('engine_runtime')), 'wrong-password');
  await assert.rejects(startEngine({ databaseUrl: url }), { message: 'password authentication failed for user "engine_runtime"' });
  assert.equal(DBOS.isInitialized(), false);
});

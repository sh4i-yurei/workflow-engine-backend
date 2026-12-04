import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startPostgres, type Server } from './postgres.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
let server: Server;
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); });

test('migration grants only the intended existing privileges', async () => {
  const db = await server.database();
  const run = spawnSync(process.execPath, [cli], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const admin = db.superuser(); await admin.connect();
  try {
    const { rows } = await admin.query("SELECT schemaname, tablename, has_table_privilege('engine_runtime', schemaname || '.' || tablename, 'SELECT') AS runtime_select, has_table_privilege('engine_runtime', schemaname || '.' || tablename, 'INSERT') AS runtime_insert, has_table_privilege('engine_runtime', schemaname || '.' || tablename, 'UPDATE') AS runtime_update, has_table_privilege('engine_runtime', schemaname || '.' || tablename, 'DELETE') AS runtime_delete, has_table_privilege('engine_backup', schemaname || '.' || tablename, 'SELECT') AS backup_select, has_table_privilege('engine_backup', schemaname || '.' || tablename, 'INSERT') AS backup_insert FROM pg_tables WHERE schemaname IN ('dbos','engine')");
    assert.equal(rows.filter(row => row.schemaname === 'dbos').length, 14);
    for (const row of rows) {
      assert.equal(row.runtime_select, true);
      assert.equal(row.runtime_insert, row.schemaname === 'dbos' || row.tablename !== 'schema_version');
      assert.equal(row.runtime_update, row.schemaname === 'dbos');
      assert.equal(row.runtime_delete, row.schemaname === 'dbos');
      assert.equal(row.backup_select, true);
      assert.equal(row.backup_insert, false);
    }
    const privileges = await admin.query("SELECT has_schema_privilege('engine_runtime','dbos','CREATE') AS dbos_create, has_schema_privilege('engine_runtime','engine','CREATE') AS engine_create, has_database_privilege('engine_runtime',current_database(),'CREATE') AS database_create, has_schema_privilege('engine_inbox','dbos','USAGE') AS inbox_dbos, has_schema_privilege('engine_inbox','engine','USAGE') AS inbox_engine");
    assert.deepEqual(Object.values(privileges.rows[0]), [false, false, false, false, false]);
  } finally { await admin.end(); }
  const runtime = db.client('engine_runtime'); await runtime.connect();
  try {
    for (const sql of ["INSERT INTO engine.schema_version VALUES (2, 'x')", "UPDATE engine.schema_version SET name = 'x'", 'DELETE FROM engine.schema_version', 'CREATE TABLE dbos.probe (id int)']) {
      await assert.rejects(runtime.query(sql), { code: '42501' });
    }
  } finally { await runtime.end(); }
});

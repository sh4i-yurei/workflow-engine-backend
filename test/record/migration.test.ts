import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startPostgres, type Server } from '../db/postgres.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
let server: Server;
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); });

test('default migration records the first two files and prints its highest version', async () => {
  const db = await server.database();
  const result = spawnSync(process.execPath, [cli], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const client = db.superuser(); await client.connect();
  try {
    const rows = (await client.query('SELECT version, name FROM engine.schema_version ORDER BY version')).rows;
    assert.deepEqual(rows.slice(0, 2).map(row => [row.version, row.name]), [[1, '0001_schemas_and_grants.sql'], [2, '0002_record.sql']]);
    assert.equal(result.stdout.trimEnd().split('\n').at(-1), `schema version ${rows.at(-1).version}`);
  } finally { await client.end(); }
});

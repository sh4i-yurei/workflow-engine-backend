import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DBOS } from '@dbos-inc/dbos-sdk';
import { startEngine } from '../../src/engine/start.ts';

const fixtures = fileURLToPath(new URL('../fixtures/migrations/', import.meta.url));
const url = 'postgresql://engine_runtime:x@127.0.0.1:1/engine';

test('default directory passes checks before connection', async () => {
  await assert.rejects(startEngine({ databaseUrl: url }), { message: 'connect ECONNREFUSED 127.0.0.1:1' });
  assert.equal(DBOS.isInitialized(), false);
});

test('invalid directories reject before connection', async () => {
  await assert.rejects(startEngine({ databaseUrl: url, migrationsDir: fixtures + 'none/' }), { message: `no numbered migrations in ${fixtures}none` });
  await assert.rejects(startEngine({ databaseUrl: url, migrationsDir: fixtures + 'missing' }), { message: `migrations directory ${fixtures}missing not found` });
  assert.equal(DBOS.isInitialized(), false);
});

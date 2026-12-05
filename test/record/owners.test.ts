import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { loadDomains, ownerFor, OwnerRefusal, type Domain, type Domains } from '../../src/owners/domains.ts';
import { recordOwner, readOwner, type Trigger } from '../../src/record/owners.ts';
import { createJob } from '../../src/record/record.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const domainsPath = fileURLToPath(new URL('../../config/domains.json', import.meta.url));
let server: Server;
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); });
async function database(): Promise<Database> {
  const db = await server.database();
  const result = spawnSync(process.execPath, [cli], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return db;
}
async function client(db: Database, role: 'engine_runtime' | 'engine_backup' = 'engine_runtime'): Promise<pg.Client> {
  const c = db.client(role); await c.connect(); return c;
}
async function admin(db: Database): Promise<pg.Client> {
  const c = db.superuser(); await c.connect(); return c;
}
async function job(c: pg.Client): Promise<string> {
  return withTransaction(c, tx => createJob(tx, { kind: 'build' }));
}
async function pgRefusal(action: Promise<unknown>, code: string, constraint?: string): Promise<void> {
  await assert.rejects(action, error => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { code?: string }).code, code);
    if (constraint) assert.equal((error as Error & { constraint?: string }).constraint, constraint);
    return true;
  });
}
function typeErrors(tx: Transaction, domains: Domains): void {
  // @ts-expect-error role triggers require a role
  void recordOwner(tx, 'j', { trigger: 'role' }, null);
  // @ts-expect-error Lab is not a domain
  void recordOwner(tx, 'j', { trigger: 'sponsor' }, { owner: 'service owner', of: 'Lab' });
  // @ts-expect-error asked jobs require their requester's owner
  void ownerFor(domains, { kind: 'asked' });
}
void typeErrors;

test('four stored owner shapes round-trip, absent row stays absent, and backup can read', async () => {
  const db = await database(), c = await client(db), b = await client(db, 'engine_backup'), a = await admin(db);
  try {
    const pairs: Array<[Trigger, Parameters<typeof recordOwner>[3]]> = [
      [{ trigger: 'sponsor' }, { owner: 'operator' }],
      [{ trigger: 'role', role: 'reviewer' }, { owner: 'project manager', of: 'Pong' }],
      [{ trigger: 'monitoring' }, { owner: 'service owner', of: 'Agent platform' }],
      [{ trigger: 'engine' }, null],
    ];
    for (const [trigger, owner] of pairs) {
      const id = await job(c);
      await withTransaction(c, tx => recordOwner(tx, id, trigger, owner));
      assert.deepEqual(await withTransaction(c, tx => readOwner(tx, id)), { trigger, owner });
    }
    const absent = await job(c);
    assert.equal(await withTransaction(c, tx => readOwner(tx, absent)), null);
    assert.equal((await b.query('SELECT count(*)::int AS n FROM engine.job_owners')).rows[0].n, 4);
    assert.deepEqual((await a.query("SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'engine_runtime' AND table_schema = 'engine' AND table_name = 'job_owners'")).rows.map(row => row.privilege_type).sort(), ['INSERT', 'SELECT']);
    assert.deepEqual((await a.query('SELECT version, name FROM engine.schema_version WHERE version = 6')).rows, [{ version: 6, name: '0006_owners.sql' }]);
  } finally { await c.end(); await b.end(); await a.end(); }
});

test('job and owner commit or roll back together', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const domains = loadDomains(domainsPath);
    const id = await withTransaction(c, async tx => {
      const created = await createJob(tx, { kind: 'build' });
      await recordOwner(tx, created, { trigger: 'ci' }, ownerFor(domains, { kind: 'system', system: 'openrig' }));
      return created;
    });
    assert.deepEqual(await withTransaction(c, tx => readOwner(tx, id)), { trigger: { trigger: 'ci' }, owner: { owner: 'service owner', of: 'Agent platform' } });
    let rolled = '';
    await assert.rejects(withTransaction(c, async tx => {
      rolled = await createJob(tx, { kind: 'build' });
      await recordOwner(tx, rolled, { trigger: 'ci' }, ownerFor(domains, { kind: 'system', system: 'printer' }));
    }), error => {
      assert.ok(error instanceof OwnerRefusal);
      assert.equal(error.name, 'OwnerRefusal');
      assert.equal(error.message, 'system printer is in no domain');
      return true;
    });
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.jobs WHERE id = $1', [rolled])).rows[0].n, 0);
  } finally { await c.end(); await a.end(); }
});

test('recordOwner preserves database check, key and foreign-key refusals', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await job(c);
    await pgRefusal(withTransaction(c, tx => recordOwner(tx, id, { trigger: 'ci' }, { owner: 'service owner', of: 'Lab' as Domain })), '23514', 'job_owners_check1');
    await pgRefusal(withTransaction(c, tx => recordOwner(tx, id, { trigger: 'schedule' }, { owner: 'project manager', of: '' })), '23514', 'job_owners_owner_of_check');
    await withTransaction(c, tx => recordOwner(tx, id, { trigger: 'sponsor' }, { owner: 'operator' }));
    await pgRefusal(withTransaction(c, tx => recordOwner(tx, id, { trigger: 'sponsor' }, { owner: 'operator' })), '23505', 'job_owners_pkey');
    await pgRefusal(withTransaction(c, tx => recordOwner(tx, '00000000-0000-7000-8000-000000000000', { trigger: 'sponsor' }, { owner: 'operator' })), '23503', 'job_owners_job_id_fkey');
  } finally { await c.end(); }
});

test('raw runtime inserts obey owner and trigger checks, and rows are append-only', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await job(c);
    const cases: Array<[string, string]> = [
      ["trigger, owner) VALUES ($1, 'role', 'operator'", 'job_owners_check'],
      ["trigger, trigger_role, owner) VALUES ($1, 'ci', 'reviewer', 'operator'", 'job_owners_check'],
      ["trigger, owner) VALUES ($1, 'human', 'operator'", 'job_owners_trigger_check'],
      ["trigger, owner) VALUES ($1, 'ci', 'integrator'", 'job_owners_owner_check'],
      ["trigger, owner, owner_of) VALUES ($1, 'ci', 'operator', 'Security'", 'job_owners_check1'],
      ["trigger, owner_of) VALUES ($1, 'ci', 'Security'", 'job_owners_check1'],
      ["trigger, owner) VALUES ($1, 'ci', 'project manager'", 'job_owners_check1'],
    ];
    for (const [fragment, constraint] of cases) {
      await pgRefusal(c.query(`INSERT INTO engine.job_owners (job_id, ${fragment})`, [id]), '23514', constraint);
    }
    await withTransaction(c, tx => recordOwner(tx, id, { trigger: 'ci' }, { owner: 'operator' }));
    await pgRefusal(c.query('UPDATE engine.job_owners SET owner = $1 WHERE job_id = $2', ['operator', id]), '42501');
    await pgRefusal(c.query('DELETE FROM engine.job_owners WHERE job_id = $1', [id]), '42501');
  } finally { await c.end(); }
});

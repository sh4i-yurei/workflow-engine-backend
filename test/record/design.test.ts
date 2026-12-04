import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createJob } from '../../src/record/record.ts';
import { addFact, type FactInput } from '../../src/record/facts.ts';
import { recordSpec, recordRunsOn, citeFacts, recordSkip, DesignRefusal, type Skip } from '../../src/record/design.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const missing = '00000000-0000-7000-8000-000000000000';
const fact: FactInput = { claim: 'c', type: 'behaviour', evidence: 'run', kind: 'design fact', project: 'Workflow engine backend', target: 'the test image', falseIf: 'f' };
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
async function job(c: pg.Client, kind: 'design' | 'build' = 'design'): Promise<string> {
  return withTransaction(c, tx => createJob(tx, { kind }));
}
async function add(c: pg.Client): Promise<string> { return withTransaction(c, tx => addFact(tx, fact)); }
async function spec(c: pg.Client, id: string, path = 'p.md', commit = 'abc1234'): Promise<number> {
  return withTransaction(c, tx => recordSpec(tx, id, { path, commit }));
}
async function machines(c: pg.Client, id: string, names: string[]): Promise<void> {
  return withTransaction(c, tx => recordRunsOn(tx, id, names));
}
async function cites(c: pg.Client, id: string, ids: string[]): Promise<void> {
  return withTransaction(c, tx => citeFacts(tx, id, ids));
}
async function skip(c: pg.Client, value: Skip): Promise<string> { return withTransaction(c, tx => recordSkip(tx, value)); }
async function pgRefusal(work: Promise<unknown>, code: string, constraint: string): Promise<void> {
  await assert.rejects(work, error => {
    assert.equal((error as pg.DatabaseError).code, code);
    assert.equal((error as pg.DatabaseError).constraint, constraint);
    return true;
  });
}
async function designRefusal(work: Promise<unknown>, message: string): Promise<void> {
  await assert.rejects(work, error => {
    assert.ok(error instanceof DesignRefusal);
    assert.equal(error.name, 'DesignRefusal');
    assert.equal(error.message, message);
    return true;
  });
}
async function waitForLock(observer: pg.Client, pid: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const result = await observer.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (result.rows[0]?.wait_event_type === 'Lock') return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('second client did not wait for a lock');
}

test('specs number within each job and database constraints refuse invalid writes', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await job(c), other = await job(c);
    assert.equal(await spec(c, id), 1);
    assert.equal(await spec(c, id, 'p.md', '0123456789abcdef0123456789abcdef01234567'), 2);
    assert.deepStrictEqual((await a.query('SELECT seq, path, commit FROM engine.job_specs WHERE job_id = $1 ORDER BY seq', [id])).rows, [
      { seq: 1, path: 'p.md', commit: 'abc1234' },
      { seq: 2, path: 'p.md', commit: '0123456789abcdef0123456789abcdef01234567' },
    ]);
    assert.equal(await spec(c, other), 1);
    await pgRefusal(spec(c, missing), '23503', 'job_specs_job_id_fkey');
    await pgRefusal(spec(c, id, 'p.md', 'abc123'), '23514', 'job_specs_commit_check');
    await pgRefusal(spec(c, id, '', 'abc1234'), '23514', 'job_specs_path_check');
  } finally { await c.end(); await a.end(); }
});

test('concurrent specs wait for the job lock and receive the next sequence', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const id = await job(a);
    assert.equal(await spec(a, id), 1);
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    let signal!: () => void;
    const held = new Promise<void>(resolve => { signal = resolve; });
    const first = withTransaction(a, async tx => { assert.equal(await recordSpec(tx, id, { path: 'p.md', commit: '1234567' }), 2); signal(); await hold; });
    await Promise.race([held, first]);
    const second = spec(b, id, 'p.md', '2345678');
    const checked = second.then(value => assert.equal(value, 3));
    await waitForLock(observer, pid);
    release();
    await first; await checked;
    assert.deepStrictEqual((await observer.query('SELECT seq FROM engine.job_specs WHERE job_id = $1 ORDER BY seq', [id])).rows.map(row => row.seq), [1, 2, 3]);
  } finally { release(); await Promise.allSettled([a.end(), b.end(), observer.end()]); }
});

test('machines are given once, nonempty, and database constraints preserve atomicity', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await job(c), empty = await job(c), invalid = await job(c), duplicate = await job(c);
    await machines(c, id, ['hub', 'engineserv']);
    const read = async (jobId: string) => (await a.query('SELECT machine FROM engine.job_runs_on WHERE job_id = $1 ORDER BY machine', [jobId])).rows.map(row => row.machine);
    assert.deepStrictEqual(await read(id), ['engineserv', 'hub']);
    await designRefusal(machines(c, empty, []), `job ${empty} needs at least one machine`);
    assert.deepStrictEqual(await read(empty), []);
    let ended!: Transaction;
    await withTransaction(c, async tx => { ended = tx; });
    await designRefusal(recordRunsOn(ended, empty, []), `job ${empty} needs at least one machine`);
    await machines(c, empty, ['hub']);
    assert.deepStrictEqual(await read(empty), ['hub']);
    await designRefusal(machines(c, id, ['web']), `job ${id} already has its machines`);
    assert.deepStrictEqual(await read(id), ['engineserv', 'hub']);
    await pgRefusal(machines(c, missing, ['hub']), '23503', 'job_runs_on_job_id_fkey');
    await pgRefusal(machines(c, invalid, ['Hub']), '23514', 'job_runs_on_machine_check');
    await pgRefusal(machines(c, duplicate, ['hub', 'hub']), '23505', 'job_runs_on_pkey');
    assert.deepStrictEqual(await read(duplicate), []);
  } finally { await c.end(); await a.end(); }
});

test('concurrent machine lists wait and the second is refused', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const id = await job(a);
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    let signal!: () => void;
    const held = new Promise<void>(resolve => { signal = resolve; });
    const first = withTransaction(a, async tx => { await recordRunsOn(tx, id, ['hub']); signal(); await hold; });
    await Promise.race([held, first]);
    const second = machines(b, id, ['web']);
    const checked = designRefusal(second, `job ${id} already has its machines`);
    await waitForLock(observer, pid);
    release(); await first; await checked;
    assert.deepStrictEqual((await observer.query('SELECT machine FROM engine.job_runs_on WHERE job_id = $1', [id])).rows.map(row => row.machine), ['hub']);
  } finally { release(); await Promise.allSettled([a.end(), b.end(), observer.end()]); }
});

test('citations insert atomically and expose database constraints', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await job(c), other = await job(c), f1 = await add(c), f2 = await add(c), f3 = await add(c);
    const read = async (jobId: string) => (await a.query('SELECT fact_id FROM engine.job_facts WHERE job_id = $1 ORDER BY fact_id', [jobId])).rows.map(row => row.fact_id);
    await cites(c, id, [f1, f2]);
    assert.deepStrictEqual(await read(id), [f1, f2].sort());
    await cites(c, id, []);
    assert.deepStrictEqual(await read(id), [f1, f2].sort());
    await pgRefusal(cites(c, id, [f1]), '23505', 'job_facts_pkey');
    await pgRefusal(cites(c, other, [f3, f3]), '23505', 'job_facts_pkey');
    assert.deepStrictEqual(await read(other), []);
    await pgRefusal(cites(c, id, [missing]), '23503', 'job_facts_fact_id_fkey');
    await pgRefusal(cites(c, missing, [f1]), '23503', 'job_facts_job_id_fkey');
  } finally { await c.end(); await a.end(); }
});

test('skips retain all fields and reject invalid rows', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const designJob = await job(c), target = await job(c, 'build');
    const value: Skip = { designJob, rule: 4, job: target, subject: 'abc1234', reason: 'decided by mail', approver: 'Operator' };
    const id = await skip(c, value);
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepStrictEqual((await a.query('SELECT design_job, rule, job_id, subject, reason, approver FROM engine.gate_skips WHERE id = $1', [id])).rows, [
      { design_job: designJob, rule: 4, job_id: target, subject: 'abc1234', reason: 'decided by mail', approver: 'Operator' },
    ]);
    await pgRefusal(skip(c, { ...value, rule: 9 as Skip['rule'] }), '23514', 'gate_skips_rule_check');
    for (const field of ['subject', 'reason', 'approver'] as const) {
      await pgRefusal(skip(c, { ...value, [field]: '' }), '23514', `gate_skips_${field}_check`);
    }
    await pgRefusal(skip(c, { ...value, designJob: missing }), '23503', 'gate_skips_design_job_fkey');
    await pgRefusal(skip(c, { ...value, job: missing }), '23503', 'gate_skips_job_id_fkey');
  } finally { await c.end(); await a.end(); }
});

async function invalidTypes(tx: Transaction): Promise<void> {
  // @ts-expect-error a rule is limited to one through eight
  await recordSkip(tx, { designJob: 'd', rule: 9, job: 'j', subject: 's', reason: 'r', approver: 'a' });
  // @ts-expect-error a spec needs a commit
  await recordSpec(tx, 'j', { path: 'p.md' });
  // @ts-expect-error machines must be an array
  await recordRunsOn(tx, 'j', 'hub');
}
void invalidTypes;

test('runtime grants remain append-only and backup can read new tables', async () => {
  const db = await database(), c = await client(db), a = await admin(db), backup = await client(db, 'engine_backup');
  try {
    const id = await job(c), f = await add(c);
    await spec(c, id); await machines(c, id, ['hub']); await cites(c, id, [f]);
    await skip(c, { designJob: id, rule: 4, job: id, subject: id, reason: 'r', approver: 'Operator' });
    for (const sql of [
      "UPDATE engine.job_specs SET path = 'q.md'",
      'DELETE FROM engine.job_runs_on',
      'DELETE FROM engine.job_facts',
      "UPDATE engine.gate_skips SET reason = 'x'",
    ]) await assert.rejects(c.query(sql), error => { assert.equal((error as pg.DatabaseError).code, '42501'); return true; });
    for (const table of ['job_specs', 'job_runs_on', 'job_facts', 'gate_skips']) {
      assert.equal((await backup.query(`SELECT count(*)::int AS n FROM engine.${table}`)).rows[0].n, 1);
      assert.deepStrictEqual((await a.query("SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'engine_runtime' AND table_schema = 'engine' AND table_name = $1 ORDER BY privilege_type", [table])).rows.map(row => row.privilege_type), ['INSERT', 'SELECT']);
    }
    assert.deepStrictEqual((await a.query('SELECT version, name FROM engine.schema_version WHERE version = 8')).rows, [{ version: 8, name: '0008_design.sql' }]);
  } finally { await c.end(); await a.end(); await backup.end(); }
});

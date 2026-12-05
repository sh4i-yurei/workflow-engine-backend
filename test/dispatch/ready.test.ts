import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createJob, currentState, jobHistory, moveJob, type JobState } from '../../src/record/record.ts';
import { recordOwner } from '../../src/record/owners.ts';
import { addLink, type LinkKind } from '../../src/record/links.ts';
import type { Owner } from '../../src/owners/domains.ts';
import { claimJob, DispatchRefusal, readyJobs, recordPlan, recordTouches, type Plan, type Touch } from '../../src/dispatch/ready.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const standard: Plan = { class: 'standard', priority: 'P2', size: 'Feature', notBefore: null };
const pm = (of: string): Owner => ({ owner: 'project manager', of });
const missing = '019b1450-7077-7000-8000-000000000000';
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
async function admin(db: Database): Promise<pg.Client> { const c = db.superuser(); await c.connect(); return c; }
async function create(c: pg.Client, owner?: Owner, plan?: Plan | null, kind: 'build' | 'gate' = 'build'): Promise<string> {
  return withTransaction(c, async tx => {
    const id = await createJob(tx, { kind });
    if (owner) await recordOwner(tx, id, { trigger: 'engine' }, owner);
    if (plan) await recordPlan(tx, id, plan);
    return id;
  });
}
async function plan(c: pg.Client, id: string, value: Plan): Promise<number> { return withTransaction(c, tx => recordPlan(tx, id, value)); }
async function touches(c: pg.Client, id: string, value: Touch[]): Promise<void> { return withTransaction(c, tx => recordTouches(tx, id, value)); }
async function move(c: pg.Client, id: string, state: JobState, reason?: string) { return withTransaction(c, tx => moveJob(tx, id, state, reason)); }
async function link(c: pg.Client, from: string, to: string, kind: LinkKind): Promise<void> { await withTransaction(c, tx => addLink(tx, { from, to, kind })); }
async function ready(c: pg.Client, owner: Owner): Promise<string[]> { return withTransaction(c, tx => readyJobs(tx, owner)); }
async function claim(c: pg.Client, owner: Owner) { return withTransaction(c, tx => claimJob(tx, owner)); }
async function pgError(work: Promise<unknown>, code: string, constraint: string): Promise<void> {
  await assert.rejects(work, error => { const e = error as { code?: string; constraint?: string }; assert.equal(e.code, code); assert.equal(e.constraint, constraint); return true; });
}
async function dispatchError(work: Promise<unknown>, message: string): Promise<void> {
  await assert.rejects(work, error => { assert.ok(error instanceof DispatchRefusal); assert.equal(error.name, 'DispatchRefusal'); assert.equal(error.message, message); return true; });
}
async function waitForLock(observer: pg.Client, pid: number, event?: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const row = (await observer.query('SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0];
    if (row?.wait_event_type === 'Lock' && (!event || row.wait_event === event)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`backend ${pid} did not wait for ${event ?? 'a lock'}`);
}
function latch(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test('1 plan sequences, values and missing job foreign key', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await create(c);
    assert.equal(await plan(c, id, { class: 'standard', priority: 'P2', size: 'Fix', notBefore: null }), 1);
    assert.equal(await plan(c, id, { class: 'fixed date', dueOn: '2026-12-20', priority: 'P1', size: 'Feature', notBefore: new Date('2026-12-05T00:00:00Z') }), 2);
    assert.equal(await plan(c, id, { class: 'critical', priority: 'P3', size: 'Architecture', notBefore: null }), 3);
    const rows = (await a.query('SELECT seq, class, due_on::text AS due_on, priority, size, not_before FROM engine.job_plans WHERE job_id = $1 ORDER BY seq', [id])).rows;
    assert.deepEqual(rows.map(r => ({ ...r, not_before: r.not_before?.toISOString() ?? null })), [
      { seq: 1, class: 'standard', due_on: null, priority: 'P2', size: 'Fix', not_before: null },
      { seq: 2, class: 'fixed date', due_on: '2026-12-20', priority: 'P1', size: 'Feature', not_before: '2026-12-05T00:00:00.000Z' },
      { seq: 3, class: 'critical', due_on: null, priority: 'P3', size: 'Architecture', not_before: null },
    ]);
    assert.equal(await plan(c, await create(c), standard), 1);
    await pgError(plan(c, missing, standard), '23503', 'job_plans_job_id_fkey');
  } finally { await c.end(); await a.end(); }
});

test('2 plan constraints reject missing and surplus dates and invalid priority', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await create(c);
    await pgError(plan(c, id, { class: 'fixed date', priority: 'P1', size: 'Fix', notBefore: null } as Plan), '23514', 'job_plans_check');
    await pgError(plan(c, id, { class: 'standard', dueOn: '2026-12-20', priority: 'P1', size: 'Fix', notBefore: null } as Plan), '23514', 'job_plans_check');
    await pgError(plan(c, id, { class: 'standard', priority: 'P0', size: 'Fix', notBefore: null } as unknown as Plan), '23514', 'job_plans_priority_check');
  } finally { await c.end(); }
});

test('3 plan writers serialize on the job row', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db), hold = latch(), held = latch();
  try {
    const id = await create(a, undefined, standard);
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const first = withTransaction(a, async tx => { assert.equal(await recordPlan(tx, id, standard), 2); held.release(); await hold.promise; });
    await Promise.race([held.promise, first]);
    const second = withTransaction(b, tx => recordPlan(tx, id, standard));
    const check = second.then(value => assert.equal(value, 3));
    await waitForLock(observer, pid); hold.release(); await first; await check;
    assert.deepEqual((await observer.query('SELECT seq FROM engine.job_plans WHERE job_id = $1 ORDER BY seq', [id])).rows.map(r => r.seq), [1, 2, 3]);
  } finally { hold.release(); await a.end(); await b.end(); await observer.end(); }
});

test('4 touches are fixed once written or the job leaves open', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await create(c), empty = await create(c), running = await create(c), dropped = await create(c);
    const entries: Touch[] = [{ kind: 'path', value: 'o/r:src/a.ts' }, { kind: 'decision', value: 'Workflow engine backend#22' }, { kind: 'machine', value: 'engineserv' }];
    await touches(c, id, entries);
    const read = async (jobId: string) => (await a.query('SELECT kind, value FROM engine.job_touches WHERE job_id = $1 ORDER BY kind, value', [jobId])).rows;
    assert.deepEqual(await read(id), [...entries].sort((x, y) => x.kind.localeCompare(y.kind)));
    await touches(c, empty, []); assert.deepEqual(await read(empty), []);
    await touches(c, empty, [{ kind: 'machine', value: 'hub' }]); assert.deepEqual(await read(empty), [{ kind: 'machine', value: 'hub' }]);
    await dispatchError(touches(c, missing, []), `job ${missing} does not exist`);
    await move(c, running, 'running'); await dispatchError(touches(c, running, []), `job ${running} is running, so its touches are fixed`);
    await move(c, dropped, 'dropped', 'gone'); await dispatchError(touches(c, dropped, []), `job ${dropped} is dropped, so its touches are fixed`);
    await dispatchError(touches(c, id, []), `job ${id} already has its touches`); assert.deepEqual(await read(id), [...entries].sort((x, y) => x.kind.localeCompare(y.kind)));
  } finally { await c.end(); await a.end(); }
});

test('5 touch constraints and duplicate rollback', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    for (const touch of [{ kind: 'path', value: '/abs/path' }, { kind: 'path', value: 'repo:src/x' }, { kind: 'decision', value: 'note#0' }, { kind: 'machine', value: 'Hub' }] as Touch[]) {
      await pgError(touches(c, await create(c), [touch]), '23514', 'job_touches_check');
    }
    await pgError(touches(c, await create(c), [{ kind: 'disk', value: 'x' } as unknown as Touch]), '23514', 'job_touches_kind_check');
    const id = await create(c), pair: Touch = { kind: 'path', value: 'o/r:src/a.ts' };
    await pgError(touches(c, id, [pair, pair]), '23505', 'job_touches_pkey');
    assert.deepEqual((await a.query('SELECT kind, value FROM engine.job_touches WHERE job_id = $1', [id])).rows, []);
  } finally { await c.end(); await a.end(); }
});

test('6 concurrent touch writers serialize', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db), hold = latch(), held = latch();
  try {
    const id = await create(a), pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const first = withTransaction(a, async tx => { await recordTouches(tx, id, [{ kind: 'machine', value: 'hub' }]); held.release(); await hold.promise; });
    await Promise.race([held.promise, first]);
    const second = withTransaction(b, tx => recordTouches(tx, id, [{ kind: 'machine', value: 'web' }]));
    const check = dispatchError(second, `job ${id} already has its touches`);
    await waitForLock(observer, pid); hold.release(); await first; await check;
    assert.deepEqual((await observer.query('SELECT kind, value FROM engine.job_touches WHERE job_id = $1', [id])).rows, [{ kind: 'machine', value: 'hub' }]);
  } finally { hold.release(); await a.end(); await b.end(); await observer.end(); }
});

test('7 ready list excludes missing plans, future plans, ancestors, blockers and gates', async () => {
  const db = await database(), c = await client(db);
  try {
    const R = pm('R'), T = pm('T'), future: Plan = { ...standard, notBefore: new Date('2099-01-01T00:00:00Z') };
    const r1 = await create(c, R, standard); await create(c, R);
    await create(c, R, future); const r4 = await create(c, R, { ...standard, notBefore: new Date('2000-01-01T00:00:00Z') });
    const r5 = await create(c, R, standard), r5p = await create(c, R, future); await link(c, r5, r5p, 'part of');
    const r6 = await create(c, R, standard), open = await create(c, T, standard); await link(c, open, r6, 'blocks');
    const r7 = await create(c, R, standard), done = await create(c, T, standard); await link(c, done, r7, 'blocks');
    await move(c, done, 'running'); await move(c, done, 'checking'); await move(c, done, 'done');
    const r8 = await create(c, R, standard), dropped = await create(c, T, standard); await link(c, dropped, r8, 'blocks'); await move(c, dropped, 'dropped', 'gone');
    await create(c, R, standard, 'gate'); const r10 = await create(c, R, standard); await move(c, r10, 'running'); await create(c, T, standard);
    assert.deepEqual(await ready(c, R), [r1, r4, r7]); assert.deepEqual(await ready(c, pm('Nobody')), []);
  } finally { await c.end(); }
});

test('8 running and checking touches conflict by exact value and folder path', async () => {
  const db = await database(), c = await client(db);
  try {
    const Q = pm('Q'), P = pm('P');
    const h1 = await create(c, Q, standard); await touches(c, h1, [{ kind: 'path', value: 'o/r:src/' }, { kind: 'machine', value: 'hub' }]); await move(c, h1, 'running');
    const h2 = await create(c, Q, standard); await touches(c, h2, [{ kind: 'decision', value: 'note#3' }, { kind: 'path', value: 'o/r:lib' }, { kind: 'path', value: 'o/r:docs/x.md' }]); await move(c, h2, 'running'); await move(c, h2, 'checking');
    const specs: Touch[] = [{ kind: 'path', value: 'o/r:src/a.ts' }, { kind: 'path', value: 'o/r:srcx/a.ts' }, { kind: 'path', value: 'o/r:lib.ts' }, { kind: 'path', value: 'o/r:docs/' }, { kind: 'decision', value: 'note#3' }, { kind: 'decision', value: 'note#30' }, { kind: 'machine', value: 'hub' }, { kind: 'machine', value: 'web' }];
    const ids: string[] = [];
    for (const spec of specs) { const id = await create(c, P, standard); ids.push(id); await touches(c, id, [spec]); }
    assert.deepEqual(await ready(c, P), [ids[1], ids[2], ids[5], ids[7]]);
    await move(c, h2, 'done'); assert.deepEqual(await ready(c, P), [ids[1], ids[2], ids[3], ids[4], ids[5], ids[7]]);
  } finally { await c.end(); }
});

test('9 sort uses latest plan, class, due date, priority, blocks, size, creation and id', async () => {
  const db = await database(), c = await client(db);
  try {
    const S = pm('S'), T = pm('T');
    const s2 = await create(c, S, { ...standard, priority: 'P1', size: 'Architecture' });
    const s1 = await create(c, S, { ...standard, size: 'Fix' }); await plan(c, s1, { ...standard, priority: 'P1' });
    const s3 = await create(c, S, { ...standard, priority: 'P1', size: 'Fix' });
    const s4 = await create(c, S, { ...standard, priority: 'P1', size: 'Architecture' });
    const f1 = await create(c, S, { class: 'fixed date', dueOn: '2026-12-20', priority: 'P1', size: 'Fix', notBefore: null });
    const f2 = await create(c, S, { class: 'fixed date', dueOn: '2026-12-10', priority: 'P3', size: 'Architecture', notBefore: null });
    const c1 = await create(c, S, { class: 'critical', priority: 'P3', size: 'Architecture', notBefore: null });
    const [s5, s6] = await withTransaction(c, async tx => {
      const x = await createJob(tx, { kind: 'build' }), y = await createJob(tx, { kind: 'build' });
      for (const id of [x, y]) { await recordOwner(tx, id, { trigger: 'engine' }, S); await recordPlan(tx, id, standard); }
      return [x, y];
    });
    const s7 = await create(c, S, standard);
    await link(c, s4, await create(c, T, standard), 'blocks');
    const closed = await create(c, T, standard); await link(c, s2, closed, 'blocks'); await move(c, closed, 'running'); await move(c, closed, 'checking'); await move(c, closed, 'done');
    const [x, y] = [s5, s6].sort();
    assert.deepEqual(await ready(c, S), [c1, f2, f1, s4, s3, s1, s2, x, y, s7]);
  } finally { await c.end(); }
});

test('10 claim follows order, opens attempts and matches null owner_of', async () => {
  const db = await database(), c = await client(db);
  try {
    const C = pm('C'), ca = await create(c, C, { ...standard, priority: 'P1' }), cb = await create(c, C, standard);
    const first = await claim(c, C); assert.equal(first?.jobId, ca); assert.ok(first?.attemptId);
    assert.equal(await withTransaction(c, tx => currentState(tx, ca)), 'running');
    assert.equal((await withTransaction(c, tx => jobHistory(tx, ca))).at(-1)?.attemptId, first?.attemptId);
    assert.equal((await claim(c, C))?.jobId, cb); assert.equal(await claim(c, C), null); assert.equal(await claim(c, pm('Nobody')), null);
    await create(c, C, { ...standard, priority: 'P1', size: 'Fix' });
    const o1 = await create(c, { owner: 'operator' }, standard);
    assert.equal((await claim(c, { owner: 'operator' }))?.jobId, o1);
    assert.equal(await claim(c, { owner: 'service owner', of: 'Security' }), null);
  } finally { await c.end(); }
});

test('11 blocked job is not claimed', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await create(c, pm('D'), standard), blocker = await create(c, pm('T'), standard);
    await link(c, blocker, id, 'blocks'); assert.equal(await claim(c, pm('D')), null);
    assert.equal(await withTransaction(c, tx => currentState(tx, id)), 'open');
  } finally { await c.end(); }
});

test('12 advisory lock serializes claims whose touches conflict', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db), hold = latch(), held = latch();
  try {
    const e1 = await create(a, pm('E'), standard), f1 = await create(a, pm('F'), standard);
    await touches(a, e1, [{ kind: 'path', value: 'o/r:src/x.ts' }]); await touches(a, f1, [{ kind: 'path', value: 'o/r:src/x.ts' }]);
    await b.query("SET lock_timeout = '10s'"); const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const first = withTransaction(a, async tx => { assert.equal((await claimJob(tx, pm('E')))?.jobId, e1); held.release(); await hold.promise; });
    await Promise.race([held.promise, first]);
    const second = withTransaction(b, tx => claimJob(tx, pm('F'))); const check = second.then(value => assert.equal(value, null));
    await waitForLock(observer, pid, 'advisory'); hold.release(); await first; await check;
    assert.equal(await withTransaction(a, tx => currentState(tx, e1)), 'running'); assert.equal(await withTransaction(a, tx => currentState(tx, f1)), 'open');
  } finally { hold.release(); await a.end(); await b.end(); await observer.end(); }
});

test('13 claim skips another transaction row lock without waiting', async () => {
  const db = await database(), observer = await client(db), c = await client(db), hold = latch(), held = latch();
  try {
    const G = pm('G'), g1 = await create(c, G, { ...standard, priority: 'P1' }), g2 = await create(c, G, standard);
    const first = withTransaction(observer, async tx => { await tx.query('SELECT id FROM engine.jobs WHERE id = $1 FOR UPDATE', [g1]); held.release(); await hold.promise; });
    await Promise.race([held.promise, first]); await c.query("SET lock_timeout = '2s'");
    assert.equal((await claim(c, G))?.jobId, g2); hold.release(); await first;
    assert.equal(await withTransaction(c, tx => currentState(tx, g1)), 'open');
  } finally { hold.release(); await observer.end(); await c.end(); }
});

function typeErrors(tx: Transaction): void {
  // @ts-expect-error fixed date requires a due date
  void recordPlan(tx, 'j', { class: 'fixed date', priority: 'P1', size: 'Fix', notBefore: null });
  // @ts-expect-error disk is not a touch kind
  void recordTouches(tx, 'j', [{ kind: 'disk', value: 'x' }]);
  // @ts-expect-error a project manager needs a project
  void readyJobs(tx, { owner: 'project manager' });
}
void typeErrors;

test('15 table grants and schema version', async () => {
  const db = await database(), c = await client(db), backup = await client(db, 'engine_backup'), a = await admin(db);
  try {
    const id = await create(c, undefined, standard); await touches(c, id, [{ kind: 'machine', value: 'hub' }]);
    for (const sql of ["UPDATE engine.job_plans SET priority = 'P1'", 'DELETE FROM engine.job_touches']) {
      await assert.rejects(c.query(sql), error => { assert.equal((error as { code?: string }).code, '42501'); return true; });
    }
    for (const table of ['job_plans', 'job_touches']) {
      assert.equal((await backup.query(`SELECT count(*)::int AS n FROM engine.${table}`)).rows[0].n, 1);
      const grants = (await a.query("SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'engine_runtime' AND table_schema = 'engine' AND table_name = $1 ORDER BY privilege_type", [table])).rows.map(r => r.privilege_type);
      assert.deepEqual(grants, ['INSERT', 'SELECT']);
    }
    assert.deepEqual((await a.query('SELECT version, name FROM engine.schema_version WHERE version = 7')).rows, [{ version: 7, name: '0007_dispatch.sql' }]);
  } finally { await c.end(); await backup.end(); await a.end(); }
});

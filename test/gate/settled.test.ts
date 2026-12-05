import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createJob, moveJob, type JobState } from '../../src/record/record.ts';
import { addLink, type LinkKind } from '../../src/record/links.ts';
import { addFact, recordRun, type FactInput, type RunInput } from '../../src/record/facts.ts';
import { recordSpec, recordRunsOn, citeFacts, recordSkip, type Skip } from '../../src/record/design.ts';
import { settled, GateRefusal, type Verdict } from '../../src/gate/settled.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const missing = '00000000-0000-7000-8000-000000000000';
const fact: FactInput = { claim: 'c', type: 'behaviour', evidence: 'run', kind: 'design fact', project: 'Workflow engine backend', target: 'the test image', falseIf: 'f' };
const run = (output = 'ok', machine = 'hub'): RunInput => ({ machine, command: 'node probe.cjs', output, exitCode: 0, result: 'passed' });
let server: Server;
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); });
async function database(): Promise<Database> {
  const db = await server.database();
  const result = spawnSync(process.execPath, [cli], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return db;
}
async function client(db: Database): Promise<pg.Client> { const c = db.client('engine_runtime'); await c.connect(); return c; }
async function admin(db: Database): Promise<pg.Client> { const c = db.superuser(); await c.connect(); return c; }
async function job(c: pg.Client, kind: 'design' | 'review' | 'build' | 'decision' | 'answer'): Promise<string> {
  return withTransaction(c, tx => createJob(tx, { kind }));
}
async function move(c: pg.Client, id: string, to: JobState, reason?: string): Promise<void> {
  await withTransaction(c, tx => moveJob(tx, id, to, reason));
}
async function done(c: pg.Client, id: string): Promise<void> {
  await move(c, id, 'running'); await move(c, id, 'checking'); await move(c, id, 'done');
}
async function link(c: pg.Client, from: string, to: string, kind: LinkKind): Promise<void> {
  await withTransaction(c, tx => addLink(tx, { from, to, kind }));
}
async function spec(c: pg.Client, id: string, path = 'p.md', commit = 'abc1234'): Promise<void> {
  await withTransaction(c, tx => recordSpec(tx, id, { path, commit }));
}
async function machines(c: pg.Client, id: string, names: string[]): Promise<void> {
  await withTransaction(c, tx => recordRunsOn(tx, id, names));
}
async function cite(c: pg.Client, id: string, ids: string[]): Promise<void> {
  await withTransaction(c, tx => citeFacts(tx, id, ids));
}
async function add(c: pg.Client, value: FactInput = fact): Promise<string> {
  return withTransaction(c, tx => addFact(tx, value));
}
async function record(c: pg.Client, id: string, input: RunInput = run()): Promise<string> {
  return (await withTransaction(c, tx => recordRun(tx, id, input))).id;
}
async function verdict(c: pg.Client, id: string): Promise<Verdict> { return withTransaction(c, tx => settled(tx, id)); }
async function fixture(c: pg.Client): Promise<{ d: string; r: string }> {
  const d = await job(c, 'design'), r = await job(c, 'review');
  await spec(c, d); await link(c, r, d, 'part of'); await spec(c, r); await done(c, r);
  return { d, r };
}
function expected(refusals: Verdict['refusals'], skipped: Verdict['skipped'] = []): Verdict {
  return { settled: refusals.length === 0, refusals, skipped };
}
async function gateRefusal(work: Promise<unknown>, message: string): Promise<void> {
  await assert.rejects(work, error => {
    assert.ok(error instanceof GateRefusal);
    assert.equal(error.name, 'GateRefusal');
    assert.equal(error.message, message);
    return true;
  });
}
const acceptance = (standIn: string): FactInput => ({ ...fact, kind: 'acceptance test', standIn, buildItem: 'E5' });

test('only a design job can be checked', async () => {
  const db = await database(), c = await client(db);
  try {
    await gateRefusal(verdict(c, missing), `job ${missing} does not exist`);
    for (const kind of ['build', 'review'] as const) {
      const id = await job(c, kind);
      await gateRefusal(verdict(c, id), `job ${id} is a ${kind} job, not a design job`);
    }
  } finally { await c.end(); }
});

test('an unspecced design refuses only rule one and a settled fixture passes', async () => {
  const db = await database(), c = await client(db);
  try {
    const d = await job(c, 'design');
    assert.deepStrictEqual(await verdict(c, d), expected([{ rule: 1, job: d, subject: d, message: `design ${d} has no spec` }]));
    const { d: ready } = await fixture(c);
    assert.deepStrictEqual(await verdict(c, ready), expected([]));
  } finally { await c.end(); }
});

test('only a done review part whose latest spec matches the latest design spec counts', async () => {
  const db = await database(), c = await client(db);
  try {
    const d = await job(c, 'design'); await spec(c, d);
    const review = async (path: string, commit: string, state: 'done' | 'checking', part = true, kind: 'review' | 'build' = 'review') => {
      const id = await job(c, kind); await spec(c, id, path, commit);
      if (part) await link(c, id, d, 'part of'); else await link(c, id, d, 'note only');
      if (state === 'done') await done(c, id); else { await move(c, id, 'running'); await move(c, id, 'checking'); }
      return id;
    };
    await review('p.md', '1234567', 'done');
    await review('q.md', 'abc1234', 'done');
    await review('p.md', 'abc1234', 'checking');
    const changed = await review('p.md', 'abc1234', 'done'); await spec(c, changed, 'p.md', '1234567');
    await review('p.md', 'abc1234', 'done', true, 'build');
    await review('p.md', 'abc1234', 'done', false);
    assert.deepStrictEqual(await verdict(c, d), expected([{ rule: 2, job: d, subject: 'abc1234', message: `no done review has checked design ${d} at p.md@abc1234` }]));
    await spec(c, d, 'p.md', '1234567');
    assert.deepStrictEqual(await verdict(c, d), expected([]));
  } finally { await c.end(); }
});

test('direct live decision parts must be done; dropped and nested parts are ignored', async () => {
  const db = await database(), c = await client(db);
  try {
    const { d } = await fixture(c);
    const q1 = await job(c, 'decision'), q2 = await job(c, 'decision'), q3 = await job(c, 'decision'), q4 = await job(c, 'decision'), q5 = await job(c, 'decision');
    for (const q of [q4, q3, q2, q1]) await link(c, q, d, 'part of');
    await move(c, q2, 'running'); await done(c, q3);
    await move(c, q4, 'dropped', 'gone');
    const f = await add(c); await cite(c, q4, [f]);
    const blocker = await job(c, 'answer'); await link(c, blocker, q4, 'blocks');
    await link(c, q5, q1, 'part of');
    const rows = [
      { rule: 3 as const, job: q1, subject: q1, message: `decision ${q1} is open, not done` },
      { rule: 3 as const, job: q2, subject: q2, message: `decision ${q2} is running, not done` },
    ].sort((a, b) => a.subject < b.subject ? -1 : 1);
    assert.deepStrictEqual(await verdict(c, d), expected(rows));
  } finally { await c.end(); }
});

test('blocking decision and answer links hold the design or direct parts', async () => {
  const db = await database(), c = await client(db);
  try {
    const { d } = await fixture(c), a1 = await job(c, 'answer');
    await link(c, a1, d, 'blocks');
    const p = await job(c, 'build'); await link(c, p, d, 'part of');
    const q = await job(c, 'decision'); await move(c, q, 'dropped', 'gone'); await link(c, q, p, 'blocks');
    const b = await job(c, 'build'); await link(c, b, p, 'blocks');
    const a2 = await job(c, 'answer'); await done(c, a2); await link(c, a2, p, 'blocks');
    const n = await job(c, 'decision'); await link(c, n, p, 'note only');
    assert.deepStrictEqual(await verdict(c, d), expected([
      { rule: 4, job: d, subject: a1, message: `job ${d} is blocked by answer ${a1}, which is open` },
      { rule: 4, job: p, subject: q, message: `job ${p} is blocked by decision ${q}, which is dropped` },
    ]));
  } finally { await c.end(); }
});

test('only checked design facts and acceptance stand-ins get rule five refusals', async () => {
  const db = await database(), c = await client(db);
  try {
    const { d } = await fixture(c); await machines(c, d, ['hub']);
    const f0 = await add(c); await record(c, f0);
    const f1 = await add(c), f2 = await add(c), f3 = await add(c), f5 = await add(c);
    const f2run = await record(c, f2, { ...run(), exitCode: 1, result: 'failed' });
    await record(c, f3, run('a')); const f3run = await record(c, f3, run('b'));
    const f4 = await add(c, acceptance(f5));
    await cite(c, d, [f0, f1, f2, f3, f4, f5]);
    const rows = [
      { rule: 5 as const, job: d, subject: f1, message: `fact ${f1} has no run` },
      { rule: 5 as const, job: d, subject: f2run, message: `fact ${f2}'s latest run failed` },
      { rule: 5 as const, job: d, subject: f3run, message: `fact ${f3}'s latest run differs from the run before it` },
      { rule: 5 as const, job: d, subject: f5, message: `fact ${f5} has no run` },
    ].sort((a, b) => a.subject < b.subject ? -1 : 1);
    assert.deepStrictEqual(await verdict(c, d), expected(rows));
    await record(c, f1);
    assert.deepStrictEqual(await verdict(c, d), expected(rows.filter(row => row.subject !== f1)));
  } finally { await c.end(); }
});

test('empty output and machine mismatch add rules six and seven independently', async () => {
  const db = await database(), c = await client(db);
  try {
    const { d } = await fixture(c); await machines(c, d, ['hub']);
    const p1 = await job(c, 'build'), p2 = await job(c, 'build');
    await link(c, p1, d, 'part of'); await link(c, p2, d, 'part of'); await machines(c, p1, ['web']);
    const g1 = await add(c); const g1run = await record(c, g1, run(''));
    const g2 = await add(c, { ...fact, type: 'other', evidence: 'source read' }); await record(c, g2, run('', 'laptop'));
    const g3 = await add(c); const g3run = await record(c, g3, run('ok', 'Hub'));
    const g4 = await add(c); const g4run = await record(c, g4);
    const g5 = await add(c); await record(c, g5, run('ok', 'web')); await record(c, g5);
    const g6 = await add(c); await record(c, g6); const g6run = await record(c, g6, run(''));
    await cite(c, d, [g1, g2, g3, g5, g6]); await cite(c, p1, [g1]); await cite(c, p2, [g4]);
    const six = [
      { rule: 6 as const, job: d, subject: g1run, message: `fact ${g1}'s latest run saved no output` },
      { rule: 6 as const, job: d, subject: g6run, message: `fact ${g6}'s latest run saved no output` },
    ].sort((a, b) => a.subject < b.subject ? -1 : 1);
    const seven = [
      { rule: 7 as const, job: p1, subject: g1run, message: `fact ${g1}'s latest run was on hub, which job ${p1} does not run on` },
      { rule: 7 as const, job: p2, subject: g4run, message: `fact ${g4}'s latest run was on hub, which job ${p2} does not run on` },
    ].sort((a, b) => a.job < b.job ? -1 : 1);
    assert.deepStrictEqual(await verdict(c, d), expected([
      { rule: 5, job: d, subject: g6run, message: `fact ${g6}'s latest run differs from the run before it` },
      ...six,
      { rule: 6, job: p1, subject: g1run, message: `fact ${g1}'s latest run saved no output` },
      { rule: 7, job: d, subject: g3run, message: `fact ${g3}'s latest run was on Hub, which job ${d} does not run on` },
      ...seven,
    ]));
  } finally { await c.end(); }
});

test('acceptance stand-ins are checked one level and rule eight requires a design fact', async () => {
  const db = await database(), c = await client(db);
  try {
    const { d } = await fixture(c); await machines(c, d, ['hub']);
    const f = await add(c); await record(c, f);
    const a2 = await add(c, acceptance(f)), a1 = await add(c, acceptance(a2)), a3 = await add(c, acceptance(f));
    await cite(c, d, [a1, a3]);
    assert.deepStrictEqual(await verdict(c, d), expected([
      { rule: 5, job: d, subject: a2, message: `fact ${a2} has no run` },
      { rule: 8, job: d, subject: a1, message: `acceptance test ${a1}'s stand-in ${a2} is not a design fact` },
    ]));
  } finally { await c.end(); }
});

test('refusals are ordered by rule before job and subject', async () => {
  const db = await database(), c = await client(db);
  try {
    const d = await job(c, 'design'); await machines(c, d, ['hub']);
    const q = await job(c, 'decision'); await link(c, q, d, 'part of');
    const a = await job(c, 'answer'); await link(c, a, d, 'blocks');
    const f = await add(c), current = await add(c); await record(c, current);
    const u = await add(c, acceptance(current)); await record(c, u);
    const t = await add(c, acceptance(u)); await cite(c, d, [f, t]);
    assert.deepStrictEqual(await verdict(c, d), expected([
      { rule: 1, job: d, subject: d, message: `design ${d} has no spec` },
      { rule: 3, job: q, subject: q, message: `decision ${q} is open, not done` },
      { rule: 4, job: d, subject: a, message: `job ${d} is blocked by answer ${a}, which is open` },
      { rule: 5, job: d, subject: f, message: `fact ${f} has no run` },
      { rule: 8, job: d, subject: t, message: `acceptance test ${t}'s stand-in ${u} is not a design fact` },
    ]));
  } finally { await c.end(); }
});

test('latest matching skip wins and wrong keys or another design have no effect', async () => {
  const db = await database(), c = await client(db);
  try {
    const { d } = await fixture(c), q = await job(c, 'decision'), e = await job(c, 'design');
    await link(c, q, d, 'part of');
    const base: Skip = { designJob: d, rule: 3, job: q, subject: q, reason: 'first', approver: 'Operator' };
    for (const s of [base, { ...base, reason: 'second', approver: 'Mark' }, { ...base, rule: 4 as const, reason: 'no' }, { ...base, job: d, reason: 'no' }, { ...base, subject: d, reason: 'no' }, { ...base, designJob: e, reason: 'no' }]) {
      await withTransaction(c, tx => recordSkip(tx, s));
    }
    assert.deepStrictEqual(await verdict(c, d), expected([], [
      { rule: 3, job: q, subject: q, message: `decision ${q} is open, not done`, reason: 'second', approver: 'Mark' },
    ]));
  } finally { await c.end(); }
});

test('a review skip is keyed to the design commit', async () => {
  const db = await database(), c = await client(db);
  try {
    const d = await job(c, 'design'); await spec(c, d);
    await withTransaction(c, tx => recordSkip(tx, { designJob: d, rule: 2, job: d, subject: 'abc1234', reason: 'reviewed by hand', approver: 'Operator' }));
    assert.deepStrictEqual(await verdict(c, d), expected([], [
      { rule: 2, job: d, subject: 'abc1234', message: `no done review has checked design ${d} at p.md@abc1234`, reason: 'reviewed by hand', approver: 'Operator' },
    ]));
    await spec(c, d, 'p.md', '1234567');
    assert.deepStrictEqual(await verdict(c, d), expected([
      { rule: 2, job: d, subject: '1234567', message: `no done review has checked design ${d} at p.md@1234567` },
    ]));
  } finally { await c.end(); }
});

async function invalidTypes(tx: Transaction): Promise<void> {
  const v: Verdict = await settled(tx, 'd');
  // @ts-expect-error settled is a boolean
  const s: string = v.settled;
  void s;
  // @ts-expect-error design job id is required
  await settled(tx);
}
void invalidTypes;

test('gate reads in a read-only transaction', async () => {
  const db = await database(), c = await client(db);
  try {
    const { d } = await fixture(c), q = await job(c, 'decision'); await link(c, q, d, 'part of');
    const want = expected([{ rule: 3, job: q, subject: q, message: `decision ${q} is open, not done` }]);
    assert.deepStrictEqual(await verdict(c, d), want);
    assert.deepStrictEqual(await withTransaction(c, async tx => { await tx.query('SET TRANSACTION READ ONLY', []); return settled(tx, d); }), want);
  } finally { await c.end(); }
});

test('non-fact database errors from checkFacts pass through unchanged', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const { d } = await fixture(c); await machines(c, d, ['hub']);
    const f = await add(c); await record(c, f); await cite(c, d, [f]);
    await a.query('REVOKE SELECT ON engine.fact_runs FROM engine_runtime');
    await a.query('GRANT SELECT (id, fact_id, seq, machine, output) ON engine.fact_runs TO engine_runtime');
    await assert.rejects(verdict(c, d), error => {
      assert.equal((error as pg.DatabaseError).code, '42501');
      assert.equal(error instanceof GateRefusal, false);
      return true;
    });
  } finally { await c.end(); await a.end(); }
});

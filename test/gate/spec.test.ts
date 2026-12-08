import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createJob } from '../../src/record/record.ts';
import { addFact, recordRun } from '../../src/record/facts.ts';
import { addTrap, answerTrap, mapClaim } from '../../src/record/traps.ts';
import { claims, checkSpec, SpecRefusal, type Spec, type SpecVerdict } from '../../src/gate/spec.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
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
async function job(c: pg.Client): Promise<string> { return withTransaction(c, tx => createJob(tx, { kind: 'build' })); }
async function trap(c: pg.Client, trigger: string): Promise<string> { return withTransaction(c, tx => addTrap(tx, { trigger, question: 'q', source: 's' })); }
async function fact(c: pg.Client, run: 'none' | 'passed' | 'failed' = 'none'): Promise<string> {
  const id = await withTransaction(c, tx => addFact(tx, { claim: 'c', type: 'behaviour', evidence: 'run', kind: 'design fact', project: 'Workflow engine backend', target: 'the test image', falseIf: 'f' }));
  if (run !== 'none') await withTransaction(c, tx => recordRun(tx, id, { machine: 'hub', command: 'node probe.cjs', output: 'ok', exitCode: run === 'passed' ? 0 : 1, result: run }));
  return id;
}
async function check(c: pg.Client, id: string, spec: Spec): Promise<SpecVerdict> { return withTransaction(c, tx => checkSpec(tx, id, spec)); }

test('claims walk code spans, nested lists, blocks, quotes and table cells in first appearance order', () => {
  const text = '# Setup `npm ci`\n\nRun `git diff a...b` and ``a `tick` b`` then `x < y & "z"` and `npm ci` again and ` `.\n\n- item with `port 5432`\n  1. nested `--flag`\n\n```bash\nnpm test\n\n  flock /tmp/l cmd  \nnpm test\n```\n\n    indented code line\n\n> quote `q`\n\n| h `th` |\n|---|\n| `cell` |\n';
  assert.deepEqual(claims(text), ['npm ci', 'git diff a...b', 'a `tick` b', 'x < y & "z"', 'port 5432', '--flag', 'npm test', 'flock /tmp/l cmd', 'indented code line', 'q', 'th', 'cell']);
  assert.deepEqual(claims('Run ` ` here'), []);
  assert.deepEqual(claims('No code at all.'), []);
  assert.deepEqual(claims(''), []);
});

test('missing job refuses and plain prose with no traps passes', async () => {
  const db = await database(), c = await client(db);
  try {
    const missing = '00000000-0000-4000-8000-000000000000';
    await assert.rejects(check(c, missing, { text: '', cases: [] }), error => {
      assert.ok(error instanceof SpecRefusal);
      assert.equal(error.name, 'SpecRefusal');
      assert.equal(error.message, `job ${missing} does not exist`);
      return true;
    });
    assert.deepEqual(await check(c, await job(c), { text: 'Plain prose.', cases: [] }), { passes: true, refusals: [] });
  } finally { await c.end(); }
});

test('triggers match contiguous whole words within each text separately', async () => {
  const db = await database(), c = await client(db);
  try {
    const j = await job(c);
    const t1 = await trap(c, 'mutation lock'), t2 = await trap(c, 'PORT 5432');
    await trap(c, 'run when'); await trap(c, 'lock mutation'); await trap(c, 'podman-remote');
    await c.query("INSERT INTO engine.traps (trigger, question, source) VALUES ('?!', 'q', 's') RETURNING id");
    const t7 = await trap(c, 'Before'); await trap(c, 'mutat');
    assert.deepEqual(await check(c, j, { text: 'Take the mutation\nlock before you run.', cases: [{ number: 1, text: 'WHEN port 5432 is open THEN it listens' }, { number: 2, text: 'WHEN podman runs THEN it starts' }] }), {
      passes: false, refusals: [t1, t2, t7].map(id => ({ kind: 'trap', subject: id, message: `trap ${id} is raised and has no answer` })),
    });
  } finally { await c.end(); }
});

test('latest answer belongs to this job and cited facts must be current', async () => {
  const db = await database(), c = await client(db);
  try {
    const j = await job(c), k = await job(c);
    const t1 = await trap(c, 'flock'), t2 = await trap(c, 'podman'), t3 = await trap(c, 'port 5432'), t4 = await trap(c, 'audit'), t5 = await trap(c, 'ci');
    const n = await fact(c), x = await fact(c, 'failed');
    await withTransaction(c, tx => answerTrap(tx, k, t1, { reason: 'not mine' }));
    await withTransaction(c, tx => answerTrap(tx, j, t2, { reason: 'no podman here' }));
    await withTransaction(c, tx => answerTrap(tx, j, t3, { factId: n }));
    await withTransaction(c, tx => answerTrap(tx, j, t4, { factId: n }));
    await withTransaction(c, tx => answerTrap(tx, j, t4, { reason: 'covered' }));
    await withTransaction(c, tx => answerTrap(tx, j, t5, { reason: 'r' }));
    await withTransaction(c, tx => answerTrap(tx, j, t5, { factId: x }));
    const spec = { text: 'Use flock and podman on port 5432, then audit the CI.', cases: [] };
    const r1 = { kind: 'trap', subject: t1, message: `trap ${t1} is raised and has no answer` };
    const r3 = { kind: 'trap', subject: t3, message: `trap ${t3}'s answer cites fact ${n}: fact ${n} has no run` };
    const r5 = { kind: 'trap', subject: t5, message: `trap ${t5}'s answer cites fact ${x}: fact ${x}'s latest run failed` };
    assert.deepEqual(await check(c, j, spec), { passes: false, refusals: [r1, r3, r5] });
    await withTransaction(c, tx => recordRun(tx, n, { machine: 'hub', command: 'node probe.cjs', output: 'ok', exitCode: 0, result: 'passed' }));
    assert.deepEqual(await check(c, j, spec), { passes: false, refusals: [r1, r5] });
  } finally { await c.end(); }
});

test('claims use this job latest map and a case number present in the spec', async () => {
  const db = await database(), c = await client(db);
  try {
    const j = await job(c), k = await job(c), n = await fact(c), x = await fact(c, 'failed');
    const spec = { text: 'Run `npm ci`, then `git diff a...b` and `x < y & "z"`.\n\n```\nnpm test\n```\n', cases: [{ number: 1, text: 'WHEN `node --test` runs THEN it passes' }, { number: 3, text: 'WHEN it ends THEN nothing is left' }] };
    await withTransaction(c, tx => mapClaim(tx, j, 'npm ci', { caseNumber: 3 }));
    await withTransaction(c, tx => mapClaim(tx, j, 'git diff a...b', { caseNumber: 2 }));
    await withTransaction(c, tx => mapClaim(tx, j, 'x < y & "z"', { factId: x }));
    await withTransaction(c, tx => mapClaim(tx, k, 'npm test', { caseNumber: 1 }));
    const wrongCase = { kind: 'claim', subject: 'git diff a...b', message: 'claim "git diff a...b" names case 2, which the spec does not have' };
    const failedFact = { kind: 'claim', subject: 'x < y & "z"', message: `claim "x < y & \\"z\\"" cites fact ${x}: fact ${x}'s latest run failed` };
    const unmapped = { kind: 'claim', subject: 'npm test', message: 'claim "npm test" is not mapped' };
    assert.deepEqual(await check(c, j, spec), { passes: false, refusals: [wrongCase, failedFact, unmapped] });
    await withTransaction(c, tx => mapClaim(tx, j, 'git diff a...b', { caseNumber: 1 }));
    await withTransaction(c, tx => mapClaim(tx, j, 'npm ci', { factId: n }));
    assert.deepEqual(await check(c, j, spec), { passes: false, refusals: [{ kind: 'claim', subject: 'npm ci', message: `claim "npm ci" cites fact ${n}: fact ${n} has no run` }, failedFact, unmapped] });
  } finally { await c.end(); }
});

test('trap refusals precede claim refusals and both clear with a reason and current fact', async () => {
  const db = await database(), c = await client(db);
  try {
    const j = await job(c), t = await trap(c, 'flock');
    const spec = { text: 'Take the lock with `flock /tmp/l cmd` first.', cases: [] };
    const refused = { passes: false, refusals: [{ kind: 'trap', subject: t, message: `trap ${t} is raised and has no answer` }, { kind: 'claim', subject: 'flock /tmp/l cmd', message: 'claim "flock /tmp/l cmd" is not mapped' }] };
    assert.deepEqual(await check(c, j, spec), refused);
    assert.deepEqual(await withTransaction(c, async tx => { await tx.query('SET TRANSACTION READ ONLY', []); return checkSpec(tx, j, spec); }), refused);
    const f = await fact(c, 'passed');
    await withTransaction(c, tx => answerTrap(tx, j, t, { reason: 'one writer only' }));
    await withTransaction(c, tx => mapClaim(tx, j, 'flock /tmp/l cmd', { factId: f }));
    assert.deepEqual(await check(c, j, spec), { passes: true, refusals: [] });
  } finally { await c.end(); }
});

test('database read failures from fact checks pass through for traps and claims', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j = await job(c), k = await job(c), t = await trap(c, 'flock'), f = await fact(c, 'passed');
    await withTransaction(c, tx => answerTrap(tx, j, t, { factId: f }));
    await withTransaction(c, tx => mapClaim(tx, k, 'npm ci', { factId: f }));
    await a.query('REVOKE SELECT ON engine.fact_runs FROM engine_runtime');
    for (const [id, spec] of [[j, { text: 'Take the lock with flock first.', cases: [] }], [k, { text: 'Run `npm ci` first.', cases: [] }]] as Array<[string, Spec]>) {
      await assert.rejects(check(c, id, spec), error => { assert.equal((error as pg.DatabaseError).code, '42501'); assert.equal(error instanceof SpecRefusal, false); return true; });
    }
  } finally { await c.end(); await a.end(); }
});

async function typeChecks(tx: Transaction) {
  const v: SpecVerdict = await checkSpec(tx, 'j', { text: 't', cases: [] });
  // @ts-expect-error cases are required
  checkSpec(tx, 'j', { text: 't' });
  // @ts-expect-error case number must be numeric
  checkSpec(tx, 'j', { text: 't', cases: [{ number: '1', text: 'x' }] });
  // @ts-expect-error claims returns strings
  const s: string = claims('x');
  return { v, s };
}

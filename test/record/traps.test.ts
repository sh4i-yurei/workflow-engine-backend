import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createJob } from '../../src/record/record.ts';
import { addFact } from '../../src/record/facts.ts';
import { words, addTrap, answerTrap, mapClaim, TrapRefusal } from '../../src/record/traps.ts';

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
async function client(db: Database, role: 'engine_runtime' | 'engine_backup' = 'engine_runtime'): Promise<pg.Client> {
  const c = db.client(role); await c.connect(); return c;
}
async function admin(db: Database): Promise<pg.Client> {
  const c = db.superuser(); await c.connect(); return c;
}
async function job(c: pg.Client): Promise<string> {
  return withTransaction(c, tx => createJob(tx, { kind: 'build' }));
}
async function trap(c: pg.Client, trigger: string): Promise<string> {
  return withTransaction(c, tx => addTrap(tx, { trigger, question: 'q', source: 's' }));
}
async function fact(c: pg.Client): Promise<string> {
  return withTransaction(c, tx => addFact(tx, { claim: 'c', type: 'behaviour', evidence: 'run', kind: 'design fact', project: 'Workflow engine backend', target: 'the test image', falseIf: 'f' }));
}
async function pgError(work: Promise<unknown>, code: string, constraint?: string): Promise<void> {
  await assert.rejects(work, error => {
    assert.equal((error as pg.DatabaseError).code, code);
    if (constraint) assert.equal((error as pg.DatabaseError).constraint, constraint);
    return true;
  });
}

test('words returns lowercase Unicode words and no empty matches', () => {
  assert.deepEqual(words("Run `podman-remote` on Docker's HOME_DIR, Ünïcode 5432!"), ['run', 'podman', 'remote', 'on', 'docker', 's', 'home_dir', 'ünïcode', '5432']);
  assert.deepEqual(words('--> ?! ...'), []);
  assert.deepEqual(words(''), []);
});

test('traps preserve text, refuse wordless triggers before querying, and retain database constraints', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await withTransaction(c, tx => addTrap(tx, { trigger: 'Mutation Lock', question: 'Is the lock taken?', source: 'incident 2026-12-04' }));
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual((await a.query('SELECT trigger, question, source FROM engine.traps WHERE id = $1', [id])).rows, [{ trigger: 'Mutation Lock', question: 'Is the lock taken?', source: 'incident 2026-12-04' }]);
    let ended!: Transaction;
    await withTransaction(c, async tx => { ended = tx; });
    for (const trigger of ['', '-- ?!']) for (const tx of [ended]) {
      await assert.rejects(addTrap(tx, { trigger, question: 'q', source: 's' }), error => {
        assert.ok(error instanceof TrapRefusal);
        assert.equal(error.name, 'TrapRefusal');
        assert.equal(error.message, `trap trigger ${JSON.stringify(trigger)} has no words`);
        return true;
      });
    }
    await pgError(withTransaction(c, tx => addTrap(tx, { trigger: 't', question: '', source: 's' })), '23514', 'traps_question_check');
    await pgError(withTransaction(c, tx => addTrap(tx, { trigger: 't', question: 'q', source: '' })), '23514', 'traps_source_check');
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.traps')).rows[0].n, 1);
  } finally { await c.end(); await a.end(); }
});

test('trap answers are numbered per job and trap, with exact constraint failures', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j = await job(c), k = await job(c), t = await trap(c, 't'), u = await trap(c, 'u'), f = await fact(c);
    assert.equal(await withTransaction(c, tx => answerTrap(tx, j, t, { factId: f })), 1);
    assert.equal(await withTransaction(c, tx => answerTrap(tx, j, t, { reason: 'not used here' })), 2);
    assert.deepEqual((await a.query('SELECT seq, fact_id, reason FROM engine.trap_answers WHERE job_id = $1 AND trap_id = $2 ORDER BY seq', [j, t])).rows, [
      { seq: 1, fact_id: f, reason: null }, { seq: 2, fact_id: null, reason: 'not used here' },
    ]);
    assert.equal(await withTransaction(c, tx => answerTrap(tx, j, u, { reason: 'r' })), 1);
    assert.equal(await withTransaction(c, tx => answerTrap(tx, k, t, { reason: 'r' })), 1);
    const missing = '00000000-0000-4000-8000-000000000000';
    for (const [jobId, trapId, answer, name] of [
      [missing, t, { reason: 'r' }, 'trap_answers_job_id_fkey'],
      [j, missing, { reason: 'r' }, 'trap_answers_trap_id_fkey'],
      [j, t, { factId: missing }, 'trap_answers_fact_id_fkey'],
    ] as const) await pgError(withTransaction(c, tx => answerTrap(tx, jobId, trapId, answer)), '23503', name);
    await pgError(withTransaction(c, tx => answerTrap(tx, j, t, { reason: '' })), '23514', 'trap_answers_reason_check');
    await pgError(withTransaction(c, tx => answerTrap(tx, j, t, { factId: f, reason: 'both' } as unknown as { factId: string })), '23514', 'trap_answers_check');
  } finally { await c.end(); await a.end(); }
});

async function waitsForLock(observer: pg.Client, pid: number): Promise<void> {
  for (let n = 0; n < 100; n++) {
    const result = await observer.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (result.rows[0]?.wait_event_type === 'Lock') return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('second writer did not wait for the job row lock');
}

async function concurrentSequence(kind: 'answer' | 'claim'): Promise<void> {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
  try {
    const j = await job(a), t = await trap(a, 't');
    const write = (tx: Transaction) => kind === 'answer' ? answerTrap(tx, j, t, { reason: 'r' }) : mapClaim(tx, j, 'npm ci', { caseNumber: 1 });
    assert.equal(await withTransaction(a, write), 1);
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    let held!: () => void;
    const holding = new Promise<void>(resolve => { held = resolve; });
    first = withTransaction(a, async tx => { assert.equal(await write(tx), 2); held(); await hold; });
    await Promise.race([holding, first]);
    second = withTransaction(b, write);
    const checked = second.then(value => assert.equal(value, 3));
    await waitsForLock(observer, pid);
    release();
    await first;
    await checked;
    if (kind === 'answer') assert.deepEqual((await observer.query('SELECT seq FROM engine.trap_answers WHERE job_id = $1 AND trap_id = $2 ORDER BY seq', [j, t])).rows, [{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
  } finally {
    release();
    await Promise.allSettled([first, second]);
    await a.end(); await b.end(); await observer.end();
  }
}
test('concurrent answers wait for the job row lock', () => concurrentSequence('answer'));
test('concurrent mappings wait for the job row lock', () => concurrentSequence('claim'));

test('claim maps are numbered per claim and preserve long claims and constraints', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j = await job(c), f = await fact(c);
    assert.equal(await withTransaction(c, tx => mapClaim(tx, j, 'npm ci', { factId: f })), 1);
    assert.equal(await withTransaction(c, tx => mapClaim(tx, j, 'npm ci', { caseNumber: 2 })), 2);
    assert.deepEqual((await a.query('SELECT seq, fact_id, case_number FROM engine.claim_maps WHERE job_id = $1 AND claim = $2 ORDER BY seq', [j, 'npm ci'])).rows, [
      { seq: 1, fact_id: f, case_number: null }, { seq: 2, fact_id: null, case_number: 2 },
    ]);
    assert.equal(await withTransaction(c, tx => mapClaim(tx, j, 'npm test', { caseNumber: 1 })), 1);
    assert.equal(await withTransaction(c, tx => mapClaim(tx, j, 'x'.repeat(9000), { caseNumber: 1 })), 1);
    assert.deepEqual((await a.query('SELECT length(claim) AS n FROM engine.claim_maps WHERE job_id = $1 AND length(claim) = 9000', [j])).rows, [{ n: 9000 }]);
    const missing = '00000000-0000-4000-8000-000000000000';
    await pgError(withTransaction(c, tx => mapClaim(tx, missing, 'c', { caseNumber: 1 })), '23503', 'claim_maps_job_id_fkey');
    await pgError(withTransaction(c, tx => mapClaim(tx, j, 'c', { factId: missing })), '23503', 'claim_maps_fact_id_fkey');
    await pgError(withTransaction(c, tx => mapClaim(tx, j, 'c', { caseNumber: 0 })), '23514', 'claim_maps_case_number_check');
    await pgError(withTransaction(c, tx => mapClaim(tx, j, '', { caseNumber: 1 })), '23514', 'claim_maps_claim_check');
    await pgError(withTransaction(c, tx => mapClaim(tx, j, 'c', { factId: f, caseNumber: 1 } as unknown as { factId: string })), '23514', 'claim_maps_check');
  } finally { await c.end(); await a.end(); }
});

test('new tables have append-only grants and migration version nine', async () => {
  const db = await database(), c = await client(db), backup = await client(db, 'engine_backup'), a = await admin(db);
  try {
    const j = await job(c), t = await trap(c, 't');
    await withTransaction(c, tx => answerTrap(tx, j, t, { reason: 'r' }));
    await withTransaction(c, tx => mapClaim(tx, j, 'c', { caseNumber: 1 }));
    for (const statement of ['DELETE FROM engine.traps', "UPDATE engine.trap_answers SET reason = 'x'", 'DELETE FROM engine.claim_maps']) await pgError(c.query(statement), '42501');
    for (const table of ['traps', 'trap_answers', 'claim_maps']) {
      assert.deepEqual((await backup.query(`SELECT count(*)::int AS n FROM engine.${table}`)).rows, [{ n: 1 }]);
      assert.deepEqual((await a.query("SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'engine_runtime' AND table_schema = 'engine' AND table_name = $1 ORDER BY privilege_type", [table])).rows.map(row => row.privilege_type), ['INSERT', 'SELECT']);
    }
    assert.deepEqual((await a.query('SELECT version, name FROM engine.schema_version WHERE version = 9')).rows, [{ version: 9, name: '0009_traps.sql' }]);
    const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    const lock = JSON.parse(await readFile(new URL('../../package-lock.json', import.meta.url), 'utf8'));
    assert.equal(pkg.dependencies.marked, '18.4.0');
    assert.equal(lock.packages['node_modules/marked'].version, '18.4.0');
  } finally { await c.end(); await backup.end(); await a.end(); }
});

async function typeChecks(tx: Transaction) {
  // @ts-expect-error both answer fields cannot be supplied
  answerTrap(tx, 'j', 't', { factId: 'f', reason: 'r' });
  // @ts-expect-error case number must be numeric
  mapClaim(tx, 'j', 'c', { caseNumber: '2' });
  // @ts-expect-error source is required
  addTrap(tx, { trigger: 't', question: 'q' });
  // @ts-expect-error words returns strings
  const n: number = words('x');
  return n;
}

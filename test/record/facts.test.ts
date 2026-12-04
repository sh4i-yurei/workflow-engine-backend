import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { addFact, recordRun, checkFacts, readFact, FactRefusal, type FactInput, type RunInput } from '../../src/record/facts.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const missing = '00000000-0000-7000-8000-000000000000';
const design: FactInput = { claim: 'pg returns numeric as a string', type: 'behaviour', evidence: 'run', kind: 'design fact', project: 'Workflow engine backend', target: 'the test image', falseIf: 'a numeric reads as a number' };
const run = (output: string): RunInput => ({ machine: 'laptop', command: 'node probe.cjs', commit: 'abc1234', output, exitCode: 0, result: 'passed' });
const failed = (output: string): RunInput => ({ ...run(output), exitCode: 1, result: 'failed' });
const acceptance = (standIn: string): FactInput => ({ claim: 'a step costs a string', type: 'behaviour', evidence: 'run', kind: 'acceptance test', standIn, buildItem: 'E5', project: 'Workflow engine backend', target: 'the test image', falseIf: 'a cost reads as a number' });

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
async function add(c: pg.Client, fact: FactInput = design): Promise<string> {
  return withTransaction(c, tx => addFact(tx, fact));
}
async function record(c: pg.Client, id: string, input: RunInput) {
  return withTransaction(c, tx => recordRun(tx, id, input));
}
async function read(c: pg.Client, id: string) {
  return withTransaction(c, tx => readFact(tx, id));
}
async function check(c: pg.Client, ids: string[]) {
  return withTransaction(c, tx => checkFacts(tx, ids));
}
async function refusal(c: pg.Client, ids: string[], message: string) {
  await assert.rejects(check(c, ids), error => {
    assert.ok(error instanceof FactRefusal);
    assert.equal(error.name, 'FactRefusal');
    assert.equal(error.message, message);
    return true;
  });
}
async function pgRefusal(work: Promise<unknown>, code: string, constraint?: string) {
  await assert.rejects(work, error => {
    assert.equal((error as pg.DatabaseError).code, code);
    if (constraint) assert.equal((error as pg.DatabaseError).constraint, constraint);
    return true;
  });
}

test('facts store design, acceptance and source-read fields', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await add(c);
    assert.equal(id[14], '7');
    assert.deepEqual(await read(c, id), { id, ...design, standIn: null, buildItem: null, runs: [] });
    const accepted = acceptance(id), acceptanceId = await add(c, accepted);
    assert.deepEqual(await read(c, acceptanceId), { id: acceptanceId, ...accepted, runs: [] });
    const source = { ...design, type: 'other' as const, evidence: 'source read' as const };
    const sourceId = await add(c, source);
    assert.deepEqual(await read(c, sourceId), { id: sourceId, ...source, standIn: null, buildItem: null, runs: [] });
  } finally { await c.end(); }
});

test('runs number and compare against the latest output, retaining every field', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await add(c);
    const first = await record(c, id, run('x'));
    assert.equal(first.id[14], '7');
    assert.deepEqual(first, { id: first.id, seq: 1, comparedTo: null, outputMatches: null });
    const second = await record(c, id, run('x'));
    assert.deepEqual(second, { id: second.id, seq: 2, comparedTo: first.id, outputMatches: true });
    const { commit: omitted, ...thirdInput } = run('y');
    void omitted;
    const third = await record(c, id, thirdInput);
    assert.deepEqual(third, { id: third.id, seq: 3, comparedTo: second.id, outputMatches: false });
    const facts = await read(c, id);
    assert.deepEqual(facts?.runs.sort((a, b) => a.seq - b.seq), [
      { ...run('x'), id: first.id, seq: 1, comparedTo: null, outputMatches: null },
      { ...run('x'), id: second.id, seq: 2, comparedTo: first.id, outputMatches: true },
      { ...run('y'), commit: null, id: third.id, seq: 3, comparedTo: second.id, outputMatches: false },
    ]);
  } finally { await c.end(); }
});

test('empty saved output is accepted and compares equal', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await add(c);
    await record(c, id, run(''));
    const second = await record(c, id, run(''));
    assert.equal(second.outputMatches, true);
    assert.deepEqual((await read(c, id))?.runs.map(r => r.output), ['', '']);
  } finally { await c.end(); }
});

test('empty and current lists pass, including a restored latest comparison', async () => {
  const db = await database(), c = await client(db);
  try {
    await check(c, []);
    const a = await add(c), b = await add(c), restored = await add(c);
    await record(c, a, run('x')); await record(c, a, run('x'));
    await record(c, b, run('b'));
    await check(c, [a, b]);
    await record(c, restored, run('x')); await record(c, restored, run('y')); await record(c, restored, run('y'));
    await check(c, [restored]);
  } finally { await c.end(); }
});

test('missing, absent run, failed and stale facts have exact ordered refusals', async () => {
  const db = await database(), c = await client(db);
  try {
    await refusal(c, [missing], `fact ${missing} does not exist`);
    const noRun = await add(c);
    await refusal(c, [noRun], `fact ${noRun} has no run`);
    const failedId = await add(c);
    await record(c, failedId, run('x')); await record(c, failedId, failed('x'));
    await refusal(c, [failedId], `fact ${failedId}'s latest run failed`);
    const stale = await add(c);
    await record(c, stale, run('x')); await record(c, stale, run('y'));
    await refusal(c, [stale], `fact ${stale}'s latest run differs from the run before it`);
    const both = await add(c);
    await record(c, both, run('x')); await record(c, both, failed('y'));
    await refusal(c, [both], `fact ${both}'s latest run failed`);
  } finally { await c.end(); }
});

test('the first failing id in list order is named', async () => {
  const db = await database(), c = await client(db);
  try {
    const current = await add(c), noRun = await add(c);
    await record(c, current, run('x'));
    await refusal(c, [current, missing, noRun], `fact ${missing} does not exist`);
    await refusal(c, [current, noRun, missing], `fact ${noRun} has no run`);
  } finally { await c.end(); }
});

test('concurrent runs serialize before reading the previous committed run', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const id = await add(a), first = await record(a, id, run('x'));
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    let aResult!: Awaited<ReturnType<typeof recordRun>>;
    let aRecorded!: () => void;
    const recorded = new Promise<void>(resolve => { aRecorded = resolve; });
    const aWork = withTransaction(a, async tx => { aResult = await recordRun(tx, id, run('y')); aRecorded(); await held; });
    await recorded;
    const bWork = withTransaction(b, tx => recordRun(tx, id, run('y')));
    let last: { wait_event_type: string | null; wait_event: string | null } | undefined;
    let waiting = false;
    try {
      for (let i = 0; i < 200; i++) {
        last = (await observer.query('SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0];
        if (last?.wait_event_type === 'Lock' && last.wait_event === 'advisory') { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(waiting, true, JSON.stringify(last));
    } finally { release(); }
    const [bResult] = await Promise.all([bWork, aWork]);
    assert.deepEqual(aResult, { id: aResult.id, seq: 2, comparedTo: first.id, outputMatches: false });
    assert.deepEqual(bResult, { id: bResult.id, seq: 3, comparedTo: aResult.id, outputMatches: true });
  } finally { release(); await a.end(); await b.end(); await observer.end(); }
});

test('fact and run constraints and malformed ids pass PostgreSQL errors through', async () => {
  const db = await database(), c = await client(db);
  try {
    await pgRefusal(add(c, { ...design, evidence: 'source read' }), '23514', 'facts_check');
    await pgRefusal(add(c, { ...design, claim: '' }), '23514', 'facts_claim_check');
    await pgRefusal(add(c, acceptance(missing)), '23503', 'facts_stand_in_fkey');
    const id = await add(c);
    await pgRefusal(record(c, id, { ...run('x'), machine: '' }), '23514', 'fact_runs_machine_check');
    await pgRefusal(record(c, missing, run('x')), '23503', 'fact_runs_fact_id_fkey');
    await pgRefusal(check(c, ['not-a-uuid']), '22P02');
  } finally { await c.end(); }
});

test('database checks and append-only grants reject direct invalid writes', async () => {
  const db = await database(), c = await client(db);
  try {
    const insertFact = (type: string, kind: string, buildItem: string | null, standIn: string | null) =>
      c.query('INSERT INTO engine.facts (claim, type, evidence, kind, project, target, false_if, build_item, stand_in) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [design.claim, type, design.evidence, kind, design.project, design.target, design.falseIf, buildItem, standIn]);
    await pgRefusal(insertFact('guess', 'design fact', null, null), '23514', 'facts_type_check');
    await pgRefusal(insertFact('behaviour', 'acceptance test', 'E5', null), '23514', 'facts_check1');
    await pgRefusal(insertFact('behaviour', 'design fact', 'E5', null), '23514', 'facts_check2');
    const id = await add(c), first = await record(c, id, run('x'));
    const insertRun = (seq: number, comparedTo: string | null, match: boolean | null) =>
      c.query('INSERT INTO engine.fact_runs (fact_id, seq, machine, command, output, exit_code, result, compared_to, output_matches) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, seq, 'laptop', 'node probe.cjs', 'x', 0, 'passed', comparedTo, match]);
    await pgRefusal(insertRun(2, null, null), '23514', 'fact_runs_check2');
    await pgRefusal(insertRun(2, first.id, null), '23514', 'fact_runs_check');
    await pgRefusal(insertRun(1, null, null), '23505', 'fact_runs_fact_id_seq_key');
    await pgRefusal(c.query('UPDATE engine.facts SET claim = $1 WHERE id = $2', ['changed', id]), '42501');
    await pgRefusal(c.query('DELETE FROM engine.facts WHERE id = $1', [id]), '42501');
    await pgRefusal(c.query('UPDATE engine.fact_runs SET output = $1 WHERE id = $2', ['changed', first.id]), '42501');
    await pgRefusal(c.query('DELETE FROM engine.fact_runs WHERE id = $1', [first.id]), '42501');
  } finally { await c.end(); }
});

test('readFact returns null for a missing fact', async () => {
  const db = await database(), c = await client(db);
  try { assert.equal(await read(c, missing), null); }
  finally { await c.end(); }
});

test('a failed transaction rolls back both a fact and its run', async () => {
  const db = await database(), c = await client(db), observer = await admin(db);
  try {
    let id = '', runId = '';
    const stop = new Error('stop');
    await assert.rejects(withTransaction(c, async tx => {
      id = await addFact(tx, design);
      runId = (await recordRun(tx, id, run('x'))).id;
      throw stop;
    }), error => { assert.strictEqual(error, stop); return true; });
    assert.equal((await observer.query('SELECT count(*)::int AS n FROM engine.facts WHERE id = $1', [id])).rows[0].n, 0);
    assert.equal((await observer.query('SELECT count(*)::int AS n FROM engine.fact_runs WHERE id = $1', [runId])).rows[0].n, 0);
  } finally { await c.end(); await observer.end(); }
});

test('backup reads both tables, runtime grants are narrow and migration is recorded', async () => {
  const db = await database(), c = await client(db), backup = await client(db, 'engine_backup'), observer = await admin(db);
  try {
    const id = await add(c);
    await record(c, id, run('x')); await record(c, id, run('x')); await record(c, id, run('y'));
    assert.equal((await backup.query('SELECT count(*)::int AS n FROM engine.facts')).rows[0].n, 1);
    assert.equal((await backup.query('SELECT count(*)::int AS n FROM engine.fact_runs')).rows[0].n, 3);
    for (const table of ['facts', 'fact_runs']) {
      const grants = await observer.query('SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1 AND table_schema = $2 AND table_name = $3', ['engine_runtime', 'engine', table]);
      assert.deepEqual(grants.rows.map(r => r.privilege_type).sort(), ['INSERT', 'SELECT']);
    }
    assert.deepEqual((await observer.query('SELECT version, name FROM engine.schema_version WHERE version = $1', [5])).rows, [{ version: 5, name: '0005_facts.sql' }]);
  } finally { await c.end(); await backup.end(); await observer.end(); }
});

function typeErrors(tx: Transaction, c: pg.Client) {
  // @ts-expect-error an acceptance test requires a stand-in and build item
  addFact(tx, { ...design, kind: 'acceptance test' });
  // @ts-expect-error a run result is passed or failed
  recordRun(tx, 'a', { ...run('x'), result: 'maybe' });
  // @ts-expect-error checkFacts requires a transaction value
  checkFacts(c, []);
}
void typeErrors;

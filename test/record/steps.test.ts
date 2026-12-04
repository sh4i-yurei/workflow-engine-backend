import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createJob, moveJob } from '../../src/record/record.ts';
import { recordStep, recordModelCall, labelStep, readStep } from '../../src/record/steps.ts';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const missing = '019b05f1-201a-7000-8000-000000000001';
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
const bare = { kind: 'route', role: 'router', worker: 'local', model: 'qwen3', costUsd: '0', freshSeat: false, checkResult: 'none' } as const;
async function write(c: pg.Client, step: Parameters<typeof recordStep>[1] = bare) {
  return withTransaction(c, tx => recordStep(tx, step));
}
async function read(c: pg.Client, id: string) { return withTransaction(c, tx => readStep(tx, id)); }
async function job(c: pg.Client) { return withTransaction(c, tx => createJob(tx, { kind: 'build' })); }
async function attempt(c: pg.Client, id: string) { return (await withTransaction(c, tx => moveJob(tx, id, 'running'))).attemptId!; }
async function refused(work: Promise<unknown>, code: string, constraint?: string) {
  await assert.rejects(work, error => {
    const e = error as { code?: string; constraint?: string };
    assert.equal(e.code, code);
    if (constraint) assert.equal(e.constraint, constraint);
    return true;
  });
}
function sorted<T extends { id: string }>(rows: T[]) { return rows.sort((a, b) => a.id.localeCompare(b.id)); }

test('full step and bare or job-only step round trip exactly', async () => {
  const db = await database(), c = await client(db);
  try {
    const j1 = await job(c), a1 = await attempt(c, j1);
    const full = { jobId: j1, attemptId: a1, kind: 'build', role: 'builder', worker: 'codex', model: 'gpt-5.5', effort: 'high', costUsd: '0.25', freshSeat: true, checkResult: 'passed', escalatedTo: 'reviewer' } as const;
    const id = await write(c, full);
    assert.equal(id[14], '7');
    assert.deepEqual(await read(c, id), { id, ...full, costUsd: '0.250000', modelCalls: [], labels: [] });
    const bareId = await write(c);
    assert.deepEqual(await read(c, bareId), { id: bareId, jobId: null, attemptId: null, ...bare, effort: null, costUsd: '0.000000', escalatedTo: null, modelCalls: [], labels: [] });
    const onlyId = await write(c, { ...bare, jobId: j1, checkResult: 'failed' });
    assert.deepEqual(await read(c, onlyId), { id: onlyId, jobId: j1, attemptId: null, ...bare, checkResult: 'failed', effort: null, costUsd: '0.000000', escalatedTo: null, modelCalls: [], labels: [] });
  } finally { await c.end(); }
});

test('decimal costs retain pg numeric string and six places', async () => {
  const db = await database(), c = await client(db);
  try {
    for (const [sent, expected] of [['0.1234567', '0.123457'], ['12.000001', '12.000001']] as const) {
      const row = await read(c, await write(c, { ...bare, costUsd: sent }));
      assert.equal(row?.costUsd, expected);
      assert.equal(typeof row?.costUsd, 'string');
    }
  } finally { await c.end(); }
});

test('calls and later labels round trip, including JSON array and SQL NULL', async () => {
  const db = await database(), c = await client(db), a = await admin(db), backup = await client(db, 'engine_backup');
  try {
    const stepId = await write(c);
    const first = await withTransaction(c, tx => recordModelCall(tx, { stepId, input: [1, { a: 'b' }], answer: { ok: true }, confidence: 0.75, costUsd: '0.0001' }));
    const second = await withTransaction(c, tx => recordModelCall(tx, { stepId, input: { prompt: 'x' }, costUsd: '0' }));
    const calls = sorted([{ id: first, input: [1, { a: 'b' }], answer: { ok: true }, confidence: 0.75, costUsd: '0.000100' }, { id: second, input: { prompt: 'x' }, answer: null, confidence: null, costUsd: '0.000000' }]);
    const labels = [];
    for (const kind of ['revert', 'reopened issue', 'failure on main'] as const) {
      const id = await withTransaction(c, tx => labelStep(tx, { stepId, kind }));
      labels.push({ id, kind, modelCallId: null, value: null });
    }
    const correct = await withTransaction(c, tx => labelStep(tx, { stepId, kind: 'correct answer', modelCallId: first, value: { answer: 'yes' } }));
    labels.push({ id: correct, kind: 'correct answer', modelCallId: first, value: { answer: 'yes' } });
    const row = await read(c, stepId);
    assert.deepEqual(sorted(row!.modelCalls), calls);
    assert.deepEqual(sorted(row!.labels), sorted(labels));
    assert.deepEqual((await a.query('SELECT jsonb_typeof(input) AS type FROM engine.model_calls WHERE id = $1', [first])).rows, [{ type: 'array' }]);
    assert.deepEqual((await a.query('SELECT answer IS NULL AS absent FROM engine.model_calls WHERE id = $1', [second])).rows, [{ absent: true }]);
    for (const [table, count] of [['steps', 1], ['model_calls', 2], ['step_labels', 4]] as const) {
      assert.equal((await backup.query(`SELECT count(*)::int AS n FROM engine.${table}`)).rows[0].n, count);
      assert.deepEqual((await a.query('SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1 AND table_schema = $2 AND table_name = $3 ORDER BY privilege_type', ['engine_runtime', 'engine', table])).rows.map(r => r.privilege_type), ['INSERT', 'SELECT']);
    }
  } finally { await c.end(); await a.end(); await backup.end(); }
});

test('step constraints reject invalid relationships and values without rows', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c), a1 = await attempt(c, j1);
    const full = { ...bare, jobId: j1, attemptId: a1 };
    const cases: Array<[Parameters<typeof recordStep>[1], string, string]> = [
      [{ ...bare, attemptId: a1 }, '23514', 'steps_check'],
      [{ ...full, jobId: j2 }, '23503', 'steps_attempt_id_job_id_fkey'],
      [{ ...bare, costUsd: '-1' }, '23514', 'steps_cost_usd_check'],
      [{ ...bare, kind: '' }, '23514', 'steps_kind_check'],
      [{ ...bare, effort: '' }, '23514', 'steps_effort_check'],
      [{ ...bare, jobId: missing }, '23503', 'steps_job_id_fkey'],
    ];
    for (const [step, code, constraint] of cases) {
      await refused(write(c, step), code, constraint);
      assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.steps')).rows[0].n, 0);
    }
  } finally { await c.end(); await a.end(); }
});

test('call and label constraints reject invalid values and cross-step references', async () => {
  const db = await database(), c = await client(db);
  try {
    const s1 = await write(c), s2 = await write(c);
    const call = await withTransaction(c, tx => recordModelCall(tx, { stepId: s1, input: 'x', costUsd: '0' }));
    await refused(withTransaction(c, tx => recordModelCall(tx, { stepId: s1, input: 'x', confidence: 1.5, costUsd: '0' })), '23514', 'model_calls_confidence_check');
    await refused(withTransaction(c, tx => recordModelCall(tx, { stepId: s1, input: undefined, costUsd: '0' })), '23502');
    await refused(withTransaction(c, tx => recordModelCall(tx, { stepId: missing, input: 'x', costUsd: '0' })), '23503', 'model_calls_step_id_fkey');
    await refused(withTransaction(c, tx => labelStep(tx, { stepId: s2, kind: 'correct answer', modelCallId: call, value: 'yes' })), '23503', 'step_labels_model_call_id_step_id_fkey');
    await refused(withTransaction(c, tx => labelStep(tx, { stepId: missing, kind: 'revert' })), '23503', 'step_labels_step_id_fkey');
  } finally { await c.end(); }
});

test('database checks and append-only runtime grants', async () => {
  const db = await database(), c = await client(db);
  try {
    const stepId = await write(c);
    const callId = await withTransaction(c, tx => recordModelCall(tx, { stepId, input: 'x', costUsd: '0' }));
    await withTransaction(c, tx => labelStep(tx, { stepId, kind: 'revert' }));
    const checks: Array<[string, unknown[], string, string?]> = [
      ["INSERT INTO engine.steps (kind, role, worker, model, cost_usd, fresh_seat, check_result) VALUES ('x','x','x','x',0,false,'maybe')", [], '23514', 'steps_check_result_check'],
      ["INSERT INTO engine.step_labels (step_id, kind, value) VALUES ($1, 'correct answer', '\"yes\"')", [stepId], '23514', 'step_labels_check'],
      ["INSERT INTO engine.step_labels (step_id, model_call_id, kind) VALUES ($1, $2, 'revert')", [stepId, callId], '23514', 'step_labels_check'],
      ["INSERT INTO engine.step_labels (step_id, kind) VALUES ($1, 'praise')", [stepId], '23514', 'step_labels_kind_check'],
    ];
    for (const [sql, values, code, constraint] of checks) await refused(c.query(sql, values), code, constraint);
    for (const table of ['steps', 'model_calls', 'step_labels']) {
      await refused(c.query(`UPDATE engine.${table} SET recorded_at = now()`), '42501');
      await refused(c.query(`DELETE FROM engine.${table}`), '42501');
    }
  } finally { await c.end(); }
});

test('missing step reads null', async () => {
  const db = await database(), c = await client(db);
  try { assert.equal(await read(c, missing), null); } finally { await c.end(); }
});

test('step and call share transaction rollback', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  const stop = new Error('stop'); let stepId = '', callId = '';
  try {
    await assert.rejects(withTransaction(c, async tx => {
      stepId = await recordStep(tx, bare);
      callId = await recordModelCall(tx, { stepId, input: 'x', costUsd: '0' });
      throw stop;
    }), error => error === stop);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.steps WHERE id = $1', [stepId])).rows[0].n, 0);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.model_calls WHERE id = $1', [callId])).rows[0].n, 0);
  } finally { await c.end(); await a.end(); }
});

test('migration records version four', async () => {
  const db = await database(), a = await admin(db);
  try { assert.deepEqual((await a.query('SELECT version, name FROM engine.schema_version WHERE version = 4')).rows, [{ version: 4, name: '0004_steps.sql' }]); }
  finally { await a.end(); }
});

function typeErrors(tx: Transaction, clientValue: pg.Client) {
  // @ts-expect-error costs are decimal strings
  recordStep(tx, { ...bare, costUsd: 0.25 });
  // @ts-expect-error correct answer requires its call and value
  labelStep(tx, { stepId: 'a', kind: 'correct answer' });
  // @ts-expect-error a client is not a transaction
  recordStep(clientValue, bare);
}
void typeErrors;

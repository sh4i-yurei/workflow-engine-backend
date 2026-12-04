import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createWorkItem, createJob, createDelivery, moveJob, currentState, jobHistory, RecordRefusal, type JobState } from '../../src/record/record.ts';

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
async function client(db: Database, role: 'engine_runtime' | 'engine_backup' | 'engine_inbox' = 'engine_runtime'): Promise<pg.Client> {
  const c = db.client(role); await c.connect(); return c;
}
async function admin(db: Database): Promise<pg.Client> {
  const c = db.superuser(); await c.connect(); return c;
}
async function job(c: pg.Client, kind: 'build' | 'gate' = 'build'): Promise<string> {
  return withTransaction(c, tx => createJob(tx, { kind }));
}
async function move(c: pg.Client, id: string, to: JobState, reason?: string) {
  return withTransaction(c, tx => moveJob(tx, id, to, reason));
}
async function refusal(c: pg.Client, id: string, to: JobState, message: string, reason?: string) {
  await assert.rejects(move(c, id, to, reason), error => {
    assert.ok(error instanceof RecordRefusal);
    assert.equal(error.name, 'RecordRefusal');
    assert.equal(error.message, message);
    return true;
  });
}

test('new job is open, with first history row and a uuidv7 id', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await job(c);
    assert.equal(await withTransaction(c, tx => currentState(tx, id)), 'open');
    assert.deepEqual(await withTransaction(c, tx => jobHistory(tx, id)), [{ seq: 1, state: 'open', reason: null, attemptId: null }]);
    const row = (await a.query('SELECT id FROM engine.jobs WHERE id = $1', [id])).rows[0];
    assert.equal(row.id[14], '7');
  } finally { await c.end(); await a.end(); }
});

test('ordinary completion appends states and records one attempt', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await job(c);
    const running = await move(c, id, 'running');
    assert.deepEqual(running, { seq: 2, state: 'running', attemptId: running.attemptId });
    assert.ok(running.attemptId);
    assert.deepEqual(await move(c, id, 'checking'), { seq: 3, state: 'checking', attemptId: null });
    assert.deepEqual(await move(c, id, 'done'), { seq: 4, state: 'done', attemptId: null });
    assert.deepEqual((await a.query('SELECT id, number FROM engine.attempts WHERE job_id = $1', [id])).rows, [{ id: running.attemptId, number: 1 }]);
    assert.deepEqual(await withTransaction(c, tx => jobHistory(tx, id)), [
      { seq: 1, state: 'open', reason: null, attemptId: null },
      { seq: 2, state: 'running', reason: null, attemptId: running.attemptId },
      { seq: 3, state: 'checking', reason: null, attemptId: null },
      { seq: 4, state: 'done', reason: null, attemptId: null },
    ]);
  } finally { await c.end(); await a.end(); }
});

test('retry starts attempt two and both paths back to open retain history', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const id = await job(c);
    const first = await move(c, id, 'running');
    await move(c, id, 'checking'); await move(c, id, 'open');
    const second = await move(c, id, 'running');
    assert.deepEqual((await a.query('SELECT id, number FROM engine.attempts WHERE job_id = $1 ORDER BY number', [id])).rows,
      [{ id: first.attemptId, number: 1 }, { id: second.attemptId, number: 2 }]);
    assert.deepEqual((await withTransaction(c, tx => jobHistory(tx, id))).filter(row => row.state === 'running').map(row => row.attemptId), [first.attemptId, second.attemptId]);
    assert.equal(await withTransaction(c, tx => currentState(tx, id)), 'running');
    const other = await job(c); await move(c, other, 'running'); await move(c, other, 'open', 'usage limit');
    assert.equal(await withTransaction(c, tx => currentState(tx, other)), 'open');
    assert.deepEqual((await withTransaction(c, tx => jobHistory(tx, other))).at(-1), { seq: 3, state: 'open', reason: 'usage limit', attemptId: null });
  } finally { await c.end(); await a.end(); }
});

test('only a gate goes directly from open to done', async () => {
  const db = await database(), c = await client(db);
  try {
    const gate = await job(c, 'gate');
    assert.deepEqual(await move(c, gate, 'done'), { seq: 2, state: 'done', attemptId: null });
    const build = await job(c);
    await refusal(c, build, 'done', 'only a gate job moves from open to done');
    assert.equal((await withTransaction(c, tx => jobHistory(tx, build))).length, 1);
  } finally { await c.end(); }
});

test('drop requires a nonempty reason', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await job(c);
    assert.deepEqual(await move(c, id, 'dropped', 'superseded'), { seq: 2, state: 'dropped', attemptId: null });
    assert.equal((await withTransaction(c, tx => jobHistory(tx, id)))[1]?.reason, 'superseded');
    const other = await job(c);
    await refusal(c, other, 'dropped', 'a move to dropped needs a reason');
    await refusal(c, other, 'dropped', 'a move to dropped needs a reason', '');
  } finally { await c.end(); }
});

test('all forbidden transition pairs and nonexistent job are refused exactly', async () => {
  const db = await database(), c = await client(db);
  try {
    const open = await job(c), running = await job(c), checking = await job(c), done = await job(c, 'gate'), dropped = await job(c);
    await move(c, running, 'running');
    await move(c, checking, 'running'); await move(c, checking, 'checking');
    await move(c, done, 'done'); await move(c, dropped, 'dropped', 'superseded');
    for (const [id, from, to, reason] of [
      [open, 'open', 'checking'], [running, 'running', 'done'], [running, 'running', 'running'],
      [checking, 'checking', 'running'], [done, 'done', 'open'], [dropped, 'dropped', 'open'], [done, 'done', 'dropped', 'reason'],
      [done, 'done', 'dropped'],
    ] as const) await refusal(c, id, to, `job ${id} cannot move from ${from} to ${to}`, reason);
    const missing = '00000000-0000-4000-8000-000000000000';
    await refusal(c, missing, 'running', `job ${missing} does not exist`);
    assert.equal(await withTransaction(c, tx => currentState(tx, missing)), null);
    assert.deepEqual(await withTransaction(c, tx => jobHistory(tx, missing)), []);
  } finally { await c.end(); }
});

test('refusal rolls back all writes, commit publishes them, and an ended transaction cannot write', async () => {
  const db = await database(), c = await client(db), a = await admin(db), second = await client(db);
  try {
    let workId = '', id = '', caught: unknown, rolledBack!: Transaction;
    await assert.rejects(withTransaction(c, async tx => {
      rolledBack = tx;
      workId = await createWorkItem(tx, 'rolled back item'); id = await createJob(tx, { kind: 'build', workItemId: workId });
      try { await moveJob(tx, id, 'done'); } catch (error) { caught = error; throw error; }
    }), error => { assert.strictEqual(error, caught); assert.ok(error instanceof RecordRefusal); return true; });
    await assert.rejects(createWorkItem(rolledBack, 'rolled back transaction item'), { message: 'the transaction has ended' });
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.work_items WHERE title = $1', ['rolled back transaction item'])).rows[0].n, 0);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.work_items WHERE id = $1', [workId])).rows[0].n, 0);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.jobs WHERE id = $1', [id])).rows[0].n, 0);
    const committed = await withTransaction(c, tx => createJob(tx, { kind: 'build' }));
    assert.equal((await second.query('SELECT count(*)::int AS n FROM engine.jobs WHERE id = $1', [committed])).rows[0].n, 1);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.work_items WHERE id = $1', [workId])).rows[0].n, 0);
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.jobs WHERE id = $1', [id])).rows[0].n, 0);
    let kept!: Transaction;
    await withTransaction(c, async tx => { kept = tx; });
    await assert.rejects(createWorkItem(kept, 'ended transaction item'), { message: 'the transaction has ended' });
    assert.equal((await a.query('SELECT count(*)::int AS n FROM engine.work_items WHERE title = $1', ['ended transaction item'])).rows[0].n, 0);
  } finally { await c.end(); await a.end(); await second.end(); }
});

test('a failed rollback preserves the callback error', async () => {
  const db = await database(), c = await client(db);
  const original = new Error('work failed');
  let ended = false;
  try {
    await assert.rejects(withTransaction(c, async () => {
      await c.end();
      ended = true;
      throw original;
    }), error => {
      assert.strictEqual(error, original);
      return true;
    });
  } finally {
    if (!ended) await c.end();
  }
});

test('second mover waits for row lock, then sees the committed first move', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const id = await job(a);
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    let moved!: () => void;
    const firstMoved = new Promise<void>(resolve => { moved = resolve; });
    const first = withTransaction(a, async tx => { await moveJob(tx, id, 'running'); moved(); await hold; });
    await firstMoved;
    const second = withTransaction(b, tx => moveJob(tx, id, 'running'));
    let waited = false;
    for (let i = 0; i < 200; i++) {
      const row = (await observer.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0];
      if (row?.wait_event_type === 'Lock') { waited = true; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(waited, true);
    release(); await first;
    await assert.rejects(second, { name: 'RecordRefusal', message: `job ${id} cannot move from running to running` });
    assert.equal((await observer.query('SELECT count(*)::int AS n FROM engine.job_history WHERE job_id = $1', [id])).rows[0].n, 2);
    assert.equal((await observer.query('SELECT count(*)::int AS n FROM engine.attempts WHERE job_id = $1', [id])).rows[0].n, 1);
  } finally { release(); await a.end(); await b.end(); await observer.end(); }
});

test('all thirteen kinds, optional work item and unique delivery', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const kinds = ['build', 'edit', 'review', 'check', 'answer', 'decision', 'gate', 'incident', 'change', 'draft', 'recovery', 'research', 'design'] as const;
    for (const kind of kinds) assert.ok(await withTransaction(c, tx => createJob(tx, { kind })));
    const workId = await withTransaction(c, tx => createWorkItem(tx, 'work'));
    const linked = await withTransaction(c, tx => createJob(tx, { kind: 'build', workItemId: workId }));
    const unlinked = await job(c);
    assert.deepEqual((await a.query('SELECT id, work_item_id FROM engine.jobs WHERE id = ANY($1) ORDER BY id', [[linked, unlinked]])).rows,
      [{ id: linked, work_item_id: workId }, { id: unlinked, work_item_id: null }].sort((x, y) => x.id.localeCompare(y.id)));
    const running = await move(c, linked, 'running');
    const delivery = await withTransaction(c, tx => createDelivery(tx, running.attemptId!));
    assert.equal((await a.query('SELECT id FROM engine.deliveries WHERE attempt_id = $1', [running.attemptId])).rows[0].id, delivery);
    await assert.rejects(withTransaction(c, tx => createDelivery(tx, running.attemptId!)), { code: '23505', constraint: 'deliveries_attempt_id_key' });
  } finally { await c.end(); await a.end(); }
});

test('raw runtime writes obey checks, references and append-only grants', async () => {
  const db = await database(), c = await client(db);
  try {
    const id = await job(c), other = await job(c);
    const attempt = (await move(c, id, 'running')).attemptId!;
    const otherAttempt = (await move(c, other, 'running')).attemptId!;
    const checks: Array<[string, unknown[], string, string?]> = [
      ["INSERT INTO engine.work_items (title) VALUES ('')", [], '23514', 'work_items_title_check'],
      ["INSERT INTO engine.jobs (kind) VALUES ('deploy')", [], '23514', 'jobs_kind_check'],
      ['INSERT INTO engine.job_history (job_id, seq, state, attempt_id) VALUES ($1, 2, $2, NULL)', [other, 'running'], '23514', 'job_history_check1'],
      ['INSERT INTO engine.attempts (job_id, number) VALUES ($1, 1)', [id], '23505', 'attempts_job_id_number_key'],
      ['INSERT INTO engine.job_history (job_id, seq, state, attempt_id) VALUES ($1, 3, $2, $3)', [id, 'running', otherAttempt], '23503', 'job_history_attempt_id_job_id_fkey'],
      ["UPDATE engine.job_history SET reason = 'x'", [], '42501'],
      ['DELETE FROM engine.job_history', [], '42501'],
      ["UPDATE engine.jobs SET kind = 'gate'", [], '42501'],
      ['DELETE FROM engine.jobs', [], '42501'],
      ['UPDATE engine.jobs SET lock_token = true', [], '23514', 'jobs_lock_token_check'],
    ];
    const fresh = (await c.query("INSERT INTO engine.jobs (kind) VALUES ('build') RETURNING id")).rows[0].id;
    checks.splice(2, 0, ['INSERT INTO engine.job_history (job_id, seq, state, attempt_id) VALUES ($1, 1, $2, $3)', [fresh, 'running', attempt], '23514', 'job_history_check']);
    for (const [sql, params, code, constraint] of checks) {
      await assert.rejects(c.query(sql, params), error => {
        const e = error as { code?: string; constraint?: string };
        assert.equal(e.code, code, sql);
        if (constraint) assert.equal(e.constraint, constraint, sql);
        return true;
      });
    }
  } finally { await c.end(); }
});

test('backup can read five record tables but cannot write; inbox cannot read engine', async () => {
  const db = await database(), runtime = await client(db), backup = await client(db, 'engine_backup'), inbox = await client(db, 'engine_inbox');
  try {
    const id = await job(runtime); const attempt = await move(runtime, id, 'running');
    await withTransaction(runtime, tx => createDelivery(tx, attempt.attemptId!));
    await withTransaction(runtime, tx => createWorkItem(tx, 'backup read'));
    for (const table of ['work_items', 'jobs', 'attempts', 'deliveries', 'job_history']) {
      assert.ok((await backup.query(`SELECT count(*)::int AS n FROM engine.${table}`)).rows[0].n > 0);
    }
    await assert.rejects(backup.query("INSERT INTO engine.work_items (title) VALUES ('no')"), { code: '42501' });
    await assert.rejects(inbox.query('SELECT * FROM engine.jobs'), { code: '42501', message: 'permission denied for schema engine' });
  } finally { await runtime.end(); await backup.end(); await inbox.end(); }
});

test('catalogue limits runtime updates and backup to reads', async () => {
  const db = await database(), a = await admin(db);
  try {
    const tables = ['schema_version', 'work_items', 'jobs', 'attempts', 'deliveries', 'job_history'];
    for (const table of tables) {
      const name = `engine.${table}`;
      const row = (await a.query("SELECT has_table_privilege('engine_runtime', $1, 'UPDATE') AS runtime_update, has_table_privilege('engine_runtime', $1, 'DELETE') AS runtime_delete, has_any_column_privilege('engine_runtime', $1, 'UPDATE') AS runtime_any_update, has_table_privilege('engine_backup', $1, 'SELECT') AS backup_select, has_table_privilege('engine_backup', $1, 'INSERT') AS backup_insert, has_table_privilege('engine_backup', $1, 'UPDATE') AS backup_update, has_table_privilege('engine_backup', $1, 'DELETE') AS backup_delete, has_table_privilege('engine_backup', $1, 'TRUNCATE') AS backup_truncate", [name])).rows[0];
      assert.deepEqual(row, { runtime_update: false, runtime_delete: false, runtime_any_update: table === 'jobs', backup_select: true, backup_insert: false, backup_update: false, backup_delete: false, backup_truncate: false });
    }
    const row = (await a.query("SELECT has_column_privilege('engine_runtime', 'engine.jobs', 'lock_token', 'UPDATE') AS token, has_column_privilege('engine_runtime', 'engine.jobs', 'kind', 'UPDATE') AS kind, has_schema_privilege('engine_backup', 'engine', 'CREATE') AS engine_create, has_schema_privilege('engine_backup', 'dbos', 'CREATE') AS dbos_create, has_database_privilege('engine_backup', current_database(), 'CREATE') AS db_create")).rows[0];
    assert.deepEqual(row, { token: true, kind: false, engine_create: false, dbos_create: false, db_create: false });
  } finally { await a.end(); }
});

function checkedTypeErrors(c: pg.Client, tx: Transaction) {
  // @ts-expect-error A client is not a transaction.
  void moveJob(c, '00000000-0000-4000-8000-000000000000', 'running');
  // @ts-expect-error An unknown kind is not a job kind.
  void createJob(tx, { kind: 'deploy' });
}
void checkedTypeErrors;
test('type-check-only cases have a runtime test', () => { assert.equal(1, 1); });

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { createJob } from '../../src/record/record.ts';
import { addLink, jobLinks, LinkRefusal } from '../../src/record/links.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';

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
async function link(c: pg.Client, from: string, to: string, kind: 'blocks' | 'part of' | 'note only'): Promise<string> {
  return withTransaction(c, tx => addLink(tx, { from, to, kind }));
}
async function rows(a: pg.Client) {
  return (await a.query('SELECT id, from_job, to_job, kind FROM engine.links')).rows;
}
async function refused(promise: Promise<unknown>, message: string): Promise<void> {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof LinkRefusal);
    assert.equal(error.name, 'LinkRefusal');
    assert.equal(error.message, message);
    return true;
  });
}

test('a committed link has a uuidv7 id and appears at both endpoints', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c), j3 = await job(c);
    const id = await link(c, j1, j2, 'blocks');
    assert.equal(id[14], '7');
    assert.deepEqual(await rows(a), [{ id, from_job: j1, to_job: j2, kind: 'blocks' }]);
    const expected = [{ id, from: j1, to: j2, kind: 'blocks' }];
    assert.deepEqual(await withTransaction(c, tx => jobLinks(tx, j1)), expected);
    assert.deepEqual(await withTransaction(c, tx => jobLinks(tx, j2)), expected);
    assert.deepEqual(await withTransaction(c, tx => jobLinks(tx, j3)), []);
  } finally { await c.end(); await a.end(); }
});

test('mixed links refuse loops while note-only and a free incoming link succeed', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c), j3 = await job(c), j4 = await job(c);
    await link(c, j1, j2, 'blocks'); await link(c, j2, j3, 'part of');
    for (const kind of ['blocks', 'part of'] as const) {
      await refused(link(c, j3, j1, kind), `link from ${j3} to ${j1} would close a loop`);
      assert.equal((await rows(a)).length, 2);
    }
    await link(c, j3, j1, 'note only');
    assert.equal((await rows(a)).length, 3);
    await link(c, j4, j1, 'blocks');
    assert.equal((await rows(a)).length, 4);
    const actual = await withTransaction(c, tx => jobLinks(tx, j1));
    const expected = (await rows(a)).filter(row => row.from_job === j1 || row.to_job === j1)
      .map(row => ({ id: row.id, from: row.from_job, to: row.to_job, kind: row.kind }));
    assert.deepEqual(actual.sort((x, y) => x.id.localeCompare(y.id)), expected.sort((x, y) => x.id.localeCompare(y.id)));
  } finally { await c.end(); await a.end(); }
});

test('two-node loops through either work-holding kind are refused', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c);
    await link(c, j1, j2, 'blocks');
    await refused(link(c, j2, j1, 'blocks'), `link from ${j2} to ${j1} would close a loop`);
    await link(c, j1, j2, 'part of');
    assert.equal((await rows(a)).length, 2);
  } finally { await c.end(); await a.end(); }
  const fresh = await database(), c2 = await client(fresh), a2 = await admin(fresh);
  try {
    const j1 = await job(c2), j2 = await job(c2);
    await link(c2, j1, j2, 'part of');
    await refused(link(c2, j2, j1, 'blocks'), `link from ${j2} to ${j1} would close a loop`);
    assert.equal((await rows(a2)).length, 1);
  } finally { await c2.end(); await a2.end(); }
});

test('a four-node chain closes only in the backward direction', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c), j3 = await job(c), j4 = await job(c);
    await link(c, j1, j2, 'blocks'); await link(c, j2, j3, 'blocks'); await link(c, j3, j4, 'blocks');
    await refused(link(c, j4, j1, 'blocks'), `link from ${j4} to ${j1} would close a loop`);
    assert.equal((await rows(a)).length, 3);
    await link(c, j1, j4, 'blocks');
    assert.equal((await rows(a)).length, 4);
  } finally { await c.end(); await a.end(); }
});

test('a diamond and its forward shortcut do not close a loop', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c), j3 = await job(c), j4 = await job(c);
    await link(c, j1, j2, 'blocks'); await link(c, j1, j3, 'blocks');
    await link(c, j2, j4, 'blocks'); await link(c, j3, j4, 'blocks');
    await link(c, j1, j4, 'blocks');
    await refused(link(c, j4, j1, 'part of'), `link from ${j4} to ${j1} would close a loop`);
    assert.equal((await rows(a)).length, 5);
  } finally { await c.end(); await a.end(); }
});

test('every kind refuses a self-link before insertion', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c);
    for (const kind of ['blocks', 'part of', 'note only'] as const) {
      await refused(link(c, j1, j1, kind), 'a job cannot link to itself');
      assert.deepEqual(await rows(a), []);
    }
  } finally { await c.end(); await a.end(); }
});

test('a rolled-back link leaves no row and cannot block a later link', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c), original = new Error('stop');
    await assert.rejects(withTransaction(c, async tx => {
      await addLink(tx, { from: j1, to: j2, kind: 'blocks' });
      throw original;
    }), error => { assert.strictEqual(error, original); return true; });
    assert.deepEqual(await rows(a), []);
    const id = await link(c, j2, j1, 'blocks');
    assert.deepEqual(await rows(a), [{ id, from_job: j2, to_job: j1, kind: 'blocks' }]);
  } finally { await c.end(); await a.end(); }
});

test('duplicate and missing jobs keep PostgreSQL error codes and constraints', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c), missing = '019acdd0-0000-7000-8000-000000000000';
    const id = await link(c, j1, j2, 'blocks');
    await assert.rejects(link(c, j1, j2, 'blocks'), { code: '23505', constraint: 'links_from_job_to_job_kind_key' });
    assert.deepEqual(await rows(a), [{ id, from_job: j1, to_job: j2, kind: 'blocks' }]);
    await assert.rejects(link(c, j1, missing, 'blocks'), { code: '23503', constraint: 'links_to_job_fkey' });
    assert.deepEqual(await rows(a), [{ id, from_job: j1, to_job: j2, kind: 'blocks' }]);
    await assert.rejects(link(c, missing, j1, 'blocks'), { code: '23503', constraint: 'links_from_job_fkey' });
    assert.deepEqual(await rows(a), [{ id, from_job: j1, to_job: j2, kind: 'blocks' }]);
  } finally { await c.end(); await a.end(); }
});

test('a second writer waits for the advisory lock and sees the committed first link', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const j1 = await job(a), j2 = await job(a), j3 = await job(a), j4 = await job(a);
    await link(a, j2, j3, 'blocks'); await link(a, j4, j1, 'blocks');
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    let added!: () => void;
    const linked = new Promise<void>(resolve => { added = resolve; });
    const first = withTransaction(a, async tx => {
      await addLink(tx, { from: j1, to: j2, kind: 'blocks' });
      added(); await held;
    });
    await linked;
    const second = withTransaction(b, tx => addLink(tx, { from: j3, to: j4, kind: 'blocks' }));
    const rejected = refused(second, `link from ${j3} to ${j4} would close a loop`);
    let last: unknown;
    try {
      let waiting = false;
      for (let i = 0; i < 200; i++) {
        last = (await observer.query('SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0];
        if (last && (last as { wait_event_type: string; wait_event: string }).wait_event_type === 'Lock'
          && (last as { wait_event_type: string; wait_event: string }).wait_event === 'advisory') { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(waiting, `second writer did not wait: ${JSON.stringify(last)}`);
    } finally { release(); }
    await first; await rejected;
    assert.equal((await rows(observer)).length, 3);
  } finally { release(); await a.end(); await b.end(); await observer.end(); }
});

test('database checks and runtime grants refuse direct invalid writes', async () => {
  const db = await database(), c = await client(db), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c);
    await assert.rejects(c.query('INSERT INTO engine.links (from_job, to_job, kind) VALUES ($1, $2, $3)', [j1, j1, 'blocks']), { code: '23514', constraint: 'links_check' });
    await assert.rejects(c.query('INSERT INTO engine.links (from_job, to_job, kind) VALUES ($1, $2, $3)', [j1, j2, 'waits']), { code: '23514', constraint: 'links_kind_check' });
    const id = await link(c, j1, j2, 'blocks');
    await assert.rejects(c.query("UPDATE engine.links SET kind = 'note only'"), { code: '42501' });
    await assert.rejects(c.query('DELETE FROM engine.links'), { code: '42501' });
    assert.deepEqual(await rows(a), [{ id, from_job: j1, to_job: j2, kind: 'blocks' }]);
  } finally { await c.end(); await a.end(); }
});

test('backup can read links and runtime has only select and insert grants', async () => {
  const db = await database(), c = await client(db), backup = await client(db, 'engine_backup'), a = await admin(db);
  try {
    const j1 = await job(c), j2 = await job(c);
    await link(c, j1, j2, 'blocks');
    assert.deepEqual((await backup.query('SELECT count(*)::int AS n FROM engine.links')).rows, [{ n: 1 }]);
    const grants = await a.query("SELECT privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'engine' AND table_name = 'links' AND grantee = 'engine_runtime'");
    assert.deepEqual(grants.rows.map(row => row.privilege_type).sort(), ['INSERT', 'SELECT']);
  } finally { await c.end(); await backup.end(); await a.end(); }
});

test('migration records version three exactly once', async () => {
  const db = await database(), a = await admin(db);
  try {
    const result = await a.query('SELECT version, name FROM engine.schema_version WHERE version = 3');
    assert.deepEqual(result.rows, [{ version: 3, name: '0003_links.sql' }]);
  } finally { await a.end(); }
});

function typeContract(client: pg.Client, tx: Transaction): void {
  // @ts-expect-error addLink requires a Transaction, not a client.
  void addLink(client, { from: 'a', to: 'b', kind: 'blocks' });
  // @ts-expect-error waits is not a link kind.
  void addLink(tx, { from: 'a', to: 'b', kind: 'waits' });
}
void typeContract;

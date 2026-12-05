import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startPostgres, type Database, type Server } from '../db/postgres.ts';
import { withTransaction, type Transaction } from '../../src/record/transaction.ts';
import { createJob, currentState, moveJob, type JobState } from '../../src/record/record.ts';
import { recordOwner } from '../../src/record/owners.ts';
import type { Owner } from '../../src/owners/domains.ts';
import { claimJob, DispatchRefusal, recordPlan, type Plan } from '../../src/dispatch/ready.ts';
import { admitJob, loadSlots, type Slots } from '../../src/dispatch/admission.ts';

type Kind = Parameters<typeof createJob>[1]['kind'];
const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const realPath = fileURLToPath(new URL('../../config/slots.json', import.meta.url));
const standard: Plan = { class: 'standard', priority: 'P2', size: 'Feature', notBefore: null };
const p1: Plan = { ...standard, priority: 'P1' };
const p3: Plan = { ...standard, priority: 'P3' };
const pm = (of: string): Owner => ({ owner: 'project manager', of });
const operator: Owner = { owner: 'operator' };

const S: Slots = {
  kinds: {
    build: { role: 'builder', worker: 'codex', laptopMutation: false, needsMe: true },
    edit: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: true },
    review: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    check: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    answer: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    decision: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: true },
    incident: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    change: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    draft: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    recovery: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    research: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
    design: { role: 'seat', worker: 'claude', laptopMutation: false, needsMe: false },
  },
  roles: { builder: { perOwner: 2 }, 'local model': { total: 1 } },
  workers: { codex: { total: 4 } },
  laptopMutationRuns: 1,
  preferOthersAt: 5,
};

let server: Server;
before(async () => { server = await startPostgres(); });
after(async () => { await server?.close(); });

async function database(): Promise<Database> {
  const db = await server.database();
  const result = spawnSync(process.execPath, [cli], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return db;
}
async function client(db: Database): Promise<pg.Client> {
  const c = db.client('engine_runtime'); await c.connect(); return c;
}
async function admin(db: Database): Promise<pg.Client> { const c = db.superuser(); await c.connect(); return c; }
async function create(c: pg.Client, kind: Kind, owner?: Owner, plan: Plan | null = standard): Promise<string> {
  return withTransaction(c, async tx => {
    const id = await createJob(tx, { kind });
    if (owner) await recordOwner(tx, id, { trigger: 'engine' }, owner);
    if (plan) await recordPlan(tx, id, plan);
    return id;
  });
}
async function move(c: pg.Client, id: string, ...states: JobState[]): Promise<void> {
  for (const state of states) await withTransaction(c, tx => moveJob(tx, id, state));
}
async function state(c: pg.Client, id: string): Promise<JobState | null> { return withTransaction(c, tx => currentState(tx, id)); }
async function admit(c: pg.Client, owner: Owner, slots: Slots, waiting: number): Promise<string | null> {
  const result = await withTransaction(c, tx => admitJob(tx, owner, slots, waiting));
  if (result === null) return null;
  assert.equal(typeof result.attemptId, 'string');
  assert.ok(result.attemptId.length > 0);
  return result.jobId;
}
async function claimWith(c: pg.Client, owner: Owner, kinds?: ReadonlySet<string>): Promise<string | null> {
  const result = await withTransaction(c, tx => claimJob(tx, owner, kinds));
  return result === null ? null : result.jobId;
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

const scratch = mkdtempSync(path.join(os.tmpdir(), 'engine-slots-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let next = 0;
function file(content: string): string {
  const target = path.join(scratch, `${next++}.json`);
  writeFileSync(target, content);
  return target;
}
function real(): Record<string, any> { return structuredClone(JSON.parse(readFileSync(realPath).toString())) as Record<string, any>; }
function changed(change: (value: Record<string, any>) => void): string {
  const value = real(); change(value); return file(JSON.stringify(value));
}
function refused(target: string, message: string): void {
  assert.throws(() => loadSlots(target), error => {
    assert.ok(error instanceof DispatchRefusal);
    assert.equal(error.name, 'DispatchRefusal');
    assert.equal(error.message, message);
    return true;
  });
}

test('1 loadSlots reads the real file and the accepted variants', () => {
  assert.deepEqual(loadSlots(realPath), S);
  assert.deepEqual(loadSlots(changed(v => { v.note = 'x'; })), S);
  assert.deepEqual(loadSlots(changed(v => { v.roles = {}; v.workers = {}; })), { ...S, roles: {}, workers: {} });
  assert.deepEqual(loadSlots(changed(v => { v.roles.builder = { perOwner: 2, total: 3 }; })), { ...S, roles: { ...S.roles, builder: { perOwner: 2, total: 3 } } });
});

test('2 loadSlots refuses a wrong shape or a wrong set of kinds', () => {
  for (const text of ['[]', 'null', '"x"']) {
    const target = file(text);
    refused(target, `${target} must hold objects of kinds, roles and workers`);
  }
  for (const change of [
    (v: Record<string, any>) => { v.kinds = []; },
    (v: Record<string, any>) => { delete v.roles; },
    (v: Record<string, any>) => { v.workers = null; },
  ]) {
    const target = changed(change);
    refused(target, `${target} must hold objects of kinds, roles and workers`);
  }
  let target = changed(v => { v.kinds.gate = structuredClone(v.kinds.build); });
  refused(target, `${target} names an unknown kind: gate`);
  target = changed(v => { v.kinds.deploy = structuredClone(v.kinds.build); });
  refused(target, `${target} names an unknown kind: deploy`);
  target = changed(v => { v.kinds.gate = structuredClone(v.kinds.build); delete v.kinds.design; });
  refused(target, `${target} names an unknown kind: gate`);
  target = changed(v => { delete v.kinds.design; });
  refused(target, `${target} leaves out the kind design`);
  target = changed(v => { delete v.kinds.build; });
  refused(target, `${target} leaves out the kind build`);
  assert.throws(() => loadSlots(file('{')), error => error instanceof SyntaxError);
});

test('3 loadSlots refuses a kind setting that is incomplete', () => {
  const cases: Array<[string, (v: Record<string, any>) => void]> = [
    ['build', v => { v.kinds.build = 'builder'; }],
    ['build', v => { v.kinds.build = null; }],
    ['review', v => { v.kinds.review.role = ''; }],
    ['review', v => { v.kinds.review.role = 3; }],
    ['edit', v => { delete v.kinds.edit.worker; }],
    ['edit', v => { v.kinds.edit.worker = ''; }],
    ['check', v => { v.kinds.check.laptopMutation = 'no'; }],
    ['answer', v => { delete v.kinds.answer.needsMe; }],
    ['build', v => { v.kinds.build = 'x'; v.kinds.design = 'x'; }],
  ];
  for (const [kind, change] of cases) {
    const target = changed(change);
    refused(target, `${target}: ${kind} must give a role, a worker, laptopMutation and needsMe`);
  }
  const extra = loadSlots(changed(v => { v.kinds.build.extra = 7; }));
  assert.deepEqual(extra.kinds.build, { ...S.kinds.build, extra: 7 });
});

test('4 loadSlots refuses limits, laptop mutation runs and the review queue setting', () => {
  const limit = 'must set perOwner, total or both, each a positive whole number';
  const cases: Array<[string, (v: Record<string, any>) => void]> = [
    [`roles builder ${limit}`, v => { v.roles.builder = { perOwner: 0 }; }],
    [`roles builder ${limit}`, v => { v.roles.builder = { perOwner: 1.5 }; }],
    [`roles builder ${limit}`, v => { v.roles.builder = { perOwner: '2' }; }],
    [`roles builder ${limit}`, v => { v.roles.builder = {}; }],
    [`roles builder ${limit}`, v => { v.roles.builder = { perOwner: 2, max: 3 }; }],
    [`roles builder ${limit}`, v => { v.roles.builder = 2; }],
    [`roles builder ${limit}`, v => { v.roles.builder = null; }],
    [`roles builder ${limit}`, v => { v.roles.builder = []; }],
    [`roles local model ${limit}`, v => { v.roles['local model'] = { total: 0 }; }],
    [`workers codex ${limit}`, v => { v.workers.codex = { total: -1 }; }],
    ['laptopMutationRuns must be a positive whole number', v => { v.laptopMutationRuns = 0; }],
    ['laptopMutationRuns must be a positive whole number', v => { delete v.laptopMutationRuns; }],
    ['preferOthersAt must be a positive whole number', v => { v.preferOthersAt = 2.5; }],
    ['preferOthersAt must be a positive whole number', v => { delete v.preferOthersAt; }],
    ['laptopMutationRuns must be a positive whole number', v => { v.laptopMutationRuns = 0; v.preferOthersAt = 0; }],
  ];
  for (const [message, change] of cases) {
    const target = changed(change);
    refused(target, `${target}: ${message}`);
  }
  const target = changed(v => { v.roles.builder = { perOwner: 1 }; v.workers.codex = { perOwner: 2, total: 3 }; });
  assert.deepEqual(loadSlots(target).workers, { codex: { perOwner: 2, total: 3 } });
  const both = changed(v => { v.roles.builder = { perOwner: 0 }; v.workers.codex = { total: 0 }; });
  refused(both, `${both}: roles builder ${limit}`);
});

test('5 slots are counted per owner and release when a job leaves running or checking', async () => {
  const db = await database(), c = await client(db);
  try {
    const P = pm('P'), Q = pm('Q');
    const pb1 = await create(c, 'build', P); await move(c, pb1, 'running');
    const pb2 = await create(c, 'build', P); await move(c, pb2, 'running', 'checking');
    const pb3 = await create(c, 'build', P); await move(c, pb3, 'running', 'checking', 'done');
    const pb4 = await create(c, 'build', P, p1);
    const pr1 = await create(c, 'review', P);
    assert.equal(await admit(c, P, S, 0), pr1);
    assert.equal(await state(c, pr1), 'running');
    assert.equal(await state(c, pb4), 'open');
    const qb1 = await create(c, 'build', Q);
    assert.equal(await admit(c, Q, S, 0), qb1);
    await move(c, pb2, 'done');
    assert.equal(await admit(c, P, S, 0), pb4);
    assert.equal(await state(c, pb4), 'running');
    assert.equal(await admit(c, P, S, 0), null);
  } finally { await c.end(); }
});

test('6 the worker total counts every owner and a job without an owner row', async () => {
  const db = await database(), c = await client(db);
  try {
    const A = pm('A'), C = pm('C');
    const aa1 = await create(c, 'build', A); await move(c, aa1, 'running');
    const aa2 = await create(c, 'build', A); await move(c, aa2, 'running');
    const ob1 = await create(c, 'build', operator); await move(c, ob1, 'running');
    const nb1 = await create(c, 'build'); await move(c, nb1, 'running');
    const cb1 = await create(c, 'build', C, p1);
    const ce1 = await create(c, 'edit', C);
    assert.equal(await admit(c, C, S, 0), ce1);
    assert.equal(await state(c, cb1), 'open');
    await move(c, aa2, 'open');
    assert.equal(await admit(c, C, S, 0), cb1);
    const ob2 = await create(c, 'build', operator);
    assert.equal(await admit(c, operator, S, 0), null);
    await move(c, ob1, 'checking', 'done');
    assert.equal(await admit(c, operator, S, 0), ob2);
  } finally { await c.end(); }
});

test('7 the operator is one owner and its jobs count against its own limit', async () => {
  const db = await database(), c = await client(db);
  try {
    const oa1 = await create(c, 'build', operator); await move(c, oa1, 'running');
    const oa2 = await create(c, 'build', operator); await move(c, oa2, 'running');
    const oa3 = await create(c, 'build', operator);
    const X = pm('X'), xb1 = await create(c, 'build', X);
    assert.equal(await admit(c, operator, S, 0), null);
    assert.equal(await state(c, oa3), 'open');
    assert.equal(await admit(c, X, S, 0), xb1);
  } finally { await c.end(); }
});

test('8 a role total holds a kind back while another kind still fits', async () => {
  const db = await database(), c = await client(db);
  try {
    const slots: Slots = { ...S, kinds: { ...S.kinds, review: { ...S.kinds.review, role: 'local model' } } };
    const X = pm('X'), Y = pm('Y');
    const xr1 = await create(c, 'review', X); await move(c, xr1, 'running');
    const yr1 = await create(c, 'review', Y, p1);
    const ya1 = await create(c, 'answer', Y);
    assert.equal(await admit(c, Y, slots, 0), ya1);
    assert.equal(await state(c, yr1), 'open');
    await move(c, xr1, 'checking', 'done');
    assert.equal(await admit(c, Y, slots, 0), yr1);
  } finally { await c.end(); }
});

test('9 a worker per-owner limit holds one owner back and not another', async () => {
  const db = await database(), c = await client(db);
  try {
    const slots: Slots = { ...S, workers: { codex: { total: 4 }, claude: { perOwner: 1 } } };
    const X = pm('X'), Y = pm('Y');
    const xe1 = await create(c, 'edit', X); await move(c, xe1, 'running');
    const xa1 = await create(c, 'answer', X);
    const ya1 = await create(c, 'answer', Y);
    assert.equal(await admit(c, X, slots, 0), null);
    assert.equal(await state(c, xa1), 'open');
    assert.equal(await admit(c, Y, slots, 0), ya1);
  } finally { await c.end(); }
});

test('10 laptop mutation runs are limited and a gate job takes no slot', async () => {
  const db = await database(), c = await client(db);
  try {
    const slots: Slots = { ...S, kinds: { ...S.kinds, check: { ...S.kinds.check, laptopMutation: true } } };
    const X = pm('X'), Y = pm('Y'), G = pm('G');
    const xc1 = await create(c, 'check', X); await move(c, xc1, 'running');
    const yc1 = await create(c, 'check', Y, p1);
    const yz1 = await create(c, 'research', Y);
    assert.equal(await admit(c, Y, slots, 0), yz1);
    assert.equal(await state(c, yc1), 'open');
    await move(c, xc1, 'checking', 'done');
    assert.equal(await admit(c, Y, slots, 0), yc1);
    const gg1 = await create(c, 'gate', G, null); await move(c, gg1, 'running');
    const gb1 = await create(c, 'build', G);
    assert.equal(await admit(c, G, S, 0), gb1);
  } finally { await c.end(); }
});

test('11 a long review queue prefers jobs that do not need me, and claimJob filters by kind', async () => {
  const db = await database(), c = await client(db);
  try {
    const R = pm('R');
    const rb1 = await create(c, 'build', R, p1);
    const rv1 = await create(c, 'review', R);
    const rd1 = await create(c, 'decision', R, p3);
    assert.equal(await admit(c, R, S, 4), rb1);
    assert.equal(await admit(c, R, S, 5), rv1);
    assert.equal(await admit(c, R, S, 5), rd1);
    const rv2 = await create(c, 'review', R, p1);
    const rb2 = await create(c, 'build', R);
    const slots: Slots = { ...S, kinds: { ...S.kinds, review: { ...S.kinds.review, role: 'local model' } } };
    assert.equal(await admit(c, R, slots, 9), rb2);
    assert.equal(await state(c, rv2), 'open');
    const K = pm('K');
    const kb1 = await create(c, 'build', K, p1);
    const kr1 = await create(c, 'review', K);
    assert.equal(await claimWith(c, K, new Set(['review'])), kr1);
    assert.equal(await claimWith(c, K, new Set()), null);
    assert.equal(await claimWith(c, K, new Set(['edit'])), null);
    assert.equal(await claimWith(c, K), kb1);
  } finally { await c.end(); }
});

test('11 a long review queue passes over a higher-priority job that needs me', async () => {
  const db = await database(), c = await client(db);
  try {
    const P = pm('P'), Q = pm('Q');
    const pd1 = await create(c, 'decision', P, p1);
    const pe1 = await create(c, 'edit', P);
    const pr1 = await create(c, 'review', P, p3);
    const qd1 = await create(c, 'decision', Q, p1);
    const qr1 = await create(c, 'review', Q, p3);
    assert.equal(await admit(c, Q, S, 4), qd1);
    assert.equal(await admit(c, P, S, 5), pr1);
    assert.equal(await state(c, pd1), 'open');
    assert.equal(await admit(c, P, S, 5), pd1);
    assert.equal(await admit(c, P, S, 5), pe1);
    assert.equal(await admit(c, P, S, 5), null);
    assert.equal(await state(c, qr1), 'open');
  } finally { await c.end(); }
});

test('12 the count is taken under the same lock as the claim', async () => {
  const db = await database(), a = await client(db), b = await client(db), observer = await admin(db), hold = latch(), held = latch();
  try {
    const P = pm('P');
    const pb1 = await create(a, 'build', P); await move(a, pb1, 'running');
    const pb2 = await create(a, 'build', P, p1);
    const pb3 = await create(a, 'build', P);
    await b.query("SET lock_timeout = '10s'");
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const first = withTransaction(a, async tx => {
      const result = await admitJob(tx, P, S, 0);
      assert.equal(result?.jobId, pb2);
      held.release(); await hold.promise;
    });
    await Promise.race([held.promise, first]);
    const second = withTransaction(b, tx => admitJob(tx, P, S, 0));
    const check = second.then(value => assert.equal(value, null));
    await waitForLock(observer, pid, 'advisory'); hold.release(); await first; await check;
    assert.equal(await state(a, pb2), 'running');
    assert.equal(await state(a, pb3), 'open');
  } finally { hold.release(); await a.end(); await b.end(); await observer.end(); }
});

function typeErrors(tx: Transaction, slots: Slots): void {
  // @ts-expect-error the count of items waiting is missing
  void admitJob(tx, { owner: 'operator' }, slots);
  // @ts-expect-error the kinds argument is a set, not an array
  void claimJob(tx, { owner: 'operator' }, ['build']);
  // @ts-expect-error gate is not a slot kind
  void loadSlots('x').kinds.gate;
}
void typeErrors;

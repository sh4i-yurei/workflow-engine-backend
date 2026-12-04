import { type Static } from 'typebox';
import { JobKind } from '../packets/vocabulary.ts';
import { type Transaction } from './transaction.ts';

export type JobState = 'open' | 'running' | 'checking' | 'done' | 'dropped';

export class RecordRefusal extends Error {
  override name = 'RecordRefusal';
}

export async function createWorkItem(tx: Transaction, title: string): Promise<string> {
  const result = await tx.query<{ id: string }>('INSERT INTO engine.work_items (title) VALUES ($1) RETURNING id', [title]);
  return result.rows[0]!.id;
}

export async function createJob(tx: Transaction, job: { kind: Static<typeof JobKind>; workItemId?: string }): Promise<string> {
  const result = await tx.query<{ id: string }>('INSERT INTO engine.jobs (kind, work_item_id) VALUES ($1, $2) RETURNING id', [job.kind, job.workItemId ?? null]);
  const id = result.rows[0]!.id;
  await tx.query('INSERT INTO engine.job_history (job_id, seq, state) VALUES ($1, 1, $2)', [id, 'open']);
  return id;
}

export async function createDelivery(tx: Transaction, attemptId: string): Promise<string> {
  const result = await tx.query<{ id: string }>('INSERT INTO engine.deliveries (attempt_id) VALUES ($1) RETURNING id', [attemptId]);
  return result.rows[0]!.id;
}

export async function currentState(tx: Transaction, jobId: string): Promise<JobState | null> {
  const result = await tx.query<{ state: JobState }>('SELECT state FROM engine.job_history WHERE job_id = $1 ORDER BY seq DESC LIMIT 1', [jobId]);
  return result.rows[0]?.state ?? null;
}

export async function jobHistory(tx: Transaction, jobId: string): Promise<Array<{ seq: number; state: JobState; reason: string | null; attemptId: string | null }>> {
  const result = await tx.query<{ seq: number; state: JobState; reason: string | null; attemptId: string | null }>('SELECT seq, state, reason, attempt_id AS "attemptId" FROM engine.job_history WHERE job_id = $1 ORDER BY seq', [jobId]);
  return result.rows;
}

export async function moveJob(tx: Transaction, jobId: string, to: JobState, reason?: string): Promise<{ seq: number; state: JobState; attemptId: string | null }> {
  const job = await tx.query<{ kind: Static<typeof JobKind> }>('SELECT kind FROM engine.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  if (job.rows.length === 0) throw new RecordRefusal(`job ${jobId} does not exist`);
  const latest = await tx.query<{ seq: number; state: JobState }>('SELECT seq, state FROM engine.job_history WHERE job_id = $1 ORDER BY seq DESC LIMIT 1', [jobId]);
  const { seq, state: from } = latest.rows[0]!;
  if (from === 'open' && to === 'done' && job.rows[0]!.kind !== 'gate') throw new RecordRefusal('only a gate job moves from open to done');
  if (from === 'open' && to === 'dropped' && (reason === undefined || reason === '')) throw new RecordRefusal('a move to dropped needs a reason');
  const allowed = (from === 'open' && (to === 'running' || to === 'done' || to === 'dropped'))
    || (from === 'running' && (to === 'checking' || to === 'open'))
    || (from === 'checking' && (to === 'done' || to === 'open'));
  if (!allowed) throw new RecordRefusal(`job ${jobId} cannot move from ${from} to ${to}`);
  let attemptId: string | null = null;
  if (to === 'running') {
    const count = await tx.query<{ count: number }>('SELECT count(*)::int AS count FROM engine.attempts WHERE job_id = $1', [jobId]);
    const attempt = await tx.query<{ id: string }>('INSERT INTO engine.attempts (job_id, number) VALUES ($1, $2) RETURNING id', [jobId, count.rows[0]!.count + 1]);
    attemptId = attempt.rows[0]!.id;
  }
  await tx.query('INSERT INTO engine.job_history (job_id, seq, state, reason, attempt_id) VALUES ($1, $2, $3, $4, $5)', [jobId, seq + 1, to, reason ?? null, attemptId]);
  return { seq: seq + 1, state: to, attemptId };
}

import type { Transaction } from '../record/transaction.ts';
import { currentState, moveJob } from '../record/record.ts';
import type { Owner } from '../owners/domains.ts';

export type Plan = { priority: 'P1' | 'P2' | 'P3'; size: 'Fix' | 'Feature' | 'Architecture'; notBefore: Date | null } & ({ class: 'critical' | 'standard' } | { class: 'fixed date'; dueOn: string });
export type Touch = { kind: 'path' | 'decision' | 'machine'; value: string };

export class DispatchRefusal extends Error {
  override name = 'DispatchRefusal';
}

export async function recordPlan(tx: Transaction, jobId: string, plan: Plan): Promise<number> {
  await tx.query('SELECT id FROM engine.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  const { class: cls, dueOn, priority, size, notBefore } = plan as { class: string; dueOn?: string; priority: string; size: string; notBefore: Date | null };
  const result = await tx.query<{ seq: number }>('INSERT INTO engine.job_plans (job_id, seq, class, due_on, priority, size, not_before) VALUES ($1, (SELECT coalesce(max(seq), 0) + 1 FROM engine.job_plans WHERE job_id = $1), $2, $3, $4, $5, $6) RETURNING seq', [jobId, cls, dueOn, priority, size, notBefore]);
  return result.rows[0]!.seq;
}

export async function recordTouches(tx: Transaction, jobId: string, touches: Touch[]): Promise<void> {
  await tx.query('SELECT id FROM engine.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  const state = await currentState(tx, jobId);
  if (state === null) throw new DispatchRefusal(`job ${jobId} does not exist`);
  if (state !== 'open') throw new DispatchRefusal(`job ${jobId} is ${state}, so its touches are fixed`);
  const present = await tx.query('SELECT 1 FROM engine.job_touches WHERE job_id = $1 LIMIT 1', [jobId]);
  if (present.rows.length > 0) throw new DispatchRefusal(`job ${jobId} already has its touches`);
  await tx.query('INSERT INTO engine.job_touches (job_id, kind, value) SELECT $1, t.kind, t.value FROM unnest($2::text[], $3::text[]) AS t(kind, value)', [jobId, touches.map(t => t.kind), touches.map(t => t.value)]);
}

export async function readyJobs(tx: Transaction, owner: Owner): Promise<string[]> {
  const { owner: who, of } = owner as { owner: string; of?: string };
  const result = await tx.query<{ id: string }>("WITH state AS (SELECT DISTINCT ON (job_id) job_id, state FROM engine.job_history ORDER BY job_id, seq DESC), plan AS (SELECT DISTINCT ON (job_id) * FROM engine.job_plans ORDER BY job_id, seq DESC), up AS (WITH RECURSIVE up(job_id, ancestor) AS (SELECT from_job, to_job FROM engine.links WHERE kind = 'part of' UNION SELECT up.job_id, l.to_job FROM up JOIN engine.links l ON l.from_job = up.ancestor AND l.kind = 'part of') SELECT * FROM up), busy AS (SELECT t.* FROM engine.job_touches t JOIN state s USING (job_id) WHERE s.state IN ('running', 'checking')) SELECT j.id FROM engine.jobs j JOIN engine.job_owners o ON o.job_id = j.id JOIN state s ON s.job_id = j.id JOIN plan p ON p.job_id = j.id WHERE o.owner = $1 AND o.owner_of IS NOT DISTINCT FROM $2 AND s.state = 'open' AND j.kind <> 'gate' AND (p.not_before IS NULL OR p.not_before <= now()) AND NOT EXISTS (SELECT 1 FROM up JOIN plan ap ON ap.job_id = up.ancestor WHERE up.job_id = j.id AND ap.not_before > now()) AND NOT EXISTS (SELECT 1 FROM engine.links l JOIN state bs ON bs.job_id = l.from_job WHERE l.to_job = j.id AND l.kind = 'blocks' AND bs.state <> 'done') AND NOT EXISTS (SELECT 1 FROM engine.job_touches t JOIN busy b ON b.kind = t.kind AND b.job_id <> t.job_id AND (b.value = t.value OR (t.kind = 'path' AND ((right(b.value, 1) = '/' AND starts_with(t.value, b.value)) OR (right(t.value, 1) = '/' AND starts_with(b.value, t.value))))) WHERE t.job_id = j.id) ORDER BY CASE p.class WHEN 'critical' THEN 0 WHEN 'fixed date' THEN 1 ELSE 2 END, p.due_on, p.priority, (SELECT count(*) FROM engine.links l JOIN state ts ON ts.job_id = l.to_job WHERE l.from_job = j.id AND l.kind = 'blocks' AND ts.state = 'open') DESC, CASE p.size WHEN 'Fix' THEN 0 WHEN 'Feature' THEN 1 ELSE 2 END, j.created_at, j.id", [who, of]);
  return result.rows.map(row => row.id);
}

export async function claimJob(tx: Transaction, owner: Owner, kinds?: ReadonlySet<string>): Promise<{ jobId: string; attemptId: string } | null> {
  await tx.query("SELECT pg_advisory_xact_lock('engine.job_touches'::regclass::oid::bigint)", []);
  const { owner: who, of } = owner as { owner: string; of?: string };
  const held = await tx.query<{ id: string; kind: string }>("SELECT j.id, j.kind FROM engine.jobs j JOIN engine.job_owners o ON o.job_id = j.id WHERE o.owner = $1 AND o.owner_of IS NOT DISTINCT FROM $2 AND (SELECT h.state FROM engine.job_history h WHERE h.job_id = j.id ORDER BY h.seq DESC LIMIT 1) = 'open' FOR UPDATE OF j SKIP LOCKED", [who, of]);
  const heldKinds = new Map(held.rows.map(row => [row.id, row.kind]));
  const candidates = await readyJobs(tx, owner);
  const id = candidates.find(candidate => heldKinds.has(candidate) && (kinds === undefined || kinds.has(heldKinds.get(candidate)!)));
  if (id === undefined) return null;
  const moved = await moveJob(tx, id, 'running');
  return { jobId: id, attemptId: moved.attemptId as string };
}

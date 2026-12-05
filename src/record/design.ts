import { type Transaction } from './transaction.ts';

export class DesignRefusal extends Error {
  override name = 'DesignRefusal';
}

export type Rule = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export type Skip = { designJob: string; rule: Rule; job: string; subject: string; reason: string; approver: string };

export async function recordSpec(tx: Transaction, jobId: string, spec: { path: string; commit: string }): Promise<number> {
  await tx.query('SELECT id FROM engine.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  const result = await tx.query<{ seq: number }>(
    'INSERT INTO engine.job_specs (job_id, seq, path, commit) VALUES ($1, (SELECT coalesce(max(seq), 0) + 1 FROM engine.job_specs WHERE job_id = $1), $2, $3) RETURNING seq',
    [jobId, spec.path, spec.commit],
  );
  return result.rows[0]!.seq;
}

export async function recordRunsOn(tx: Transaction, jobId: string, machines: string[]): Promise<void> {
  if (machines.length === 0) throw new DesignRefusal(`job ${jobId} needs at least one machine`);
  await tx.query('SELECT id FROM engine.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  const existing = await tx.query('SELECT 1 FROM engine.job_runs_on WHERE job_id = $1 LIMIT 1', [jobId]);
  if (existing.rows.length > 0) throw new DesignRefusal(`job ${jobId} already has its machines`);
  await tx.query('INSERT INTO engine.job_runs_on (job_id, machine) SELECT $1, m FROM unnest($2::text[]) AS m', [jobId, machines]);
}

export async function citeFacts(tx: Transaction, jobId: string, factIds: string[]): Promise<void> {
  await tx.query('INSERT INTO engine.job_facts (job_id, fact_id) SELECT $1, f FROM unnest($2::uuid[]) AS f', [jobId, factIds]);
}

export async function recordSkip(tx: Transaction, skip: Skip): Promise<string> {
  const result = await tx.query<{ id: string }>(
    'INSERT INTO engine.gate_skips (design_job, rule, job_id, subject, reason, approver) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [skip.designJob, skip.rule, skip.job, skip.subject, skip.reason, skip.approver],
  );
  return result.rows[0]!.id;
}

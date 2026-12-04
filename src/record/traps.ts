import type { Transaction } from './transaction.ts';

export class TrapRefusal extends Error {
  override name = 'TrapRefusal';
}

export function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

export async function addTrap(tx: Transaction, trap: { trigger: string; question: string; source: string }): Promise<string> {
  if (words(trap.trigger).length === 0) throw new TrapRefusal(`trap trigger ${JSON.stringify(trap.trigger)} has no words`);
  const result = await tx.query<{ id: string }>('INSERT INTO engine.traps (trigger, question, source) VALUES ($1, $2, $3) RETURNING id', [trap.trigger, trap.question, trap.source]);
  return result.rows[0]!.id;
}

export type TrapAnswer = { factId: string; reason?: never } | { reason: string; factId?: never };

export async function answerTrap(tx: Transaction, jobId: string, trapId: string, answer: TrapAnswer): Promise<number> {
  await tx.query('SELECT id FROM engine.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  const result = await tx.query<{ seq: number }>('INSERT INTO engine.trap_answers (job_id, trap_id, seq, fact_id, reason) VALUES ($1, $2, (SELECT coalesce(max(seq), 0) + 1 FROM engine.trap_answers WHERE job_id = $1 AND trap_id = $2), $3, $4) RETURNING seq', [jobId, trapId, answer.factId ?? null, answer.reason ?? null]);
  return result.rows[0]!.seq;
}

export type ClaimTarget = { factId: string; caseNumber?: never } | { caseNumber: number; factId?: never };

export async function mapClaim(tx: Transaction, jobId: string, claim: string, target: ClaimTarget): Promise<number> {
  await tx.query('SELECT id FROM engine.jobs WHERE id = $1 FOR UPDATE', [jobId]);
  const result = await tx.query<{ seq: number }>('INSERT INTO engine.claim_maps (job_id, claim, seq, fact_id, case_number) VALUES ($1, $2, (SELECT coalesce(max(seq), 0) + 1 FROM engine.claim_maps WHERE job_id = $1 AND claim = $2), $3, $4) RETURNING seq', [jobId, claim, target.factId ?? null, target.caseNumber ?? null]);
  return result.rows[0]!.seq;
}

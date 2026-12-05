import type { Owner } from '../owners/domains.ts';
import type { Transaction } from './transaction.ts';

export type Trigger = { trigger: 'sponsor' | 'ci' | 'schedule' | 'monitoring' | 'engine' } | { trigger: 'role'; role: string };

export async function recordOwner(tx: Transaction, jobId: string, trigger: Trigger, owner: Owner | null): Promise<void> {
  const { trigger: kind, role } = trigger as { trigger: string; role?: string };
  const { owner: who, of } = (owner ?? {}) as { owner?: string; of?: string };
  await tx.query('INSERT INTO engine.job_owners (job_id, trigger, trigger_role, owner, owner_of) VALUES ($1, $2, $3, $4, $5)', [jobId, kind, role, who, of]);
}

export async function readOwner(tx: Transaction, jobId: string): Promise<{ trigger: Trigger; owner: Owner | null } | null> {
  const result = await tx.query<{ trigger: Trigger['trigger']; trigger_role: string | null; owner: Owner['owner'] | null; owner_of: string | null }>(
    'SELECT trigger, trigger_role, owner, owner_of FROM engine.job_owners WHERE job_id = $1', [jobId]);
  const row = result.rows[0];
  if (!row) return null;
  const trigger = row.trigger_role === null ? { trigger: row.trigger } : { trigger: row.trigger, role: row.trigger_role };
  const owner = row.owner === null ? null : row.owner_of === null ? { owner: row.owner } : { owner: row.owner, of: row.owner_of };
  return { trigger: trigger as Trigger, owner: owner as Owner | null };
}

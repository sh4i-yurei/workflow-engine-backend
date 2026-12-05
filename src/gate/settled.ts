import { type Transaction } from '../record/transaction.ts';
import { currentState } from '../record/record.ts';
import { checkFacts, FactRefusal } from '../record/facts.ts';
import { type Rule } from '../record/design.ts';

export class GateRefusal extends Error {
  override name = 'GateRefusal';
}

export type Refusal = { rule: Rule; job: string; subject: string; message: string };
export type Verdict = { settled: boolean; refusals: Refusal[]; skipped: Array<Refusal & { reason: string; approver: string }> };

export async function settled(tx: Transaction, designJobId: string): Promise<Verdict> {
  const design = await tx.query<{ kind: string }>('SELECT kind FROM engine.jobs WHERE id = $1', [designJobId]);
  if (design.rows.length === 0) throw new GateRefusal(`job ${designJobId} does not exist`);
  if (design.rows[0]!.kind !== 'design') throw new GateRefusal(`job ${designJobId} is a ${design.rows[0]!.kind} job, not a design job`);

  const parts = await tx.query<{ id: string; kind: string }>(
    "SELECT j.id, j.kind FROM engine.links l JOIN engine.jobs j ON j.id = l.from_job WHERE l.to_job = $1 AND l.kind = 'part of'",
    [designJobId],
  );
  const activeParts: Array<{ id: string; kind: string; state: string }> = [];
  for (const part of parts.rows) {
    const state = (await currentState(tx, part.id))!;
    if (state !== 'dropped') activeParts.push({ ...part, state });
  }
  const partsById = new Map(activeParts.map(part => [part.id, part]));
  const orderedParts = [...partsById.keys()].sort().map(id => partsById.get(id)!);
  const jobs = [{ id: designJobId, kind: 'design', state: (await currentState(tx, designJobId))! }, ...orderedParts];
  const refusals: Refusal[] = [];

  const latestSpec = async (jobId: string) => {
    const result = await tx.query<{ path: string; commit: string }>(
      'SELECT path, commit FROM engine.job_specs WHERE job_id = $1 ORDER BY seq DESC LIMIT 1', [jobId],
    );
    return result.rows[0];
  };
  const spec = await latestSpec(designJobId);
  if (!spec) {
    refusals.push({ rule: 1, job: designJobId, subject: designJobId, message: `design ${designJobId} has no spec` });
  } else {
    let checked = false;
    for (const part of orderedParts) {
      if (part.kind === 'review' && part.state === 'done') {
        const reviewSpec = await latestSpec(part.id);
        if (reviewSpec?.path === spec.path && reviewSpec.commit === spec.commit) checked = true;
      }
    }
    if (!checked) refusals.push({ rule: 2, job: designJobId, subject: spec.commit, message: `no done review has checked design ${designJobId} at ${spec.path}@${spec.commit}` });
  }

  for (const part of orderedParts) {
    if (part.kind === 'decision' && part.state !== 'done') {
      refusals.push({ rule: 3, job: part.id, subject: part.id, message: `decision ${part.id} is ${part.state}, not done` });
    }
  }

  for (const job of jobs) {
    const blockers = await tx.query<{ id: string; kind: string }>(
      "SELECT j.id, j.kind FROM engine.links l JOIN engine.jobs j ON j.id = l.from_job WHERE l.to_job = $1 AND l.kind = 'blocks' AND j.kind IN ('decision', 'answer')",
      [job.id],
    );
    for (const blocker of blockers.rows) {
      const state = (await currentState(tx, blocker.id))!;
      if (state !== 'done') refusals.push({ rule: 4, job: job.id, subject: blocker.id, message: `job ${job.id} is blocked by ${blocker.kind} ${blocker.id}, which is ${state}` });
    }

    const machines = await tx.query<{ machine: string }>('SELECT machine FROM engine.job_runs_on WHERE job_id = $1', [job.id]);
    const citations = await tx.query<{ id: string; kind: string; type: string; stand_in: string | null }>(
      'SELECT f.id, f.kind, f.type, f.stand_in FROM engine.job_facts jf JOIN engine.facts f ON f.id = jf.fact_id WHERE jf.job_id = $1',
      [job.id],
    );
    const checkedFacts = new Map<string, { id: string; type: string }>();
    for (const citation of citations.rows) {
      if (citation.kind === 'acceptance test') {
        const standIn = await tx.query<{ id: string; kind: string; type: string }>(
          'SELECT id, kind, type FROM engine.facts WHERE id = $1', [citation.stand_in],
        );
        const proof = standIn.rows[0]!;
        checkedFacts.set(proof.id, proof);
        if (proof.kind !== 'design fact') {
          refusals.push({ rule: 8, job: job.id, subject: citation.id, message: `acceptance test ${citation.id}'s stand-in ${proof.id} is not a design fact` });
        }
      } else {
        checkedFacts.set(citation.id, citation);
      }
    }
    for (const fact of checkedFacts.values()) {
      const latest = await tx.query<{ id: string; machine: string; output: string }>(
        'SELECT id, machine, output FROM engine.fact_runs WHERE fact_id = $1 ORDER BY seq DESC LIMIT 1', [fact.id],
      );
      const run = latest.rows[0];
      const subject = run?.id ?? fact.id;
      try {
        await checkFacts(tx, [fact.id]);
      } catch (error) {
        if (!(error instanceof FactRefusal)) throw error;
        refusals.push({ rule: 5, job: job.id, subject, message: error.message });
      }
      if (fact.type === 'behaviour' && run?.output === '') {
        refusals.push({ rule: 6, job: job.id, subject, message: `fact ${fact.id}'s latest run saved no output` });
      }
      if (fact.type === 'behaviour' && run && !machines.rows.some(row => row.machine === run.machine)) {
        refusals.push({ rule: 7, job: job.id, subject, message: `fact ${fact.id}'s latest run was on ${run.machine}, which job ${job.id} does not run on` });
      }
    }
  }

  const order = new Map(jobs.map((job, index) => [job.id, index]));
  refusals.sort((a, b) => a.rule !== b.rule ? a.rule - b.rule : order.get(a.job)! !== order.get(b.job)! ? order.get(a.job)! - order.get(b.job)! : a.subject < b.subject ? -1 : 1);
  const stored = await tx.query<{ rule: Rule; job_id: string; subject: string; reason: string; approver: string }>(
    'SELECT rule, job_id, subject, reason, approver FROM engine.gate_skips WHERE design_job = $1 ORDER BY recorded_at, id',
    [designJobId],
  );
  const skips = new Map(stored.rows.map(row => [JSON.stringify([row.rule, row.job_id, row.subject]), row]));
  const standing: Refusal[] = [];
  const skipped: Verdict['skipped'] = [];
  for (const refusal of refusals) {
    const skip = skips.get(JSON.stringify([refusal.rule, refusal.job, refusal.subject]));
    if (skip) skipped.push({ ...refusal, reason: skip.reason, approver: skip.approver });
    else standing.push(refusal);
  }
  return { settled: standing.length === 0, refusals: standing, skipped };
}

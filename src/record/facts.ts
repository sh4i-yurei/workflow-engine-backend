import { type Transaction } from './transaction.ts';

export class FactRefusal extends Error {
  override name = 'FactRefusal';
}

export type FactInput = {
  claim: string;
  type: 'behaviour' | 'other';
  evidence: 'run' | 'source read' | 'documentation lookup' | 'machine check';
  project: string;
  target: string;
  falseIf: string;
} & ({ kind: 'design fact' } | { kind: 'acceptance test'; standIn: string; buildItem: string });

export type RunInput = {
  machine: string;
  command: string;
  commit?: string;
  output: string;
  exitCode: number;
  result: 'passed' | 'failed';
};

export type FactRecord = {
  id: string;
  claim: string;
  type: FactInput['type'];
  evidence: FactInput['evidence'];
  kind: 'design fact' | 'acceptance test';
  project: string;
  target: string;
  falseIf: string;
  standIn: string | null;
  buildItem: string | null;
  runs: Array<{
    id: string;
    seq: number;
    machine: string;
    command: string;
    commit: string | null;
    output: string;
    exitCode: number;
    result: 'passed' | 'failed';
    comparedTo: string | null;
    outputMatches: boolean | null;
  }>;
};

export async function addFact(tx: Transaction, fact: FactInput): Promise<string> {
  const { standIn, buildItem } = fact as { standIn?: string; buildItem?: string };
  const result = await tx.query<{ id: string }>(
    'INSERT INTO engine.facts (claim, type, evidence, kind, project, target, false_if, stand_in, build_item) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
    [fact.claim, fact.type, fact.evidence, fact.kind, fact.project, fact.target, fact.falseIf, standIn, buildItem],
  );
  return result.rows[0]!.id;
}

export async function recordRun(tx: Transaction, factId: string, run: RunInput): Promise<{ id: string; seq: number; comparedTo: string | null; outputMatches: boolean | null }> {
  await tx.query("SELECT pg_advisory_xact_lock('engine.fact_runs'::regclass::oid::bigint)", []);
  const previous = await tx.query<{ id: string; seq: number; output: string }>(
    'SELECT id, seq, output FROM engine.fact_runs WHERE fact_id = $1 ORDER BY seq DESC LIMIT 1', [factId],
  );
  const latest = previous.rows[0];
  const seq = latest ? latest.seq + 1 : 1;
  const comparedTo = latest?.id;
  const outputMatches = latest ? latest.output === run.output : undefined;
  const result = await tx.query<{ id: string; seq: number; comparedTo: string | null; outputMatches: boolean | null }>(
    'INSERT INTO engine.fact_runs (fact_id, seq, machine, command, commit, output, exit_code, result, compared_to, output_matches) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, seq, compared_to AS "comparedTo", output_matches AS "outputMatches"',
    [factId, seq, run.machine, run.command, run.commit, run.output, run.exitCode, run.result, comparedTo, outputMatches],
  );
  return result.rows[0]!;
}

export async function checkFacts(tx: Transaction, ids: string[]): Promise<void> {
  for (const id of ids) {
    const fact = await tx.query<{ id: string }>('SELECT id FROM engine.facts WHERE id = $1', [id]);
    if (fact.rows.length === 0) throw new FactRefusal(`fact ${id} does not exist`);
    const latest = await tx.query<{ result: RunInput['result']; outputMatches: boolean | null }>(
      'SELECT result, output_matches AS "outputMatches" FROM engine.fact_runs WHERE fact_id = $1 ORDER BY seq DESC LIMIT 1', [id],
    );
    if (latest.rows.length === 0) throw new FactRefusal(`fact ${id} has no run`);
    if (latest.rows[0]!.result === 'failed') throw new FactRefusal(`fact ${id}'s latest run failed`);
    if (latest.rows[0]!.outputMatches === false) throw new FactRefusal(`fact ${id}'s latest run differs from the run before it`);
  }
}

export async function readFact(tx: Transaction, id: string): Promise<FactRecord | null> {
  const fact = await tx.query<Omit<FactRecord, 'runs'>>(
    'SELECT id, claim, type, evidence, kind, project, target, false_if AS "falseIf", stand_in AS "standIn", build_item AS "buildItem" FROM engine.facts WHERE id = $1', [id],
  );
  if (fact.rows.length === 0) return null;
  const runs = await tx.query<FactRecord['runs'][number]>(
    'SELECT id, seq, machine, command, commit, output, exit_code AS "exitCode", result, compared_to AS "comparedTo", output_matches AS "outputMatches" FROM engine.fact_runs WHERE fact_id = $1', [id],
  );
  return { ...fact.rows[0]!, runs: runs.rows };
}

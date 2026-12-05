import { type Transaction } from './transaction.ts';

export type CheckResult = 'passed' | 'failed' | 'none';
export type StepLabel = { stepId: string; kind: 'revert' | 'reopened issue' | 'failure on main' } | { stepId: string; kind: 'correct answer'; modelCallId: string; value: unknown };
export type StepRecord = {
  id: string; jobId: string | null; attemptId: string | null; kind: string; role: string; worker: string; model: string;
  effort: string | null; costUsd: string; freshSeat: boolean; checkResult: CheckResult; escalatedTo: string | null;
  modelCalls: Array<{ id: string; input: unknown; answer: unknown; confidence: number | null; costUsd: string }>;
  labels: Array<{ id: string; kind: StepLabel['kind']; modelCallId: string | null; value: unknown }>;
};

export async function recordStep(tx: Transaction, step: { jobId?: string; attemptId?: string; kind: string; role: string; worker: string; model: string; effort?: string; costUsd: string; freshSeat: boolean; checkResult: CheckResult; escalatedTo?: string }): Promise<string> {
  const result = await tx.query<{ id: string }>(
    'INSERT INTO engine.steps (job_id, attempt_id, kind, role, worker, model, effort, cost_usd, fresh_seat, check_result, escalated_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
    [step.jobId, step.attemptId, step.kind, step.role, step.worker, step.model, step.effort, step.costUsd, step.freshSeat, step.checkResult, step.escalatedTo],
  );
  return result.rows[0]!.id;
}

export async function recordModelCall(tx: Transaction, call: { stepId: string; input: unknown; answer?: unknown; confidence?: number; costUsd: string }): Promise<string> {
  const result = await tx.query<{ id: string }>(
    'INSERT INTO engine.model_calls (step_id, input, answer, confidence, cost_usd) VALUES ($1,$2::jsonb,$3::jsonb,$4,$5) RETURNING id',
    [call.stepId, JSON.stringify(call.input), JSON.stringify(call.answer), call.confidence, call.costUsd],
  );
  return result.rows[0]!.id;
}

export async function labelStep(tx: Transaction, label: StepLabel): Promise<string> {
  const { stepId, kind, modelCallId, value } = label as { stepId: string; kind: StepLabel['kind']; modelCallId?: string; value?: unknown };
  const result = await tx.query<{ id: string }>(
    'INSERT INTO engine.step_labels (step_id, model_call_id, kind, value) VALUES ($1,$2,$3,$4::jsonb) RETURNING id',
    [stepId, modelCallId, kind, JSON.stringify(value)],
  );
  return result.rows[0]!.id;
}

export async function readStep(tx: Transaction, id: string): Promise<StepRecord | null> {
  const step = await tx.query<Omit<StepRecord, 'modelCalls' | 'labels'>>(
    'SELECT id, job_id AS "jobId", attempt_id AS "attemptId", kind, role, worker, model, effort, cost_usd AS "costUsd", fresh_seat AS "freshSeat", check_result AS "checkResult", escalated_to AS "escalatedTo" FROM engine.steps WHERE id = $1', [id],
  );
  if (step.rows.length === 0) return null;
  const calls = await tx.query<StepRecord['modelCalls'][number]>(
    'SELECT id, input, answer, confidence, cost_usd AS "costUsd" FROM engine.model_calls WHERE step_id = $1', [id],
  );
  const labels = await tx.query<StepRecord['labels'][number]>(
    'SELECT id, kind, model_call_id AS "modelCallId", value FROM engine.step_labels WHERE step_id = $1', [id],
  );
  return { ...step.rows[0]!, modelCalls: calls.rows, labels: labels.rows };
}

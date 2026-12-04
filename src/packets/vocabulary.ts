import Type from 'typebox';

export const JobKind = Type.Enum(['build', 'edit', 'review', 'check', 'answer', 'decision', 'gate', 'incident', 'change', 'draft', 'recovery', 'research', 'design']);
export const AnswerOutcome = Type.Enum(['TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
export const StopReason = Type.Enum(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
export const ArtifactKind = Type.Enum(['commit', 'branch', 'path', 'amendment-request']);
export const RunOutcome = Type.Enum(['completed', 'failed', 'cancelled', 'usage limit']);

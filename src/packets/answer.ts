import Type, { type Static } from 'typebox';
import { recordFields, Uuid } from './record.ts';
import { AnswerOutcome, ArtifactKind, JobKind, StopReason } from './vocabulary.ts';

const Amendment = Type.Object({
  decision_or_fact: Type.String({ minLength: 1 }),
  found: Type.String({ minLength: 1 }),
  proposed_change: Type.String({ minLength: 1 }),
  evidence: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

export const Answer = Type.Object({
  ...recordFields('answer'),
  job_id: Uuid,
  outcome: AnswerOutcome,
  stop_reason: StopReason,
  summary: Type.String({ minLength: 1, maxLength: 2000 }),
  artifacts: Type.Array(Type.Object({ kind: ArtifactKind, ref: Type.String({ minLength: 1 }), amendment: Type.Union([Amendment, Type.Null()]) }, { additionalProperties: false })),
  routing: Type.Object({ worker: Type.String(), model: Type.String(), effort: Type.String(), tokens: Type.Integer({ minimum: 0 }), cost_usd: Type.Number({ minimum: 0 }) }, { additionalProperties: false }),
  discovered: Type.Array(Type.Object({ title: Type.String({ minLength: 1 }), objective: Type.String({ minLength: 1 }), kind: JobKind }, { additionalProperties: false })),
}, { additionalProperties: false });

export type AnswerType = Static<typeof Answer>;

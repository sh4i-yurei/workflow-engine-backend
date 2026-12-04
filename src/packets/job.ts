import Type, { type Static } from 'typebox';
import { recordFields, Uuid } from './record.ts';
import { JobKind } from './vocabulary.ts';

const Reference = Type.Object({ path: Type.String({ minLength: 1 }), commit: Type.String({ pattern: '^[0-9a-f]{7,40}$' }) }, { additionalProperties: false });

export const Job = Type.Object({
  ...recordFields('job'),
  kind: JobKind,
  role: Type.String({ minLength: 1 }),
  objective: Type.String({ minLength: 1 }),
  inputs: Type.Array(Reference),
  acceptance_criteria: Type.Array(Type.String(), { minItems: 1 }),
  depends_on: Type.Array(Uuid),
  limits: Type.Object({ time_seconds: Type.Integer({ minimum: 1 }), tokens: Type.Integer({ minimum: 1 }), cost_usd: Type.Number({ exclusiveMinimum: 0 }) }, { additionalProperties: false }),
  spec: Type.Union([Reference, Type.Null()]),
}, { additionalProperties: false });

export type JobType = Static<typeof Job>;

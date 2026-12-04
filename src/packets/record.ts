import Type, { type Static } from 'typebox';

export const Uuid = Type.String({ format: 'uuid' });
export const DateTime = Type.String({ format: 'date-time' });

export function recordFields(type: 'job' | 'answer' | 'receipt' | null) {
  return {
    id: Uuid,
    type: type === null ? Type.Enum(['job', 'answer', 'receipt']) : Type.Literal(type),
    version: Type.Integer({ minimum: 1 }),
    provenance: Type.Object({ source_agent: Type.String({ minLength: 1 }), evidence: Type.Array(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
    happened_at: DateTime,
    recorded_at: DateTime,
  };
}

export const PacketRecord = Type.Object(recordFields(null), { additionalProperties: false });
export type PacketRecordType = Static<typeof PacketRecord>;

import { isDeepStrictEqual } from 'node:util';
import Type, { type Static } from 'typebox';
import { recordFields, DateTime } from './record.ts';
import { RunOutcome, StopReason } from './vocabulary.ts';

export const Receipt = Type.Object({
  ...recordFields('receipt'),
  ticket: Type.String({ minLength: 1 }),
  attempt: Type.Integer({ minimum: 1 }),
  run: Type.Union([Type.Object({
    run_id: Type.String({ minLength: 1 }),
    outcome: RunOutcome,
    stop_reason: Type.Union([StopReason, Type.Null()]),
    reset_at: Type.Union([DateTime, Type.Null()]),
    error: Type.Union([Type.Object({ code: Type.String(), message: Type.String() }, { additionalProperties: false }), Type.Null()]),
    ended_at: DateTime,
  }, { additionalProperties: false }), Type.Null()]),
  answer: Type.Unknown(),
}, { additionalProperties: false });

export type ReceiptType = Static<typeof Receipt>;

export function receiptIdentity(receipt: ReceiptType): string {
  return `${receipt.ticket}#${receipt.attempt}`;
}

export function receiptsAgree(a: ReceiptType, b: ReceiptType): boolean {
  return isDeepStrictEqual(a.ticket, b.ticket) && isDeepStrictEqual(a.attempt, b.attempt) && isDeepStrictEqual(a.run, b.run) && isDeepStrictEqual(a.answer, b.answer);
}

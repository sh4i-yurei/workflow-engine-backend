import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { PacketRecord, type PacketRecordType } from './record.ts';
import { Job, type JobType } from './job.ts';
import { Answer, type AnswerType } from './answer.ts';
import { Receipt, type ReceiptType } from './receipt.ts';

const ajv = new Ajv2020({ allErrors: true });
ajv.addFormat('uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
ajv.addFormat('date-time', {
  validate(value: string): boolean {
    const match = /(\d{4})-(\d{2})-(\d{2})T(\d{2}):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:)/i.exec(value);
    if (match === null || Number.isNaN(Date.parse(value))) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const daysInMonth = month === 2
      ? ((year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28)
      : ([4, 6, 9, 11].includes(month) ? 30 : 31);
    return Number(match[4]) < 24 && day <= daysInMonth;
  },
});

const validateRecord = ajv.compile<PacketRecordType>(PacketRecord);
const validateJob = ajv.compile<JobType>(Job);
const validateAnswer = ajv.compile<AnswerType>(Answer);
const validateReceipt = ajv.compile<ReceiptType>(Receipt);

type Check<T> = { ok: true; value: T } | { ok: false; reasons: string[] };

function reasons(errors: ErrorObject[] | null | undefined): string[] {
  return errors!.map(error => `${error.instancePath} ${error.message}`);
}

function schemaCheck<T>(validate: ValidateFunction<T>, value: unknown): Check<T> {
  if (validate(value)) return { ok: true, value };
  return { ok: false, reasons: reasons(validate.errors) };
}

export function checkRecord(value: unknown): Check<PacketRecordType> {
  return schemaCheck(validateRecord, value);
}

export function checkJob(value: unknown): Check<JobType> {
  return schemaCheck(validateJob, value);
}

export function checkAnswer(value: unknown): Check<AnswerType> {
  const checked = schemaCheck(validateAnswer, value);
  if (!checked.ok) return checked;
  const ownReasons: string[] = [];
  let hasAmendmentRequest = false;
  for (const [index, artifact] of checked.value.artifacts.entries()) {
    if (artifact.kind === 'amendment-request') {
      hasAmendmentRequest = true;
      if (artifact.amendment === null) ownReasons.push(`/artifacts/${index}/amendment is required on an amendment-request artifact`);
    } else if (artifact.amendment !== null) {
      ownReasons.push(`/artifacts/${index}/amendment must be set only on an amendment-request artifact`);
    }
  }
  if (hasAmendmentRequest && checked.value.outcome !== 'TASK_STATE_INPUT_REQUIRED') ownReasons.push('/outcome an amendment request needs the outcome TASK_STATE_INPUT_REQUIRED');
  return ownReasons.length === 0 ? checked : { ok: false, reasons: ownReasons };
}

export type ReceiptCheck =
  | { state: 'invalid receipt'; reasons: string[] }
  | { state: 'usage limit'; resetAt: string | null }
  | { state: 'refused' }
  | { state: 'truncated'; stopReason: 'max_tokens' | 'max_turn_requests' }
  | { state: 'failed'; error: { code: string; message: string } | null }
  | { state: 'missing answer' }
  | { state: 'invalid answer'; reasons: string[] }
  | { state: 'answered'; answer: AnswerType };

export function checkReceipt(value: unknown): ReceiptCheck {
  const checked = schemaCheck(validateReceipt, value);
  if (!checked.ok) return { state: 'invalid receipt', reasons: checked.reasons };
  const { run, answer } = checked.value;
  if (run !== null) {
    if (run.outcome === 'usage limit') return { state: 'usage limit', resetAt: run.reset_at };
    if (run.stop_reason === 'refusal') return { state: 'refused' };
    if (run.stop_reason === 'max_tokens' || run.stop_reason === 'max_turn_requests') return { state: 'truncated', stopReason: run.stop_reason };
    if (run.outcome === 'failed' || run.outcome === 'cancelled') return { state: 'failed', error: run.error };
  }
  if (answer === null) return { state: 'missing answer' };
  const checkedAnswer = checkAnswer(answer);
  return checkedAnswer.ok ? { state: 'answered', answer: checkedAnswer.value } : { state: 'invalid answer', reasons: checkedAnswer.reasons };
}

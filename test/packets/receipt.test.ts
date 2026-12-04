import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkReceipt } from '../../src/packets/check.ts';
import { receiptIdentity, receiptsAgree, type ReceiptType } from '../../src/packets/receipt.ts';

const good: any = JSON.parse(readFileSync(new URL('fixtures/receipt-good.json', import.meta.url), 'utf8'));
const answer: any = JSON.parse(readFileSync(new URL('fixtures/answer-good.json', import.meta.url), 'utf8'));
const changed = (): any => structuredClone(good);

test('receipt returns the checked answer', () => {
  assert.deepEqual(checkReceipt(good), { state: 'answered', answer });
  const result = checkReceipt(good);
  if (result.state === 'answered') assert.equal(result.answer.routing.tokens, 95530);
});

test('receipt accepts every run outcome and stop reason as schema values', () => {
  for (const outcome of ['completed', 'failed', 'cancelled', 'usage limit']) {
    const receipt = changed(); receipt.run.outcome = outcome;
    assert.notEqual(checkReceipt(receipt).state, 'invalid receipt', outcome);
  }
  for (const stop_reason of ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']) {
    const receipt = changed(); receipt.run.stop_reason = stop_reason;
    assert.notEqual(checkReceipt(receipt).state, 'invalid receipt', stop_reason);
  }
});

test('receipt resolves refusal and truncation before checking the answer', () => {
  for (const answerValue of [null, answer]) {
    const receipt = changed(); receipt.run.stop_reason = 'refusal'; receipt.answer = answerValue;
    assert.deepEqual(checkReceipt(receipt), { state: 'refused' });
  }
  for (const stop_reason of ['max_tokens', 'max_turn_requests']) {
    const receipt = changed(); receipt.run.stop_reason = stop_reason; receipt.answer = null;
    assert.deepEqual(checkReceipt(receipt), { state: 'truncated', stopReason: stop_reason });
  }
});

test('receipt handles missing and invalid answers', () => {
  const receipt = changed(); receipt.answer = null;
  assert.deepEqual(checkReceipt(receipt), { state: 'missing answer' });
  receipt.answer = 'ALPHA';
  assert.deepEqual(checkReceipt(receipt), { state: 'invalid answer', reasons: [' must be object'] });
  receipt.answer = { ...answer, artifacts: [{ kind: 'amendment-request', ref: 'x', amendment: null }], outcome: 'TASK_STATE_INPUT_REQUIRED' };
  assert.deepEqual(checkReceipt(receipt), { state: 'invalid answer', reasons: ['/artifacts/0/amendment is required on an amendment-request artifact'] });
});

test('receipt handles usage limits before refusal', () => {
  const receipt = changed(); receipt.run.outcome = 'usage limit'; receipt.run.stop_reason = null; receipt.run.reset_at = '2026-12-01T17:00:00Z'; receipt.answer = null;
  assert.deepEqual(checkReceipt(receipt), { state: 'usage limit', resetAt: '2026-12-01T17:00:00Z' });
  receipt.run.reset_at = null;
  assert.deepEqual(checkReceipt(receipt), { state: 'usage limit', resetAt: null });
  receipt.run.stop_reason = 'refusal';
  assert.deepEqual(checkReceipt(receipt), { state: 'usage limit', resetAt: null });
});

test('receipt handles owner seats and required run and answer fields', () => {
  const receipt = changed(); receipt.run = null;
  assert.deepEqual(checkReceipt(receipt), { state: 'answered', answer });
  receipt.answer = null;
  assert.deepEqual(checkReceipt(receipt), { state: 'missing answer' });
  for (const field of ['run', 'answer']) {
    const missing = changed(); delete missing[field];
    const result = checkReceipt(missing);
    assert.equal(result.state, 'invalid receipt');
    if (result.state === 'invalid receipt') assert.deepEqual(result.reasons, [` must have required property '${field}'`]);
  }
});

test('receipt passes failure error objects through', () => {
  const receipt = changed(); receipt.run.outcome = 'failed'; receipt.run.error = { code: '-32603', message: 'Internal error' }; receipt.answer = null;
  assert.deepEqual(checkReceipt(receipt), { state: 'failed', error: { code: '-32603', message: 'Internal error' } });
  receipt.run.outcome = 'cancelled'; receipt.run.error = { code: 'timeout', message: 'the run timed out' };
  assert.deepEqual(checkReceipt(receipt), { state: 'failed', error: { code: 'timeout', message: 'the run timed out' } });
  receipt.run.outcome = 'completed'; receipt.run.stop_reason = 'cancelled'; receipt.answer = answer;
  assert.deepEqual(checkReceipt(receipt), { state: 'answered', answer });
  receipt.run.outcome = 'failed'; receipt.run.stop_reason = 'end_turn'; receipt.run.error = null; receipt.answer = null;
  assert.deepEqual(checkReceipt(receipt), { state: 'failed', error: null });
});

test('receipt rejects malformed values without throwing', () => {
  for (const value of [null, 42, 'receipt', []]) assert.deepEqual(checkReceipt(value), { state: 'invalid receipt', reasons: [' must be object'] });
  const empty = checkReceipt({}); assert.equal(empty.state, 'invalid receipt');
  if (empty.state === 'invalid receipt') assert.ok(empty.reasons.length > 0);
  const bad = changed(); bad.attempt = 0;
  assert.deepEqual(checkReceipt(bad), { state: 'invalid receipt', reasons: ['/attempt must be >= 1'] });
});

function reverseKeys(value: any): any {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
  return value;
}

test('receipt identity and agreement compare delivered content', () => {
  assert.equal(receiptIdentity(good), 'qitem-20261126044729-0123456789abcdef#1');
  const reordered = reverseKeys(good);
  reordered.recorded_at = '2026-11-26T05:48:00Z';
  assert.equal(receiptsAgree(good as ReceiptType, reordered as ReceiptType), true);
  for (const [field, value] of [['ticket', 'different-ticket'], ['attempt', 2]] as const) {
    const copy = changed(); copy[field] = value;
    assert.equal(receiptsAgree(good as ReceiptType, copy as ReceiptType), false);
  }
  const summary = changed(); summary.answer.summary = 'the agent ended its turn';
  assert.equal(receiptsAgree(good as ReceiptType, summary as ReceiptType), false);
  const ended = changed(); ended.run.ended_at = '2026-11-26T04:48:00Z';
  assert.equal(receiptsAgree(good as ReceiptType, ended as ReceiptType), false);
  const a = changed(); a.answer.artifacts = [{ kind: 'commit', ref: '4c1f0e9', amendment: null }, { kind: 'branch', ref: 'agent/packets', amendment: null }];
  const b = structuredClone(a); b.answer.artifacts.reverse();
  assert.equal(receiptsAgree(a as ReceiptType, b as ReceiptType), false);
});

test('receipt rejects empty and extra fields at each nested boundary', () => {
  const cases: [string, (receipt: any) => void, string][] = [
    ['ticket', r => { r.ticket = ''; }, '/ticket must NOT have fewer than 1 characters'],
    ['run id', r => { r.run.run_id = ''; }, '/run/run_id must NOT have fewer than 1 characters'],
    ['run extra', r => { r.run.extra = 1; }, '/run must NOT have additional properties'],
    ['error extra', r => { r.run.error = { code: 'x', message: 'x', extra: 1 }; }, '/run/error must NOT have additional properties'],
    ['receipt extra', r => { r.extra = 1; }, ' must NOT have additional properties'],
  ];
  for (const [label, change, reason] of cases) {
    const receipt = changed(); change(receipt);
    const reasons = label === 'error extra'
      ? [reason, '/run/error must be null', '/run/error must match a schema in anyOf', '/run must be null', '/run must match a schema in anyOf']
      : ['run id', 'run extra'].includes(label)
        ? [reason, '/run must be null', '/run must match a schema in anyOf']
        : [reason];
    assert.deepEqual(checkReceipt(receipt), { state: 'invalid receipt', reasons }, label);
  }
});

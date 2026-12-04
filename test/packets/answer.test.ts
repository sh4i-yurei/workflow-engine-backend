import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkAnswer } from '../../src/packets/check.ts';

const good: any = JSON.parse(readFileSync(new URL('fixtures/answer-good.json', import.meta.url), 'utf8'));
const amendment = { decision_or_fact: 'the grants section', found: 'the lock column needs UPDATE', proposed_change: 'grant UPDATE on lock_token', evidence: 'a test log, 2026-12-02 13:37 UTC' };

test('answer accepts every outcome and stop reason', () => {
  for (const outcome of ['TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']) {
    const answer = structuredClone(good);
    answer.outcome = outcome;
    assert.deepEqual(checkAnswer(answer), { ok: true, value: answer }, outcome);
  }
  for (const stop_reason of ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']) {
    const answer = structuredClone(good);
    answer.stop_reason = stop_reason;
    assert.deepEqual(checkAnswer(answer), { ok: true, value: answer }, stop_reason);
  }
  for (const kind of ['commit', 'branch', 'path', 'amendment-request']) {
    const answer = structuredClone(good);
    answer.artifacts = [{ kind, ref: 'reference', amendment: kind === 'amendment-request' ? amendment : null }];
    if (kind === 'amendment-request') answer.outcome = 'TASK_STATE_INPUT_REQUIRED';
    assert.deepEqual(checkAnswer(answer), { ok: true, value: answer }, kind);
  }
});

test('answer checks timestamps and UUIDs', () => {
  assert.deepEqual(checkAnswer({ ...good, recorded_at: 'yesterday' }), { ok: false, reasons: ['/recorded_at must match format "date-time"'] });
  assert.deepEqual(checkAnswer({ ...good, job_id: 'not-a-uuid' }), { ok: false, reasons: ['/job_id must match format "uuid"'] });
  for (const recorded_at of ['2026-11-26T04:47:59Z', '2026-11-26T04:47:59.306+02:00']) assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: true, value: { ...good, recorded_at } });
  for (const recorded_at of ['2026-11-26T04:47:59', '2026-13-26T04:47:59Z', '2026-02-30T04:47:59Z']) assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: false, reasons: ['/recorded_at must match format "date-time"'] });
  assert.deepEqual(checkAnswer({ ...good, job_id: good.job_id.toUpperCase() }), { ok: true, value: { ...good, job_id: good.job_id.toUpperCase() } });
});

test('answer enforces summary length', () => {
  assert.deepEqual(checkAnswer({ ...good, summary: 'x'.repeat(2000) }), { ok: true, value: { ...good, summary: 'x'.repeat(2000) } });
  assert.deepEqual(checkAnswer({ ...good, summary: 'x'.repeat(2001) }), { ok: false, reasons: ['/summary must NOT have more than 2000 characters'] });
  assert.deepEqual(checkAnswer({ ...good, summary: '' }), { ok: false, reasons: ['/summary must NOT have fewer than 1 characters'] });
});

test('answer validates discovered jobs', () => {
  const discovered = [{ title: 'Pin ajv-formats or keep own formats', objective: 'decide whether the engine registers its own uuid and date-time formats', kind: 'decision' }];
  assert.deepEqual(checkAnswer({ ...good, discovered }), { ok: true, value: { ...good, discovered } });
  assert.deepEqual(checkAnswer({ ...good, discovered: [{ ...discovered[0], kind: 'bug' }] }), { ok: false, reasons: ['/discovered/0/kind must be equal to one of the allowed values'] });
});

test('answer checks amendment artifact and outcome rules', () => {
  const artifact = { kind: 'amendment-request', ref: 'the grants section', amendment };
  assert.deepEqual(checkAnswer({ ...good, outcome: 'TASK_STATE_INPUT_REQUIRED', artifacts: [artifact] }), { ok: true, value: { ...good, outcome: 'TASK_STATE_INPUT_REQUIRED', artifacts: [artifact] } });
  assert.deepEqual(checkAnswer({ ...good, artifacts: [artifact] }), { ok: false, reasons: ['/outcome an amendment request needs the outcome TASK_STATE_INPUT_REQUIRED'] });
  assert.deepEqual(checkAnswer({ ...good, artifacts: [{ ...artifact, kind: 'commit' }] }), { ok: false, reasons: ['/artifacts/0/amendment must be set only on an amendment-request artifact'] });
  assert.deepEqual(checkAnswer({ ...good, outcome: 'TASK_STATE_INPUT_REQUIRED', artifacts: [{ ...artifact, amendment: null }] }), { ok: false, reasons: ['/artifacts/0/amendment is required on an amendment-request artifact'] });
});

test('answer rejects invalid calendar dates and accepts leap day and offsets', () => {
  for (const recorded_at of ['2026-00-10T00:00:00Z', '2026-13-10T00:00:00Z', '2026-01-00T00:00:00Z', '2026-01-32T00:00:00Z', '2026-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-01-10T24:00:00Z', '2026-01-10T23:60:00Z']) {
    assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: false, reasons: ['/recorded_at must match format "date-time"'] }, recorded_at);
  }
  for (const recorded_at of ['2024-02-29T00:00:00Z', '2026-01-10T23:59:59.5-05:00']) {
    assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: true, value: { ...good, recorded_at } }, recorded_at);
  }
});

test('answer rejects malformed UUID boundaries and timestamp boundaries', () => {
  for (const job_id of [`x${good.job_id}`, `${good.job_id}x`]) assert.deepEqual(checkAnswer({ ...good, job_id }), { ok: false, reasons: ['/job_id must match format "uuid"'] });
  for (const recorded_at of ['x2026-01-10T00:00:00Z', `${'2026-01-10T00:00:00Z'}x`, '2026-01-10T00:00:00', ' 2026-01-10T00:00:00Z', '2026-01-10T00:00:00Z ']) assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: false, reasons: ['/recorded_at must match format "date-time"'] });
});

test('answer checks leap centuries and ordinary month lengths', () => {
  for (const recorded_at of ['1900-02-29T00:00:00Z', '2001-02-29T00:00:00Z', '2026-04-31T00:00:00Z']) assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: false, reasons: ['/recorded_at must match format "date-time"'] });
  for (const recorded_at of ['2000-02-29T00:00:00Z', '2026-01-31T00:00:00Z', '2026-03-31T00:00:00Z', '2026-04-30T00:00:00Z']) assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: true, value: { ...good, recorded_at } });
});

test('answer accepts zero routing use and rejects negative use', () => {
  const zero = { ...good, routing: { ...good.routing, tokens: 0, cost_usd: 0 } };
  assert.deepEqual(checkAnswer(zero), { ok: true, value: zero });
  assert.deepEqual(checkAnswer({ ...good, routing: { ...good.routing, tokens: -1 } }), { ok: false, reasons: ['/routing/tokens must be >= 0'] });
  assert.deepEqual(checkAnswer({ ...good, routing: { ...good.routing, cost_usd: -0.01 } }), { ok: false, reasons: ['/routing/cost_usd must be >= 0'] });
});

test('answer rejects incomplete timezone offsets', () => {
  for (const recorded_at of ['2026-01-10T00:00:00+01:0', '2026-01-10T00:00:00+1:00', '2026-01-10T00:00:00+01:000']) {
    assert.deepEqual(checkAnswer({ ...good, recorded_at }), { ok: false, reasons: ['/recorded_at must match format "date-time"'] });
  }
});

test('answer rejects empty and extra fields in artifacts, amendments, routing and discoveries', () => {
  const cases: [string, (answer: any) => void, string][] = [
    ['decision', a => { a.artifacts = [{ kind: 'amendment-request', ref: 'x', amendment: { ...amendment, decision_or_fact: '' } }]; a.outcome = 'TASK_STATE_INPUT_REQUIRED'; }, '/artifacts/0/amendment/decision_or_fact must NOT have fewer than 1 characters'],
    ['found', a => { a.artifacts = [{ kind: 'amendment-request', ref: 'x', amendment: { ...amendment, found: '' } }]; a.outcome = 'TASK_STATE_INPUT_REQUIRED'; }, '/artifacts/0/amendment/found must NOT have fewer than 1 characters'],
    ['proposed', a => { a.artifacts = [{ kind: 'amendment-request', ref: 'x', amendment: { ...amendment, proposed_change: '' } }]; a.outcome = 'TASK_STATE_INPUT_REQUIRED'; }, '/artifacts/0/amendment/proposed_change must NOT have fewer than 1 characters'],
    ['evidence', a => { a.artifacts = [{ kind: 'amendment-request', ref: 'x', amendment: { ...amendment, evidence: '' } }]; a.outcome = 'TASK_STATE_INPUT_REQUIRED'; }, '/artifacts/0/amendment/evidence must NOT have fewer than 1 characters'],
    ['amendment extra', a => { a.artifacts = [{ kind: 'amendment-request', ref: 'x', amendment: { ...amendment, extra: 1 } }]; a.outcome = 'TASK_STATE_INPUT_REQUIRED'; }, '/artifacts/0/amendment must NOT have additional properties'],
    ['artifact ref', a => { a.artifacts = [{ kind: 'commit', ref: '', amendment: null }]; }, '/artifacts/0/ref must NOT have fewer than 1 characters'],
    ['artifact extra', a => { a.artifacts = [{ kind: 'commit', ref: 'x', amendment: null, extra: 1 }]; }, '/artifacts/0 must NOT have additional properties'],
    ['routing extra', a => { a.routing.extra = 1; }, '/routing must NOT have additional properties'],
    ['discovered title', a => { a.discovered = [{ title: '', objective: 'x', kind: 'build' }]; }, '/discovered/0/title must NOT have fewer than 1 characters'],
    ['discovered objective', a => { a.discovered = [{ title: 'x', objective: '', kind: 'build' }]; }, '/discovered/0/objective must NOT have fewer than 1 characters'],
    ['discovered extra', a => { a.discovered = [{ title: 'x', objective: 'x', kind: 'build', extra: 1 }]; }, '/discovered/0 must NOT have additional properties'],
    ['answer extra', a => { a.extra = 1; }, ' must NOT have additional properties'],
  ];
  for (const [label, change, reason] of cases) {
    const answer = structuredClone(good); change(answer);
    const reasons = label === 'amendment extra' || ['decision', 'found', 'proposed', 'evidence'].includes(label)
      ? [reason, '/artifacts/0/amendment must be null', '/artifacts/0/amendment must match a schema in anyOf']
      : [reason];
    assert.deepEqual(checkAnswer(answer), { ok: false, reasons }, label);
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkJob, checkRecord } from '../../src/packets/check.ts';

const fixture = (name: string): any => JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8'));
const good = fixture('job-build');

test('record fields accept each packet type and reject other types', () => {
  for (const name of ['job-build', 'answer-good', 'receipt-good']) {
    const { id, type, version, provenance, happened_at, recorded_at } = fixture(name);
    const record = { id, type, version, provenance, happened_at, recorded_at };
    assert.deepEqual(checkRecord(record), { ok: true, value: record });
  }
  const record = { id: good.id, type: 'ticket', version: good.version, provenance: good.provenance, happened_at: good.happened_at, recorded_at: good.recorded_at };
  assert.deepEqual(checkRecord(record), { ok: false, reasons: ['/type must be equal to one of the allowed values'] });
  assert.deepEqual(checkJob({ ...good, type: 'answer' }), { ok: false, reasons: ['/type must be equal to constant'] });
});

test('job accepts every kind and returns the input', () => {
  assert.deepEqual(checkJob(good), { ok: true, value: good });
  for (const kind of ['build', 'edit', 'review', 'check', 'answer', 'decision', 'gate', 'incident', 'change', 'draft', 'recovery', 'research', 'design']) {
    const job = structuredClone(good);
    job.kind = kind;
    assert.deepEqual(checkJob(job), { ok: true, value: job }, kind);
  }
});

test('job refuses missing fields, extra fields and invalid limits in Ajv order', () => {
  assert.deepEqual(checkJob(fixture('job-bad')), { ok: false, reasons: [" must have required property 'role'", ' must NOT have additional properties', '/limits/tokens must be >= 1'] });
  assert.deepEqual(checkJob({ ...good, kind: 'deploy' }), { ok: false, reasons: ['/kind must be equal to one of the allowed values'] });
  assert.deepEqual(checkJob({ ...good, inputs: [{ path: 'a.md', text: 'pasted' }] }), { ok: false, reasons: ["/inputs/0 must have required property 'commit'", '/inputs/0 must NOT have additional properties'] });
});

test('job checks commit references and positive limits', () => {
  for (const commit of ['E4D9CF02', 'e4d9cf']) {
    const job = structuredClone(good);
    job.inputs[0].commit = commit;
    assert.deepEqual(checkJob(job), { ok: false, reasons: ['/inputs/0/commit must match pattern "^[0-9a-f]{7,40}$"'] });
  }
  assert.deepEqual(checkJob({ ...good, limits: { ...good.limits, cost_usd: 0 } }), { ok: false, reasons: ['/limits/cost_usd must be > 0'] });
  assert.deepEqual(checkJob({ ...good, acceptance_criteria: [] }), { ok: false, reasons: ['/acceptance_criteria must NOT have fewer than 1 items'] });
  assert.deepEqual(checkJob({ ...good, limits: { ...good.limits, time_seconds: 0 } }), { ok: false, reasons: ['/limits/time_seconds must be >= 1'] });
});

test('job rejects empty and extra fields at every nested boundary', () => {
  const cases: [string, (job: any) => void, string][] = [
    ['reference path', job => { job.inputs[0].path = ''; }, '/inputs/0/path must NOT have fewer than 1 characters'],
    ['reference extra', job => { job.inputs[0].extra = 1; }, '/inputs/0 must NOT have additional properties'],
    ['role', job => { job.role = ''; }, '/role must NOT have fewer than 1 characters'],
    ['objective', job => { job.objective = ''; }, '/objective must NOT have fewer than 1 characters'],
    ['limits extra', job => { job.limits.extra = 1; }, '/limits must NOT have additional properties'],
    ['job extra', job => { job.extra = 1; }, ' must NOT have additional properties'],
  ];
  for (const [label, change, reason] of cases) {
    const job = structuredClone(good); change(job);
    assert.deepEqual(checkJob(job), { ok: false, reasons: [reason] }, label);
  }
});

test('record rejects invalid nested provenance and extra properties', () => {
  const record = (({ id, type, version, provenance, happened_at, recorded_at }) => ({ id, type, version, provenance, happened_at, recorded_at }))(good);
  for (const [label, change, reason] of [
    ['version', (value: any) => { value.version = 0; }, '/version must be >= 1'],
    ['id', (value: any) => { value.id = 'not-a-uuid'; }, '/id must match format "uuid"'],
    ['source', (value: any) => { value.provenance.source_agent = ''; }, '/provenance/source_agent must NOT have fewer than 1 characters'],
    ['evidence', (value: any) => { value.provenance.evidence = ['']; }, '/provenance/evidence/0 must NOT have fewer than 1 characters'],
    ['provenance extra', (value: any) => { value.provenance.extra = 1; }, '/provenance must NOT have additional properties'],
    ['record extra', (value: any) => { value.extra = 1; }, ' must NOT have additional properties'],
  ] as const) {
    const value = structuredClone(record); change(value);
    assert.deepEqual(checkRecord(value), { ok: false, reasons: [reason] }, label);
  }
});

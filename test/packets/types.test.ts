import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkJob } from '../../src/packets/check.ts';

test('checked jobs keep their precise Static type', () => {
  const job: unknown = JSON.parse(readFileSync(new URL('fixtures/job-build.json', import.meta.url), 'utf8'));
  const result = checkJob(job);
  assert.equal(result.ok, true);
  if (result.ok) {
    const tokens: number = result.value.limits.tokens;
    const kind: 'build' | 'edit' | 'review' | 'check' | 'answer' | 'decision' | 'gate' | 'incident' | 'change' | 'draft' | 'recovery' | 'research' | 'design' = result.value.kind;
    // @ts-expect-error deploy is outside the job kind union
    const invalid: 'deploy' = result.value.kind;
    assert.equal(tokens, 2000000);
    assert.equal(kind, 'build');
    assert.equal(invalid, 'build');
  }
});

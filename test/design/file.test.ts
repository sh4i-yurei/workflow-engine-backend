import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDesignFile } from '../../src/design/file.ts';
import { fixture } from './fixture.ts';

const skip = (rule: number, job: string, subject: string) => ({ rule, job, subject, reason: 'r', approver: 'a' });
function reasons(value: unknown): string[] {
  const result = checkDesignFile(value);
  assert.equal(result.ok, false);
  if (result.ok) throw new Error('expected refusal');
  return result.reasons;
}

test('valid file and allowed variants', () => {
  const file = fixture();
  assert.deepEqual(checkDesignFile(file), { ok: true, value: file });
  const dropped = fixture(); dropped.jobs[2]!.state = 'dropped'; dropped.jobs[2]!.reason = 'not needed';
  assert.equal(checkDesignFile(dropped).ok, true);
  const commitSkip = fixture(); commitSkip.skips.push(skip(2, 'd', 'deadbee'));
  assert.equal(checkDesignFile(commitSkip).ok, true);
  const machine = fixture(); machine.jobs[0]!.runsOn = ['1box'];
  assert.equal(checkDesignFile(machine).ok, true);
  const numeric = fixture(); numeric.design = '1d'; numeric.jobs[0]!.key = '1d';
  assert.deepEqual(reasons(numeric), ['/design must match pattern "^[a-z][a-z0-9-]*$"', '/jobs/0/key must match pattern "^[a-z][a-z0-9-]*$"']);
});

test('schema reasons are complete, ordered and exclude reference reasons', () => {
  assert.deepEqual(reasons([]), [' must be object']);
  const missing = { ...fixture(), extra: 1 } as Record<string, unknown>; delete missing.skips;
  assert.deepEqual(reasons(missing), [" must have required property 'skips'", ' must NOT have additional properties']);
  const empty = fixture(); empty.jobs = [];
  assert.deepEqual(reasons(empty), ['/jobs must NOT have fewer than 1 items']);
  const badJob = fixture(); badJob.jobs[0] = { key: 'Box A', kind: 'idea', state: 'finished' } as never;
  assert.deepEqual(reasons(badJob), ['/jobs/0/key must match pattern "^[a-z][a-z0-9-]*$"', '/jobs/0/kind must be equal to one of the allowed values', '/jobs/0/state must be equal to one of the allowed values']);
  const badFields = fixture(); badFields.jobs[0]!.spec = { path: '', commit: 'abc' }; badFields.jobs[0]!.runsOn = []; badFields.jobs[0]!.facts = ['f1', 'f1'];
  assert.deepEqual(reasons(badFields), ['/jobs/0/spec/path must NOT have fewer than 1 characters', '/jobs/0/spec/commit must match pattern "^[0-9a-f]{7,40}$"', '/jobs/0/runsOn must NOT have fewer than 1 items', '/jobs/0/facts must NOT have duplicate items (items ## 1 and 0 are identical)']);
  const badSkips = fixture(); badSkips.skips = [skip(0, 'd', 'd'), skip(2.5, 'd', 'd')];
  assert.deepEqual(reasons(badSkips), ['/skips/0/rule must be >= 1', '/skips/1/rule must be integer']);
  const badRun = fixture(); badRun.facts[0]!.runs[0]!.exitCode = '0' as never; badRun.facts[0]!.runs[0]!.result = 'unknown' as never;
  assert.deepEqual(reasons(badRun), ['/facts/0/runs/0/exitCode must be integer', '/facts/0/runs/0/result must be equal to one of the allowed values']);
  const schemaFirst = fixture(); schemaFirst.design = 'zz'; schemaFirst.jobs[0]!.state = 'finished' as never;
  assert.deepEqual(reasons(schemaFirst), ['/jobs/0/state must be equal to one of the allowed values']);
});

test('individual reference mistakes have exact reasons', () => {
  const cases: Array<[(f: ReturnType<typeof fixture>) => void, string[]]> = [
    [f => { f.design = 'x'; }, ['/design x is not a job in the file']],
    [f => { f.design = 'r'; }, ['/design r is a review job, not a design job']],
    [f => { f.jobs[2]!.state = 'dropped'; }, ['/jobs/2/reason is required when the state is dropped']],
    [f => { f.jobs[1]!.reason = 'late'; }, ['/jobs/1/reason must be absent unless the state is dropped']],
    [f => { f.jobs[0]!.facts = ['f1', 'zz']; }, ['/jobs/0/facts/1 zz is not a fact in the file']],
    [f => { f.jobs.push({ key: 'r', kind: 'check', state: 'open' }); }, ['/jobs/4/key r is used twice']],
    [f => { f.links[3]!.from = 'zz'; }, ['/links/3/from zz is not a job in the file']],
    [f => { f.links[3]!.to = 'zz'; }, ['/links/3/to zz is not a job in the file']],
    [f => { f.links[0]!.to = 'r'; }, ['/links/0 links job r to itself']],
    [f => { f.facts.push({ ...f.facts[0]!, key: 'q' }); }, ['/facts/2/key q is used twice']],
    [f => { f.facts.push({ ...f.facts[0]!, key: 'f1' }); }, ['/facts/2/key f1 is used twice']],
    [f => { delete f.facts[1]!.standIn; }, ['/facts/1 an acceptance test needs standIn and buildItem']],
    [f => { f.facts[0]!.buildItem = 'B1'; }, ['/facts/0 a design fact takes no standIn or buildItem']],
    [f => { f.facts[1]!.standIn = 't1'; }, ['/facts/1/standIn t1 is not a fact listed before this one']],
    [f => { f.facts[0]!.evidence = 'source read'; }, ['/facts/0/evidence must be run for a behaviour fact']],
    [f => { f.skips.push(skip(3, 'zz', 'q')); }, ['/skips/0/job zz is not a job in the file']],
    [f => { f.skips.push(skip(4, 'b', 'f1')); }, ['/skips/0/subject f1 is not a job in the file']],
    [f => { f.skips.push(skip(6, 'd', 'q')); }, ['/skips/0/subject q is not a fact in the file']],
    [f => { f.links[0] = { from: 'zz', to: 'zz', kind: 'part of' }; }, ['/links/0/from zz is not a job in the file', '/links/0/to zz is not a job in the file']],
  ];
  for (const [change, expected] of cases) { const file = fixture(); change(file); assert.deepEqual(reasons(file), expected); }
});

test('reference check gathers all reasons in file order', () => {
  const file = fixture(); file.design = 'zz'; file.jobs[1]!.reason = 'late'; file.links[0]!.from = 'zz'; file.facts[1]!.standIn = 't9'; file.skips.push(skip(5, 'zz', 'q'));
  assert.deepEqual(reasons(file), ['/design zz is not a job in the file', '/jobs/1/reason must be absent unless the state is dropped', '/links/0/from zz is not a job in the file', '/facts/1/standIn t9 is not a fact listed before this one', '/skips/0/job zz is not a job in the file', '/skips/0/subject q is not a fact in the file']);
});

test('gate and link concerns remain loadable', () => {
  const chain = fixture(); chain.facts.splice(1, 0, { ...chain.facts[1]!, key: 't0', buildItem: 'B0', runs: structuredClone(chain.facts[0]!.runs) }); chain.facts[2]!.standIn = 't0';
  const noRun = fixture(); noRun.facts[0]!.runs = [];
  const wrongMachine = fixture(); wrongMachine.facts[0]!.runs[0]!.machine = 'box-c'; wrongMachine.facts[0]!.runs[0]!.output = '';
  const loop = fixture(); loop.links.push({ from: 'd', to: 'b', kind: 'blocks' });
  for (const file of [chain, noRun, wrongMachine, loop]) assert.deepEqual(checkDesignFile(file), { ok: true, value: file });
});

test('every allowed value of each enumeration loads', () => {
  const file = fixture();
  file.jobs[2]!.state = 'running'; file.jobs[1]!.state = 'checking';
  file.links[0]!.kind = 'note only'; file.links[1]!.kind = 'blocks';
  file.facts[0]!.runs.push({ machine: 'box-a', command: 'node probe.cjs', output: 'bad', exitCode: 1, result: 'failed' });
  for (const evidence of ['source read', 'documentation lookup', 'machine check'] as const) {
    const other = fixture(); other.facts[0]!.type = 'other'; other.facts[0]!.evidence = evidence;
    assert.deepEqual(checkDesignFile(other), { ok: true, value: other });
  }
  assert.deepEqual(checkDesignFile(file), { ok: true, value: file });
  const open = fixture(); open.jobs[3]!.state = 'open'; open.links[1]!.kind = 'part of';
  assert.equal(checkDesignFile(open).ok, true);
});

test('repeated machines and unknown properties are refused', () => {
  const twice = fixture(); twice.jobs[3]!.runsOn = ['box-a', 'box-a'];
  assert.deepEqual(reasons(twice), ['/jobs/3/runsOn must NOT have duplicate items (items ## 1 and 0 are identical)']);
  const targets: Array<[string, (f: ReturnType<typeof fixture>) => Record<string, unknown>]> = [
    ['/jobs/0', f => f.jobs[0]!], ['/jobs/0/spec', f => f.jobs[0]!.spec!], ['/links/0', f => f.links[0]!],
    ['/facts/0', f => f.facts[0]!], ['/facts/0/runs/0', f => f.facts[0]!.runs[0]!],
  ];
  for (const [path, pick] of targets) {
    const file = fixture(); pick(file)['extra'] = 1;
    assert.deepEqual(reasons(file), [`${path} must NOT have additional properties`]);
  }
  const skipped = fixture(); skipped.skips.push({ ...skip(3, 'q', 'q'), extra: 1 } as never);
  assert.deepEqual(reasons(skipped), ['/skips/0 must NOT have additional properties']);
});

test('a fact that is not a behaviour fact may cite any evidence', () => {
  const file = fixture(); file.facts[0]!.type = 'other'; file.facts[0]!.evidence = 'source read';
  assert.equal(checkDesignFile(file).ok, true);
});

test('a machine name that breaks the pattern is refused', () => {
  for (const name of ['Box-a', '-box', 'box_a']) {
    const design = fixture(); design.jobs[0]!.runsOn = [name];
    assert.deepEqual(reasons(design), ['/jobs/0/runsOn/0 must match pattern "^[a-z0-9][a-z0-9-]*$"']);
  }
});

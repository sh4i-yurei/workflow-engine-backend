import type { DesignFileType } from '../../src/design/file.ts';

export function fixture(): DesignFileType {
  return {
    design: 'd',
    jobs: [
      { key: 'd', kind: 'design', state: 'open', spec: { path: 'specs/d.md', commit: 'abc1234' }, runsOn: ['box-a'], facts: ['f1'] },
      { key: 'r', kind: 'review', state: 'done', spec: { path: 'specs/d.md', commit: 'abc1234' } },
      { key: 'q', kind: 'decision', state: 'done' },
      { key: 'b', kind: 'build', state: 'open', runsOn: ['box-a', 'box-b'], facts: ['t1'] },
    ],
    links: [
      { from: 'r', to: 'd', kind: 'part of' },
      { from: 'q', to: 'd', kind: 'part of' },
      { from: 'b', to: 'd', kind: 'part of' },
      { from: 'q', to: 'b', kind: 'blocks' },
    ],
    facts: [
      { key: 'f1', claim: 'the probe answers', type: 'behaviour', evidence: 'run', kind: 'design fact', project: 'Test project', target: 'box-a', falseIf: 'the probe is silent', runs: [{ machine: 'box-a', command: 'node probe.cjs', output: 'ok', exitCode: 0, result: 'passed' }] },
      { key: 't1', claim: 'the build answers', type: 'behaviour', evidence: 'run', kind: 'acceptance test', standIn: 'f1', buildItem: 'B1', project: 'Test project', target: 'box-a', falseIf: 'the build is silent', runs: [] },
    ],
    skips: [],
  };
}

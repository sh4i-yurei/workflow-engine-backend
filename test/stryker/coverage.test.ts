import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const parentPreload = resolve('test/stryker/parent.cjs');
const childPreload = resolve('test/stryker/child.cjs');
let dir = '';
let hook = '';
let fixture = '';

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'engine-stryker-test-'));
  hook = join(dir, 'hook.cjs');
  fixture = join(dir, 'fixture.cjs');
  writeFileSync(hook, `process.on('exit', () => { process.stdout.write(JSON.stringify({ coverage: globalThis.__stryker__?.mutantCoverage ?? null, nodeOptions: process.env.NODE_OPTIONS ?? null, childDir: process.env.ENGINE_STRYKER_CHILD_COVERAGE ?? null })); });\n`);
  writeFileSync(fixture, [
    "const { spawnSync } = require('node:child_process');",
    "globalThis.__stryker__ = { mutantCoverage: { static: { '1': 2 }, perTest: { 'a.test.ts': { '9': 1 } } } };",
    "const covered = 'globalThis.__stryker__ = { mutantCoverage: { static: { \"1\": 1, \"3\": 1 }, perTest: { t: { \"2\": 3 } } } };';",
    "const runs = [[covered, process.env], [covered, process.env], ['', process.env], [covered, { PATH: process.env.PATH }]];",
    "for (const [code, env] of runs) { if (spawnSync(process.execPath, ['-e', code], { env, stdio: 'ignore' }).status !== 0) process.exit(1); }",
    '',
  ].join('\n'));
});

after(() => rmSync(dir, { recursive: true, force: true }));

function run(extra: Record<string, string>) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of ['NODE_OPTIONS', 'ENGINE_STRYKER_CHILD_COVERAGE', 'STRYKER_DRY_RUN']) if (!(name in extra)) delete env[name];
  const result = spawnSync(process.execPath, ['-r', hook, '-r', parentPreload, fixture], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as { coverage: unknown; nodeOptions: string | null; childDir: string | null };
}

test('in the dry run, each child that keeps the environment adds its counts to the parent', () => {
  const out = run({ STRYKER_DRY_RUN: 'true' });
  assert.deepEqual(out.coverage, { static: { '1': 4, '3': 2, '2': 6 }, perTest: { 'a.test.ts': { '9': 1 } } });
  assert.equal(out.nodeOptions, `--require ${childPreload}`);
  assert.equal(typeof out.childDir, 'string');
  assert.equal(existsSync(out.childDir!), false);
});

test('in the dry run, an existing NODE_OPTIONS is kept', () => {
  const out = run({ STRYKER_DRY_RUN: 'true', NODE_OPTIONS: '--no-warnings' });
  assert.equal(out.nodeOptions, `--no-warnings --require ${childPreload}`);
  assert.deepEqual(out.coverage, { static: { '1': 4, '3': 2, '2': 6 }, perTest: { 'a.test.ts': { '9': 1 } } });
});

test('outside the dry run, nothing is merged and the environment is untouched', () => {
  const out = run({});
  assert.deepEqual(out.coverage, { static: { '1': 2 }, perTest: { 'a.test.ts': { '9': 1 } } });
  assert.equal(out.nodeOptions, null);
  assert.equal(out.childDir, null);
});

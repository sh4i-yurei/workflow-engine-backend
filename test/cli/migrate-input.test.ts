import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../src/cli/migrate.ts', import.meta.url));
const fixtures = fileURLToPath(new URL('../fixtures/migrations/', import.meta.url));
const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });
function temp(): string { const dir = mkdtempSync(path.join(os.tmpdir(), 'engine-input-')); scratch.push(dir); return dir; }
function run(changes: NodeJS.ProcessEnv, arg?: string, cwd = process.cwd()) {
  const env: NodeJS.ProcessEnv = { ...process.env, ENGINE_DATABASE_HOST: '127.0.0.1', ENGINE_DATABASE_PORT: '1', ENGINE_DATABASE_NAME: 'engine', ...changes };
  for (const key of Object.keys(changes)) if (changes[key] === undefined) delete env[key];
  return spawnSync(process.execPath, [cli, ...(arg === undefined ? [] : [arg])], { cwd, env, encoding: 'utf8' });
}
function credential(): string { const dir = temp(); writeFileSync(path.join(dir, 'engine-migrate-password'), 'x\n'); return dir; }

test('server settings fail in order', () => {
  for (const [change, message] of [
    [{ ENGINE_DATABASE_HOST: undefined }, 'ENGINE_DATABASE_HOST is not set'],
    [{ ENGINE_DATABASE_PORT: '' }, 'ENGINE_DATABASE_PORT is not set'],
    [{ ENGINE_DATABASE_NAME: undefined }, 'ENGINE_DATABASE_NAME is not set'],
  ] as const) {
    const result = run(change);
    assert.equal(result.status, 2);
    assert.equal(result.stderr, message + '\n');
    assert.equal(result.stdout, '');
  }
});

test('credential must exist and contain a password', () => {
  const emptyDir = temp();
  const emptyFileDir = temp();
  const newlineDir = temp();
  writeFileSync(path.join(emptyFileDir, 'engine-migrate-password'), '');
  writeFileSync(path.join(newlineDir, 'engine-migrate-password'), '\n');
  for (const directory of [undefined, emptyDir, emptyFileDir, newlineDir]) {
    const result = run({ CREDENTIALS_DIRECTORY: directory }, 'absent');
    assert.equal(result.status, 2);
    assert.equal(result.stderr, 'engine-migrate-password credential not found in $CREDENTIALS_DIRECTORY\n');
    assert.equal(result.stdout, '');
  }
});

test('directory checks precede connection', () => {
  const cwd = temp();
  const credentialsDir = credential();
  for (const [arg, message] of [
    ['nope', `migrations directory ${realpathSync(cwd)}/nope not found`],
    [path.join(fixtures, 'none'), `no numbered migrations in ${path.join(fixtures, 'none')}`],
    [path.join(fixtures, 'dup'), 'migrations 0001_a.sql and 0001_b.sql share number 0001'],
  ]) {
    const result = run({ CREDENTIALS_DIRECTORY: credentialsDir }, arg, cwd);
    assert.equal(result.status, 2);
    assert.equal(result.stderr, message + '\n');
    assert.equal(result.stdout, '');
  }
});

test('directory containing only notes.txt refuses before connection', () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'notes.txt'), 'notes\n');
  const result = run({ CREDENTIALS_DIRECTORY: credential() }, dir);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, `no numbered migrations in ${dir}\n`);
  assert.equal(result.stdout, '');
});

test('default migration directory comes from the CLI file', () => {
  const result = run({ CREDENTIALS_DIRECTORY: credential() }, undefined, temp());
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'migrate failed: connect ECONNREFUSED 127.0.0.1:1\n');
  assert.equal(result.stdout, '');
});

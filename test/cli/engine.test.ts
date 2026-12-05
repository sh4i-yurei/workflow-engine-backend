import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPostgres, type Server, type Database } from '../db/postgres.ts';
import { startOpenBao, type Bao } from '../secrets/bao.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = path.resolve(here, '../../src/cli/engine.ts');
const migration = path.resolve(here, '../../src/cli/migrate.ts');
const migrations = path.resolve(here, '../../migrations');
const version = Math.max(...readdirSync(migrations).filter(name => /^\d+_.*\.sql$/.test(name)).map(name => Number(name.split('_')[0])));
let postgres: Server;
let bao: Bao;
const dirs: string[] = [];
before(async () => { postgres = await startPostgres(); bao = await startOpenBao(); });
after(async () => { await bao?.close(); await postgres?.close(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function credentialDir(roleId: string, secretId?: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'engine-bao-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'engine-role-id'), roleId + '\n');
  if (secretId !== undefined) writeFileSync(path.join(dir, 'engine-secret-id'), secretId + '\n');
  return dir;
}
function env(db: Database, roleId: string, secretId?: string): NodeJS.ProcessEnv {
  return { ...db.cliEnv(), ENGINE_OPENBAO_ADDR: bao.address, CREDENTIALS_DIRECTORY: credentialDir(roleId, secretId) };
}
function run(childEnv: NodeJS.ProcessEnv) { return spawnSync(process.execPath, [engine], { env: childEnv, encoding: 'utf8', timeout: 30_000 }); }
function noSecrets(output: string, db: Database, roleId: string, secretId: string) {
  for (const secret of [db.password('engine_runtime'), roleId, secretId, 'test-github-token']) assert.equal(output.includes(secret), false);
}
function migrate(db: Database) {
  const result = spawnSync(process.execPath, [migration], { env: db.cliEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('engine starts after sign-in and shuts down cleanly on SIGTERM', async () => {
  const db = await postgres.database(); migrate(db);
  await bao.writeSecrets(db.password('engine_runtime'));
  const role = await bao.role(['engine-runtime', 'engine-github']);
  const child = spawn(process.execPath, [engine], { env: env(db, role.roleId, role.secretId), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = ''; let stopSent = false;
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    if (!stopSent && stdout.split('\n').includes('engine started')) { stopSent = true; child.kill('SIGTERM'); }
  });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  try {
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(resolve => child.once('exit', (code, signal) => resolve([code, signal])));
    assert.equal(code, 0, stderr);
    assert.equal(signal, null);
    assert.ok(stdout.split('\n').includes('engine started'));
    assert.ok(stdout.endsWith('engine stopped\n'));
    assert.ok(stdout.indexOf('engine started') < stdout.indexOf('engine stopped'));
    assert.equal(stderr, '');
    noSecrets(stdout + stderr, db, role.roleId, role.secretId);
  } finally { clearTimeout(timer); if (child.exitCode === null) child.kill('SIGKILL'); }
});

test('OpenBao refusal happens before database connection', async () => {
  const db = await postgres.database();
  await bao.writeSecrets(db.password('engine_runtime'));
  const role = await bao.role(['engine-runtime', 'engine-github']);
  await bao.destroySecretId(role.name, role.accessor);
  const first = { ...env(db, role.roleId, role.secretId), ENGINE_DATABASE_PORT: '1' };
  const denied = run(first);
  assert.equal(denied.status, 1); assert.equal(denied.stdout, '');
  assert.equal(denied.stderr, 'engine failed to start: OpenBao refused the sign-in: HTTP 400, invalid role or secret ID\n');
  noSecrets(denied.stdout + denied.stderr, db, role.roleId, role.secretId);
  const limited = await bao.role(['engine-runtime']);
  const second = run({ ...env(db, limited.roleId, limited.secretId), ENGINE_DATABASE_PORT: '1' });
  assert.equal(second.status, 1); assert.equal(second.stdout, '');
  assert.equal(second.stderr, 'engine failed to start: OpenBao refused the read of engine-github/token: HTTP 403, permission denied\n');
  noSecrets(second.stdout + second.stderr, db, limited.roleId, limited.secretId);
});

test('missing settings and credentials exit 2 without network requests', async () => {
  const db = await postgres.database();
  let count = 0;
  const server = http.createServer((_req, res) => { count++; res.writeHead(500); res.end(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const base: NodeJS.ProcessEnv = { ...env(db, 'role-1', 'secret-1'), ENGINE_OPENBAO_ADDR: address };
    const cases: Array<[string[], string]> = [
      [['ENGINE_DATABASE_HOST'], 'ENGINE_DATABASE_HOST is not set\n'],
      [['ENGINE_DATABASE_HOST', 'ENGINE_OPENBAO_ADDR'], 'ENGINE_DATABASE_HOST is not set\n'],
      [['ENGINE_OPENBAO_ADDR'], 'ENGINE_OPENBAO_ADDR is not set\n'],
    ];
    for (const [missing, message] of cases) {
      const childEnv = { ...base };
      for (const name of missing) delete childEnv[name];
      const result = run(childEnv);
      assert.equal(result.status, 2); assert.equal(result.stdout, ''); assert.equal(result.stderr, message);
      noSecrets(result.stdout + result.stderr, db, 'role-1', 'secret-1');
    }
    const missingSecret = run({ ...base, CREDENTIALS_DIRECTORY: credentialDir('role-1') });
    assert.equal(missingSecret.status, 2); assert.equal(missingSecret.stdout, '');
    assert.equal(missingSecret.stderr, 'engine-secret-id credential not found in $CREDENTIALS_DIRECTORY\n');
    assert.equal(count, 0);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('a valid sign-in still refuses an unmigrated database', async () => {
  const db = await postgres.database();
  await bao.writeSecrets(db.password('engine_runtime'));
  const role = await bao.role(['engine-runtime', 'engine-github']);
  const result = run(env(db, role.roleId, role.secretId));
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.equal(result.stderr, `engine failed to start: schema version none does not match the version this build expects, ${version}; run the migration command first\n`);
  noSecrets(result.stdout + result.stderr, db, role.roleId, role.secretId);
});

test('an unreachable OpenBao refuses the command', async () => {
  const db = await postgres.database();
  const role = await bao.role(['engine-runtime', 'engine-github']);
  const server = http.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await new Promise<void>(resolve => server.close(() => resolve()));
  const result = run({ ...env(db, role.roleId, role.secretId), ENGINE_OPENBAO_ADDR: address });
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.equal(result.stderr, `engine failed to start: OpenBao is unreachable at ${address}: ECONNREFUSED\n`);
  noSecrets(result.stdout + result.stderr, db, role.roleId, role.secretId);
});

import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPostgres, type Server } from '../db/postgres.ts';
import { startOpenBao, type Bao } from './bao.ts';
import { openBaoConfig, loadEngineCredentials, OpenBaoRefusal, OpenBaoUnreachable } from '../../src/secrets/openbao.ts';

let postgres: Server;
let bao: Bao;
before(async () => { postgres = await startPostgres(); bao = await startOpenBao(); });
after(async () => { await bao?.close(); await postgres?.close(); });

type Answer = { status: number; body: string };
const login: Answer = { status: 200, body: '{"auth":{"client_token":"s.fake"}}' };
const dbValue: Answer = { status: 200, body: '{"data":{"data":{"value":"db-pass"}}}' };
const ghValue: Answer = { status: 200, body: '{"data":{"data":{"value":"gh-token"}}}' };

async function fake(answers: Answer[], mode?: 'silent' | 'stall') {
  const requests: Array<{ method: string; url: string; token: string | undefined; contentType: string | undefined; body: string }> = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method!, url: req.url!, token: req.headers['x-vault-token'] as string | undefined,
      contentType: req.headers['content-type'], body });
    if (mode === 'silent' || (mode === 'stall' && requests.length === 2)) {
      if (mode === 'stall') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' }); res.write('{'); }
      return;
    }
    const answer = answers[requests.length - 1] ?? { status: 500, body: '{"errors":["unexpected request"]}' };
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { address: `http://127.0.0.1:${port}`, requests,
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

const config = (address: string, timeoutMs?: number) => ({ address, roleId: 'role-1', secretId: 'secret-1', ...(timeoutMs === undefined ? {} : { timeoutMs }) });
async function refusal(address: string, message: string) {
  await assert.rejects(loadEngineCredentials(config(address)), { name: 'OpenBaoRefusal', message });
}

test('real OpenBao signs in, rejects a destroyed secret id, and accepts a new one', async () => {
  const db = await postgres.database();
  await bao.writeSecrets(db.password('engine_runtime'));
  const role = await bao.role(['engine-runtime', 'engine-github']);
  const expected = { databasePassword: db.password('engine_runtime'), githubToken: 'test-github-token' };
  assert.deepEqual(await loadEngineCredentials({ address: bao.address, ...role }), expected);
  await bao.destroySecretId(role.name, role.accessor);
  await assert.rejects(loadEngineCredentials({ address: bao.address, ...role }), {
    name: 'OpenBaoRefusal', message: 'OpenBao refused the sign-in: HTTP 400, invalid role or secret ID' });
  const fresh = await bao.newSecretId(role.name);
  assert.deepEqual(await loadEngineCredentials({ address: bao.address, roleId: role.roleId, secretId: fresh.secretId }), expected);
});

test('real OpenBao refuses reads without the required policies', async () => {
  const db = await postgres.database();
  await bao.writeSecrets(db.password('engine_runtime'));
  const runtime = await bao.role(['engine-runtime']);
  await assert.rejects(loadEngineCredentials({ address: bao.address, ...runtime }), {
    name: 'OpenBaoRefusal', message: 'OpenBao refused the read of engine-github/token: HTTP 403, permission denied' });
  const none = await bao.role([]);
  await assert.rejects(loadEngineCredentials({ address: bao.address, ...none }), {
    name: 'OpenBaoRefusal', message: 'OpenBao refused the read of engine-runtime/database-password: HTTP 403, permission denied' });
  const changed = await bao.role(['engine-runtime', 'engine-github']);
  await bao.setPolicies(changed.name, ['engine-runtime']);
  await assert.rejects(loadEngineCredentials({ address: bao.address, ...changed }), {
    name: 'OpenBaoRefusal', message: 'OpenBao refused the read of engine-github/token: HTTP 403, permission denied' });
});

test('the three HTTP requests have their exact order, headers and bodies', async () => {
  const server = await fake([login, dbValue, ghValue]);
  try {
    assert.deepEqual(await loadEngineCredentials(config(server.address)), { databasePassword: 'db-pass', githubToken: 'gh-token' });
    assert.deepEqual(server.requests, [
      { method: 'POST', url: '/v1/auth/approle/login', token: undefined, contentType: 'application/json', body: '{"role_id":"role-1","secret_id":"secret-1"}' },
      { method: 'GET', url: '/v1/secret/data/engine-runtime/database-password', token: 's.fake', contentType: undefined, body: '' },
      { method: 'GET', url: '/v1/secret/data/engine-github/token', token: 's.fake', contentType: undefined, body: '' },
    ]);
  } finally { await server.close(); }
});

test('refused reads stop before the next read', async () => {
  for (const body of ['{"errors":[]}', '{"data":{"data":null}}']) {
    const server = await fake([login, { status: 404, body }]);
    try { await refusal(server.address, 'OpenBao refused the read of engine-runtime/database-password: HTTP 404'); assert.equal(server.requests.length, 2); }
    finally { await server.close(); }
  }
  const server = await fake([login, dbValue, { status: 404, body: '{"errors":[]}' }]);
  try { await refusal(server.address, 'OpenBao refused the read of engine-github/token: HTTP 404'); assert.equal(server.requests.length, 3); }
  finally { await server.close(); }
});

test('empty and malformed secret values are refused', async () => {
  for (const body of ['{}', '{"data":null}', '{"data":{"data":null}}', '{"data":{"data":{}}}',
    '{"data":{"data":{"value":""}}}', '{"data":{"data":{"value":5}}}']) {
    const server = await fake([login, { status: 200, body }]);
    try { await refusal(server.address, 'OpenBao returned no value at engine-runtime/database-password'); assert.equal(server.requests.length, 2); }
    finally { await server.close(); }
  }
  const server = await fake([login, dbValue, { status: 200, body: '{"data":{"data":{"value":""}}}' }]);
  try { await refusal(server.address, 'OpenBao returned no value at engine-github/token'); }
  finally { await server.close(); }
});

test('sign-in refusal formats OpenBao errors and handles invalid bodies', async () => {
  const cases: Array<[number, string, string]> = [
    [500, JSON.stringify({ errors: ['2 errors occurred:\n\t* first thing\n\t* second thing\n\n', 'third thing'] }), 'OpenBao refused the sign-in: HTTP 500, first thing; second thing; third thing'],
    [500, '{"errors":[42,"only text"]}', 'OpenBao refused the sign-in: HTTP 500, only text'],
    [503, 'upstream down', 'OpenBao refused the sign-in: HTTP 503'],
    [503, '{"errors":"not a list"}', 'OpenBao refused the sign-in: HTTP 503'],
    [403, JSON.stringify({ errors: ['1 error occurred:\n\t* permission denied\n\n'] }), 'OpenBao refused the sign-in: HTTP 403, permission denied'],
  ];
  for (const [status, body, message] of cases) {
    const server = await fake([{ status, body }]);
    try { await refusal(server.address, message); assert.equal(server.requests.length, 1); }
    finally { await server.close(); }
  }
});

test('a sign-in answer without a token is refused before reads', async () => {
  for (const body of ['{}', '{"auth":null}', '{"auth":{"client_token":""}}', '{"auth":{"client_token":7}}', 'not json']) {
    const server = await fake([{ status: 200, body }]);
    try { await refusal(server.address, "OpenBao's sign-in answer has no token"); assert.equal(server.requests.length, 1); }
    finally { await server.close(); }
  }
});

test('closed ports and invalid ports produce safe unreachable errors', async () => {
  const server = await fake([]); const address = server.address; await server.close();
  await assert.rejects(loadEngineCredentials(config(address)), { name: 'OpenBaoUnreachable', message: `OpenBao is unreachable at ${address}: ECONNREFUSED` });
  await assert.rejects(loadEngineCredentials(config('http://127.0.0.1:1')), { name: 'OpenBaoUnreachable', message: 'OpenBao is unreachable at http://127.0.0.1:1: bad port' });
});

test('timeout covers both response headers and body', async () => {
  for (const mode of ['silent', 'stall'] as const) {
    const server = await fake(mode === 'stall' ? [login] : [], mode);
    try { await assert.rejects(loadEngineCredentials(config(server.address, 300)), {
      name: 'OpenBaoUnreachable', message: `OpenBao did not answer within 300 ms at ${server.address}` }); }
    finally { await server.close(); }
  }
});

test('configuration validates address before reading credentials and removes one newline', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bao-credentials-'));
  const prior = { address: process.env.ENGINE_OPENBAO_ADDR, credentials: process.env.CREDENTIALS_DIRECTORY };
  try {
    process.env.CREDENTIALS_DIRECTORY = dir;
    writeFileSync(path.join(dir, 'engine-role-id'), 'role-1\n');
    writeFileSync(path.join(dir, 'engine-secret-id'), 'secret-1\n');
    for (const [input, address] of [
      ['https://bao.example:8200/some/path', 'https://bao.example:8200'],
      ['HTTP://LOCALHOST:8200', 'http://localhost:8200'],
      ['http://127.0.0.1:8200', 'http://127.0.0.1:8200'],
      ['http://[::1]:8200', 'http://[::1]:8200'],
    ]) { process.env.ENGINE_OPENBAO_ADDR = input; assert.deepEqual(openBaoConfig(), { address, roleId: 'role-1', secretId: 'secret-1' }); }
    for (const input of ['http://10.0.0.5:8200', 'http://127.0.0.2:8200', 'http://bao.example:8200', 'ftp://127.0.0.1:8200', 'not a url']) {
      process.env.ENGINE_OPENBAO_ADDR = input;
      assert.throws(openBaoConfig, { name: 'Error', message: 'ENGINE_OPENBAO_ADDR must be https, or http to a loopback address' });
    }
    delete process.env.ENGINE_OPENBAO_ADDR;
    assert.throws(openBaoConfig, { message: 'ENGINE_OPENBAO_ADDR is not set' });
    process.env.ENGINE_OPENBAO_ADDR = '';
    assert.throws(openBaoConfig, { message: 'ENGINE_OPENBAO_ADDR is not set' });
    process.env.ENGINE_OPENBAO_ADDR = 'https://bao.example';
    unlinkSync(path.join(dir, 'engine-role-id'));
    assert.throws(openBaoConfig, { message: 'engine-role-id credential not found in $CREDENTIALS_DIRECTORY' });
    writeFileSync(path.join(dir, 'engine-role-id'), 'role-1\n');
    writeFileSync(path.join(dir, 'engine-secret-id'), 'secret-1');
    assert.equal(openBaoConfig().secretId, 'secret-1');
    writeFileSync(path.join(dir, 'engine-secret-id'), 'secret-1\n\n');
    assert.equal(openBaoConfig().secretId, 'secret-1\n');
    unlinkSync(path.join(dir, 'engine-secret-id'));
    assert.throws(openBaoConfig, { message: 'engine-secret-id credential not found in $CREDENTIALS_DIRECTORY' });
    writeFileSync(path.join(dir, 'engine-secret-id'), '\n');
    assert.throws(openBaoConfig, { message: 'engine-secret-id credential not found in $CREDENTIALS_DIRECTORY' });
    delete process.env.ENGINE_OPENBAO_ADDR;
    assert.throws(openBaoConfig, { message: 'ENGINE_OPENBAO_ADDR is not set' });
  } finally {
    if (prior.address === undefined) delete process.env.ENGINE_OPENBAO_ADDR; else process.env.ENGINE_OPENBAO_ADDR = prior.address;
    if (prior.credentials === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY = prior.credentials;
    rmSync(dir, { recursive: true, force: true });
  }
});

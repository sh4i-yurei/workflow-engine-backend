import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const IMAGE = 'quay.io/openbao/openbao@sha256:5046911075e137e154ce49ab051502f4ec7cf367d484ae4a4dce665d9b90561f';

export interface Bao {
  address: string;
  role(policies: string[]): Promise<{ roleId: string; secretId: string; accessor: string; name: string }>;
  destroySecretId(name: string, accessor: string): Promise<void>;
  newSecretId(name: string): Promise<{ secretId: string; accessor: string }>;
  setPolicies(name: string, policies: string[]): Promise<void>;
  writeSecrets(databasePassword: string): Promise<void>;
  close(): Promise<void>;
}

function container(args: string[], token: string): string {
  const command = (process.env.ENGINE_TEST_CONTAINER_CMD ?? 'docker').trim().split(/\s+/);
  const result = spawnSync(command[0]!, [...command.slice(1), ...args], { encoding: 'utf8', timeout: 120_000 });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr + result.stdout;
    throw new Error(`${command[0]} ${args[0]} failed: ${detail.replaceAll(token, '[redacted]')}`);
  }
  return result.stdout.trim();
}

export async function startOpenBao(): Promise<Bao> {
  const token = process.env.ENGINE_TEST_OPENBAO_TOKEN ?? randomBytes(16).toString('hex');
  let id: string | undefined;
  let address = process.env.ENGINE_TEST_OPENBAO_ADDR;
  if (!address) {
    id = container(['run', '-d', '--rm', '--label', 'workflow-engine-backend-test', '-p', '127.0.0.1::8200', IMAGE,
      'server', '-dev', `-dev-root-token-id=${token}`, '-dev-listen-address=0.0.0.0:8200'], token);
    const published = container(['port', id, '8200/tcp'], token);
    const match = /:(\d+)$/.exec(published.split('\n')[0]!);
    if (!match) throw new Error(`port ${id} 8200/tcp gave ${published}`);
    address = `http://127.0.0.1:${match[1]}`;
    const deadline = Date.now() + 60_000;
    while (true) {
      try { if ((await fetch(address + '/v1/sys/health')).status === 200) break; } catch { /* Server is starting. */ }
      if (Date.now() >= deadline) throw new Error('OpenBao did not become healthy within 60 seconds');
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  const base = address;
  async function request(method: string, route: string, body?: unknown): Promise<unknown> {
    const response = await fetch(base + route, {
      method, headers: { 'X-Vault-Token': token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${route} answered HTTP ${response.status}`);
    return text ? JSON.parse(text) : {};
  }
  try {
    const response = await fetch(base + '/v1/sys/auth/approle', {
      method: 'POST', headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'approle' }),
    });
    if (response.status !== 204) {
      const body = await response.text();
      if (response.status !== 400 || !body.includes('path is already in use at approle/'))
        throw new Error(`/v1/sys/auth/approle answered HTTP ${response.status}`);
    }
    for (const name of ['engine-runtime', 'engine-github'])
      await request('PUT', `/v1/sys/policies/acl/${name}`, { policy: `path "secret/data/${name}/*" { capabilities = ["read"] }` });
  } catch (error) {
    if (id) container(['rm', '-f', id], token);
    throw error;
  }
  async function setPolicies(name: string, policies: string[]): Promise<void> {
    await request('POST', `/v1/auth/approle/role/${name}`, { token_policies: policies, token_ttl: 300, token_max_ttl: 300 });
  }
  async function newSecretId(name: string): Promise<{ secretId: string; accessor: string }> {
    const result = await request('POST', `/v1/auth/approle/role/${name}/secret-id`) as { data: { secret_id: string; secret_id_accessor: string } };
    return { secretId: result.data.secret_id, accessor: result.data.secret_id_accessor };
  }
  return {
    address: base,
    async role(policies) {
      const name = `engine-test-${randomBytes(6).toString('hex')}`;
      await setPolicies(name, policies);
      const role = await request('GET', `/v1/auth/approle/role/${name}/role-id`) as { data: { role_id: string } };
      const secret = await newSecretId(name);
      return { name, roleId: role.data.role_id, ...secret };
    },
    async destroySecretId(name, accessor) {
      await request('POST', `/v1/auth/approle/role/${name}/secret-id-accessor/destroy`, { secret_id_accessor: accessor });
    },
    newSecretId,
    setPolicies,
    async writeSecrets(databasePassword) {
      await request('POST', '/v1/secret/data/engine-runtime/database-password', { data: { value: databasePassword } });
      await request('POST', '/v1/secret/data/engine-github/token', { data: { value: 'test-github-token' } });
    },
    async close() { if (id) container(['rm', '-f', id], token); },
  };
}

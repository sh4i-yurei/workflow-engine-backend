import { InputError, readCredential } from '../db/connection.ts';

export class OpenBaoRefusal extends Error { override name = 'OpenBaoRefusal'; }
export class OpenBaoUnreachable extends Error { override name = 'OpenBaoUnreachable'; }

export interface OpenBaoConfig { address: string; roleId: string; secretId: string; timeoutMs?: number }
export interface EngineCredentials { databasePassword: string; githubToken: string }

export function openBaoConfig(): OpenBaoConfig {
  const value = process.env.ENGINE_OPENBAO_ADDR;
  if (!value) throw new InputError('ENGINE_OPENBAO_ADDR is not set');
  let url: URL;
  try { url = new URL(value); }
  catch { throw new InputError('ENGINE_OPENBAO_ADDR must be https, or http to a loopback address'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
    throw new InputError('ENGINE_OPENBAO_ADDR must be https, or http to a loopback address');
  const roleId = readCredential('engine-role-id');
  const secretId = readCredential('engine-secret-id');
  return { address: url.origin, roleId, secretId };
}

function parseBody(body: string): Record<string, unknown> {
  try { return JSON.parse(body) as Record<string, unknown>; }
  catch { return {}; }
}

function errors(body: Record<string, unknown>): string {
  if (!Array.isArray(body.errors)) return '';
  return body.errors.filter((item): item is string => typeof item === 'string')
    .flatMap(item => item.split('\n'))
    .map(line => line.trim())
    .filter(line => line !== '' && !line.endsWith('occurred:'))
    .map(line => line.startsWith('* ') ? line.slice(2) : line)
    .join('; ');
}

export async function loadEngineCredentials(config: OpenBaoConfig): Promise<EngineCredentials> {
  const ms = config.timeoutMs ?? 10000;
  async function request(route: string, init: RequestInit): Promise<{ response: Response; body: Record<string, unknown> }> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(config.address + route, { ...init, signal: AbortSignal.timeout(ms) });
      text = await response.text();
    } catch (error) {
      if ((error as Error).name === 'TimeoutError')
        throw new OpenBaoUnreachable(`OpenBao did not answer within ${ms} ms at ${config.address}`);
      const cause = (error as { cause: { code?: string; message: string } }).cause;
      throw new OpenBaoUnreachable(`OpenBao is unreachable at ${config.address}: ${cause.code ?? cause.message}`);
    }
    return { response, body: parseBody(text) };
  }
  const signed = await request('/v1/auth/approle/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role_id: config.roleId, secret_id: config.secretId }),
  });
  if (!signed.response.ok) {
    const detail = errors(signed.body);
    throw new OpenBaoRefusal(`OpenBao refused the sign-in: HTTP ${signed.response.status}${detail ? `, ${detail}` : ''}`);
  }
  const auth = signed.body.auth as Record<string, unknown> | null | undefined;
  const token = typeof auth?.client_token === 'string' ? auth.client_token : '';
  if (!token)
    throw new OpenBaoRefusal("OpenBao's sign-in answer has no token");
  async function read(path: string): Promise<string> {
    const answer = await request(`/v1/secret/data/${path}`, { method: 'GET', headers: { 'X-Vault-Token': token } });
    if (!answer.response.ok) {
      const detail = errors(answer.body);
      throw new OpenBaoRefusal(`OpenBao refused the read of ${path}: HTTP ${answer.response.status}${detail ? `, ${detail}` : ''}`);
    }
    const data = answer.body.data as { data?: { value?: unknown } | null } | null | undefined;
    const value = data?.data?.value;
    if (typeof value !== 'string' || !value) throw new OpenBaoRefusal(`OpenBao returned no value at ${path}`);
    return value;
  }
  const databasePassword = await read('engine-runtime/database-password');
  const githubToken = await read('engine-github/token');
  return { databasePassword, githubToken };
}

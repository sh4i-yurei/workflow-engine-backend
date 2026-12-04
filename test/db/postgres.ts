import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';

const IMAGE = 'docker.io/pgvector/pgvector@sha256:4bdc16048580b56345bca441bffe8d9b45dd2f5d76963808c853df1661df6e00';
const ROLES = ['engine_migrate', 'engine_runtime', 'engine_inbox', 'engine_backup'] as const;
type Role = typeof ROLES[number];

export interface Database {
  name: string;
  port: string;
  credentialsDir: string;
  url(role: Role): string;
  superuser(): pg.Client;
  client(role: Role): pg.Client;
  cliEnv(): NodeJS.ProcessEnv;
  password(role: Role): string;
}

export interface Server {
  database(): Promise<Database>;
  close(): Promise<void>;
}

function container(args: string[]): string {
  const command = (process.env.ENGINE_TEST_CONTAINER_CMD ?? 'docker').trim().split(/\s+/);
  const result = spawnSync(command[0]!, [...command.slice(1), ...args], { encoding: 'utf8', timeout: 120_000 });
  if (result.error || result.status !== 0) {
    const passwordArg = args.find(arg => arg.startsWith('POSTGRES_PASSWORD='));
    const detail = result.error?.message ?? result.stderr + result.stdout;
    throw new Error(`${command[0]} ${args[0]} failed: ${passwordArg ? detail.replaceAll(passwordArg.slice('POSTGRES_PASSWORD='.length), '[redacted]') : detail}`);
  }
  return result.stdout.trim();
}

export async function startPostgres(): Promise<Server> {
  if (process.env.ENGINE_TEST_DATABASE_URL) {
    const source = new URL(process.env.ENGINE_TEST_DATABASE_URL);
    const host = source.hostname;
    const port = source.port || '5432';
    const user = decodeURIComponent(source.username);
    const superPassword = decodeURIComponent(source.password);
    const passwords = Object.fromEntries(ROLES.map(role => [
      role,
      createHmac('sha256', superPassword).update(role).digest('hex').slice(0, 48)
        + (role === 'engine_migrate' ? ' /@%:?#' : ''),
    ])) as Record<Role, string>;
    const superuser = (name = 'postgres') => new pg.Client({ host, port: Number(port), database: name, user, password: superPassword });
    const admin = superuser();
    await admin.connect();
    try {
      await admin.query('SELECT pg_advisory_lock(49385519)');
      try {
        for (const role of ROLES) {
          const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
          if (exists.rowCount === 0) await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[role]}'`);
        }
      } finally { await admin.query('SELECT pg_advisory_unlock(49385519)'); }
    } finally { await admin.end(); }
    const dirs: string[] = [];
    const names: string[] = [];
    return {
      async database(): Promise<Database> {
        const name = `engine_${process.pid}_${randomBytes(4).toString('hex')}`;
        const admin = superuser();
        await admin.connect();
        try {
          await admin.query(`CREATE DATABASE ${name} OWNER engine_migrate`);
          names.push(name);
          await admin.query(`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC`);
          await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${ROLES.join(', ')}`);
        } finally { await admin.end(); }
        const databaseAdmin = superuser(name);
        await databaseAdmin.connect();
        try { await databaseAdmin.query('CREATE EXTENSION vector'); }
        finally { await databaseAdmin.end(); }
        const credentialsDir = mkdtempSync(path.join(os.tmpdir(), 'engine-credentials-'));
        dirs.push(credentialsDir);
        writeFileSync(path.join(credentialsDir, 'engine-migrate-password'), passwords.engine_migrate + '\n');
        const url = (role: Role) => `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(passwords[role])}@${host}:${port}/${name}`;
        return {
          name, port, credentialsDir,
          password(role) { return passwords[role]; },
          url,
          superuser() { return superuser(name); },
          client(role) { return new pg.Client({ connectionString: url(role) }); },
          cliEnv() { return { ...process.env, ENGINE_DATABASE_HOST: host, ENGINE_DATABASE_PORT: port, ENGINE_DATABASE_NAME: name, CREDENTIALS_DIRECTORY: credentialsDir }; },
        };
      },
      async close() {
        try {
          for (const name of names) {
            const admin = superuser();
            await admin.connect();
            try { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); }
            finally { await admin.end(); }
          }
        } finally { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); }
      },
    };
  }
  const superPassword = randomBytes(24).toString('hex');
  const passwords: Record<Role, string> = {
    engine_migrate: randomBytes(24).toString('hex') + ' /@%:?#',
    engine_runtime: randomBytes(24).toString('hex'),
    engine_inbox: randomBytes(24).toString('hex'),
    engine_backup: randomBytes(24).toString('hex'),
  };
  const id = container(['run', '-d', '--rm', '--label', 'workflow-engine-backend-test', '-e', `POSTGRES_PASSWORD=${superPassword}`, '-p', '127.0.0.1::5432', IMAGE]);
  const dirs: string[] = [];
  try {
    const published = container(['port', id, '5432/tcp']);
    const match = /:(\d+)$/.exec(published);
    if (!match) throw new Error(`port ${id} 5432/tcp gave ${published}`);
    const port = match[1]!;
    const superuser = (name = 'postgres') => new pg.Client({ host: '127.0.0.1', port: Number(port), database: name, user: 'postgres', password: superPassword });
    const deadline = Date.now() + 60_000;
    while (true) {
      const client = superuser();
      try {
        await client.connect();
        for (const role of ROLES) await client.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[role]}'`);
        await client.end();
        break;
      } catch (error) {
        await client.end().catch(() => {});
        if (Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    let serial = 0;
    return {
      async database(): Promise<Database> {
        const name = `engine_${++serial}_${randomBytes(4).toString('hex')}`;
        const admin = superuser();
        await admin.connect();
        try {
          await admin.query(`CREATE DATABASE ${name} OWNER engine_migrate`);
          await admin.query(`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC`);
          await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${ROLES.join(', ')}`);
        } finally { await admin.end(); }
        const databaseAdmin = superuser(name);
        await databaseAdmin.connect();
        try { await databaseAdmin.query('CREATE EXTENSION vector'); }
        finally { await databaseAdmin.end(); }
        const credentialsDir = mkdtempSync(path.join(os.tmpdir(), 'engine-credentials-'));
        dirs.push(credentialsDir);
        writeFileSync(path.join(credentialsDir, 'engine-migrate-password'), passwords.engine_migrate + '\n');
        const url = (role: Role) => `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(passwords[role])}@127.0.0.1:${port}/${name}`;
        return {
          name, port, credentialsDir,
          password(role) { return passwords[role]; },
          url,
          superuser() { return superuser(name); },
          client(role) { return new pg.Client({ connectionString: url(role) }); },
          cliEnv() { return { ...process.env, ENGINE_DATABASE_HOST: '127.0.0.1', ENGINE_DATABASE_PORT: port, ENGINE_DATABASE_NAME: name, CREDENTIALS_DIRECTORY: credentialsDir }; },
        };
      },
      async close() {
        container(['rm', '-f', id]);
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    container(['rm', '-f', id]);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

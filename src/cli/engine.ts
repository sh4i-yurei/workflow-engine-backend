import { DBOS } from '@dbos-inc/dbos-sdk';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { databaseTarget, databaseUrl, InputError } from '../db/connection.ts';
import { migrationDirectory, readSchemaVersion } from '../db/schema-version.ts';
import { checkDesignFile } from '../design/file.ts';
import { loadDesign } from '../design/load.ts';
import { startEngine } from '../engine/start.ts';
import { withTransaction } from '../record/transaction.ts';
import { openBaoConfig, loadEngineCredentials } from '../secrets/openbao.ts';

async function start(): Promise<void> {
  try {
    const target = databaseTarget();
    const config = openBaoConfig();
    const credentials = await loadEngineCredentials(config);
    await startEngine({ databaseUrl: databaseUrl('engine_runtime', credentials.databasePassword, target) });
    process.once('SIGTERM', async () => {
      await DBOS.shutdown();
      console.log('engine stopped');
    });
    console.log('engine started');
  } catch (error) {
    if (error instanceof InputError) {
      console.error(error.message);
      process.exitCode = 2;
    } else {
      console.error(`engine failed to start: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}

async function load(file: string): Promise<void> {
  try {
    let source: string;
    try { source = readFileSync(file).toString(); }
    catch (error) { throw new InputError(`cannot read ${file}: ${(error as NodeJS.ErrnoException).code}`); }
    let parsed: unknown;
    try { parsed = JSON.parse(source); }
    catch { throw new InputError(`${file} is not JSON`); }
    const checked = checkDesignFile(parsed);
    if (!checked.ok) throw new InputError(checked.reasons.join('\n'));
    const target = databaseTarget();
    const config = openBaoConfig();
    const credentials = await loadEngineCredentials(config);
    const client = new pg.Client({ connectionString: databaseUrl('engine_runtime', credentials.databasePassword, target) });
    await client.connect();
    let report;
    try {
      const version = await readSchemaVersion(client);
      const expected = migrationDirectory(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations')).expected;
      if (version !== expected) throw new Error(`schema version ${version ?? 'none'} does not match the version this build expects, ${expected}; run the migration command first`);
      report = await withTransaction(client, tx => loadDesign(tx, checked.value));
    } finally { await client.end(); }
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.settled ? 0 : 3;
  } catch (error) {
    if (error instanceof InputError) {
      console.error(error.message);
      process.exitCode = 2;
    } else {
      console.error(`load-design failed: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0) return start();
  if (args.length === 2 && args[0] === 'load-design') return load(args[1]!);
  console.error('usage: engine [load-design <file>]');
  process.exitCode = 2;
}

await main();

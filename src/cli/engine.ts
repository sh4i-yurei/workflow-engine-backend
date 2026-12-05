import { DBOS } from '@dbos-inc/dbos-sdk';
import { databaseTarget, databaseUrl, InputError } from '../db/connection.ts';
import { startEngine } from '../engine/start.ts';
import { openBaoConfig, loadEngineCredentials } from '../secrets/openbao.ts';

async function main(): Promise<void> {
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

await main();

import pg from 'pg';

class TransactionValue {
  #client: pg.ClientBase;
  #active = true;

  constructor(client: pg.ClientBase) { this.#client = client; }

  query<R extends pg.QueryResultRow>(sql: string, values: unknown[]): Promise<pg.QueryResult<R>> {
    if (!this.#active) throw new Error('the transaction has ended');
    return this.#client.query<R>(sql, values);
  }

  end(): void { this.#active = false; }
}

export type Transaction = TransactionValue;

export async function withTransaction<T>(client: pg.ClientBase, work: (tx: Transaction) => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  const tx = new TransactionValue(client);
  let result: T;
  try {
    result = await work(tx);
  } catch (error) {
    tx.end();
    try { await client.query('ROLLBACK'); } catch { /* Preserve the work error. */ }
    throw error;
  }
  tx.end();
  await client.query('COMMIT');
  return result;
}

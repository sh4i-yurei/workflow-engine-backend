import { type Transaction } from './transaction.ts';

export type LinkKind = 'blocks' | 'part of' | 'note only';

export class LinkRefusal extends Error {
  override name = 'LinkRefusal';
}

export async function addLink(tx: Transaction, link: { from: string; to: string; kind: LinkKind }): Promise<string> {
  if (link.from === link.to) throw new LinkRefusal('a job cannot link to itself');
  await tx.query("SELECT pg_advisory_xact_lock('engine.links'::regclass::oid::bigint)", []);
  if (link.kind !== 'note only') {
    const result = await tx.query<{ looped: boolean }>("WITH RECURSIVE edges(f, t) AS (SELECT from_job, to_job FROM engine.links WHERE kind IN ('blocks', 'part of') UNION ALL SELECT $1::uuid, $2::uuid), walk(job) AS (SELECT $1::uuid UNION ALL SELECT e.t FROM edges e JOIN walk w ON e.f = w.job) CYCLE job SET looped USING path SELECT bool_or(looped) AS looped FROM walk", [link.from, link.to]);
    if (result.rows[0]!.looped) throw new LinkRefusal(`link from ${link.from} to ${link.to} would close a loop`);
  }
  const result = await tx.query<{ id: string }>('INSERT INTO engine.links (from_job, to_job, kind) VALUES ($1, $2, $3) RETURNING id', [link.from, link.to, link.kind]);
  return result.rows[0]!.id;
}

export async function jobLinks(tx: Transaction, jobId: string): Promise<Array<{ id: string; from: string; to: string; kind: LinkKind }>> {
  const result = await tx.query<{ id: string; from_job: string; to_job: string; kind: LinkKind }>('SELECT id, from_job, to_job, kind FROM engine.links WHERE from_job = $1 OR to_job = $1', [jobId]);
  return result.rows.map(row => ({ id: row.id, from: row.from_job, to: row.to_job, kind: row.kind }));
}

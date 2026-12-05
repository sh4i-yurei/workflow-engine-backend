import { type Transaction } from '../record/transaction.ts';
import { createJob, moveJob } from '../record/record.ts';
import { addLink } from '../record/links.ts';
import { addFact, recordRun, type FactInput } from '../record/facts.ts';
import { recordSpec, recordRunsOn, citeFacts, recordSkip, type Rule } from '../record/design.ts';
import { settled, type Refusal } from '../gate/settled.ts';
import { type DesignFileType } from './file.ts';

export type NamedRefusal = Refusal & { jobKey: string; subjectKey: string };
export type Report = { design: string; ids: Record<string, string>; settled: boolean; refusals: NamedRefusal[]; skipped: Array<NamedRefusal & { reason: string; approver: string }> };

export async function loadDesign(tx: Transaction, file: DesignFileType): Promise<Report> {
  const ids: Record<string, string> = {};
  const runToFact = new Map<string, string>();
  const lastRuns = new Map<string, string>();
  for (const job of file.jobs) ids[job.key] = await createJob(tx, { kind: job.kind });
  for (const fact of file.facts) {
    const input: FactInput = fact.kind === 'acceptance test'
      ? { claim: fact.claim, type: fact.type, evidence: fact.evidence, kind: fact.kind, project: fact.project, target: fact.target, falseIf: fact.falseIf, standIn: ids[fact.standIn!]!, buildItem: fact.buildItem! }
      : { claim: fact.claim, type: fact.type, evidence: fact.evidence, kind: fact.kind, project: fact.project, target: fact.target, falseIf: fact.falseIf };
    ids[fact.key] = await addFact(tx, input);
    for (const run of fact.runs) {
      const saved = await recordRun(tx, ids[fact.key]!, run);
      runToFact.set(saved.id, fact.key);
      lastRuns.set(fact.key, saved.id);
    }
  }
  for (const job of file.jobs) {
    const id = ids[job.key]!;
    if (job.spec) await recordSpec(tx, id, job.spec);
    if (job.runsOn) await recordRunsOn(tx, id, job.runsOn);
    if (job.facts) await citeFacts(tx, id, job.facts.map(key => ids[key]!));
  }
  for (const link of file.links) await addLink(tx, { from: ids[link.from]!, to: ids[link.to]!, kind: link.kind });
  for (const job of file.jobs) {
    const id = ids[job.key]!;
    if (job.state === 'running' || job.state === 'checking' || (job.state === 'done' && job.kind !== 'gate')) await moveJob(tx, id, 'running');
    if (job.state === 'checking' || (job.state === 'done' && job.kind !== 'gate')) await moveJob(tx, id, 'checking');
    if (job.state === 'done') await moveJob(tx, id, 'done');
    if (job.state === 'dropped') await moveJob(tx, id, 'dropped', job.reason);
  }
  for (const skip of file.skips) {
    const subject = skip.rule === 2 ? skip.subject
      : skip.rule === 1 || skip.rule === 3 || skip.rule === 4 ? ids[skip.subject]!
      : skip.rule === 8 ? ids[skip.subject]!
      : lastRuns.get(skip.subject) ?? ids[skip.subject]!;
    await recordSkip(tx, { designJob: ids[file.design]!, rule: skip.rule as Rule, job: ids[skip.job]!, subject, reason: skip.reason, approver: skip.approver });
  }
  const verdict = await settled(tx, ids[file.design]!);
  const keyById = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
  const name = <T extends Refusal>(refusal: T): T & { jobKey: string; subjectKey: string } => ({
    ...refusal,
    jobKey: keyById.get(refusal.job)!,
    subjectKey: refusal.rule === 2 ? refusal.subject : keyById.get(refusal.subject) ?? runToFact.get(refusal.subject)!,
  });
  return { design: ids[file.design]!, ids, settled: verdict.settled, refusals: verdict.refusals.map(name), skipped: verdict.skipped.map(name) };
}

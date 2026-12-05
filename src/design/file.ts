import Type, { type Static } from 'typebox';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { JobKind } from '../packets/vocabulary.ts';

const Key = Type.String({ pattern: '^[a-z][a-z0-9-]*$' });
const Machine = Type.String({ pattern: '^[a-z0-9][a-z0-9-]*$' });
const Nonempty = Type.String({ minLength: 1 });
const Spec = Type.Object({ path: Nonempty, commit: Type.String({ pattern: '^[0-9a-f]{7,40}$' }) }, { additionalProperties: false });
const Job = Type.Object({
  key: Key, kind: JobKind, state: Type.Enum(['open', 'running', 'checking', 'done', 'dropped']),
  reason: Type.Optional(Nonempty), spec: Type.Optional(Spec),
  runsOn: Type.Optional(Type.Array(Machine, { minItems: 1, uniqueItems: true })),
  facts: Type.Optional(Type.Array(Key, { minItems: 1, uniqueItems: true })),
}, { additionalProperties: false });
const Link = Type.Object({ from: Key, to: Key, kind: Type.Enum(['blocks', 'part of', 'note only']) }, { additionalProperties: false });
const Run = Type.Object({
  machine: Nonempty, command: Nonempty, commit: Type.Optional(Nonempty), output: Type.String(),
  exitCode: Type.Integer(), result: Type.Enum(['passed', 'failed']),
}, { additionalProperties: false });
const Fact = Type.Object({
  key: Key, claim: Nonempty, type: Type.Enum(['behaviour', 'other']),
  evidence: Type.Enum(['run', 'source read', 'documentation lookup', 'machine check']),
  kind: Type.Enum(['design fact', 'acceptance test']), project: Nonempty,
  target: Nonempty, falseIf: Nonempty, standIn: Type.Optional(Key),
  buildItem: Type.Optional(Nonempty), runs: Type.Array(Run),
}, { additionalProperties: false });
const Skip = Type.Object({
  rule: Type.Integer({ minimum: 1, maximum: 8 }), job: Key, subject: Nonempty,
  reason: Nonempty, approver: Nonempty,
}, { additionalProperties: false });
export const DesignFile = Type.Object({
  design: Key, jobs: Type.Array(Job, { minItems: 1 }), links: Type.Array(Link),
  facts: Type.Array(Fact), skips: Type.Array(Skip),
}, { additionalProperties: false });
export type DesignFileType = Static<typeof DesignFile>;

const validate = new Ajv2020({ allErrors: true }).compile<DesignFileType>(DesignFile);

export function checkDesignFile(value: unknown): { ok: true; value: DesignFileType } | { ok: false; reasons: string[] } {
  if (!validate(value)) return { ok: false, reasons: validate.errors!.map(error => `${error.instancePath} ${error.message}`) };
  const reasons: string[] = [];
  const jobKeys = new Set(value.jobs.map(job => job.key));
  const factKeys = new Set(value.facts.map(fact => fact.key));
  const design = value.jobs.find(job => job.key === value.design);
  if (!design) reasons.push(`/design ${value.design} is not a job in the file`);
  else if (design.kind !== 'design') reasons.push(`/design ${value.design} is a ${design.kind} job, not a design job`);
  const seenJobs = new Set<string>();
  for (const [i, job] of value.jobs.entries()) {
    if (seenJobs.has(job.key)) reasons.push(`/jobs/${i}/key ${job.key} is used twice`);
    seenJobs.add(job.key);
    if (job.state === 'dropped' && !job.reason) reasons.push(`/jobs/${i}/reason is required when the state is dropped`);
    if (job.state !== 'dropped' && job.reason) reasons.push(`/jobs/${i}/reason must be absent unless the state is dropped`);
    for (const [j, key] of (job.facts ?? []).entries()) if (!factKeys.has(key)) reasons.push(`/jobs/${i}/facts/${j} ${key} is not a fact in the file`);
  }
  for (const [i, link] of value.links.entries()) {
    const fromExists = jobKeys.has(link.from), toExists = jobKeys.has(link.to);
    if (!fromExists) reasons.push(`/links/${i}/from ${link.from} is not a job in the file`);
    if (!toExists) reasons.push(`/links/${i}/to ${link.to} is not a job in the file`);
    if (fromExists && toExists && link.from === link.to) reasons.push(`/links/${i} links job ${link.from} to itself`);
  }
  const seenFacts = new Set<string>();
  for (const [i, fact] of value.facts.entries()) {
    if (jobKeys.has(fact.key) || seenFacts.has(fact.key)) reasons.push(`/facts/${i}/key ${fact.key} is used twice`);
    if (fact.kind === 'acceptance test' && (!fact.standIn || !fact.buildItem)) reasons.push(`/facts/${i} an acceptance test needs standIn and buildItem`);
    if (fact.kind === 'design fact' && (fact.standIn || fact.buildItem)) reasons.push(`/facts/${i} a design fact takes no standIn or buildItem`);
    if (fact.standIn && !seenFacts.has(fact.standIn)) reasons.push(`/facts/${i}/standIn ${fact.standIn} is not a fact listed before this one`);
    if (fact.type === 'behaviour' && fact.evidence !== 'run') reasons.push(`/facts/${i}/evidence must be run for a behaviour fact`);
    seenFacts.add(fact.key);
  }
  for (const [i, skip] of value.skips.entries()) {
    if (!jobKeys.has(skip.job)) reasons.push(`/skips/${i}/job ${skip.job} is not a job in the file`);
    if ([1, 3, 4].includes(skip.rule) && !jobKeys.has(skip.subject)) reasons.push(`/skips/${i}/subject ${skip.subject} is not a job in the file`);
    if ([5, 6, 7, 8].includes(skip.rule) && !factKeys.has(skip.subject)) reasons.push(`/skips/${i}/subject ${skip.subject} is not a fact in the file`);
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, value };
}

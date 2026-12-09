import { readFileSync } from 'node:fs';
import type { Transaction } from '../record/transaction.ts';
import { claimJob, DispatchRefusal } from './ready.ts';
import type { Owner } from '../owners/domains.ts';

const SLOT_KINDS = ['build', 'edit', 'review', 'check', 'answer', 'decision', 'incident', 'change', 'draft', 'recovery', 'research', 'design'] as const;
type SlotKind = (typeof SLOT_KINDS)[number];

export type KindSetting = { role: string; worker: string; laptopMutation: boolean; needsMe: boolean };
export type Limit = { perOwner?: number; total?: number };
export type Slots = { kinds: Record<SlotKind, KindSetting>; roles: Record<string, Limit>; workers: Record<string, Limit>; laptopMutationRuns: number; preferOthersAt: number };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveWhole(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) > 0;
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function isValidLimit(value: unknown): boolean {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(key => (key === 'perOwner' || key === 'total') && isPositiveWhole(value[key]));
}

export function loadSlots(path: string): Slots {
  const parsed: unknown = JSON.parse(readFileSync(path).toString());
  if (!isObject(parsed) || !isObject(parsed.kinds) || !isObject(parsed.roles) || !isObject(parsed.workers)) {
    throw new DispatchRefusal(`${path} must hold objects of kinds, roles and workers`);
  }
  const { kinds, roles, workers } = parsed as { kinds: Record<string, unknown>; roles: Record<string, unknown>; workers: Record<string, unknown> };
  for (const key of Object.keys(kinds)) {
    if (!SLOT_KINDS.some(kind => kind === key)) throw new DispatchRefusal(`${path} names an unknown kind: ${key}`);
  }
  for (const kind of SLOT_KINDS) {
    if (!Object.hasOwn(kinds, kind)) throw new DispatchRefusal(`${path} leaves out the kind ${kind}`);
  }
  for (const kind of SLOT_KINDS) {
    const setting = kinds[kind];
    if (!isObject(setting) || !isNonEmptyString(setting.role) || !isNonEmptyString(setting.worker) || typeof setting.laptopMutation !== 'boolean' || typeof setting.needsMe !== 'boolean') {
      throw new DispatchRefusal(`${path}: ${kind} must give a role, a worker, laptopMutation and needsMe`);
    }
  }
  for (const [group, limits] of [['roles', roles], ['workers', workers]] as const) {
    for (const [name, limit] of Object.entries(limits)) {
      if (!isValidLimit(limit)) throw new DispatchRefusal(`${path}: ${group} ${name} must set perOwner, total or both, each a positive whole number`);
    }
  }
  if (!isPositiveWhole(parsed.laptopMutationRuns)) throw new DispatchRefusal(`${path}: laptopMutationRuns must be a positive whole number`);
  if (!isPositiveWhole(parsed.preferOthersAt)) throw new DispatchRefusal(`${path}: preferOthersAt must be a positive whole number`);
  return { kinds, roles, workers, laptopMutationRuns: parsed.laptopMutationRuns, preferOthersAt: parsed.preferOthersAt } as Slots;
}

function add(counts: Map<string, number>, name: string, n: number): void {
  counts.set(name, (counts.get(name) ?? 0) + n);
}

function room(limits: Record<string, Limit>, name: string, all: Map<string, number>, mine: Map<string, number>): boolean {
  if (!Object.hasOwn(limits, name)) return true;
  const limit = limits[name]!;
  return (limit.total === undefined || (all.get(name) ?? 0) < limit.total)
    && (limit.perOwner === undefined || (mine.get(name) ?? 0) < limit.perOwner);
}

export async function admitJob(tx: Transaction, owner: Owner, slots: Slots, waitingOnMe: number): Promise<{ jobId: string; attemptId: string } | null> {
  await tx.query("SELECT pg_advisory_xact_lock('engine.job_touches'::regclass::oid::bigint)", []);
  const { owner: who, of } = owner as { owner: string; of?: string };
  const rows = await tx.query<{ kind: string; mine: boolean; n: number }>("SELECT j.kind, coalesce(o.owner = $1 AND o.owner_of IS NOT DISTINCT FROM $2, false) AS mine, count(*)::int AS n FROM engine.jobs j LEFT JOIN engine.job_owners o ON o.job_id = j.id JOIN (SELECT DISTINCT ON (job_id) job_id, state FROM engine.job_history ORDER BY job_id, seq DESC) s ON s.job_id = j.id WHERE s.state IN ('running', 'checking') GROUP BY 1, 2 ORDER BY 1, 2", [who, of]);
  const settings = slots.kinds as Record<string, KindSetting | undefined>;
  const roleAll = new Map<string, number>(), roleMine = new Map<string, number>();
  const workerAll = new Map<string, number>(), workerMine = new Map<string, number>();
  let laptop = 0;
  for (const row of rows.rows) {
    const setting = settings[row.kind];
    if (setting === undefined) continue;
    add(roleAll, setting.role, row.n);
    add(workerAll, setting.worker, row.n);
    if (setting.laptopMutation) laptop += row.n;
    if (row.mine) {
      add(roleMine, setting.role, row.n);
      add(workerMine, setting.worker, row.n);
    }
  }
  const fitting = SLOT_KINDS.filter(kind => {
    const setting = slots.kinds[kind];
    return room(slots.roles, setting.role, roleAll, roleMine)
      && room(slots.workers, setting.worker, workerAll, workerMine)
      && (!setting.laptopMutation || laptop < slots.laptopMutationRuns);
  });
  if (waitingOnMe >= slots.preferOthersAt) {
    const others = await claimJob(tx, owner, new Set(fitting.filter(kind => !slots.kinds[kind].needsMe)));
    if (others !== null) return others;
  }
  return claimJob(tx, owner, new Set(fitting));
}

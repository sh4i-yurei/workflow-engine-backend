import { readFileSync } from 'node:fs';

export const DOMAINS = ['Infrastructure', 'Agent platform', 'AI and data', 'Security', 'Websites'] as const;
export type Domain = (typeof DOMAINS)[number];
export type Domains = ReadonlyMap<string, Domain>;
export class OwnerRefusal extends Error {
  override name = 'OwnerRefusal';
}
export type Owner = { owner: 'operator' } | { owner: 'service owner'; of: Domain } | { owner: 'project manager'; of: string };
export type Source = { kind: 'system'; system: string } | { kind: 'project'; project: string } | { kind: 'alert' } | { kind: 'choice' } | { kind: 'draft' } | { kind: 'recovery' } | { kind: 'asked'; askedBy: Owner } | { kind: 'gate' };

export function loadDomains(path: string): Domains {
  const parsed: unknown = JSON.parse(readFileSync(path).toString());
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OwnerRefusal(`${path} must hold an object of domains`);
  }
  const domains = new Map<string, Domain>();
  for (const [key, systems] of Object.entries(parsed)) {
    if (!DOMAINS.some(domain => domain === key)) throw new OwnerRefusal(`${path} names an unknown domain: ${key}`);
    if (!Array.isArray(systems) || !systems.every(system => typeof system === 'string' && system.length > 0)) {
      throw new OwnerRefusal(`${path}: ${key} must list its systems as non-empty strings`);
    }
    for (const system of systems as string[]) {
      if (domains.has(system)) throw new OwnerRefusal(`${path} lists ${system} twice`);
      domains.set(system, key as Domain);
    }
  }
  return domains;
}

export function ownerFor(domains: Domains, source: Source): Owner | null {
  switch (source.kind) {
    case 'system': {
      const domain = domains.get(source.system);
      if (domain === undefined) throw new OwnerRefusal(`system ${source.system} is in no domain`);
      return { owner: 'service owner', of: domain };
    }
    case 'project': return { owner: 'project manager', of: source.project };
    case 'alert': return { owner: 'service owner', of: 'Infrastructure' };
    case 'choice':
    case 'draft':
    case 'recovery': return { owner: 'operator' };
    case 'asked': return source.askedBy;
    case 'gate': return null;
  }
}

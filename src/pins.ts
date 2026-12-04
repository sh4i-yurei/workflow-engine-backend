export interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

export function isExactVersion(spec: string): boolean {
  return EXACT_VERSION.test(spec);
}

export function unpinned(manifest: Manifest): string[] {
  const result: string[] = [];
  for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
    if (!isExactVersion(spec)) result.push(`${name}@${spec}`);
  }
  for (const [name, spec] of Object.entries(manifest.devDependencies ?? {})) {
    if (!isExactVersion(spec)) result.push(`${name}@${spec}`);
  }
  return result;
}

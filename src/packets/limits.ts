export function checkStructuredOutputLimits(schema: unknown): string[] {
  const reasons: string[] = [];
  let deepest = 0;
  let properties = 0;

  function walk(value: unknown, path: string, objectLevels: number): void {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
    const node = value as Record<string, unknown>;
    if (Object.hasOwn(node, 'allOf')) reasons.push(`uses allOf at ${path}/allOf`);
    const conditional = ['if', 'then', 'else'].find(key => Object.hasOwn(node, key));
    if (conditional !== undefined) reasons.push(`uses if/then/else at ${path}/${conditional}`);
    const level = objectLevels + (node.type === 'object' ? 1 : 0);
    deepest = Math.max(deepest, level);

    const props = node.properties;
    if (props !== null && typeof props === 'object' && !Array.isArray(props)) {
      const entries = Object.entries(props);
      if (node.type === 'object') properties += entries.length;
      for (const [key, child] of entries) walk(child, `${path}/properties/${key}`, level);
    }
    for (const keyword of ['items', 'prefixItems', 'anyOf', 'allOf']) {
      const children = node[keyword];
      if (Array.isArray(children)) children.forEach((child, index) => walk(child, `${path}/${keyword}/${index}`, level));
      else walk(children, `${path}/${keyword}`, level);
    }
    const defs = node.$defs;
    if (defs !== null && typeof defs === 'object' && !Array.isArray(defs)) for (const [key, child] of Object.entries(defs)) walk(child, `${path}/$defs/${key}`, level);
  }

  walk(schema, '', 0);
  if (deepest > 10) reasons.push(`nests ${deepest} levels, more than 10`);
  if (properties > 5000) reasons.push(`has ${properties} properties, more than 5,000`);
  return reasons;
}

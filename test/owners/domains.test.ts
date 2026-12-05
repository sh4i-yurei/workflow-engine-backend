import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadDomains, ownerFor, OwnerRefusal } from '../../src/owners/domains.ts';

const realPath = fileURLToPath(new URL('../../config/domains.json', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'domains-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let next = 0;
function file(content: string): string {
  const path = join(dir, `${next++}.json`);
  writeFileSync(path, content);
  return path;
}
function refused(content: string, message: (path: string) => string): void {
  const path = file(content);
  assert.throws(() => loadDomains(path), error => {
    assert.ok(error instanceof OwnerRefusal);
    assert.equal(error.name, 'OwnerRefusal');
    assert.equal(error.message, message(path));
    return true;
  });
}

test('real domains preserve all systems and their file order', () => {
  const domains = loadDomains(realPath);
  assert.equal(domains.size, 63);
  for (const [system, domain] of Object.entries({
    engineserv: 'Infrastructure', 'tailnet policy': 'Infrastructure',
    'workflow engine': 'Agent platform', skills: 'Agent platform',
    jev: 'AI and data', 'openbao contents': 'Security',
    'openbao service': 'Infrastructure', 'contact address': 'Websites',
  })) assert.equal(domains.get(system), domain);
  const expected = JSON.parse(readFileSync(realPath, 'utf8')) as Record<string, string[]>;
  for (const [domain, systems] of Object.entries(expected)) {
    assert.deepEqual([...domains].filter(([, owner]) => owner === domain).map(([system]) => system), systems);
  }
});

test('each source maps to its owner', () => {
  const domains = loadDomains(realPath);
  assert.deepEqual(ownerFor(domains, { kind: 'system', system: 'vaultwarden' }), { owner: 'service owner', of: 'Security' });
  assert.deepEqual(ownerFor(domains, { kind: 'system', system: 'nginx on web' }), { owner: 'service owner', of: 'Websites' });
  assert.deepEqual(ownerFor(domains, { kind: 'project', project: 'Workflow engine backend' }), { owner: 'project manager', of: 'Workflow engine backend' });
  assert.deepEqual(ownerFor(domains, { kind: 'alert' }), { owner: 'service owner', of: 'Infrastructure' });
  for (const kind of ['choice', 'draft', 'recovery'] as const) assert.deepEqual(ownerFor(domains, { kind }), { owner: 'operator' });
  assert.deepEqual(ownerFor(domains, { kind: 'asked', askedBy: { owner: 'project manager', of: 'Pong' } }), { owner: 'project manager', of: 'Pong' });
  assert.equal(ownerFor(domains, { kind: 'gate' }), null);
});

test('unknown and case-changed systems are refused exactly', () => {
  const domains = loadDomains(realPath);
  for (const system of ['printer', 'Engineserv']) assert.throws(() => ownerFor(domains, { kind: 'system', system }), error => {
    assert.ok(error instanceof OwnerRefusal);
    assert.equal(error.name, 'OwnerRefusal');
    assert.equal(error.message, `system ${system} is in no domain`);
    return true;
  });
});

test('the domain file must be an object', () => {
  for (const content of ['[]', 'null', '"Security"', '7']) refused(content, path => `${path} must hold an object of domains`);
});

test('unknown domains and invalid system lists are refused', () => {
  refused('{"Security":["vaultwarden"],"Lab":["pi"]}', path => `${path} names an unknown domain: Lab`);
  for (const content of ['{"Security":"vaultwarden"}', '{"Security":["vaultwarden",""]}', '{"Security":["vaultwarden",7]}', '{"Security":["vaultwarden",["pi"]]}']) {
    refused(content, path => `${path}: Security must list its systems as non-empty strings`);
  }
});

test('duplicates are refused within and across domains; omitted domains own nothing', () => {
  for (const content of ['{"Security":["vaultwarden","vaultwarden"]}', '{"Security":["vaultwarden"],"Websites":["vaultwarden"]}']) {
    refused(content, path => `${path} lists vaultwarden twice`);
  }
  const domains = loadDomains(file('{"Security":["vaultwarden"]}'));
  assert.deepEqual([...domains], [['vaultwarden', 'Security']]);
  assert.throws(() => ownerFor(domains, { kind: 'system', system: 'web' }), { name: 'OwnerRefusal', message: 'system web is in no domain' });
  assert.throws(() => loadDomains(file('{not json')), SyntaxError);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isExactVersion, unpinned } from '../src/pins.ts';

test('accepts exact three-part numeric versions', () => {
  for (const spec of ['5.7.0', '10.1.1', '8.23.10']) {
    assert.equal(isExactVersion(spec), true, spec);
  }
});

test('rejects every non-exact version form', () => {
  for (const spec of [
    '^5.7.0', '~1.4.7', '>=8.20.0', 'latest', '8.20',
    'v8.20.0', '8.20.0-rc.1', '8.20.0 ', '',
  ]) {
    assert.equal(isExactVersion(spec), false, spec);
  }
});

test('lists unpinned runtime versions before development versions in key order', () => {
  assert.deepEqual(unpinned({
    dependencies: { pg: '^8.11.3', ajv: '8.20.0', typebox: 'latest' },
    devDependencies: { typescript: '6.0.3', '@types/node': '~22.20.7' },
  }), ['pg@^8.11.3', 'typebox@latest', '@types/node@~22.20.7']);
});

test('treats missing dependency lists as empty', () => {
  assert.deepEqual(unpinned({}), []);
  assert.deepEqual(unpinned({ devDependencies: { typescript: '^6.0.3' } }), ['typescript@^6.0.3']);
  assert.deepEqual(unpinned({ dependencies: { pg: '^8.11.3' } }), ['pg@^8.11.3']);
});

test('repository dependencies are pinned', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(unpinned(manifest), []);
});

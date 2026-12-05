'use strict';

if (process.env.STRYKER_DRY_RUN === 'true') {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-stryker-children-'));
  process.env.ENGINE_STRYKER_CHILD_COVERAGE = directory;
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --require ${path.join(__dirname, 'child.cjs')}`.trim();

  process.prependListener('exit', () => {
    try {
      const stryker = globalThis.__stryker__ ??= {};
      const coverage = stryker.mutantCoverage ??= { static: {}, perTest: {} };
      for (const file of fs.readdirSync(directory)) {
        let child;
        try {
          child = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
        } catch {
          continue;
        }
        for (const counts of [child.static, ...Object.values(child.perTest ?? {})]) {
          for (const [id, count] of Object.entries(counts ?? {})) {
            coverage.static[id] = (coverage.static[id] ?? 0) + count;
          }
        }
      }
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      // The hook's exit listener must still run.
    }
  });
}

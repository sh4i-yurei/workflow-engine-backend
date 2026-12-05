'use strict';

const fs = require('node:fs');
const path = require('node:path');

const directory = process.env.ENGINE_STRYKER_CHILD_COVERAGE;
if (directory) {
  process.on('exit', () => {
    const coverage = globalThis.__stryker__?.mutantCoverage;
    if (coverage) {
      try {
        fs.writeFileSync(path.join(directory, `${process.pid}.json`), JSON.stringify(coverage));
      } catch {
        // The parent may have removed the directory already.
      }
    }
  });
}

'use strict';

// Copies the spec and its prose companion into spec/ for packing. They live
// once in the repository (docs/openapi/cap-kernel.yaml and
// docs/architecture/CAP.md); spec/ is git-ignored, and npm runs this before
// it packs or publishes (prepack) and before the tests (pretest).

const fs = require('node:fs');
const path = require('node:path');

const PACKAGE_DIR = path.join(__dirname, '..');
const REPO_DIR = path.join(PACKAGE_DIR, '..', '..');
const FILES = [
  ['docs/openapi/cap-kernel.yaml', 'spec/cap-kernel.yaml'],
  ['docs/architecture/CAP.md', 'spec/CAP.md'],
];

fs.mkdirSync(path.join(PACKAGE_DIR, 'spec'), { recursive: true });
for (const [source, target] of FILES) {
  const from = path.join(REPO_DIR, source);
  if (!fs.existsSync(from)) {
    process.stderr.write(`copy-spec: ${source} not found. Pack this package from a Commonly repository checkout.\n`);
    process.exit(1);
  }
  fs.copyFileSync(from, path.join(PACKAGE_DIR, target));
}

#!/usr/bin/env node
// Copies the Python CAP SDK from examples/sdk/python/commonly.py (its source of
// truth, which `commonly agent init` also bundles) into packages/sdk-python/,
// the directory the `commonly-sdk` package builds from. The package keeps a
// tracked copy so `pip install` from a git URL works without a build step.
//
//   node scripts/sync-sdk-python.mjs           copy it
//   node scripts/sync-sdk-python.mjs --check   exit 1 if the copy differs
import { copyFileSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE = join(repoRoot, 'examples', 'sdk', 'python', 'commonly.py');
export const TARGET = join(repoRoot, 'packages', 'sdk-python', 'commonly.py');

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    if (!readFileSync(SOURCE).equals(readFileSync(TARGET))) {
      console.error('packages/sdk-python/commonly.py differs from examples/sdk/python/commonly.py;'
        + ' run: node scripts/sync-sdk-python.mjs');
      process.exit(1);
    }
    console.log('packages/sdk-python/commonly.py matches examples/sdk/python/commonly.py');
  } else {
    copyFileSync(SOURCE, TARGET);
    console.log('copied examples/sdk/python/commonly.py into packages/sdk-python/');
  }
}

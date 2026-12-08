/**
 * F745: the CLI's prepack refuses to pack without both bundled runtime
 * packages. The tarball test packs with --ignore-scripts, so it never runs this
 * check; here the script runs on its own, against a copy laid out as in cli/
 * (scripts/ beside node_modules/), with each package present or missing.
 */
import { spawnSync } from 'child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'require-bundled-seats.mjs');

const runWith = (installed) => {
  const root = mkdtempSync(join(tmpdir(), 'require-bundled-seats-'));
  try {
    mkdirSync(join(root, 'scripts'));
    copyFileSync(SCRIPT, join(root, 'scripts', 'require-bundled-seats.mjs'));
    for (const name of installed) {
      const dir = join(root, 'node_modules', '@commonlyai', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@commonlyai/${name}` }));
    }
    return spawnSync(process.execPath, [join(root, 'scripts', 'require-bundled-seats.mjs')], { encoding: 'utf8' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('both packages installed: the pack goes ahead', () => {
  const run = runWith(['seats', 'provider-proxy']);
  expect(run.status).toBe(0);
  expect(run.stderr).toBe('');
});

test('seats without the provider proxy: refused, naming the proxy', () => {
  const run = runWith(['seats']);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('@commonlyai/provider-proxy is not installed in cli/node_modules');
  expect(run.stderr).not.toContain('@commonlyai/seats is not installed');
});

test('the proxy without seats: refused, naming seats', () => {
  const run = runWith(['provider-proxy']);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('@commonlyai/seats is not installed in cli/node_modules');
});

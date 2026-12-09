/**
 * packages/seats is the runtime the CLI bundles (extract-in-place), with
 * packages/provider-proxy beside it (F745). These tests hold the properties
 * the move depends on: neither package imports anything from Commonly, the
 * proxy imports nothing at all but Node, and the CLI tarball carries both.
 */
import { execFileSync } from 'child_process';
import { readdirSync, readFileSync, statSync } from 'fs';
import { builtinModules } from 'module';
import { dirname, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { createHermesAdapter, createRegistry, stub } from '@commonlyai/seats';
import cliHermes from '../src/lib/adapters/hermes.js';
import * as seatsProxy from '@commonlyai/seats/wire/provider-proxy';
import * as cliProxy from '../src/lib/provider-proxy.js';
import { getAdapter } from '../src/lib/adapters/index.js';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEATS = resolve(CLI, '..', 'packages', 'seats');
const PROXY = resolve(CLI, '..', 'packages', 'provider-proxy');

const sourceFiles = (dir) => readdirSync(dir).flatMap((name) => {
  const full = join(dir, name);
  return statSync(full).isDirectory() ? sourceFiles(full) : (full.endsWith('.js') ? [full] : []);
});

const specifiers = (code) => [
  ...code.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"`;]*?from\s*['"]([^'"]+)['"]/g),
  ...code.matchAll(/(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g),
  ...code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
].map((match) => match[1]);

// Every import in `root`/src that is neither a Node built-in nor a relative
// path into one of `allowed` (source dirs), as "file → specifier".
const importsOutside = (root, allowed) => {
  const builtins = new Set(builtinModules);
  const outside = [];
  for (const file of sourceFiles(join(root, 'src'))) {
    for (const spec of specifiers(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('node:') || builtins.has(spec)) continue;
      const target = spec.startsWith('.') ? resolve(dirname(file), spec) : null;
      if (target && allowed.some((dir) => (target + sep).startsWith(dir + sep))) continue;
      outside.push(`${relative(root, file)} → ${spec}`);
    }
  }
  return outside;
};

describe('packages/seats', () => {
  // The one way out of its own src: the provider proxy, a sibling in the repo
  // and in the CLI tarball, imported by its relative path (packages/seats
  // has no node_modules for a package name to resolve from).
  test('imports only node built-ins, its own modules and the provider proxy', () => {
    expect(sourceFiles(join(SEATS, 'src')).length).toBeGreaterThan(5);
    expect(importsOutside(SEATS, [join(SEATS, 'src'), join(PROXY, 'src')])).toEqual([]);
  });

  test('the provider proxy imports only node built-ins', () => {
    expect(sourceFiles(join(PROXY, 'src')).length).toBeGreaterThan(0);
    expect(importsOutside(PROXY, [join(PROXY, 'src')])).toEqual([]);
  });

  test('the boundary scan sees a bad import', () => {
    expect(specifiers("import x from '../../cli/src/lib/environment.js';\nexport { y } from 'commander';"))
      .toEqual(['../../cli/src/lib/environment.js', 'commander']);
  });

  test('the CLI registry serves the bound adapters', () => {
    expect(getAdapter('stub')).toBe(stub);
    expect(getAdapter('hermes')).toBe(cliHermes);
    expect(Object.keys(cliHermes).sort()).toEqual(
      Object.keys(createHermesAdapter()).sort(),
    );
  });

  test('a host-less Hermes adapter takes the neutral defaults', async () => {
    const hermes = createHermesAdapter();
    expect(hermes.requiresModel).toBe(false);
    await expect(hermes.validateEnvironment({ sandbox: { trust: 'public' } }))
      .rejects.toThrow('Commonly has no sandbox for Hermes yet');
  });

  // The CLI re-exports the package module, except the key-file resolver it
  // wraps with its sandbox roots (F453): the roots come from the CLI's own
  // Seatbelt and bwrap modules, which the package does not import.
  test('the CLI provider proxy is the package module, plus its sandbox-aware key-file check', () => {
    expect(Object.keys(cliProxy).sort()).toEqual([
      'PROVIDER_WIRES', 'keyFileReadableRoot', 'redactProviderMaterial', 'resolveProviderKeyFile',
      'sandboxReadableRoots', 'startProviderProxy',
    ]);
    // The seats path re-exports every name the package has, checked first: the
    // loop below only compares the names seats does export, so a dropped one
    // would pass it.
    expect(Object.keys(seatsProxy).sort()).toEqual([
      'PROVIDER_WIRES', 'keyFileReadableRoot', 'redactProviderMaterial', 'resolveProviderKeyFile',
      'startProviderProxy',
    ]);
    for (const name of Object.keys(seatsProxy)) {
      if (name === 'resolveProviderKeyFile') expect(cliProxy[name]).not.toBe(seatsProxy[name]);
      else expect(cliProxy[name]).toBe(seatsProxy[name]);
    }
  });

  test('a registry refuses duplicate names', () => {
    expect(() => createRegistry([stub, stub])).toThrow('duplicate adapter name: stub');
    expect(createRegistry([stub]).get('stub')).toBe(stub);
  });

  test('the CLI tarball bundles every source file of both packages', () => {
    const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: CLI, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
    const packed = new Set(pack.files.map((file) => file.path));
    const expected = [[SEATS, 'seats'], [PROXY, 'provider-proxy']].flatMap(([root, name]) => sourceFiles(join(root, 'src'))
      .map((file) => `node_modules/@commonlyai/${name}/${relative(root, file).split(sep).join('/')}`));
    expect(expected.some((path) => path.startsWith('node_modules/@commonlyai/provider-proxy/'))).toBe(true);
    expect(expected.filter((path) => !packed.has(path))).toEqual([]);
  }, 60000);
});

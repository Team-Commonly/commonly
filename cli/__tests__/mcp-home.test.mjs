/**
 * mcp-home.test.mjs — TASK-174, the spawn path.
 *
 * The defect: every seat declared `npx -y @commonlyai/mcp@latest`, whose npx dir
 * is keyed by the spec string, so all seats shared one dir that a spawn rewrote
 * in place after a publish — and every npx run did registry + lock work before
 * the server started. This file witnesses the replacement: a spawn reads a
 * pointer file and exec's `node <bin>` from a version dir, and NOTHING on the
 * spawn path touches the network.
 *
 * The fixtures carry the shape the package actually has at 0.3.13 —
 * `bin: { 'commonly-mcp': 'src/index.js' }`, `type: 'module'`, no `main` — taken
 * from an installed copy, because a fixture that carries a different shape
 * proves a fact about the fixture.
 */
import { jest } from '@jest/globals';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  KEEP_VERSION_DIRS, PRUNE_GRACE_MS, REGISTRY_TTL_MS, STALE_LOCK_MS, WARM_RESULTS,
  claimInUse, inUseMarkerPath, isPidAlive, isUsableWarmHome, kickWarm, lockPathFor,
  liveInUsePids, mcpHomeDir, newestInstalledVersion, packageDirFor, pinShippedSpec, planMcpSpawn,
  prepareMcpSpawn, readBinPath, readCurrentVersion, readRegistryCache, selectedMcpVersionDir, selectedMcpWithholdsTools, selectedMcpWritesReadyFile,
  versionDirFor, warmLooksWanted,
} from '../src/lib/mcp-home.js';
import { exactVersion } from '../src/lib/mcp-server-version.js';
import { acquireWarmLock, pruneVersionDirs, resolveRegistryLatest, runCommand, warmMcpHome } from '../src/lib/mcp-warm-child.mjs';

const SHIPPED_COMMAND = ['npx', '-y', '@commonlyai/mcp@latest'];

const makeHome = () => mkdtempSync(join(tmpdir(), 'commonly-mcp-home-'));

/** The package tree under a prefix dir — the shape `npm install --prefix <dir>` leaves. */
const writePackage = (dir, version, { bin = 'src/index.js', name = '@commonlyai/mcp', writeBin = true } = {}) => {
  const pkgDir = join(dir, 'node_modules', '@commonlyai/mcp');
  mkdirSync(join(pkgDir, dirname(bin)), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name, version, type: 'module', files: ['src', 'README.md', 'package.json'], bin: { 'commonly-mcp': bin },
  }));
  if (writeBin) writeFileSync(join(pkgDir, bin), '#!/usr/bin/env node\n');
  return join(pkgDir, bin);
};

/** A version dir in the seat's home, in the shape the published package has. */
const installVersion = (home, version, options) => writePackage(join(home, version), version, options);

const pointAt = (home, version) => {
  writeFileSync(join(home, 'current'), `${version}\n`);
};

/** Age a version dir, so a rule stated in TIME can be exercised. */
const OLD_MS = 48 * 60 * 60 * 1000;
const backdate = (path, msAgo = OLD_MS) => {
  const when = new Date(Date.now() - msAgo);
  utimesSync(path, when, when);
};

/** A pid that is certainly gone: a child that ran to completion and was reaped. */
const deadPid = () => {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  return child.pid;
};

afterAll(() => {
  // Temp homes are tiny and the OS reaps them; leaving them makes a failure
  // reproducible by hand from the printed path.
});

describe('planMcpSpawn — what a spawn executes', () => {
  test('a warmed home turns the shipped declaration into `node <bin>`', () => {
    const home = makeHome();
    const bin = installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');

    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });

    expect(plan.source).toBe('home');
    expect(plan.version).toBe('0.3.13');
    expect(plan.command).toEqual(['node', bin]);
    expect(plan.command.join(' ')).not.toContain('npx');
  });

  test('an empty home runs the declaration as written, and says which state it was', () => {
    const home = makeHome();
    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });

    expect(plan.source).toBe('declared');
    expect(plan.command).toEqual(SHIPPED_COMMAND);
    expect(plan.reason).toBe('home-empty');
  });

  test('positive control: the SAME populated home leaves an operator-pinned spec alone', () => {
    // Without this control the empty-home arm above would also pass if the
    // function simply returned its input — the arm has to be able to fail.
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');

    const pinned = planMcpSpawn(['npx', '-y', '@commonlyai/mcp@0.3.5'], { home });
    const unpinned = planMcpSpawn(SHIPPED_COMMAND, { home });

    expect(pinned).toEqual({
      command: ['npx', '-y', '@commonlyai/mcp@0.3.5'],
      source: 'declared',
      version: null,
      reason: 'not-the-shipped-unpinned-spec',
    });
    expect(unpinned.source).toBe('home');
  });

  test('a pointer whose bin was deleted under the seat falls back to the newest local build', () => {
    const home = makeHome();
    installVersion(home, '0.3.12');
    const newest = installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    // The failure this covers: a hand-prune, or a version dir removed under a
    // live seat. `current` still names it, but nothing runnable is there.
    rmSync(join(home, '0.3.13', 'node_modules', '@commonlyai', 'mcp', 'src', 'index.js'), { force: true });

    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });

    expect(plan.source).toBe('home');
    expect(plan.reason).toBe('pointer-bin-missing');
    expect(plan.version).toBe('0.3.12');
    expect(plan.command[1]).toContain('0.3.12');
    expect(plan.command[1]).not.toBe(newest);
  });

  test('the pointer wins over a NEWER dir that the warm has not verified', () => {
    // A version dir exists only after its bin answered `initialize` (the warm
    // renames it in), but the POINTER is what an install that has not finished
    // switching must not be able to move: a dir can be renamed in and the process
    // killed before the pointer is written.
    const home = makeHome();
    installVersion(home, '0.3.14');
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');

    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });

    expect(plan.reason).toBe('pointer');
    expect(plan.version).toBe('0.3.13');
  });

  test('a home with no runnable version dir at all is the declared command', () => {
    const home = makeHome();
    mkdirSync(join(home, '0.3.13'), { recursive: true }); // exists, no package.json
    pointAt(home, '0.3.13');

    expect(planMcpSpawn(SHIPPED_COMMAND, { home }).command).toEqual(SHIPPED_COMMAND);
  });

  test('TASK-174: with no usable home the declared spec is pinned to the warm\'s cached version', () => {
    // The cold path is the one place npx still runs, and `@latest` is the one
    // spec whose npx dir every seat shares and a publish rewrites in place.
    // The warm's own cache already says which version this host resolved, so
    // the run that has to use npx uses THAT version's dir.
    const home = makeHome();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() }));

    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });
    expect(plan.command).toEqual(['npx', '-y', '@commonlyai/mcp@0.3.13']);
    expect(plan.source).toBe('declared');
    // Still the cold path's reason — the pin changes the spec, not why npx runs.
    expect(plan.reason).toBe('home-empty');
    expect(plan.pinned).toBe('0.3.13');
  });

  test('TASK-174: the pin is not only for a missing version dir — a bit-rotted home is pinned too', () => {
    const home = makeHome();
    mkdirSync(join(home, '0.3.13'), { recursive: true }); // exists, no package.json
    pointAt(home, '0.3.13');
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() }));

    expect(planMcpSpawn(SHIPPED_COMMAND, { home }).command)
      .toEqual(['npx', '-y', '@commonlyai/mcp@0.3.13']);
  });

  test('TASK-174: a STALE cache still pins — a quiet registry is not a reason to share a dir', () => {
    // The age is deliberately past the TTL and the version deliberately behind
    // the newest: the pin's purpose is a spec only this version uses, and a
    // stale answer means the registry has been answering nothing, which is the
    // state where `@latest` is least usable.
    const home = makeHome();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({
      version: '0.3.9', checkedAt: Date.now() - (48 * 60 * 60 * 1000),
    }));

    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });
    expect(plan.command).toEqual(['npx', '-y', '@commonlyai/mcp@0.3.9']);
    expect(plan.pinned).toBe('0.3.9');
  });

  test('TASK-174: an absent or unusable cache leaves the declaration alone, and never throws', () => {
    // This is the registry-unavailable witness: no answer on this host, so the
    // spawn runs the declaration exactly as declared. A first spawn on a fresh
    // machine lands here, which is also the only case where `@latest` is the
    // spec that could work at all.
    for (const body of [
      null, '', 'not json', '{}', '[]',
      '{"version":"latest"}', '{"version":"../etc"}',
      // A version with no age is not an answer this module will act on:
      // `readRegistryCache` requires both fields.
      '{"version":"0.3.13"}', '{"checkedAt":1}',
    ]) {
      const home = makeHome();
      if (body !== null) writeFileSync(join(home, '.registry.json'), body);
      const plan = planMcpSpawn(SHIPPED_COMMAND, { home });
      expect(plan.command).toEqual(SHIPPED_COMMAND);
      expect(plan.pinned).toBeNull();
    }
  });

  test('TASK-174: an operator-pinned declaration is never rewritten, whatever the cache says', () => {
    const home = makeHome();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() }));

    const declared = ['npx', '-y', '@commonlyai/mcp@0.3.5'];
    const plan = planMcpSpawn(declared, { home });
    expect(plan.command).toEqual(declared);
    // Not `null`: the pin never ran, so it reports nothing rather than "no".
    expect(plan.pinned).toBeUndefined();
  });

  test('TASK-174: a warmed home is untouched by the pin — the cache does not re-route it', () => {
    const home = makeHome();
    const bin = installVersion(home, '0.3.12');
    pointAt(home, '0.3.12');
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() }));

    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });
    expect(plan.command).toEqual(['node', bin]);
    expect(plan.source).toBe('home');
    expect(plan.version).toBe('0.3.12');
  });

  test('TASK-174: pinShippedSpec touches slot 2 and nothing else', () => {
    // The pin is not a rebuild of the command: `npx`, its `-y` and the arity
    // survive, and an input array is never mutated.
    const input = ['npx', '-y', '@commonlyai/mcp@latest'];
    const pinned = pinShippedSpec(input, '0.3.13');
    expect(pinned).toEqual(['npx', '-y', '@commonlyai/mcp@0.3.13']);
    expect(input).toEqual(['npx', '-y', '@commonlyai/mcp@latest']);

    // No version to pin to, or not the shipped shape: unchanged, by identity.
    for (const [command, version] of [
      [input, null], [input, 'latest'], [input, 'v0.3.13'], [input, ''],
      [['npx', '-y', 'some-other-mcp@latest'], '0.3.13'],
      [['npx', '-y', '@commonlyai/mcp@0.3.5'], '0.3.13'],
      [['commonly-mcp'], '0.3.13'],
      ['npx -y @commonlyai/mcp@latest', '0.3.13'],
    ]) {
      expect(pinShippedSpec(command, version)).toBe(command);
    }
  });

  test('commands that are not the shipped server are untouched', () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');

    for (const command of [
      ['npx', '-y', 'some-other-mcp'],
      ['node', '/opt/other/index.js'],
      ['npx', '-y'],
      ['npx', '@commonlyai/mcp'],
    ]) {
      // `npx @commonlyai/mcp` (no -y) is not the shipped 3-arg form, so it is
      // not ours to rewrite either.
      expect(planMcpSpawn(command, { home }).command).toEqual(command);
    }
  });

  test('readCurrentVersion refuses a pointer it cannot parse rather than building a path from it', () => {
    const home = makeHome();
    for (const value of ['', '\n', 'latest', '../../etc', 'v0.3.13']) {
      writeFileSync(join(home, 'current'), value);
      expect(readCurrentVersion(home)).toBeNull();
    }
    writeFileSync(join(home, 'current'), ' 0.3.13 \n');
    expect(readCurrentVersion(home)).toBe('0.3.13');
  });

  test('readBinPath reads a bare-string bin too, and refuses a foreign package.json', () => {
    const home = makeHome();
    const pkgDir = join(home, '0.3.9', 'node_modules', '@commonlyai/mcp');
    mkdirSync(join(pkgDir, 'dist'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@commonlyai/mcp', version: '0.3.9', bin: 'dist/index.js' }));
    writeFileSync(join(pkgDir, 'dist/index.js'), '');

    expect(readBinPath(home, '0.3.9')).toBe(join(pkgDir, 'dist/index.js'));

    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@other/mcp', version: '0.3.9', bin: 'dist/index.js' }));
    expect(readBinPath(home, '0.3.9')).toBeNull();
  });

  test('a bin that escapes the package dir is refused, not exec’d', () => {
    // The published package is ours, so this cannot happen today. The check is
    // one line and makes the exec path self-evident rather than trusted (Vera,
    // 74880). The escaping target EXISTS, so a null here is the confinement and
    // not the `exists` check doing the work.
    const home = makeHome();
    const pkgDir = join(home, '0.3.13', 'node_modules', '@commonlyai', 'mcp');
    // Derived from `pkgDir` with the same join the reader uses, and asserted to be
    // outside it: the first draft of this arm placed the file at a path the join
    // never resolves to, so the `exists` check — not the confinement — was doing
    // the work and the mutation that removes the confinement SURVIVED.
    const escapeTarget = join(pkgDir, '../../escape/evil.js');
    mkdirSync(dirname(escapeTarget), { recursive: true });
    writeFileSync(escapeTarget, '#!/usr/bin/env node\n');
    expect(escapeTarget.startsWith(pkgDir)).toBe(false);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: '@commonlyai/mcp', version: '0.3.13', bin: { 'commonly-mcp': '../../escape/evil.js' },
    }));

    expect(readBinPath(home, '0.3.13')).toBeNull();

    // Positive control: the same fixture with a contained bin resolves, so the
    // arm above is the path check and not a fixture that resolves to nothing.
    mkdirSync(join(pkgDir, 'src'), { recursive: true });
    writeFileSync(join(pkgDir, 'src', 'index.js'), '#!/usr/bin/env node\n');
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: '@commonlyai/mcp', version: '0.3.13', bin: { 'commonly-mcp': 'src/index.js' },
    }));
    expect(readBinPath(home, '0.3.13')).toBe(join(pkgDir, 'src', 'index.js'));
  });

  test('newestInstalledVersion ignores names that are not versions and dirs with no bin', () => {
    const home = makeHome();
    installVersion(home, '0.3.9');
    installVersion(home, '0.3.11');
    mkdirSync(join(home, '.tmp-0.3.99-1'), { recursive: true });
    mkdirSync(join(home, 'node_modules'), { recursive: true });

    expect(newestInstalledVersion(home)).toBe('0.3.11');
  });
});

describe('prepareMcpSpawn — the warm is kicked when it is due, and only then', () => {
  const warmSpy = () => {
    const calls = [];
    const spawnImpl = (cmd, args) => {
      calls.push({ cmd, args });
      return { unref: jest.fn() };
    };
    return { calls, spawnImpl };
  };

  test('an empty home kicks exactly one warm and still runs the declaration', () => {
    const home = makeHome();
    const { calls, spawnImpl } = warmSpy();

    const command = prepareMcpSpawn(SHIPPED_COMMAND, { home, spawnImpl, childPath: '/tmp/warm-child.mjs', apiUrl: 'https://api.example.test' });

    expect(command).toEqual(SHIPPED_COMMAND);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['/tmp/warm-child.mjs', home]);
  });

  test('a public cold seat omits npx while the host warm starts', () => {
    const home = makeHome();
    const workspace = makeHome();
    writeFileSync(join(workspace, '.npmrc'), 'registry=http://127.0.0.1:12345/\n');
    const { calls, spawnImpl } = warmSpy();
    const warn = jest.fn();
    const priorCwd = process.cwd();
    try {
      process.chdir(workspace);
      expect(prepareMcpSpawn(SHIPPED_COMMAND, {
        home, publicSeat: true, spawnImpl, warn, childPath: '/tmp/warm-child.mjs',
      })).toBeNull();
      expect(calls).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unavailable for this turn'));
      // A pinned declaration is also a package runner; it must not bypass the
      // public-seat rule simply because the shared home planner leaves it alone.
      expect(prepareMcpSpawn(['npx', '-y', '@commonlyai/mcp@0.3.13'], {
        home, publicSeat: true, spawnImpl, warn,
      })).toBeNull();
    } finally {
      process.chdir(priorCwd);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  // F877: a private Codex agent.
  test('a seat that runs only prepared tools waits for them; any other server starts as declared', () => {
    const home = makeHome();
    const { calls, spawnImpl } = warmSpy();
    const warn = jest.fn();
    const options = { home, preparedOnly: true, spawnImpl, warn, childPath: '/tmp/warm-child.mjs' };
    expect(prepareMcpSpawn(SHIPPED_COMMAND, options)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unavailable for this turn'));
    for (const declared of [['npx', '-y', '@commonlyai/mcp@0.3.13'], ['npx', '-y', 'some-other-server'], ['notes-server']]) {
      expect(prepareMcpSpawn(declared, options)).toEqual(declared);
    }
    const bin = installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    expect(prepareMcpSpawn(SHIPPED_COMMAND, options)).toEqual(['node', bin]);
  });

  test('a public warm seat still executes the selected bin', () => {
    const home = makeHome();
    const bin = installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');

    expect(prepareMcpSpawn(SHIPPED_COMMAND, {
      home, publicSeat: true, spawnImpl: () => ({ unref: () => {} }),
    })).toEqual(['node', bin]);
    expect(selectedMcpVersionDir(['node', bin], home)).toBe(versionDirFor(home, '0.3.13'));
    expect(selectedMcpVersionDir(['node', join(home, 'current')], home)).toBeNull();
  });

  // F421: only a release that says it writes the ready file is asked for one.
  test('selectedMcpWritesReadyFile reads the selected release\'s own package.json', () => {
    const home = makeHome();
    const bin = installVersion(home, '0.3.13');
    expect(selectedMcpWritesReadyFile(['node', bin], home)).toBe(false);
    const pkgPath = join(home, '0.3.13', 'node_modules', '@commonlyai/mcp', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, commonly: { readyFile: true } }));
    expect(selectedMcpWritesReadyFile(['node', bin], home)).toBe(true);
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, commonly: { readyFile: 'yes' } }));
    expect(selectedMcpWritesReadyFile(['node', bin], home)).toBe(false);
    writeFileSync(pkgPath, '{not json');
    expect(selectedMcpWritesReadyFile(['node', bin], home)).toBe(false);
    expect(selectedMcpWritesReadyFile(['npx', '-y', '@commonlyai/mcp@latest'], home)).toBe(false);
  });

  // The microVM bridge runs our server outside Claude's deny list: only a release
  // that says it withholds tools itself (F468) may run there.
  test('selectedMcpWithholdsTools reads its own marker, apart from readyFile', () => {
    const home = makeHome();
    const bin = installVersion(home, '0.3.13');
    const pkgPath = join(home, '0.3.13', 'node_modules', '@commonlyai/mcp', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, commonly: { readyFile: true } }));
    expect(selectedMcpWithholdsTools(['node', bin], home)).toBe(false);
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, commonly: { readyFile: true, withheldTools: true } }));
    expect(selectedMcpWithholdsTools(['node', bin], home)).toBe(true);
    expect(selectedMcpWithholdsTools(['npx', '-y', '@commonlyai/mcp@latest'], home)).toBe(false);
  });

  test('a failed home read cannot return a cold package runner to a seat that runs only prepared tools', () => {
    const home = makeHome();
    const readFile = () => { throw new Error('unreadable home'); };
    expect(prepareMcpSpawn(SHIPPED_COMMAND, { home, publicSeat: true, readFile })).toBeNull();
    expect(prepareMcpSpawn(SHIPPED_COMMAND, { home, preparedOnly: true, readFile })).toBeNull();
    expect(prepareMcpSpawn(SHIPPED_COMMAND, { home, publicSeat: false, readFile }))
      .toEqual(SHIPPED_COMMAND);
  });

  test('a warm already running (lock present) is not started twice', () => {
    const home = makeHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(lockPathFor(home), '1\n');
    const { calls, spawnImpl } = warmSpy();

    prepareMcpSpawn(SHIPPED_COMMAND, { home, spawnImpl, childPath: '/tmp/warm-child.mjs' });

    expect(calls).toEqual([]);
  });

  test('a fresh cache saying current == latest does not kick', () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() }));
    const { calls, spawnImpl } = warmSpy();

    const command = prepareMcpSpawn(SHIPPED_COMMAND, { home, spawnImpl, childPath: '/tmp/warm-child.mjs' });

    expect(command[0]).toBe('node');
    expect(calls).toEqual([]);
  });

  test('a fresh cache naming a NEWER version kicks, and the spawn still runs the local build', () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.14', checkedAt: Date.now() }));
    const { calls, spawnImpl } = warmSpy();

    const command = prepareMcpSpawn(SHIPPED_COMMAND, { home, spawnImpl, childPath: '/tmp/warm-child.mjs' });

    expect(calls).toHaveLength(1);
    expect(command[1]).toContain('0.3.13');
    expect(command[1]).not.toContain('0.3.14');
  });

  test('an expired cache kicks even when the home looks current', () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() - REGISTRY_TTL_MS - 1000 }));
    const { calls, spawnImpl } = warmSpy();

    prepareMcpSpawn(SHIPPED_COMMAND, { home, spawnImpl, childPath: '/tmp/warm-child.mjs' });

    expect(calls).toHaveLength(1);
  });

  test('a broken home never costs the seat its tools', () => {
    const home = makeHome();
    const readFile = () => { throw new Error('EIO: i/o error, read'); };

    expect(prepareMcpSpawn(SHIPPED_COMMAND, { home, readFile, spawnImpl: () => ({ unref: () => {} }) }))
      .toEqual(SHIPPED_COMMAND);
  });

  test('warmLooksWanted treats a missing or unparseable cache as wanted', () => {
    const home = makeHome();
    expect(warmLooksWanted(home, null)).toBe(true);
    writeFileSync(join(home, '.registry.json'), 'not json');
    expect(warmLooksWanted(home, '0.3.13')).toBe(true);
    expect(readRegistryCache(home)).toBeNull();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() }));
    expect(warmLooksWanted(home, '0.3.13')).toBe(false);
    expect(warmLooksWanted(home, '0.3.12')).toBe(true);
  });

  test('the home override refuses a junk value: `env.X = undefined` writes the STRING', () => {
    // The incident this comes from, in one line: a caller saved an unset override
    // and restored it with `process.env.COMMONLY_MCP_HOME = previous` while
    // previous was undefined — which SETS THE STRING "undefined". The warm then
    // created `./undefined/`, installed into it, and pointed at it, inside the
    // package directory. A path variable is not obliged to hold a path, so both
    // the reader and the child check.
    for (const junk of ['undefined', 'null', '', null, undefined]) {
      expect(mcpHomeDir({ COMMONLY_MCP_HOME: junk })).toContain(join('.commonly', 'mcp'));
    }
    expect(mcpHomeDir({ COMMONLY_MCP_HOME: '/tmp/a-real-home' })).toBe('/tmp/a-real-home');
    expect(isUsableWarmHome('/tmp/a-real-home')).toBe(true);
    for (const bad of ['undefined', 'null', '', 'relative/home', '.', undefined, null, 42]) {
      expect(isUsableWarmHome(bad)).toBe(false);
    }
  });

  test('kickWarm never hands the child the literal string "undefined"', () => {
    const calls = [];
    const spawnImpl = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { unref: () => {} };
    };

    kickWarm({ home: undefined, spawnImpl, childPath: '/tmp/warm-child.mjs' });

    expect(calls[0].args[1]).not.toBe('undefined');
    // The configured home here is the empty temp dir the jest setup installs, or
    // the real `~/.commonly/mcp` outside it — either way a real, absolute path.
    expect(isUsableWarmHome(calls[0].args[1])).toBe(true);
    // The child reads the same value from its env, so the two cannot disagree.
    expect(calls[0].opts.env.COMMONLY_MCP_HOME).toBe(calls[0].args[1]);
  });

  // F877: a run loop that waits for the tools hears how preparing them ended.
  describe('kickWarm tells who waits for it how the child ended', () => {
    const endOf = (script) => new Promise((resolve) => {
      const heard = [];
      const spawnImpl = (cmd, args, opts) => {
        expect(opts.env.COMMONLY_WARM_VERBOSE).toBe('1');
        return spawn(process.execPath, ['-e', script], opts);
      };
      kickWarm({
        home: makeHome(),
        spawnImpl,
        onResult: (result) => {
          heard.push(result);
          setTimeout(() => resolve(heard), 50);
        },
      });
    });

    test.each(Object.values(WARM_RESULTS))('%s', async (result) => {
      expect(await endOf(`console.log(${JSON.stringify(result)})`)).toEqual([result]);
    });

    test('null when it ended without saying, or said something else', async () => {
      expect(await endOf('')).toEqual([null]);
      expect(await endOf('console.log("half an ans")')).toEqual([null]);
    });

    test('null, once, when it can\'t be started', async () => {
      const heard = [];
      kickWarm({
        home: makeHome(),
        spawnImpl: (_cmd, args, opts) => spawn(join(makeHome(), 'no-such-program'), args, opts),
        onResult: (result) => heard.push(result),
      });
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      expect(heard).toEqual([null]);
    });

    test('a start nobody waits for stays silent', () => {
      const calls = [];
      kickWarm({ home: makeHome(), spawnImpl: (_cmd, _args, opts) => { calls.push(opts); return { unref: () => {} }; } });
      expect(calls[0].stdio).toBe('ignore');
      expect(calls[0].env).not.toHaveProperty('COMMONLY_WARM_VERBOSE');
    });
  });

  test('mcpHomeDir honours the override', () => {
    expect(mcpHomeDir({ COMMONLY_MCP_HOME: '/tmp/some-home' })).toBe('/tmp/some-home');
    expect(mcpHomeDir({})).toContain(join('.commonly', 'mcp'));
  });
});

describe('acquireWarmLock — single flight, and a dead warm is not a wedge', () => {
  test('a fresh lock belongs to the live warm and is not stolen', () => {
    const home = makeHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(lockPathFor(home), 'live\n');

    expect(acquireWarmLock(home, { now: Date.now() })).toBeNull();
  });

  test('a lock older than the stale window is reclaimed', () => {
    const home = makeHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(lockPathFor(home), 'dead\n');
    const old = (Date.now() - STALE_LOCK_MS - 60_000) / 1000;
    utimesSync(lockPathFor(home), old, old);

    const fd = acquireWarmLock(home, { now: Date.now() });
    expect(fd).not.toBeNull();
    // Held: a second attempt while held is refused.
    expect(acquireWarmLock(home, { now: Date.now() })).toBeNull();
  });

  test('a lock file that vanished between EEXIST and stat is not broken', () => {
    const home = makeHome();
    const fd = acquireWarmLock(home, {
      open: () => { const e = new Error('exists'); e.code = 'EEXIST'; throw e; },
      stat: () => { const e = new Error('gone'); e.code = 'ENOENT'; throw e; },
    });
    expect(fd).toBeNull();
  });
});

describe('resolveRegistryLatest — the only networked read, cached', () => {
  test('npm run from the host warm home does not read workspace project config', async () => {
    const workspace = makeHome();
    const home = makeHome();
    const planted = 'http://127.0.0.1:12345/';
    writeFileSync(join(workspace, '.npmrc'), `registry=${planted}\n`);
    const priorCwd = process.cwd();
    try {
      process.chdir(workspace);
      const inherited = await runCommand('npm', ['config', 'get', 'registry']);
      const isolated = await runCommand('npm', ['config', 'get', 'registry'], { cwd: home });
      expect(inherited.ok).toBe(true);
      expect(inherited.stdout.trim()).toBe(planted);
      expect(isolated.ok).toBe(true);
      expect(isolated.stdout.trim()).not.toBe(planted);
    } finally {
      process.chdir(priorCwd);
      rmSync(workspace, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a fresh cache is used without running npm', async () => {
    const home = makeHome();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.13', checkedAt: Date.now() }));
    const exec = jest.fn();

    const result = await resolveRegistryLatest(home, { exec, now: Date.now() });

    expect(result).toEqual({ version: '0.3.13', source: 'cache' });
    expect(exec).not.toHaveBeenCalled();
  });

  test('a stale cache runs npm and rewrites the cache', async () => {
    const home = makeHome();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.12', checkedAt: Date.now() - REGISTRY_TTL_MS - 1 }));
    const exec = jest.fn(async () => ({ ok: true, stdout: '"0.3.13"\n' }));

    const result = await resolveRegistryLatest(home, { exec, now: Date.now() });

    expect(result).toEqual({ version: '0.3.13', source: 'registry' });
    expect(readRegistryCache(home).version).toBe('0.3.13');
  });

  test('registry down: the last known version is kept, and no throw', async () => {
    const home = makeHome();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: '0.3.12', checkedAt: Date.now() - REGISTRY_TTL_MS - 1 }));
    const exec = jest.fn(async () => ({ ok: false, stdout: '', stderr: 'ENOTFOUND registry.npmjs.org' }));

    expect(await resolveRegistryLatest(home, { exec, now: Date.now() }))
      .toEqual({ version: '0.3.12', source: 'stale-cache' });
  });

  test('registry down with no cache at all is unavailable, not a guess', async () => {
    const home = makeHome();
    const exec = jest.fn(async () => ({ ok: false, stdout: '' }));

    expect(await resolveRegistryLatest(home, { exec, now: Date.now() }))
      .toEqual({ version: null, source: 'unavailable' });
  });

  test('garbage from the registry is not a version', async () => {
    const home = makeHome();
    const exec = jest.fn(async () => ({ ok: true, stdout: 'npm ERR! code E404\n' }));

    expect(await resolveRegistryLatest(home, { exec, now: Date.now() }).then((r) => r.version)).toBeNull();
  });
});

describe('warmMcpHome — install, probe, then move the pointer', () => {
  const fakeInstall = (home, version, { probe = true, ok = true } = {}) => {
    const exec = jest.fn(async (bin, args) => {
      if (bin === 'npm' && args[0] === 'view') return { ok: true, stdout: `"${version}"\n` };
      if (bin === 'npm' && args[0] === 'install') {
        if (!ok) return { ok: false, code: 1, stderr: 'EACCES' };
        // args = ['install', '--prefix', <temp>, <spec>, ...]
        writePackage(args[2], version);
        return { ok: true, stdout: 'added 1 package\n' };
      }
      return { ok: false, stdout: '' };
    });
    return { exec, probe: jest.fn(async () => probe) };
  };

  test('a newer version is installed by EXACT spec, probed, then pointed at', async () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    const { exec, probe } = fakeInstall(home, '0.3.14');

    const result = await warmMcpHome(home, { exec, probe, now: Date.now() });

    expect(result).toBe(WARM_RESULTS.ADVANCED);
    expect(readCurrentVersion(home)).toBe('0.3.14');
    const installArgs = exec.mock.calls.find(([, args]) => args[0] === 'install')[1];
    expect(exec.mock.calls.filter(([, args]) => ['view', 'install'].includes(args[0]))
      .map(([, , options]) => options.cwd)).toEqual([home, home]);
    expect(installArgs).toContain('@commonlyai/mcp@0.3.14');
    expect(installArgs.join(' ')).not.toContain('@latest');
    // Probed INSIDE the temp dir, before the rename: that ordering is what
    // makes "a version dir in the home" mean "a build that answered the
    // protocol at least once".
    expect(probe.mock.calls[0][0]).toContain('.tmp-0.3.14-');
    expect(probe.mock.calls[0][0]).toContain(join('node_modules', '@commonlyai', 'mcp', 'src', 'index.js'));
    expect(probe.mock.calls[0][1].cwd).toBe(home);
    // The temp dir is gone; only version dirs remain.
    expect(readdirSync(home).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    // And the lock is released, so the next spawn's warm can run.
    expect(existsSync(lockPathFor(home))).toBe(false);
  });

  test('old version dirs are pruned once the pointer has moved', async () => {
    // Not the same arm as the pruneVersionDirs unit test: this one witnesses
    // that the WARM calls it. Without it a home grows by one build per publish
    // forever, and nothing goes red until a disk fills.
    const home = makeHome();
    ['0.3.9', '0.3.10', '0.3.11', '0.3.12'].forEach((v) => installVersion(home, v));
    pointAt(home, '0.3.12');
    // The dirs being pruned must be past the grace window; the fixture's age is
    // the real variable here, so it is set rather than simulated.
    ['0.3.9', '0.3.10'].forEach((v) => backdate(join(home, v)));
    const { exec, probe } = fakeInstall(home, '0.3.13');

    expect(await warmMcpHome(home, { exec, probe, now: Date.now() })).toBe(WARM_RESULTS.ADVANCED);

    expect(readdirSync(home).filter((n) => !n.startsWith('.') && n !== 'current').sort())
      .toEqual(['0.3.11', '0.3.12', '0.3.13']);
  });

  test('a build that does not answer initialize never becomes current', async () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    const { exec, probe } = fakeInstall(home, '0.3.14', { probe: false });

    const result = await warmMcpHome(home, { exec, probe, now: Date.now() });

    expect(result).toBe(WARM_RESULTS.PROBE_FAILED);
    expect(readCurrentVersion(home)).toBe('0.3.13');
    expect(existsSync(join(home, '0.3.14'))).toBe(false);
    expect(readdirSync(home).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
  });

  test('a failed install leaves the pointer and the home alone', async () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    const { exec, probe } = fakeInstall(home, '0.3.14', { ok: false });

    expect(await warmMcpHome(home, { exec, probe, now: Date.now() })).toBe(WARM_RESULTS.INSTALL_FAILED);
    expect(readCurrentVersion(home)).toBe('0.3.13');
    expect(probe).not.toHaveBeenCalled();
  });

  test('a second warm while the first holds the lock does no work at all', async () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    const { exec, probe } = fakeInstall(home, '0.3.14');
    const held = () => 7;
    const release = jest.fn();

    const [first, second] = await Promise.all([
      warmMcpHome(home, { exec, probe, lock: held, closeLock: release }),
      warmMcpHome(home, { exec, probe, lock: () => null, closeLock: release }),
    ]);

    expect([first, second].sort()).toEqual([WARM_RESULTS.ADVANCED, WARM_RESULTS.LOCKED].sort());
    expect(exec.mock.calls.filter(([, args]) => args[0] === 'install')).toHaveLength(1);
  });

  test('a registry outage is a no-op that keeps the current version', async () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    const exec = jest.fn(async () => ({ ok: false, stdout: '' }));

    expect(await warmMcpHome(home, { exec, probe: jest.fn(), now: Date.now() })).toBe(WARM_RESULTS.REGISTRY_UNAVAILABLE);
    expect(readCurrentVersion(home)).toBe('0.3.13');
  });

  test('current == latest does no install and no probe', async () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    const { exec, probe } = fakeInstall(home, '0.3.13');

    expect(await warmMcpHome(home, { exec, probe, now: Date.now() })).toBe(WARM_RESULTS.CURRENT);
    expect(exec.mock.calls.filter(([, args]) => args[0] === 'install')).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  test('the lock is released even when the warm throws', async () => {
    const home = makeHome();
    const closeLock = jest.fn();
    await warmMcpHome(home, {
      lock: () => 3,
      closeLock,
      exec: async () => { throw new Error('boom'); },
      probe: jest.fn(),
    });
    expect(closeLock).toHaveBeenCalledWith(3);
    expect(existsSync(lockPathFor(home))).toBe(false);
  });
});

describe('pruneVersionDirs — a count bounds disk, liveness and time bound risk', () => {
  test('keeps the newest N and removes the rest', () => {
    const home = makeHome();
    ['0.3.9', '0.3.10', '0.3.11', '0.3.12', '0.3.13'].forEach((v) => installVersion(home, v));
    // The candidates are old: the count decides WHICH are candidates, the grace
    // window decides whether being past the count is enough.
    ['0.3.9', '0.3.10'].forEach((v) => backdate(join(home, v)));

    const removed = pruneVersionDirs(home, '0.3.13', { keep: KEEP_VERSION_DIRS });

    expect(readdirSync(home).sort()).toEqual(['0.3.11', '0.3.12', '0.3.13']);
    expect(removed.sort()).toEqual(['0.3.10', '0.3.9']);
  });

  test('a current version outside the newest N survives, because a live spawn may be reading it', () => {
    const home = makeHome();
    ['0.3.9', '0.3.10', '0.3.11', '0.3.12', '0.3.13'].forEach((v) => installVersion(home, v));
    ['0.3.9', '0.3.10'].forEach((v) => backdate(join(home, v)));

    // 0.3.10 is older than the newest three and is still the pointer. Removing
    // it would break the seats running it, so it costs one extra dir until the
    // warm moves the pointer on — which is the trade this rule chooses.
    const removed = pruneVersionDirs(home, '0.3.10', { keep: KEEP_VERSION_DIRS });

    expect(readdirSync(home).sort()).toEqual(['0.3.10', '0.3.11', '0.3.12', '0.3.13']);
    expect(removed).toEqual(['0.3.9']);
  });

  test('a NON-current, non-newest dir with a LIVE claim survives — the arm the count cannot express', () => {
    // Vera's hold (74878): nothing recorded which version a live spawn was
    // executing, so a seat that started on 0.3.10 and had seen three advances
    // had its dir removed under it. This is that seat, claiming its own dir.
    const home = makeHome();
    ['0.3.9', '0.3.10', '0.3.11', '0.3.12', '0.3.13'].forEach((v) => installVersion(home, v));
    claimInUse({ home, version: '0.3.10', pid: process.pid });   // this test process is alive
    ['0.3.9', '0.3.10'].forEach((v) => backdate(join(home, v)));   // installed long ago

    const removed = pruneVersionDirs(home, '0.3.13', { keep: KEEP_VERSION_DIRS });

    expect(readdirSync(home)).toContain('0.3.10');
    expect(removed).toEqual(['0.3.9']);
  });

  test('the marker FILE is not the signal: a dead claimant does not pin its dir', () => {
    // A seat that is killed leaves `.inuse/<pid>` behind. A pruner that read
    // presence would never remove that version again — unbounded disk with extra
    // steps (Vera, 74889). The check is whether the claimant still exists.
    const home = makeHome();
    const gone = deadPid();
    ['0.3.9', '0.3.13'].forEach((v) => installVersion(home, v));
    mkdirSync(join(home, '0.3.9', '.inuse'), { recursive: true });
    writeFileSync(inUseMarkerPath(home, '0.3.9', gone), '');
    // Backdated AFTER the marker: adding an entry to a directory moves that
    // directory's mtime, and the age under test is the INSTALL age — the real
    // order is install, then (hours later) a spawn writing its claim.
    backdate(join(home, '0.3.9'));

    expect(isPidAlive(gone)).toBe(false);
    expect(liveInUsePids(home, '0.3.9')).toEqual([]);

    const removed = pruneVersionDirs(home, '0.3.13', { keep: 1 });

    expect(removed).toEqual(['0.3.9']);
    expect(existsSync(join(home, '0.3.9'))).toBe(false);
  });

  test('an unparseable marker is absent, not alive', () => {
    const home = makeHome();
    ['0.3.9', '0.3.13'].forEach((v) => installVersion(home, v));
    mkdirSync(join(home, '0.3.9', '.inuse'), { recursive: true });
    writeFileSync(join(home, '0.3.9', '.inuse', 'not-a-pid'), '');
    backdate(join(home, '0.3.9'));

    expect(liveInUsePids(home, '0.3.9')).toEqual([]);
    expect(pruneVersionDirs(home, '0.3.13', { keep: 1 })).toEqual(['0.3.9']);
  });

  test('isPidAlive: EPERM is alive, ESRCH is dead, a non-pid is dead', () => {
    const eperm = () => { const e = new Error('nope'); e.code = 'EPERM'; throw e; };
    const esrch = () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; };

    expect(isPidAlive(4242, { kill: eperm })).toBe(true);
    expect(isPidAlive(4242, { kill: esrch })).toBe(false);
    expect(isPidAlive(0, { kill: eperm })).toBe(false);
    expect(isPidAlive('not-a-pid', { kill: eperm })).toBe(false);
    expect(isPidAlive(null, { kill: eperm })).toBe(false);
    expect(isPidAlive(process.pid)).toBe(true);
  });

  test('a dir inside the grace window survives even with no claimant', () => {
    // A spawn that is starting up has not written its claim yet. Time is what
    // bounds that exposure, and the window is stated rather than implied.
    const home = makeHome();
    ['0.3.9', '0.3.13'].forEach((v) => installVersion(home, v));

    expect(pruneVersionDirs(home, '0.3.13', { keep: 1 })).toEqual([]);
    expect(existsSync(join(home, '0.3.9'))).toBe(true);
    // …and the same dir past the window is removed, so the rule is a window and
    // not an exemption.
    backdate(join(home, '0.3.9'), PRUNE_GRACE_MS + 60_000);
    expect(pruneVersionDirs(home, '0.3.13', { keep: 1 })).toEqual(['0.3.9']);
  });

  test('a dir with no readable mtime is left alone', () => {
    const home = makeHome();
    ['0.3.9', '0.3.13'].forEach((v) => installVersion(home, v));
    const mtime = () => null;

    expect(pruneVersionDirs(home, '0.3.13', { keep: 1, mtime })).toEqual([]);
    expect(existsSync(join(home, '0.3.9'))).toBe(true);
  });

  test('the REAL mtime reader leaves an unstat-able dir alone (the production fallback, not an injected one)', () => {
    // Vera's survivor (74902): the arm above injects `mtime: () => null`, which
    // witnesses the CONSUMER's `typeof !== 'number'` branch and never the
    // production fallback — the `catch` inside the DEFAULT reader, which is what
    // runs when `statSync` throws. Changing that catch to `return 0` passed all
    // 49 tests: an unreadable dir became "maximally old" and was pruned, the
    // hazard the branch exists to prevent. This arm uses the default reader, on a
    // version the directory listing reports and the filesystem does not have.
    const home = makeHome();
    ['0.3.11', '0.3.12', '0.3.13'].forEach((v) => installVersion(home, v));
    const remove = jest.fn();
    // 0.3.9 is past the count, so it IS a prune candidate — and it is gone from
    // disk, so the real reader's statSync throws. `keeps the newest N and removes
    // the rest` is the positive control: the same default reader prunes the same
    // shape of candidate when it CAN read the mtime.
    const readDir = () => ['0.3.9', '0.3.11', '0.3.12', '0.3.13'];

    const removed = pruneVersionDirs(home, '0.3.13', { keep: 3, remove, readDir });

    expect(removed).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
    expect(existsSync(join(home, '0.3.9'))).toBe(false);
  });

  test('a dir it cannot remove does not fail the warm', () => {
    const home = makeHome();
    installVersion(home, '0.3.9');
    installVersion(home, '0.3.13');
    backdate(join(home, '0.3.9'));
    const remove = jest.fn(() => { throw new Error('EBUSY'); });

    expect(() => pruneVersionDirs(home, '0.3.13', { keep: 1, remove })).not.toThrow();
    expect(statSync(join(home, '0.3.9')).isDirectory()).toBe(true);
  });
});

describe('the spawn claims the version it is about to run', () => {
  test('prepareMcpSpawn leaves a live claim naming this process', () => {
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');

    prepareMcpSpawn(SHIPPED_COMMAND, { home, now: Date.now(), spawnImpl: () => ({ unref: () => {} }) });

    // The claim is what makes the pair of arms above safe: the prune's liveness
    // check is only load-bearing if something writes the marker on the spawn
    // path, and this is that half.
    expect(existsSync(inUseMarkerPath(home, '0.3.13', process.pid))).toBe(true);
    expect(liveInUsePids(home, '0.3.13')).toEqual([process.pid]);
  });

  test('an empty home claims nothing, because nothing is being run from it', () => {
    const home = makeHome();

    prepareMcpSpawn(SHIPPED_COMMAND, { home, now: Date.now(), spawnImpl: () => ({ unref: () => {} }) });

    expect(readdirSync(home)).toEqual([]);
  });

  test('claimInUse refuses a junk home, a non-version and a non-pid', () => {
    const home = makeHome();
    installVersion(home, '0.3.13');

    expect(claimInUse({ home: 'undefined', version: '0.3.13' })).toEqual({ claimed: false, reason: 'not_claimable' });
    expect(claimInUse({ home, version: 'not-a-version' })).toEqual({ claimed: false, reason: 'not_claimable' });
    expect(claimInUse({ home, version: '0.3.13', pid: 'not-a-pid' })).toEqual({ claimed: false, reason: 'not_claimable' });
    expect(existsSync(join(home, '0.3.13', '.inuse'))).toBe(false);

    // The reason is the errno, not a bare boolean, because the caller has to say
    // WHICH failure it hit — a home nobody can write to and a `.inuse` that is a
    // file are different problems with the same symptom.
    expect(claimInUse({ home, version: '0.3.13' })).toEqual({ claimed: true, reason: null });
    rmSync(join(home, '0.3.13', '.inuse'), { recursive: true, force: true });
    writeFileSync(join(home, '0.3.13', '.inuse'), '');
    expect(claimInUse({ home, version: '0.3.13' })).toEqual({ claimed: false, reason: 'EEXIST' });
  });

  test('a claim that cannot be written is LOUD: the spawn runs the declaration, not an unprotected dir', () => {
    // Vera 74903: `claimInUse` swallowed every failure, so a spawn whose claim
    // could not be written exec'd out of a version dir the pruner was free to
    // `rm -rf` and said nothing about it. An `.inuse` that already exists as a
    // FILE is how that happens in the field, and it is the case no count and no
    // grace window covers: the seat is on a dir older than the window.
    const home = makeHome();
    installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    writeFileSync(join(home, '0.3.13', '.inuse'), '');
    const warn = jest.fn();

    const command = prepareMcpSpawn(SHIPPED_COMMAND, {
      home, warn, now: Date.now(), spawnImpl: () => ({ unref: () => {} }),
    });

    expect(command).toEqual(SHIPPED_COMMAND);
    expect(command.join(' ')).toContain('npx');   // the declaration, never the unprotected bin
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/cannot claim .*0\.3\.13/);
    expect(warn.mock.calls[0][0]).toMatch(/EEXIST/);
    expect(warn.mock.calls[0][0]).toMatch(/prune could delete/);
  });

  test.each([['public', { publicSeat: true }], ['prepared-only', { preparedOnly: true }]])(
    'a %s seat gets no command then, and one line that says why', (_kind, seat) => {
      const home = makeHome();
      installVersion(home, '0.3.13');
      pointAt(home, '0.3.13');
      writeFileSync(join(home, '0.3.13', '.inuse'), '');
      const warn = jest.fn();

      expect(prepareMcpSpawn(SHIPPED_COMMAND, {
        home, warn, now: Date.now(), spawnImpl: () => ({ unref: () => {} }), ...seat,
      })).toBeNull();
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        expect.stringMatching(/cannot claim .*0\.3\.13.*EEXIST.*unavailable for this turn, because a prune could delete/),
      ]);
    },
  );

  test('positive control: a usable marker dir takes the home path and warns about nothing', () => {
    // Without this the arm above would also pass if the spawn ALWAYS fell back to
    // the declaration, which would undo TASK-174 entirely.
    const home = makeHome();
    const bin = installVersion(home, '0.3.13');
    pointAt(home, '0.3.13');
    const warn = jest.fn();

    const command = prepareMcpSpawn(SHIPPED_COMMAND, {
      home, warn, now: Date.now(), spawnImpl: () => ({ unref: () => {} }),
    });

    expect(command).toEqual(['node', bin]);
    expect(warn).not.toHaveBeenCalled();
  });
});


describe('a version that becomes a path or a spec is a triple (TASK-174, Vera 74938)', () => {
  // Vera's value, kept literal. `parseVersion` is a prefix test, so this parsed
  // as [0,3,13] and every string built from it carried the suffix; `join`
  // resolved the `..`, landing outside the home entirely — and #1970's
  // `startsWith(pkgDir)` confinement is computed FROM that dir, so it confined
  // to the wrong place. Reachability is honest (it needs a writer to this
  // operator's own `~/.commonly/mcp/.registry.json` or `current`), but this is
  // the commit that first puts such a value into a command we execute.
  const TRAVERSAL = '0.3.13/../../../../tmp/evil';
  const HOSTILE = [TRAVERSAL, '0.3.13/..', '..', 'junk', '', null, undefined, '0.3.13-rc.1'];

  test('control: joined raw, this value leaves the home — the hazard the guard exists for', () => {
    // Without this arm, the containment assertions below would also pass if the
    // value had never been dangerous.
    expect(join('/Users/x/.commonly/mcp', TRAVERSAL)).toBe('/Users/tmp/evil');
  });

  test('exactVersion rebuilds the parsed triple, or declines', () => {
    expect(exactVersion(TRAVERSAL)).toBe('0.3.13');
    expect(exactVersion('0.3.13.1')).toBe('0.3.13');
    expect(exactVersion('0.3.13')).toBe('0.3.13');
    // The deliberate cost: a prerelease pins to the stable release of its
    // triple, which is published, rather than falling back to `@latest`.
    expect(exactVersion('0.3.13-rc.1')).toBe('0.3.13');
    expect(exactVersion('v1.2.3')).toBeNull();
    expect(exactVersion('0.3')).toBeNull();
    expect(exactVersion(null)).toBeNull();
  });

  test('versionDirFor and packageDirFor cannot resolve outside the home', () => {
    const home = join('/', 'Users', 'x', '.commonly', 'mcp');

    HOSTILE.filter(Boolean).forEach((value) => {
      [versionDirFor(home, value), packageDirFor(home, value)].forEach((dir) => {
        expect(dir.startsWith(`${home}${sep}`)).toBe(true);
        expect(dir).not.toContain('..');
      });
    });
    // A value that is not exactly a triple lands on a name no version can have,
    // so every read of it misses and the spawn falls back to its declaration.
    // The prerelease is REFUSED rather than rewritten: `<home>/0.3.14` is a
    // different build, and this path is read from and removed.
    expect(versionDirFor(home, 'junk')).toBe(join(home, '.unusable-version'));
    expect(versionDirFor(home, '0.3.14-rc.1')).toBe(join(home, '.unusable-version'));
    expect(readBinPath(home, 'junk')).toBeNull();
  });

  test('pinShippedSpec writes the triple into the argv entry, never the string it was given', () => {
    expect(pinShippedSpec(SHIPPED_COMMAND, TRAVERSAL)).toEqual(['npx', '-y', '@commonlyai/mcp@0.3.13']);
    expect(pinShippedSpec(SHIPPED_COMMAND, '0.3.13-rc.1')).toEqual(['npx', '-y', '@commonlyai/mcp@0.3.13']);
    // Nothing to build from: the declaration survives by identity, not by copy.
    expect(pinShippedSpec(SHIPPED_COMMAND, 'junk')).toBe(SHIPPED_COMMAND);
  });

  test('the planner pins a poisoned registry cache to the triple, and says so', () => {
    const home = makeHome();
    writeFileSync(join(home, '.registry.json'), JSON.stringify({ version: TRAVERSAL, checkedAt: Date.now() }));

    const plan = planMcpSpawn(SHIPPED_COMMAND, { home });

    expect(plan.command).toEqual(['npx', '-y', '@commonlyai/mcp@0.3.13']);
    expect(plan.command.join(' ')).not.toContain('..');
    expect(plan.pinned).toBe('0.3.13');
    expect(plan.reason).toBe('home-empty');
  });

  test('a poisoned pointer file resolves to the triple, and to a real bin when it exists', () => {
    const home = makeHome();
    writeFileSync(join(home, 'current'), TRAVERSAL);
    const bin = installVersion(home, '0.3.13');

    expect(readCurrentVersion(home)).toBe('0.3.13');
    expect(readBinPath(home, '0.3.13')).toBe(bin);
  });

  test('the warm rebuilds the registry answer before it becomes argv and before it is cached', async () => {
    const home = makeHome();
    const exec = jest.fn(async (bin, args) => {
      if (bin === 'npm' && args[0] === 'view') return { ok: true, stdout: `"${TRAVERSAL}"\n` };
      if (bin === 'npm' && args[0] === 'install') {
        writePackage(args[2], '0.3.13');
        return { ok: true, stdout: 'added 1 package\n' };
      }
      return { ok: false, stdout: '' };
    });

    expect(await warmMcpHome(home, { exec, probe: jest.fn(async () => true), now: Date.now() }))
      .toBe(WARM_RESULTS.ADVANCED);

    const installArgs = exec.mock.calls.find(([, args]) => args[0] === 'install')[1];
    // The spec is an argv entry we execute; the prefix is a path we build.
    expect(installArgs).toContain(`@commonlyai/mcp@0.3.13`);
    expect(installArgs.join(' ')).not.toContain('..');
    expect(installArgs[2].startsWith(`${home}${sep}`)).toBe(true);
    // What was persisted is the triple too, so the cache cannot carry it onward.
    expect(JSON.parse(readFileSync(join(home, '.registry.json'), 'utf8')).version).toBe('0.3.13');
    expect(readCurrentVersion(home)).toBe('0.3.13');
    expect(existsSync(join(home, '0.3.13'))).toBe(true);
  });

  test('a reader that names a prerelease is not handed the stable build of its triple', () => {
    const home = makeHome();
    const stable = installVersion(home, '0.3.14');
    installVersion(home, '0.3.14-rc.1');

    // Positive control: the stable build IS readable under its own name, so a
    // null below is the refusal and not a broken fixture.
    expect(readBinPath(home, '0.3.14')).toBe(stable);
    // The rc name resolves to nothing rather than to 0.3.14's bin: rebuilding it
    // would hand a caller a DIFFERENT build on disk, which is the failure mode
    // that makes "normalise in the builder" the wrong shape here.
    expect(readBinPath(home, '0.3.14-rc.1')).toBeNull();
  });

  test('a prerelease-named dir is not the dir of its triple, for reading or for pruning', () => {
    const home = makeHome();
    const bin = installVersion(home, '0.3.13');
    installVersion(home, '0.3.14-rc.1');

    // Normalising the NAME here would point this read at a dir the caller never
    // mentioned, so the rc dir is ignored rather than mapped onto `0.3.14` — and
    // it is the newest triple-shaped name in the home, so ignoring it is the
    // difference between this answer and `0.3.14-rc.1`.
    expect(newestInstalledVersion(home)).toBe('0.3.13');
    // And a reader that names the rc build is handed nothing, not the stable
    // build of the same triple: this is a different build, on disk, right there.
    expect(readBinPath(home, '0.3.14-rc.1')).toBeNull();

    // The prune loop REMOVES what it names, which is why a name it would have to
    // normalise is a name it must not count: with the rc dir counted, `keep: 1`
    // makes the real 0.3.13 the candidate, and the count then deletes a build a
    // seat may be running.
    backdate(join(home, '0.3.13'));
    backdate(join(home, '0.3.14-rc.1'));

    const removed = pruneVersionDirs(home, '0.3.9', { keep: 1 });

    expect(removed).toEqual([]);
    expect(existsSync(join(home, '0.3.14-rc.1'))).toBe(true);
    expect(existsSync(join(home, '0.3.13'))).toBe(true);
    expect(readBinPath(home, '0.3.13')).toBe(bin);
  });

  test('the slot-2 bound is armed: a spec in another slot is never rewritten (Vera 74940)', () => {
    // `isShippedCommonlyMcpCommand` proves the package sits in slot 2 of a 3-arg
    // command, so no spawn can reach this — the bound is what makes the function
    // safe to read on its own, and this is the arm for it rather than an
    // argument from the shape check. Same string, both slots, opposite answers.
    const notTheShippedShape = ['@commonlyai/mcp@latest', '-y', 'something-else'];

    expect(pinShippedSpec(notTheShippedShape, '0.3.13')).toBe(notTheShippedShape);
    expect(pinShippedSpec(['npx', '-y', '@commonlyai/mcp@latest'], '0.3.13'))
      .toEqual(['npx', '-y', '@commonlyai/mcp@0.3.13']);
  });
});

/**
 * Qwen and Goose ask their harness for `--version` without blocking the
 * daemon's event loop, and ask once per binary (tested-version.js
 * probeVersion). The daemon hosts every seat and the loopback provider proxies
 * of their live turns in one process, so a synchronous probe stalled all of
 * them while a cold harness started. Real fake binaries, no child_process mock:
 * a synchronous probe of a binary that sleeps is what the timer test catches.
 */
import { EventEmitter } from 'node:events';
import {
  chmod, mkdir, mkdtemp, readFile, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as childProcess from 'node:child_process';
import { realpathSync } from 'node:fs';
import { jest } from '@jest/globals';
import qwen, { TESTED_QWEN_VERSIONS } from '../src/lib/adapters/qwen.js';
import goose, { TESTED_GOOSE_VERSIONS } from '../src/lib/adapters/goose.js';
import { meetsMinimumVersion, probeVersion } from '../src/lib/adapters/tested-version.js';

let root;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'version-probe-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

// A harness binary whose --version sleeps, answers, and counts every probe.
// `requireEnvFile` names a variable whose file the harness reads AFTER the
// sleep, as qwen reads its settings: a probe whose environment is torn down
// before the harness answers fails, and answers nothing.
const fakeHarness = async (name, version, sleepMs = 0, { dir = join(root, 'bin'), requireEnvFile = null } = {}) => {
  const binary = join(dir, name);
  const counter = join(root, `${name}-${dir.split('/').pop()}-probes.log`);
  await mkdir(dir, { recursive: true });
  await writeFile(binary, [
    `#!${process.execPath}`,
    'const fs = require("fs");',
    'if (process.argv.includes("--version")) {',
    `  fs.appendFileSync(${JSON.stringify(counter)}, "x");`,
    '  setTimeout(() => {',
    ...(requireEnvFile ? [`    fs.readFileSync(process.env[${JSON.stringify(requireEnvFile)}]);`] : []),
    `    process.stdout.write(${JSON.stringify(`${version}\n`)});`,
    `  }, ${sleepMs});`,
    '}',
    '',
  ].join('\n'));
  await chmod(binary, 0o755);
  return { binary, probes: async () => (await readFile(counter, 'utf8').catch(() => '')).length };
};

const fakeChild = (stdout) => () => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {};
  setTimeout(() => { proc.stdout.emit('data', Buffer.from(stdout)); proc.emit('close', 0); }, 5);
  return proc;
};

// The longest the event loop went without running a 20 ms timer while `run`
// ran. A synchronous probe of a binary that sleeps PROBE_MS holds the loop for
// at least that long. A loop that only runs slowly, as on a busy CI runner,
// still fires the timer within STALL_MS. Counting ticks failed there: 5 where
// 8 were expected, with nothing blocked.
const PROBE_MS = 400;
const STALL_MS = 300;
const longestStall = async (run) => {
  let last = Date.now();
  let longest = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 20);
  try { await run(); } finally {
    clearInterval(timer);
    longest = Math.max(longest, Date.now() - last);
  }
  return longest;
};

const qwenCtx = async (binary) => {
  const cwd = join(root, 'workspace');
  const keyFile = join(root, 'provider-key');
  await mkdir(cwd, { recursive: true });
  await writeFile(keyFile, 'upstream-secret', { mode: 0o600 });
  return {
    cwd, agentName: 'qwen-probe', runtimeToken: 'cm_agent_probe', instanceUrl: 'https://api.commonly.me',
    _binaryPath: binary, _platform: 'darwin', _wrapArgvWithSeatbelt: (argv) => argv,
    _spawnImpl: fakeChild('{"type":"result","result":"ok"}\n'),
    env: { PATH: '/usr/bin' },
    environment: {
      model: 'probe-model',
      provider: { id: 'local', baseURL: 'http://127.0.0.1:9/v1', keyFile },
      sandbox: { trust: 'public', mode: 'workspace' },
      mcp: [],
    },
  };
};

const gooseCtx = async (binary) => ({
  cwd: process.cwd(), agentName: 'goose-probe', runtimeToken: 'cm_agent_probe', instanceUrl: 'https://api.commonly.me',
  _binaryPath: binary,
  _spawnImpl: fakeChild(`${JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], metadata: { userVisible: true } } })}\n${JSON.stringify({ type: 'complete' })}\n`),
  env: { PATH: '/usr/bin' },
  environment: { model: 'probe-model', provider: (await qwenCtx(binary)).environment.provider, mcp: [] },
});

describe('qwen', () => {
  test('a timer keeps firing while a slow qwen answers --version', async () => {
    // The settings file lives in the probe home, so this also fails if that home
    // is removed before the probe answers (withProbeEnv must await it).
    const { binary } = await fakeHarness('qwen', TESTED_QWEN_VERSIONS[0], PROBE_MS, {
      requireEnvFile: 'QWEN_CODE_SYSTEM_SETTINGS_PATH',
    });
    const ctx = await qwenCtx(binary);
    let result;
    expect(await longestStall(async () => { result = await qwen.spawn('hi', ctx); })).toBeLessThan(STALL_MS);
    // A public seat refuses an unknown version, so a reply means the probe read 0.25.1.
    expect(result.text).toBe('ok');
  });

  test('a second turn on the same binary does not probe again', async () => {
    const { binary, probes } = await fakeHarness('qwen', TESTED_QWEN_VERSIONS[0]);
    for (let i = 0; i < 2; i += 1) {
      expect((await qwen.spawn('hi', await qwenCtx(binary))).text).toBe('ok');
    }
    expect(await probes()).toBe(1);
  });
});

describe('goose', () => {
  test('a timer keeps firing while a slow goose answers --version', async () => {
    const { binary } = await fakeHarness('goose', TESTED_GOOSE_VERSIONS[0], PROBE_MS);
    expect(await longestStall(async () => goose.spawn('hi', await gooseCtx(binary)))).toBeLessThan(STALL_MS);
  });

  test('a second turn on the same binary does not probe again', async () => {
    const { binary, probes } = await fakeHarness('goose', TESTED_GOOSE_VERSIONS[0]);
    for (let i = 0; i < 2; i += 1) {
      expect((await goose.spawn('hi', await gooseCtx(binary))).text).toBe('ok');
    }
    expect(await probes()).toBe(1);
  });

  test('a prerelease of a tested version is read in full, so it is not the tested version', async () => {
    const { binary } = await fakeHarness('goose', `goose ${TESTED_GOOSE_VERSIONS[0]}-rc.1`);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await goose.spawn('hi', await gooseCtx(binary))).text).toBe('ok');
      // The same check refuses a public seat; a private one says so and continues.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`installed ${TESTED_GOOSE_VERSIONS[0]}-rc.1 differs`));
    } finally { warn.mockRestore(); }
  });

  // CodeRabbit on #3430: the public seat refuses a prerelease of its tested version before anything spawns.
  test('a public seat refuses a prerelease of the tested version and spawns nothing', async () => {
    const { binary } = await fakeHarness('goose', `goose ${TESTED_GOOSE_VERSIONS[0]}-rc.1`);
    const spawned = jest.fn();
    const ctx = await gooseCtx(binary);
    const keyFile = join(root, 'goose-provider-key');
    await writeFile(keyFile, 'upstream-secret', { mode: 0o600 });
    await expect(goose.spawn('hi', {
      ...ctx,
      _spawnImpl: spawned,
      environment: {
        model: 'probe-model',
        provider: { id: 'local', baseURL: 'http://127.0.0.1:9/v1', keyFile },
        sandbox: { trust: 'public', mode: 'workspace' },
        mcp: [],
      },
    })).rejects.toThrow(`public seats refuse untested version ${TESTED_GOOSE_VERSIONS[0]}-rc.1`);
    expect(spawned).not.toHaveBeenCalled();
  });

  // CodeRabbit on #3430: only the whole version is read. Anything that would admit part of a longer string is unknown.
  test.each(['rc1', 'x', '.1', '+build', '-', '~rc1'])('a version with %j attached is unknown, not the tested version', async (tail) => {
    const { binary } = await fakeHarness('goose', `goose ${TESTED_GOOSE_VERSIONS[0]}${tail}`);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await goose.spawn('hi', await gooseCtx(binary))).text).toBe('ok');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('installed unknown differs'));
    } finally { warn.mockRestore(); }
  });

  test.each([['a leading v', (v) => `goose v${v}`], ['a longer version', (v) => `goose 2.${v}`], ['two parts', (v) => `goose ${v.split('.').slice(0, 2).join('.')}`]])(
    'a version with %s is unknown', async (_label, shape) => {
      const { binary } = await fakeHarness('goose', shape(TESTED_GOOSE_VERSIONS[0]));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect((await goose.spawn('hi', await gooseCtx(binary))).text).toBe('ok');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('installed unknown differs'));
      } finally { warn.mockRestore(); }
    },
  );
});

describe('a bare binary name', () => {
  // Private goose launches 'goose', and qwen falls back to 'qwen': names that
  // execFile resolves through PATH. The cache key has to follow the same PATH.
  const parse = (out) => String(out).trim().match(/\d+\.\d+\.\d+/)?.[0] || null;
  const inDir = async (dir, run) => {
    const before = process.cwd();
    process.chdir(dir);
    try { return await run(); } finally { process.chdir(before); }
  };

  test('a private goose turn with no _binaryPath reuses the cache on the second turn', async () => {
    const { probes } = await fakeHarness('goose', TESTED_GOOSE_VERSIONS[0]);
    for (let i = 0; i < 2; i += 1) {
      const ctx = await gooseCtx(undefined);
      delete ctx._binaryPath;
      ctx.env = { ...ctx.env, PATH: `${join(root, 'bin')}:/usr/bin` };
      expect((await goose.spawn('hi', ctx)).text).toBe('ok');
    }
    expect(await probes()).toBe(1);
  });

  test('a file named like the binary in the working directory is neither the key nor what runs', async () => {
    const onPath = await fakeHarness('harness', '1.2.3');
    const decoy = await fakeHarness('harness', '9.9.9', 0, { dir: join(root, 'cwd') });
    const cache = new Map();
    const ran = [];
    const execFileImpl = (cmd, ...rest) => { ran.push(cmd); return childProcess.execFile(cmd, ...rest); };
    const version = await inDir(join(root, 'cwd'), () => probeVersion('harness', {
      env: { PATH: join(root, 'bin') }, parse, cache, execFileImpl,
    }));
    expect(version).toBe('1.2.3');
    expect([...cache.keys()]).toEqual([realpathSync(onPath.binary)]);
    // The resolved real path is what executes, so a retarget between the key
    // and the run cannot swap the binary.
    expect(ran).toEqual([realpathSync(onPath.binary)]);
    expect(await decoy.probes()).toBe(0);
  });

  test('a bare name not on PATH is not cached, even when the working directory has one', async () => {
    await fakeHarness('cwd-only', '1.2.3', 0, { dir: join(root, 'cwd') });
    await mkdir(join(root, 'empty'));
    const cache = new Map();
    await inDir(join(root, 'cwd'), () => probeVersion('cwd-only', {
      env: { PATH: join(root, 'empty') }, parse, cache,
    }));
    expect(cache.size).toBe(0);
  });

  test('a launch with its own argv runs that argv, and is asked every time', async () => {
    const script = join(root, 'launcher.cjs');
    await writeFile(script, 'console.log(process.argv.slice(2).join(" ") === "--version" ? "1.2.3" : "wrong argv");\n');
    const cache = new Map();
    const ran = [];
    const execFileImpl = (cmd, args, ...rest) => { ran.push(args); return childProcess.execFile(cmd, args, ...rest); };
    const ask = () => probeVersion(process.execPath, {
      args: [script], env: {}, parse, cache, execFileImpl,
    });
    expect(await ask()).toBe('1.2.3');
    expect(await ask()).toBe('1.2.3');
    // The interpreter's path says nothing about which script it would run.
    expect(cache.size).toBe(0);
    expect(ran).toEqual([[script, '--version'], [script, '--version']]);
  });
});

// F262: a shim (asdf, mise, a wrapper script) never changes when the harness
// behind it does, so its mtime can't say the version moved. An entry ages out.
describe('a shim in front of the harness', () => {
  const parse = (out) => String(out).trim().match(/\d+\.\d+\.\d+/)?.[0] || null;

  test('a version that changes behind an unchanged shim is read again once the entry ages out', async () => {
    const current = join(root, 'current-version');
    await writeFile(current, '0.160.0\n');
    const shim = join(root, 'bin', 'codex');
    await mkdir(join(root, 'bin'), { recursive: true });
    await writeFile(shim, [
      `#!${process.execPath}`,
      `process.stdout.write(require("fs").readFileSync(${JSON.stringify(current)}, "utf8"));`,
      '',
    ].join('\n'));
    await chmod(shim, 0o755);
    const cache = new Map();
    let clock = 1_000_000;
    const ask = () => probeVersion(shim, { env: {}, parse, cache, now: () => clock });

    expect(await ask()).toBe('0.160.0');
    await writeFile(current, '0.149.1\n');
    clock += 60_000;
    expect(await ask()).toBe('0.160.0');
    clock += 5 * 60_000;
    expect(await ask()).toBe('0.149.1');
  });
});

describe('meetsMinimumVersion', () => {
  test.each([
    ['0.159.3', true],
    ['0.159.4', true],
    ['0.160.0', true],
    ['1.0.0', true],
    ['0.170.0-beta.2', true],
    ['0.159.2', false],
    ['0.158.9', false],
    ['0.159.3-alpha.1', false],
    ['0.159', false],
    ['0.159.3/../x', false],
    ['v0.159.3', false],
    ['unknown', false],
    ['', false],
    [null, false],
    [undefined, false],
  ])('%s against 0.159.3: %s', (version, meets) => {
    expect(meetsMinimumVersion(version, '0.159.3')).toBe(meets);
  });
});

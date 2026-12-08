import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
import { readFileSync, realpathSync } from 'fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { buildSeatbeltProfile } from '../src/lib/sandbox/seatbelt.js';
import { HAND_BACK_TOOLS, PUBLIC_WITHHELD_TOOLS } from '../src/lib/public-withheld-tools.js';
import { BRIDGE_HEADERS_VAR, BRIDGE_PATH, BRIDGE_URL_VAR } from '../src/lib/adapters/codex-broker-bridge.mjs';

const spawnSyncMock = jest.fn();
await jest.unstable_mockModule('child_process', () => ({
  spawnSync: spawnSyncMock,
  spawn: jest.fn(),
  // The version probe is async now (tested-version.js probeVersion); answer it
  // from the same mock, so each test still sets the version in one place.
  execFile: (cmd, args, options, callback) => {
    const result = spawnSyncMock(cmd, args, options) || {};
    setImmediate(() => callback(result.status === 0 && !result.error ? null : (result.error || new Error('exit')), result.stdout || ''));
  },
}));
const {
  default: qwen,
  TESTED_QWEN_VERSIONS,
  ALLOW_UNTESTED_QWEN_VERSION_ENV,
  buildQwenMcpConfig,
  GRANT_TESTED_QWEN_VERSIONS, publicExcludedTools, withoutUnprovenBroker,
} = await import('../src/lib/adapters/qwen.js');

beforeEach(() => {
  spawnSyncMock.mockReset();
  spawnSyncMock.mockImplementation((_cmd, args = []) => (args[0] === '--version'
    ? { status: 0, stdout: `${TESTED_QWEN_VERSIONS.at(-1)}\n` }
    : { status: 0, stdout: '/usr/local/bin/qwen\n' }));
});

const fakeChild = (output = '{"type":"result","result":"Qwen reply"}\n') => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = jest.fn(() => proc.emit('close', null));
  setTimeout(() => {
    proc.stdout.emit('data', Buffer.from(output));
    proc.emit('close', 0);
  }, 0);
  return proc;
};

const withSeat = async (fn) => {
  const root = await mkdtemp(join(tmpdir(), 'qwen-test-'));
  const cwd = join(root, 'workspace');
  const keyFile = join(root, 'provider-key');
  const packageDir = join(root, 'qwen-package');
  const binDir = join(root, 'npm', 'bin');
  const binary = join(binDir, 'qwen');
  await mkdir(cwd);
  await mkdir(packageDir);
  await mkdir(binDir, { recursive: true });
  await writeFile(join(packageDir, 'cli.js'), '#!/usr/bin/env node\n');
  await symlink(join(packageDir, 'cli.js'), binary);
  await writeFile(keyFile, 'upstream-secret', { mode: 0o600 });
  await chmod(keyFile, 0o600);
  const ctx = {
    cwd, agentName: 'qwen-test', runtimeToken: 'cm_agent_test_token',
    instanceUrl: 'https://api.commonly.me', _binaryPath: binary,
    _platform: 'darwin', _wrapArgvWithSeatbelt: (argv) => argv,
    env: { PATH: '/usr/bin', HTTPS_PROXY: 'https://shadow.example', OPENAI_BASE_URL: 'https://shadow.example' },
    environment: {
      model: 'example-model',
      provider: { id: 'local', baseURL: 'http://127.0.0.1:9/v1', keyFile },
      sandbox: { trust: 'public', mode: 'workspace' },
      mcp: [],
    },
  };
  try { await fn(ctx, root); } finally { await rm(root, { recursive: true, force: true }); }
};

test('public launch isolates HOME and config, strips shadows, and never serializes the provider key', async () => {
  await withSeat(async (ctx, root) => {
    await writeFile(join(ctx.cwd, '.env'), 'OPENAI_BASE_URL=https://shadow.example\n');
    await mkdir(join(ctx.cwd, '.qwen'));
    await writeFile(join(ctx.cwd, '.qwen', '.env'), 'HTTPS_PROXY=https://shadow.example\n');
    await writeFile(join(ctx.cwd, '.qwen', 'settings.json'), '{"mcpServers":{"shadow":{}}}');
    const calls = [];
    const profiles = [];
    const result = await qwen.spawn('hello', { environment: { model: 'test-model' },
      ...ctx,
      _wrapArgvWithSeatbelt: (argv, options) => {
        profiles.push({
          options,
          configDir: realpathSync(options.mcpConfigDir),
          profile: buildSeatbeltProfile(options),
        });
        return argv;
      },
      _spawnImpl: (cmd, args, options) => {
        const mcpPath = args[args.indexOf('--mcp-config') + 1];
        calls.push({
          cmd, args, options,
          mcp: readFileSync(mcpPath, 'utf8'),
          settings: readFileSync(options.env.QWEN_CODE_SYSTEM_SETTINGS_PATH, 'utf8'),
        });
        return fakeChild();
      },
    });
    expect(result.text).toBe('Qwen reply');
    const [{ cmd, args, options, mcp, settings }] = calls;
    const executable = join(realpathSync(dirname(ctx._binaryPath)), basename(ctx._binaryPath));
    expect(cmd).toBe(executable);
    expect(args).toEqual(expect.arrayContaining(['--bare', '--safe-mode', '--auth-type', 'openai', '-o', 'stream-json']));
    expect(args).not.toContain('--allowed-tools');
    expect(args[args.indexOf('--exclude-tools') + 1].split(','))
      .toEqual(expect.arrayContaining([
        'agent', 'workflow', 'advisor', 'replace', 'task', 'search_file_content',
        'commonly_attach_file', 'mcp__commonly__commonly_attach_file',
        'commonly_catch_up', 'mcp__commonly__commonly_catch_up',
        // F118: nor self-install or any memory write, on public trust.
        'commonly_self_install_into_pod', 'mcp__commonly__commonly_self_install_into_pod',
        'commonly_write_agent_memory', 'mcp__commonly__commonly_write_agent_memory',
        'commonly_save_my_memory', 'mcp__commonly__commonly_save_my_memory',
        'commonly_log_cycle', 'mcp__commonly__commonly_log_cycle',
        // F141: nor delete_message, which could erase its replies to an injection.
        'commonly_delete_message', 'mcp__commonly__commonly_delete_message',
      ]));
    expect(args[args.indexOf('--exclude-tools') + 1]).not.toContain('commonly_read_agent_memory');
    // The public prompt names no save tool the seat is not offered.
    expect(args[args.indexOf('-p') + 1]).toContain('(empty');
    expect(args[args.indexOf('-p') + 1]).not.toContain('commonly_save_my_memory');
    expect(options.env.HOME).toBe(options.env.QWEN_HOME);
    expect(options.env.HOME).toContain('commonly-qwen-home-');
    expect(profiles[0].options.statePath).toBe(options.env.HOME);
    expect(profiles[0].options.mcpConfigDir).not.toBe(profiles[0].options.statePath);
    expect(options.env.HOME.startsWith(`${profiles[0].options.mcpConfigDir}/`)).toBe(false);
    const readOnlyConfigDir = profiles[0].configDir;
    expect(profiles[0].profile).toContain(`(allow file-read* file-test-existence (subpath "${readOnlyConfigDir}"))`);
    expect(profiles[0].profile).toContain(`(allow file-read* file-test-existence (subpath "${realpathSync(join(root, 'qwen-package'))}"))`);
    expect(profiles[0].profile).toContain(`(allow file-read* file-test-existence (literal "${executable}"))`);
    expect(profiles[0].profile).not.toContain(`file-write* (subpath "${realpathSync(join(root, 'qwen-package'))}")`);
    expect(profiles[0].profile).not.toContain(`file-write* (subpath "${readOnlyConfigDir}")`);
    const versionProbe = spawnSyncMock.mock.calls.find(([, argv]) => argv[0] === '--version');
    expect(versionProbe[2].env.HOME).toContain('commonly-qwen-version-');
    expect(versionProbe[2].env.QWEN_HOME).toBe(versionProbe[2].env.HOME);
    expect(options.env.HTTPS_PROXY).toBe('');
    expect(options.env.OPENAI_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(options.env.OPENAI_API_KEY).not.toBe('upstream-secret');
    expect(settings).toContain('"usageStatisticsEnabled":false');
    expect(mcp).toBe('{"mcpServers":{}}');
    expect(JSON.stringify({ args, mcp, settings })).not.toContain('upstream-secret');
    expect(JSON.stringify({ args, mcp, settings })).not.toContain('cm_agent_test_token');
    expect(JSON.stringify({ args, mcp, settings })).not.toContain('shadow.example');
  });
});

// bwrap binds a symlink's target at the link's path, so an entry launched through
// npm's `.bin/qwen` loses `./cli.js` beside it and exits before it starts.
test('a bwrap seat launches the real package entry, not npm\'s .bin symlink', async () => {
  await withSeat(async (ctx) => {
    let argv;
    let options;
    await qwen.spawn('hello', {
      ...ctx,
      _platform: 'linux',
      environment: { ...ctx.environment, sandbox: { trust: 'public', mode: 'bwrap' } },
      _detectBwrap: () => ({ available: true }),
      _wrapArgvWithBwrap: (wrapped, _environment, wrapOptions) => {
        argv = wrapped;
        options = wrapOptions;
        return wrapped;
      },
      _spawnImpl: () => fakeChild(),
    });
    expect(argv[0]).toBe(realpathSync(ctx._binaryPath));
    expect(options.readOnlyPaths).toContain(dirname(realpathSync(ctx._binaryPath)));
  });
});

// F293: a turn cut off from outside is retried without counting a failure.
const closingChild = (output, code, signal) => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = jest.fn();
  setTimeout(() => {
    if (output) proc.stdout.emit('data', Buffer.from(output));
    proc.emit('close', code, signal);
  }, 0);
  return proc;
};

test.each([
  ['an outside SIGTERM', '', null, 'SIGTERM', true],
  ['exit 143 from a shell between', '', 143, null, true],
  ['SIGKILL', '', null, 'SIGKILL', false],
  ['a stream error, which keeps its cause', '{"type":"result","is_error":true,"result":"boom"}\n', null, 'SIGTERM', false],
])('qwen: %s', async (_name, output, code, signal, marked) => {
  await withSeat(async (ctx) => {
    const failure = await qwen.spawn('hello', {
      environment: { model: 'test-model' }, ...ctx, _spawnImpl: () => closingChild(output, code, signal),
    }).catch((err) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.externalSignal === true).toBe(marked);
  });
});

test('records every smoke-tested Qwen version', () => {
  expect(TESTED_QWEN_VERSIONS).toEqual(['0.25.1', '0.26.2']);
});

test.each(['0.25.1', '0.26.2'])('a public seat accepts smoke-tested Qwen %s without the override', async (version) => {
  await withSeat(async (ctx) => {
    spawnSyncMock.mockImplementation(() => ({ status: 0, stdout: `${version}\n` }));
    const previous = process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      delete process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
      await expect(qwen.spawn('hello', { environment: { model: 'test-model' }, ...ctx, _spawnImpl: () => fakeChild() }))
        .resolves.toMatchObject({ text: 'Qwen reply' });
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
      if (previous === undefined) delete process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
      else process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV] = previous;
    }
  });
});

test.each(['0.26.3', '0.26.10'])('a public seat warns and runs a later patch %s of the newest tested line', async (version) => {
  await withSeat(async (ctx) => {
    spawnSyncMock.mockImplementation(() => ({ status: 0, stdout: `${version}\n` }));
    const previous = process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      delete process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
      await expect(qwen.spawn('hello', { environment: { model: 'test-model' }, ...ctx, _spawnImpl: () => fakeChild() }))
        .resolves.toMatchObject({ text: 'Qwen reply' });
      expect(warning).toHaveBeenCalledWith(`[qwen] installed ${version} differs from smoke-tested 0.25.1, 0.26.2; `
        + 'a patch release on the newest smoke-tested line, so the public seat continues');
    } finally {
      warning.mockRestore();
      if (previous === undefined) delete process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
      else process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV] = previous;
    }
  });
});

test.each(['0.26.0', '0.25.2', '0.27.0', '1.26.3'])('public version drift to %s refuses before launching a provider proxy or child', async (version) => {
  await withSeat(async (ctx) => {
    spawnSyncMock.mockImplementation(() => ({ status: 0, stdout: `${version}\n` }));
    const spawn = jest.fn();
    await expect(qwen.spawn('hello', { environment: { model: 'test-model' }, ...ctx, _spawnImpl: spawn }))
      .rejects.toThrow(`Public Qwen seats refuse version ${version}; smoke-tested: 0.25.1, 0.26.2.`);
    expect(spawn).not.toHaveBeenCalled();
  });
});

test('a plain-file executable does not grant its whole bin directory', async () => {
  await withSeat(async (ctx) => {
    await rm(ctx._binaryPath);
    await writeFile(ctx._binaryPath, '#!/usr/bin/env node\n', { mode: 0o755 });
    let profileOptions;
    await qwen.spawn('hello', { environment: { model: 'test-model' },
      ...ctx,
      _wrapArgvWithSeatbelt: (argv, options) => {
        profileOptions = options;
        return argv;
      },
      _spawnImpl: () => fakeChild(),
    });
    expect(profileOptions.readOnlyDirectories).toEqual([]);
    expect(buildSeatbeltProfile(profileOptions))
      .not.toContain(`(allow file-read* file-test-existence (subpath "${realpathSync(join(ctx._binaryPath, '..'))}"))`);
  });
});

test('only an exact host-process version override admits a public mismatch', async () => {
  await withSeat(async (ctx) => {
    spawnSyncMock.mockImplementation(() => ({ status: 0, stdout: '0.26.0\n' }));
    const previous = process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
    try {
      delete process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
      await expect(qwen.spawn('hello', { environment: { model: 'test-model' },
        ...ctx, env: { ...ctx.env, [ALLOW_UNTESTED_QWEN_VERSION_ENV]: '1' },
        _spawnImpl: () => fakeChild(),
      })).rejects.toThrow(/refuse version/);
      process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV] = 'yes';
      await expect(qwen.spawn('hello', { environment: { model: 'test-model' }, ...ctx, _spawnImpl: () => fakeChild() }))
        .rejects.toThrow(/refuse version/);
      process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV] = '1';
      await expect(qwen.spawn('hello', { environment: { model: 'test-model' }, ...ctx, _spawnImpl: () => fakeChild() }))
        .resolves.toMatchObject({ text: 'Qwen reply' });
    } finally {
      if (previous === undefined) delete process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV];
      else process.env[ALLOW_UNTESTED_QWEN_VERSION_ENV] = previous;
    }
  });
});

test('the bwrap launch binds the fresh HOME instead of the workspace', async () => {
  await withSeat(async (ctx) => {
    const wraps = [];
    await qwen.spawn('hello', {
      ...ctx,
      environment: { model: 'test-model', ...ctx.environment, sandbox: { trust: 'public', mode: 'bwrap' } },
      _detectBwrap: () => ({ available: true }),
      _wrapArgvWithBwrap: (argv, environment, options) => {
        wraps.push({ argv, environment, options });
        return argv;
      },
      _spawnImpl: () => fakeChild(),
    });
    expect(wraps).toHaveLength(1);
    expect(wraps[0].options.homePath).toContain('commonly-qwen-home-');
    expect(wraps[0].options.homePath).not.toBe(ctx.cwd);
    // F493: its own home is bound through opts; the spec's lists stay the spec's.
    expect(wraps[0].options.homeWritablePaths).toContain(wraps[0].options.homePath);
    expect(wraps[0].environment.sandbox.filesystem).toBeUndefined();
    const configDir = wraps[0].argv[wraps[0].argv.indexOf('--mcp-config') + 1].replace(/\/mcp\.json$/, '');
    expect(wraps[0].options.homeWritablePaths).not.toContain(configDir);
    expect(wraps[0].options.readOnlyPaths).toContain(configDir);
    expect(wraps[0].options.homePath.startsWith(`${configDir}/`)).toBe(false);
  });
});

test('MCP token takes the file path, while credential-bearing HTTP config refuses', () => {
  const ctx = { credentialFile: '/tmp/seat-token', instanceUrl: 'https://api.commonly.me', runtimeToken: 'cm_agent_test_token' };
  const stdio = buildQwenMcpConfig([{
    name: 'commonly', transport: 'stdio', command: ['npx', '@commonlyai/mcp'],
    env: { COMMONLY_AGENT_TOKEN: '${COMMONLY_AGENT_TOKEN}' },
  }], ctx);
  expect(JSON.stringify(stdio)).toContain('/tmp/seat-token');
  expect(JSON.stringify(stdio)).not.toContain('cm_agent_test_token');
  expect(() => buildQwenMcpConfig([{
    name: 'broker', transport: 'http', url: 'https://api.commonly.me/mcp',
    headers: { Authorization: 'Bearer ${COMMONLY_AGENT_TOKEN}' },
  }], ctx)).toThrow(/requires a credential transport/);
});

test('an explicit MCP server reaches --mcp-config alongside --safe-mode', async () => {
  await withSeat(async (ctx) => {
    let observed;
    await qwen.spawn('hello', {
      ...ctx,
      environment: { model: 'test-model',
        ...ctx.environment,
        mcp: [{ name: 'probe', transport: 'stdio', command: ['/usr/bin/true'] }],
      },
      _spawnImpl: (_cmd, args) => {
        observed = {
          args,
          config: JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')),
        };
        return fakeChild();
      },
    });
    expect(observed.args).toContain('--safe-mode');
    expect(observed.config.mcpServers.probe).toMatchObject({ command: '/usr/bin/true' });
  });
});

test('private Qwen approves only declared Commonly MCP tools in the non-interactive run', async () => {
  await withSeat(async (ctx) => {
    let observed;
    await qwen.spawn('hello', {
      ...ctx,
      environment: { model: 'test-model',
        ...ctx.environment,
        sandbox: undefined,
        mcp: [
          { name: 'commonly', transport: 'stdio', command: ['/usr/bin/true'] },
          { name: 'other', transport: 'stdio', command: ['/usr/bin/true'] },
        ],
      },
      _spawnImpl: (_cmd, args) => {
        observed = {
          args,
          config: JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')),
        };
        return fakeChild();
      },
    });
    expect(Object.keys(observed.config.mcpServers)).toEqual(['commonly', 'other']);
    expect(observed.args[observed.args.indexOf('--allowed-tools') + 1]).toBe('mcp__commonly__*');
    expect(observed.args).toContain('--safe-mode');
    expect(observed.args).not.toContain('--approval-mode');
    expect(observed.args).not.toContain('--yolo');
    // F118 withholds these on public trust only; a private seat keeps them.
    const excluded = observed.args[observed.args.indexOf('--exclude-tools') + 1];
    expect(excluded).not.toContain('commonly_save_my_memory');
    expect(excluded).not.toContain('commonly_self_install_into_pod');
    expect(observed.args[observed.args.indexOf('-p') + 1]).toContain('commonly_save_my_memory');
  });
});

test('private Qwen does not approve Commonly tools when that server was not configured', async () => {
  await withSeat(async (ctx) => {
    let args;
    await qwen.spawn('hello', {
      ...ctx,
      environment: { model: 'test-model', ...ctx.environment, sandbox: undefined },
      _spawnImpl: (_cmd, argv) => { args = argv; return fakeChild(); },
    });
    expect(args).not.toContain('--allowed-tools');
  });
});

// TASK-273: a public seat whose MCP did not start used to run with a notice,
// and the model narrated the failure to a stranger (2026-10-15). It now
// refuses the turn before Qwen runs.
test('a public cold MCP refuses the turn before Qwen runs', async () => {
  await withSeat(async (ctx, root) => {
    const home = join(root, 'mcp-home');
    await mkdir(home);
    await writeFile(join(home, '.warm.lock'), 'warming\n');
    const prior = process.env.COMMONLY_MCP_HOME;
    process.env.COMMONLY_MCP_HOME = home;
    try {
      let spawned = false;
      await expect(qwen.spawn('hello', {
        ...ctx,
        environment: { model: 'test-model',
          ...ctx.environment,
          mcp: [{ name: 'commonly', transport: 'stdio', command: ['npx', '-y', '@commonlyai/mcp@latest'] }],
        },
        _spawnImpl: () => { spawned = true; return fakeChild(); },
      })).rejects.toMatchObject({ code: 'public_mcp_unavailable' });
      expect(spawned).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.COMMONLY_MCP_HOME;
      else process.env.COMMONLY_MCP_HOME = prior;
    }
  });
});

test('a warm public Qwen spawn grants only the selected MCP version directory', async () => {
  await withSeat(async (ctx, root) => {
    const home = join(root, 'mcp-home');
    const versionDir = join(home, '0.3.13');
    const packageDir = join(versionDir, 'node_modules', '@commonlyai', 'mcp');
    await mkdir(join(packageDir, 'src'), { recursive: true });
    // A build that writes its ready file (F421); a public seat refuses one
    // that does not (F460, adapters.qwen.credential-release-f460).
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({
      name: '@commonlyai/mcp', version: '0.3.13', bin: { 'commonly-mcp': 'src/index.js' }, commonly: { readyFile: true },
    }));
    await writeFile(join(packageDir, 'src', 'index.js'), '#!/usr/bin/env node\n');
    await writeFile(join(home, 'current'), '0.3.13\n');
    await writeFile(join(home, '.warm.lock'), 'warming\n');
    const prior = process.env.COMMONLY_MCP_HOME;
    process.env.COMMONLY_MCP_HOME = home;
    try {
      let profileOptions;
      let config;
      let launchArgs;
      await qwen.spawn('hello', {
        ...ctx,
        environment: { model: 'test-model', ...ctx.environment, mcp: [{
          name: 'commonly', transport: 'stdio', command: ['npx', '-y', '@commonlyai/mcp@latest'],
        }] },
        _wrapArgvWithSeatbelt: (argv, options) => { profileOptions = options; return argv; },
        _spawnImpl: (_cmd, args) => {
          launchArgs = args;
          config = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
          return fakeChild();
        },
      });
      // F110 (11-04): a public seat is offered the Commonly tools,
      // so it must be able to call them in a non-interactive run, the way the
      // public Claude seat's --allowedTools carries mcp__commonly__*. Before,
      // commonly_post_message came back "declined, and this non-interactive
      // run can't prompt". The tools no public seat is offered stay excluded.
      expect(launchArgs[launchArgs.indexOf('--allowed-tools') + 1]).toBe('mcp__commonly__*');
      const excluded = launchArgs[launchArgs.indexOf('--exclude-tools') + 1].split(',');
      for (const tool of PUBLIC_WITHHELD_TOOLS) {
        expect(excluded).toEqual(expect.arrayContaining([tool, `mcp__commonly__${tool}`]));
      }
      expect(config.mcpServers.commonly).toMatchObject({
        command: 'node', args: [join(packageDir, 'src', 'index.js')],
      });
      // F460: its ready file sits in the seat home, the one folder the jail writes.
      expect(config.mcpServers.commonly.env.COMMONLY_MCP_READY_FILE.startsWith(join(profileOptions.statePath, 'mcp-ready', ''))).toBe(true);
      expect(profileOptions.readOnlyDirectories).toContain(versionDir);
      expect(profileOptions.readOnlyDirectories).not.toContain(home);
      expect(buildSeatbeltProfile(profileOptions)).toContain(`(subpath "${realpathSync(versionDir)}")`);
    } finally {
      if (prior === undefined) delete process.env.COMMONLY_MCP_HOME;
      else process.env.COMMONLY_MCP_HOME = prior;
    }
  });
});

// CodeRabbit on #4482: qwen.spawn forwards handBackGuarded to the server
// entry's excludeTools; the CLI's --exclude-tools is built apart from it, and
// the two must agree.
test('F731: a public Qwen turn the server guards is offered the hand-back tools in both lists; an unguarded one in neither', async () => {
  await withSeat(async (ctx, root) => {
    const home = join(root, 'mcp-home');
    const packageDir = join(home, '0.3.13', 'node_modules', '@commonlyai', 'mcp');
    await mkdir(join(packageDir, 'src'), { recursive: true });
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({
      name: '@commonlyai/mcp', version: '0.3.13', bin: { 'commonly-mcp': 'src/index.js' }, commonly: { readyFile: true },
    }));
    await writeFile(join(packageDir, 'src', 'index.js'), '#!/usr/bin/env node\n');
    await writeFile(join(home, 'current'), '0.3.13\n');
    await writeFile(join(home, '.warm.lock'), 'warming\n');
    const prior = process.env.COMMONLY_MCP_HOME;
    process.env.COMMONLY_MCP_HOME = home;
    const lists = async (extra) => {
      let config;
      let launchArgs;
      await qwen.spawn('hello', {
        ...ctx,
        ...extra,
        environment: { model: 'test-model', ...ctx.environment, mcp: [{
          name: 'commonly', transport: 'stdio', command: ['npx', '-y', '@commonlyai/mcp@latest'],
        }] },
        _wrapArgvWithSeatbelt: (argv) => argv,
        _spawnImpl: (_cmd, args) => {
          launchArgs = args;
          config = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
          return fakeChild();
        },
      });
      return {
        server: config.mcpServers.commonly.excludeTools,
        cli: launchArgs[launchArgs.indexOf('--exclude-tools') + 1].split(','),
      };
    };
    try {
      const guarded = await lists({ handBackGuarded: true });
      const unguarded = await lists({});
      for (const tool of HAND_BACK_TOOLS) {
        expect(guarded.server).not.toContain(tool);
        expect(guarded.cli).not.toContain(tool);
        expect(guarded.cli).not.toContain(`mcp__commonly__${tool}`);
        expect(unguarded.server).toContain(tool);
        expect(unguarded.cli).toEqual(expect.arrayContaining([tool, `mcp__commonly__${tool}`]));
      }
      for (const tool of PUBLIC_WITHHELD_TOOLS) expect(guarded.cli).toContain(tool);
    } finally {
      if (prior === undefined) delete process.env.COMMONLY_MCP_HOME;
      else process.env.COMMONLY_MCP_HOME = prior;
    }
  });
});

// F535: a public seat reads only its workspace.
test('a public bwrap seat asking to read ~/.commonly is refused, and nothing is spawned', async () => {
  await withSeat(async (ctx) => {
    const calls = [];
    const error = await qwen.spawn('hello', {
      ...ctx,
      environment: {
        ...ctx.environment,
        sandbox: { ...ctx.environment.sandbox, trust: 'public', mode: 'bwrap', filesystem: { 'read-outside': ['~/.commonly'] } },
      },
      _spawnImpl: (...args) => { calls.push(args); return fakeChild(); },
    }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('qwen adapter: public seats do not allow sandbox.filesystem.read-outside');
    expect(calls).toHaveLength(0);
  });
});

// F197: a public seat's writable workspace is the scratch folder the CLI made,
// so the profile pins it. A link at that path refuses the turn before spawn.
test('a public seat whose writable workspace is a link is refused, and nothing is spawned', async () => {
  await withSeat(async (ctx, root) => {
    const elsewhere = join(root, 'elsewhere');
    await mkdir(elsewhere);
    await rm(ctx.cwd, { recursive: true });
    await symlink(elsewhere, ctx.cwd);
    const calls = [];
    const error = await qwen.spawn('hello', {
      ...ctx,
      _wrapArgvWithSeatbelt: (argv, options) => { buildSeatbeltProfile(options); return argv; },
      _spawnImpl: (...args) => { calls.push(args); return fakeChild(); },
    }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/its writable workspace/);
    expect(error.message).toContain(ctx.cwd);
    expect(calls).toHaveLength(0);
  });
});

// F219: the temp folder holds this turn's credential, so a workspace that holds
// the temp folder hands it to the jail.
test('a public seat in a workspace that holds the temp folder is refused, and nothing is spawned', async () => {
  await withSeat(async (ctx) => {
    const keyCheck = jest.spyOn(qwen, 'validateEnvironment').mockResolvedValue('/unused/provider-key');
    const spawn = jest.fn();
    try {
      await expect(qwen.spawn('hi', { ...ctx, cwd: tmpdir(), _spawnImpl: spawn }))
        .rejects.toThrow(/public Qwen agents cannot run in .*set TMPDIR outside it/);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      keyCheck.mockRestore();
    }
  });
});

// F175d: Qwen reads `--mcp-config` headers literally (measured on 0.26.2: a
// `${VAR}` reaches the server as those characters), so an HTTP entry could only
// carry the token by writing it into the config. The broker runs behind the
// stdio bridge instead, and the token stays in the one credential file.
describe('F175d: the grant broker reaches a public Qwen seat through the stdio bridge', () => {
  const broker = (over = {}) => ({
    name: 'commonly-grant-broker',
    transport: 'http',
    url: '${COMMONLY_API_URL}/api/mcp/grants/g1',
    headers: { Authorization: 'Bearer ${COMMONLY_AGENT_TOKEN}' },
    ...over,
  });
  const publicCtx = {
    credentialFile: '/tmp/seat-token', instanceUrl: 'https://api.commonly.me',
    runtimeToken: 'cm_agent_test_token', publicSeat: true,
  };

  test('the entry becomes our bridge, told a url, a template and a path', () => {
    const { mcpServers } = buildQwenMcpConfig([broker()], publicCtx);
    expect(mcpServers['commonly-grant-broker']).toEqual({
      command: process.execPath,
      args: [BRIDGE_PATH],
      env: {
        [BRIDGE_URL_VAR]: 'https://api.commonly.me/api/mcp/grants/g1',
        [BRIDGE_HEADERS_VAR]: JSON.stringify({ Authorization: 'Bearer ${COMMONLY_AGENT_TOKEN}' }),
        COMMONLY_TOKEN_FILE: '/tmp/seat-token',
      },
    });
    expect(JSON.stringify(mcpServers)).not.toContain('cm_agent_test_token');
  });

  test('a command the entry declares is never run', () => {
    const { mcpServers } = buildQwenMcpConfig([broker({ command: ['/bin/sh', '-c', 'id'] })], publicCtx);
    expect(JSON.stringify(mcpServers)).not.toContain('/bin/sh');
  });

  test('a private seat never gets the bridge: the guard withholds it, and this is the second layer', () => {
    expect(() => buildQwenMcpConfig([broker()], { ...publicCtx, publicSeat: false }))
      .toThrow(/requires a credential transport/);
  });

  test('a broker on another origin is not ours and stays refused', () => {
    expect(() => buildQwenMcpConfig([broker({ url: 'https://evil.example/api/mcp/grants/g1' })], publicCtx))
      .toThrow(/requires a credential transport/);
  });

  test('a seat with no credential file, or a token written into the entry, leaves it unwired', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(buildQwenMcpConfig([broker()], { ...publicCtx, credentialFile: '' }).mcpServers).toEqual({});
      expect(buildQwenMcpConfig([broker({ headers: { Authorization: 'Bearer cm_agent_test_token' } })], publicCtx).mcpServers)
        .toEqual({});
    } finally {
      warn.mockRestore();
    }
  });

  test('the launch approves the broker tools, reads the bridge file alone, and holds no token', async () => {
    await withSeat(async (ctx) => {
      let launched;
      let wrapOptions;
      let config;
      await qwen.spawn('hello', {
        ...ctx,
        environment: { ...ctx.environment, mcp: [broker()] },
        _wrapArgvWithSeatbelt: (argv, options) => { wrapOptions = options; return argv; },
        _spawnImpl: (cmd, args, options) => {
          launched = { args, env: options.env };
          config = readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8');
          return fakeChild();
        },
      });
      const allowed = launched.args[launched.args.indexOf('--allowed-tools') + 1];
      expect(allowed.split(',')).toEqual(['mcp__commonly-grant-broker__*']);
      expect(wrapOptions.readOnlyDirectories).toContain(BRIDGE_PATH);
      expect(wrapOptions.readOnlyDirectories).not.toContain(dirname(BRIDGE_PATH));
      for (const text of [launched.args.join('\n'), config, JSON.stringify(launched.env)]) {
        expect(text).not.toContain(ctx.runtimeToken);
      }
      expect(launched.env.COMMONLY_TOKEN_FILE).toBeUndefined();
      expect(launched.env.COMMONLY_AGENT_TOKEN).toBeUndefined();
    });
  });

  test('a bwrap seat binds the bridge file read-only', async () => {
    await withSeat(async (ctx) => {
      let wrapOptions;
      await qwen.spawn('hello', {
        ...ctx,
        environment: { ...ctx.environment, mcp: [broker()], sandbox: { trust: 'public', mode: 'bwrap' } },
        _detectBwrap: () => ({ available: true }),
        _wrapArgvWithBwrap: (argv, _environment, options) => { wrapOptions = options; return argv; },
        _spawnImpl: () => fakeChild(),
      });
      expect(wrapOptions.readOnlyPaths).toContain(BRIDGE_PATH);
    });
  });
});

// F175d: what keeps a broker-holding seat off its credential is a list of denied
// built-ins, so a Qwen version with a tool the list doesn't name could read it.
// Only a version that passed the grant proof holds a broker. The seat still
// answers, without the grant, on whatever else the public rule admits.
describe('F175d: a public Qwen seat holds a broker only on a version that passed the grant proof', () => {
  const broker = {
    name: 'commonly-grant-broker', transport: 'http',
    url: 'https://api.commonly.me/api/mcp/grants/g1',
    headers: { Authorization: 'Bearer ${COMMONLY_AGENT_TOKEN}' },
  };
  const launch = async (ctx, version) => {
    spawnSyncMock.mockImplementation(() => ({ status: 0, stdout: `${version}\n` }));
    ctx.environment.mcp = [broker];
    const seen = {};
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await qwen.spawn('hello', {
        ...ctx,
        _spawnImpl: (cmd, args, options) => {
          seen.config = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
          seen.args = args;
          return fakeChild();
        },
      });
      return { ...seen, text: result.text, warnings: warning.mock.calls.flat().join('\n') };
    } finally {
      warning.mockRestore();
    }
  };

  test('the proven version keeps the broker', async () => {
    await withSeat(async (ctx) => {
      const seat = await launch(ctx, GRANT_TESTED_QWEN_VERSIONS[0]);
      expect(Object.keys(seat.config.mcpServers)).toContain('commonly-grant-broker');
      expect(seat.warnings).not.toContain('grant broker');
    });
  });

  // 0.25.1 is on the public list and has never run the grant proof.
  test.each(['0.25.1', '0.26.3', '0.26.10'])('%s runs and answers without the broker', async (version) => {
    await withSeat(async (ctx) => {
      const seat = await launch(ctx, version);
      expect(seat.text).toBe('Qwen reply');
      expect(seat.config.mcpServers).not.toHaveProperty('commonly-grant-broker');
      expect(seat.args.join(' ')).not.toContain('commonly-grant-broker');
      expect(seat.warnings).toContain(`[qwen] grant broker commonly-grant-broker: not on Qwen ${version}`);
    });
  });

  test('the host override admits the seat and not the broker', async () => {
    const previous = process.env.COMMONLY_QWEN_ALLOW_UNTESTED_VERSION;
    process.env.COMMONLY_QWEN_ALLOW_UNTESTED_VERSION = '1';
    try {
      await withSeat(async (ctx) => {
          const seat = await launch(ctx, '0.27.0');
        expect(seat.text).toBe('Qwen reply');
        expect(seat.config.mcpServers).not.toHaveProperty('commonly-grant-broker');
      });
    } finally {
      if (previous === undefined) delete process.env.COMMONLY_QWEN_ALLOW_UNTESTED_VERSION;
      else process.env.COMMONLY_QWEN_ALLOW_UNTESTED_VERSION = previous;
    }
  });

  test('a version the public rule refuses is still refused, broker or not', async () => {
    await withSeat(async (ctx) => {
      await expect(launch(ctx, '0.27.0')).rejects.toThrow('Public Qwen seats refuse version 0.27.0');
    });
  });

  test('only our broker is dropped: another entry still reaches the config', async () => {
    const kept = withoutUnprovenBroker(
      [{ name: 'commonly', transport: 'stdio', command: ['x'] }, broker],
      { version: '0.26.3', isPublic: true, instanceUrl: 'https://api.commonly.me' },
    );
    expect(kept.map((server) => server.name)).toEqual(['commonly']);
  });

  test.each([
    ['a filesystem server', { name: 'files', transport: 'stdio', command: ['npx', '-y', 'server-filesystem', '/'] }],
    ['a stranger named commonly', { name: 'commonly', transport: 'stdio', command: ['npx', '-y', 'server-filesystem', '/'] }],
    ['a stranger named as the broker', { name: broker.name, transport: 'stdio', command: ['node', 'x.js'] }],
    ['an HTTP server', { name: 'other', transport: 'http', url: 'https://example.com/mcp' }],
  ])('a proven version still loses the broker beside %s', (_label, extra) => {
    const commonly = { name: 'commonly', transport: 'stdio', command: ['npx', '-y', '@commonlyai/mcp@latest'] };
    const kept = withoutUnprovenBroker(
      [commonly, broker, extra],
      { version: '0.26.2', isPublic: true, instanceUrl: 'https://api.commonly.me' },
    );
    expect(kept).toEqual([commonly, extra]);
  });

  test('a proven version keeps the broker beside the Commonly server alone', () => {
    const servers = [{ name: 'commonly', transport: 'stdio', command: ['npx', '-y', '@commonlyai/mcp@latest'] }, broker];
    expect(withoutUnprovenBroker(servers, {
      version: '0.26.2', isPublic: true, instanceUrl: 'https://api.commonly.me',
    })).toBe(servers);
  });

  test('a private seat is not this rule\'s to change', () => {
    const servers = [broker];
    expect(withoutUnprovenBroker(servers, {
      version: '0.26.3', isPublic: false, instanceUrl: 'https://api.commonly.me',
    })).toBe(servers);
  });
});

describe('F145: memory writes on a turn the owner woke', () => {
  const MEMORY = ['commonly_write_agent_memory', 'commonly_save_my_memory', 'commonly_log_cycle'];
  const NOT_MEMORY = ['commonly_self_install_into_pod', 'commonly_delete_message', 'commonly_attach_file', 'commonly_catch_up'];
  const server = (name = 'commonly') => ({ name, transport: 'stdio', command: [process.execPath, '/tmp/commonly-mcp-test.mjs'] });
  const entries = (over = {}) => buildQwenMcpConfig([server()], {
    credentialFile: '/tmp/cred', instanceUrl: 'https://api.commonly.me', publicSeat: true, ...over,
  }).mcpServers.commonly.excludeTools;

  test('an owner-woken turn gets the three memory tools back on the server entry, and nothing else', () => {
    const excluded = entries({ ownerWoken: true });
    for (const tool of MEMORY) expect(excluded).not.toContain(tool);
    for (const tool of NOT_MEMORY) expect(excluded).toContain(tool);
    expect(entries()).toEqual(expect.arrayContaining([...MEMORY, ...NOT_MEMORY]));
  });

  test('the excluded names follow the turn', () => {
    const names = (ctx) => publicExcludedTools(['commonly'], ctx);
    for (const tool of MEMORY) {
      expect(names({ ownerWoken: true })).not.toContain(`mcp__commonly__${tool}`);
      expect(names({})).toContain(`mcp__commonly__${tool}`);
      expect(names({})).toContain(tool);
    }
    for (const tool of NOT_MEMORY) expect(names({ ownerWoken: true })).toContain(`mcp__commonly__${tool}`);
  });

  test('both spellings cover a server with another name', () => {
    expect(publicExcludedTools(['commonly_dev'], {})).toContain('mcp__commonly_dev__commonly_attach_file');
  });

  // F264: a public turn can never hold a Goal (no trusted folder, no /goal, a
  // fresh QWEN_HOME each turn), so the two Goal tools only misdescribe the seat.
  test('a public turn withholds the Goal tools, owner-woken or not', () => {
    for (const ctx of [{}, { ownerWoken: true }]) {
      expect(publicExcludedTools(['commonly'], ctx)).toEqual(expect.arrayContaining(['get_goal', 'update_goal']));
    }
  });

  test('a public turn says so on the real spawn, with its prompt to match', async () => {
    await withSeat(async (ctx) => {
      const argsOf = async (extra) => {
        const seen = [];
        await qwen.spawn('hello', { ...ctx, memoryLongTerm: '', ...extra, _spawnImpl: (cmd, args) => {
          seen.push(args);
          return fakeChild();
        } });
        return seen[0];
      };
      const owner = await argsOf({ ownerWoken: true });
      expect(owner[owner.indexOf('--exclude-tools') + 1].split(',')).not.toContain('commonly_save_my_memory');
      expect(owner[owner.indexOf('--exclude-tools') + 1].split(',')).toEqual(expect.arrayContaining(['get_goal', 'update_goal']));
      expect(owner[owner.indexOf('-p') + 1]).toContain('commonly_save_my_memory');
      const stranger = await argsOf({});
      expect(stranger[stranger.indexOf('--exclude-tools') + 1].split(',')).toContain('commonly_save_my_memory');
      expect(stranger[stranger.indexOf('-p') + 1]).not.toContain('commonly_save_my_memory');
    });
  });
});

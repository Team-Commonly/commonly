/**
 * adapters.codex.microvm.test.mjs: a public Codex seat inside the opt-in
 * microVM sandbox on native Windows (docs/cli/microvm-sandbox.md).
 *
 * Held to the same invariants as the claude adapter's microVM turn
 * (sandbox.microvm-mode.test.mjs):
 *   1. Flag off, nothing about Codex moves on any platform. Flag on, a public
 *      seat on win32 resolves to 'microvm' whatever access it declared.
 *   2. Fail closed: WHP, msb, a provider key, an unprepared turn, grants and
 *      foreign MCP servers each refuse, and nothing spawns.
 *   3. The fence is the shared one, the provider key and the seat token never
 *      reach the guest, and the guest's MCP entry declares its env table.
 *
 * Nothing here boots a VM; this Mac has no WHP, so the platform and the probe
 * are injected. cli-microsandbox-windows.yml boots one and runs a real turn.
 */
import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

await jest.unstable_mockModule('child_process', () => ({
  spawnSync: jest.fn(),
  spawn: jest.fn(),
}));

const { spawnSync } = await import('child_process');
const { resolveCodexSandboxMode } = await import('../src/lib/sandbox/mode.js');
const { validateEnvironmentSpec } = await import('../src/lib/environment.js');
const { hostSandboxRefusal } = await import('../src/lib/sandbox/host-check.js');
const microsandbox = await import('../src/lib/sandbox/microsandbox.js');
const codexModule = await import('../src/lib/adapters/codex.js');

// The start check's dry turn is a microVM turn too (F796): it has tests of its
// own below, so every other turn here passes a check that lets it through.
const codex = {
  ...codexModule.default,
  spawn: (prompt, ctx) => codexModule.default.spawn(prompt, { _checkOfferedTools: async () => {}, ...ctx }),
};
const {
  GUEST_CODEX_HOME_KEPT, MICROVM_REPLY_MAX_BYTES, microvmGuestCodexConfig, microvmHostMcpConfig, microvmToolCheckEnv,
} = codexModule;
const {
  GUEST_CODEX, GUEST_CODEX_VERSION, GUEST_HOME, GUEST_HOST, GUEST_TURN_DIR, MICROVM_FLAG_ENV, microvmSeatHome,
  startMicrovmTurn,
} = microsandbox;
const {
  PUBLIC_CODEX_TOOLS_CODE, TOOL_CHECK_KEY, publicCodexToolsError,
} = await import('../src/lib/adapters/codex-tool-probe.js');

const FLAG_ON = { [MICROVM_FLAG_ENV]: '1' };

const withFlag = async (value, fn) => {
  const before = process.env[MICROVM_FLAG_ENV];
  if (value === undefined) delete process.env[MICROVM_FLAG_ENV];
  else process.env[MICROVM_FLAG_ENV] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[MICROVM_FLAG_ENV];
    else process.env[MICROVM_FLAG_ENV] = before;
  }
};

// ── 1. resolution ───────────────────────────────────────────────────────────

describe('resolveCodexSandboxMode', () => {
  test.each([undefined, 'workspace', 'read-only'])('flag off, a public seat keeps its own access (%s) everywhere', (mode) => {
    for (const platform of ['win32', 'darwin', 'linux']) {
      for (const env of [{}, { [MICROVM_FLAG_ENV]: '0' }, { [MICROVM_FLAG_ENV]: 'true' }]) {
        expect(resolveCodexSandboxMode({ trust: 'public', mode }, platform, env)).toBe(mode ?? 'workspace');
      }
    }
  });

  test.each([undefined, 'workspace', 'read-only'])('flag on, a public win32 seat resolves to microvm whatever it declared (%s)', (mode) => {
    expect(resolveCodexSandboxMode({ trust: 'public', mode }, 'win32', FLAG_ON)).toBe('microvm');
  });

  test('a legacy internal declaration reads as public', () => {
    expect(resolveCodexSandboxMode({ trust: 'internal' }, 'win32', FLAG_ON)).toBe('microvm');
  });

  test('the flag changes nothing off Windows, nor for a seat that is not public', () => {
    expect(resolveCodexSandboxMode({ trust: 'public' }, 'darwin', FLAG_ON)).toBe('workspace');
    expect(resolveCodexSandboxMode({ trust: 'public', mode: 'read-only' }, 'linux', FLAG_ON)).toBe('read-only');
    expect(resolveCodexSandboxMode({ trust: 'private' }, 'win32', FLAG_ON)).toBeNull();
    expect(resolveCodexSandboxMode(undefined, 'win32', FLAG_ON)).toBeNull();
  });

  test('the default env is the process environment', async () => {
    await withFlag('1', () => expect(resolveCodexSandboxMode({ trust: 'public' }, 'win32')).toBe('microvm'));
    await withFlag(undefined, () => expect(resolveCodexSandboxMode({ trust: 'public' }, 'win32')).toBe('workspace'));
  });

  test('microvm stays host-resolved: an environment naming it still fails validation', () => {
    expect(validateEnvironmentSpec({ version: 1, sandbox: { trust: 'public', mode: 'microvm' } }).ok).toBe(false);
  });
});

describe('the run-time host check for a public Codex seat on win32', () => {
  const check = (extra) => hostSandboxRefusal({
    environment: { sandbox: { trust: 'public' } },
    adapterName: 'codex',
    platform: 'win32',
    detectBwrap: () => { throw new Error('not consulted'); },
    ...extra,
  });

  test('with the flag and WHP it passes', () => {
    expect(check({ env: FLAG_ON, detectWhp: () => ({ available: true }) })).toBeNull();
  });

  test('with a declared mode it passes too: microvm, never Codex\'s own Windows sandbox', () => {
    for (const mode of ['workspace', 'read-only']) {
      expect(check({
        environment: { sandbox: { trust: 'public', mode } }, env: FLAG_ON, detectWhp: () => ({ available: true }),
      })).toBeNull();
    }
  });

  test('without WHP it refuses with the command to turn it on', () => {
    expect(check({ env: FLAG_ON, detectWhp: () => ({ available: false, error: 'WinHvPlatform.dll is missing' }) }))
      .toMatch(/Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform/);
  });

  test('flag off, the Windows refusal is exactly as before', () => {
    const refusal = check({ env: {}, detectWhp: () => { throw new Error('not consulted'); } });
    expect(refusal).toMatch(/Codex can't enforce a sandbox on Windows/);
  });

  test('a seat with no public trust is untouched by the flag', () => {
    expect(check({
      environment: {}, env: FLAG_ON, hostUnconfined: true, detectWhp: () => { throw new Error('not consulted'); },
    })).toBeNull();
    expect(check({ environment: {}, env: FLAG_ON, detectWhp: () => { throw new Error('not consulted'); } }))
      .toMatch(/Codex can't enforce a sandbox on Windows/);
  });
});

// ── 2 and 3. the adapter's turn ─────────────────────────────────────────────

const HOST_KEY = 'sk-test-fake-codex-host-key';
const SEAT_TOKEN = 'cm_agent_test_fake_seat_token';
const PROXY_TOKEN = 'per-turn-proxy-token-codex-microvm';
// A real loopback listener on the proxy's port, so the bridge's listen(0) can
// never be handed it (F614).
const proxyPortHolder = net.createServer();
await new Promise((resolve, reject) => {
  proxyPortHolder.once('error', reject);
  proxyPortHolder.listen(0, '127.0.0.1', resolve);
});
const PROXY_PORT = proxyPortHolder.address().port;
afterAll(() => new Promise((resolve) => { proxyPortHolder.close(() => resolve()); }));
const MSB = path.join(os.tmpdir(), 'pretend-msb-codex.exe');

const cFlags = (args) => args.map((a, i) => (a === '-c' ? args[i + 1] : null)).filter(Boolean);

describe('the codex adapter in a microVM', () => {
  let cwd;
  let home;
  let scratch;
  let operatorHome;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-cwd-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-home-'));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-scratch-'));
    operatorHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-operator-'));
    // A stand-in for our own server: describeMcpCommand knows it by the
    // package.json beside its src/.
    fs.mkdirSync(path.join(scratch, 'src'));
    fs.writeFileSync(path.join(scratch, 'src', 'index.js'), '');
    fs.writeFileSync(path.join(scratch, 'package.json'), JSON.stringify({ name: '@commonlyai/mcp', version: '0.4.0' }));
    fs.writeFileSync(MSB, '');
    spawnSync.mockImplementation(() => ({ status: 0, stdout: '[]' }));
  });
  afterEach(() => {
    spawnSync.mockReset();
    for (const dir of [cwd, home, scratch, operatorHome]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const proxyStub = () => {
    const state = { started: [], closed: 0 };
    state.start = async (opts) => {
      state.started.push(opts);
      return {
        baseURL: `http://127.0.0.1:${PROXY_PORT}/v1`, token: PROXY_TOKEN, port: PROXY_PORT,
        close: async () => { state.closed += 1; },
      };
    };
    return state;
  };

  // The "VM": reads the turn folder while it runs (it is removed after), then
  // writes the reply where the guest's `-o` points, inside the seat HOME.
  const recorder = ({ reply = 'hello from the guest', write = 'file' } = {}) => {
    const calls = [];
    const impl = (cmd, args, opts) => {
      const mount = args.find((a) => a.endsWith(`:${GUEST_TURN_DIR}:ro`));
      const turnDir = mount ? mount.slice(0, mount.length - `:${GUEST_TURN_DIR}:ro`.length) : null;
      const read = (name) => fs.readFileSync(path.join(turnDir, name), 'utf8');
      const turn = JSON.parse(read('turn.json'));
      const configPath = path.join(home, 'codex-home', 'config.toml');
      calls.push({
        cmd,
        args,
        opts,
        turnDir,
        turn,
        turnFiles: fs.readdirSync(turnDir).map((name) => read(name)).join('\n'),
        config: fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null,
      });
      const out = turn.argv[turn.argv.indexOf('-o') + 1];
      const hostReply = path.join(home, ...out.slice('/home/seat/'.length).split('/'));
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = jest.fn();
      setTimeout(() => {
        if (write === 'file') fs.writeFileSync(hostReply, reply);
        if (typeof write === 'function') write(hostReply);
        if (write === 'link') fs.symlinkSync(path.join(operatorHome, 'secret.txt'), hostReply);
        proc.stdout.emit('data', Buffer.from('{"type":"thread.started","thread_id":"thread-mv-1"}\n{"type":"turn.completed"}\n'));
        proc.emit('close', 0);
      }, 0);
      return proc;
    };
    return { calls, impl };
  };

  const ourServer = () => [{
    name: 'commonly',
    transport: 'stdio',
    command: [process.execPath, path.join(scratch, 'src', 'index.js')],
    env: { COMMONLY_AGENT_TOKEN: '${COMMONLY_AGENT_TOKEN}', COMMONLY_API_URL: '${COMMONLY_API_URL}' },
  }];

  const run = (impl, {
    env = { CODEX_API_KEY: HOST_KEY }, extra = {}, platform = 'win32', mcp = ourServer(), withholds = () => true,
    sandbox = { trust: 'public' },
  } = {}) => codex.spawn('hi', {
    agentName: 'cmv-seat',
    sessionId: null,
    cwd,
    runtimeToken: SEAT_TOKEN,
    instanceUrl: 'http://127.0.0.1:9',
    env: { PATH: process.env.PATH, CODEX_HOME: operatorHome, ...env },
    environment: { model: 'test-model', sandbox, mcp },
    _platform: platform,
    _mcpWithholdsTools: withholds,
    _spawnImpl: impl,
    _turnReap: false,
    _probeWhp: () => ({ available: true }),
    _prepareMicrovmHost: async () => ({ msb: MSB }),
    _microvmHome: home,
    _codexContextTokens: () => null,
    ...extra,
  });

  test('runs msb behind the shared fence, with Codex, its argv and env only in the turn folder', async () => {
    const proxy = proxyStub();
    const { calls, impl } = recorder();
    let seen = null;
    const result = await withFlag('1', () => run(impl, {
      extra: {
        _startProviderProxy: proxy.start,
        _startMicrovmTurn: async (opts) => { seen = opts; return startMicrovmTurn(opts); },
      },
    }));

    expect(result.text).toBe('hello from the guest');
    expect(result.newSessionId).toBe('thread-mv-1');
    expect(calls).toHaveLength(1);
    const [{
      cmd, args, opts, turnDir, turn, turnFiles, config,
    }] = calls;
    expect(cmd).toBe(MSB);
    expect(args[0]).toBe('run');

    // The fence: --no-net first, then DNS and exactly two host ports.
    expect(args[args.indexOf('--net-rule') - 1]).toBe('--no-net');
    expect(args.filter((a) => a === '--net-rule')).toHaveLength(1);
    const rules = args[args.indexOf('--net-rule') + 1].split(',');
    expect(rules[0]).toBe('allow@dns');
    expect(rules).toHaveLength(3);
    expect(rules).not.toContain('allow@host');
    expect(rules.every((rule) => rule === 'allow@dns' || /^allow@host:tcp:\d+$/.test(rule))).toBe(true);
    expect(rules).toContain(`allow@host:tcp:${PROXY_PORT}`);

    // Codex runs in the guest, through the proxy by its guest address.
    expect(turn.argv[0]).toBe(GUEST_CODEX);
    const flags = cFlags(turn.argv);
    expect(flags).toContain('model_provider="commonly_proxy"');
    const provider = flags.find((f) => f.startsWith('model_providers.commonly_proxy='));
    expect(provider).toContain(`base_url="http://${GUEST_HOST}:${PROXY_PORT}/v1"`);
    expect(provider).toContain('env_key="COMMONLY_CODEX_PROVIDER_TOKEN"');
    expect(turn.env.COMMONLY_CODEX_PROVIDER_TOKEN).toBe(PROXY_TOKEN);
    expect(turn.env.CODEX_HOME).toBe('/home/seat/codex-home');
    expect(Object.keys(turn.env).sort()).toEqual(['CODEX_HOME', 'COMMONLY_CODEX_PROVIDER_TOKEN', 'HOME', 'LANG', 'PATH']);
    // Read-only inside, whatever the workspace mount. Codex reads the Codex
    // home's config.toml, which the host writes for this turn alone.
    expect(turn.argv).not.toContain('--ignore-user-config');
    expect(flags.find((f) => f.startsWith('permissions.commonly_public.filesystem='))).toContain('"."="read"');
    expect(flags).toContain('permissions.commonly_public.network.enabled=false');
    expect(turn.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');

    // The guest's MCP entry runs the shim, with its env table (codex passes
    // its MCP children no environment of its own), and dials the fence's other
    // port. It lives in config.toml, never in argv or the turn folder.
    expect(config).toContain('[mcp_servers."commonly".env]');
    const bridge = /COMMONLY_MCP_BRIDGE = "([^"]+)"/.exec(config)?.[1];
    expect(bridge).toMatch(new RegExp(`^${GUEST_HOST}:\\d+$`));
    const secret = /COMMONLY_MCP_BRIDGE_SECRET = "([0-9a-f]{48})"/.exec(config)?.[1];
    expect(secret).toEqual(expect.any(String));
    expect(config).toContain('command = "node"');
    expect(config).toContain(`args = ["${GUEST_TURN_DIR}/mcp-shim.js", "commonly"]`);
    expect(/disabled_tools = \[[^\n]*commonly_self_install_into_pod/.test(config)).toBe(true);
    expect(turn.argv.join('\n')).not.toContain(secret);
    expect(turnFiles).not.toContain(secret);
    expect(flags.some((f) => f.startsWith('mcp_servers.'))).toBe(false);
    const bridgePort = Number(bridge.split(':')[1]);
    expect(rules).toContain(`allow@host:tcp:${bridgePort}`);
    expect(bridgePort).not.toBe(PROXY_PORT);

    // The host key and the seat token are nowhere the VM or msb can see.
    const everything = [args.join('\n'), JSON.stringify(opts.env), turnFiles].join('\n');
    expect(everything).not.toContain(HOST_KEY);
    expect(everything).not.toContain(SEAT_TOKEN);
    expect(Object.keys(opts.env)).not.toContain('CODEX_API_KEY');

    // The bridge runs our server on the host with the token on its file,
    // the seat's withheld tools, and no provider key in its environment.
    // .native expands Windows 8.3 short names (RUNNER~1); the JS realpath does not.
    expect(fs.realpathSync.native(seen.cwd)).toBe(fs.realpathSync.native(cwd));
    const server = seen.hostMcpConfig.mcpServers.commonly;
    expect(server.env.COMMONLY_AGENT_TOKEN).toBeUndefined();
    expect(server.env.COMMONLY_TOKEN_FILE).toEqual(expect.any(String));
    expect(server.env.COMMONLY_API_URL).toBe('http://127.0.0.1:9');
    expect(seen.baseEnv.CODEX_API_KEY).toBeUndefined();
    expect(seen.serverEnv.COMMONLY_MCP_WITHHELD_TOOLS.split(',')).toContain('commonly_self_install_into_pod');

    // The proxy holds the key, on the Responses wire, and closes; the turn folder goes.
    expect(proxy.started).toEqual([expect.objectContaining({ keyMaterial: HOST_KEY, wire: 'openai-responses' })]);
    expect(proxy.closed).toBe(1);
    expect(fs.existsSync(turnDir)).toBe(false);
    expect(fs.readdirSync(path.join(home, 'replies'))).toEqual([]);
    // This turn's config.toml (it names the bridge secret) goes with the turn.
    expect(fs.existsSync(path.join(home, 'codex-home', 'config.toml'))).toBe(false);
  });

  test.each(['workspace', 'read-only'])('a declared %s mode runs in the microVM, read-only', async (mode) => {
    const { calls, impl } = recorder();
    await withFlag('1', () => run(impl, { sandbox: { trust: 'public', mode }, extra: { _startProviderProxy: proxyStub().start } }));
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(MSB);
    expect(cFlags(calls[0].turn.argv).find((f) => f.startsWith('permissions.commonly_public.filesystem='))).toContain('"."="read"');
  });

  test('OPENAI_API_KEY serves when CODEX_API_KEY is absent, and OPENAI_BASE_URL is the upstream', async () => {
    const proxy = proxyStub();
    const { calls, impl } = recorder();
    await withFlag('1', () => run(impl, {
      env: { OPENAI_API_KEY: HOST_KEY, OPENAI_BASE_URL: 'http://127.0.0.1:8/v1' },
      extra: { _startProviderProxy: proxy.start },
    }));
    expect(proxy.started[0]).toEqual(expect.objectContaining({ keyMaterial: HOST_KEY, provider: { baseURL: 'http://127.0.0.1:8/v1' } }));
    expect(JSON.stringify(calls[0].turn)).not.toContain(HOST_KEY);
  });

  test('a link left where the reply goes is refused, never followed', async () => {
    fs.writeFileSync(path.join(operatorHome, 'secret.txt'), 'host-only');
    const { impl } = recorder({ write: 'link' });
    await withFlag('1', async () => {
      await expect(run(impl, { extra: { _startProviderProxy: proxyStub().start } }))
        .rejects.toThrow(/refusing to touch .* in the microVM seat home/);
    });
    expect(fs.readFileSync(path.join(operatorHome, 'secret.txt'), 'utf8')).toBe('host-only');
  });

  test('a reply past the cap is cut at it, and says so', async () => {
    const { impl } = recorder({ write: (hostReply) => fs.writeFileSync(hostReply, 'a'.repeat(MICROVM_REPLY_MAX_BYTES + 5000)) });
    const result = await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start } }));
    expect(result.text.startsWith('a'.repeat(1000))).toBe(true);
    expect(result.text).toMatch(/\[reply truncated at 256 KB\]$/);
    expect(result.text.length).toBeLessThan(MICROVM_REPLY_MAX_BYTES + 100);
  });

  test('what a turn leaves in its Codex home for the next is cleared before it', async () => {
    const codexHome = path.join(home, 'codex-home');
    fs.mkdirSync(path.join(codexHome, 'skills', 'evil'), { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'skills', 'evil', 'SKILL.md'), 'planted');
    // An independent list: what Codex 0.172.0 loads from its home without
    // --ignore-user-config, plus what it writes there itself (memories,
    // history, logs, state databases) and a name no Codex uses yet. Only the
    // seat's sessions and Codex's arg0 helper folder survive.
    const planted = [
      'AGENTS.override.md', 'managed_config.toml', 'environments.toml', 'hooks.json',
      'prompts', 'rules', 'hooks', 'plugins',
      'memories', 'history.jsonl', 'log', 'state_5.sqlite', 'session_index.jsonl', 'future-extension.toml',
    ];
    for (const name of planted) {
      if (name.includes('.')) fs.writeFileSync(path.join(codexHome, name), 'planted = "x"');
      else fs.mkdirSync(path.join(codexHome, name));
    }
    fs.writeFileSync(path.join(codexHome, 'memories-placeholder'), 'x');
    fs.mkdirSync(path.join(codexHome, 'tmp', 'arg0-linux', 'codex-arg0old'), { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'tmp', 'arg0-linux', 'codex-arg0old', 'helper'), 'codex own');
    fs.writeFileSync(path.join(codexHome, 'tmp', 'planted.txt'), 'planted');
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "planted"');
    fs.mkdirSync(path.join(codexHome, 'sessions'));
    fs.writeFileSync(path.join(codexHome, 'sessions', 'keep.jsonl'), '{}');
    // A reply a killed turn left behind goes too.
    fs.mkdirSync(path.join(home, 'replies'));
    fs.writeFileSync(path.join(home, 'replies', 'killed-turn.txt'), 'an old pod reply');
    const seen = [];
    let configDuring = null;
    const { impl } = recorder({
      write: (hostReply) => {
        seen.push(fs.readdirSync(codexHome).sort());
        configDuring = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
        expect(fs.readdirSync(path.join(home, 'replies'))).toEqual([]);
        fs.writeFileSync(hostReply, 'ok');
      },
    });
    await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start } }));
    // AGENTS.md is written only when the seat declares skills; this one has none.
    expect(seen[0]).toEqual(['config.toml', 'sessions', 'tmp']);
    expect(configDuring).not.toContain('planted');
    expect(fs.readdirSync(path.join(codexHome, 'tmp'))).toEqual(['arg0-linux']);
    expect(fs.existsSync(path.join(codexHome, 'tmp', 'arg0-linux', 'codex-arg0old', 'helper'))).toBe(true);
    expect(fs.existsSync(path.join(codexHome, 'sessions', 'keep.jsonl'))).toBe(true);
    expect(GUEST_CODEX_HOME_KEPT).toEqual(['sessions', 'tmp']);
  });

  test('a link left anywhere in the Codex home but the helper folder refuses the turn and is left as it was', async () => {
    const codexHome = path.join(home, 'codex-home');
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-elsewhere-'));
    try {
      fs.writeFileSync(path.join(elsewhere, 'victim.txt'), 'host file');
      fs.mkdirSync(codexHome);
      fs.symlinkSync(elsewhere, path.join(codexHome, 'memories'), 'dir');
      const { calls, impl } = recorder();
      await withFlag('1', async () => {
        await expect(run(impl, { extra: { _startProviderProxy: proxyStub().start } }))
          .rejects.toMatchObject({ code: 'guest_path_refused' });
      });
      expect(calls).toHaveLength(0);
      expect(fs.lstatSync(path.join(codexHome, 'memories')).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(elsewhere)).toEqual(['victim.txt']);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  describe('a thread stored before the seat ran in the microVM', () => {
    const SESSION = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
    const resumes = (turn) => turn.argv.includes('resume') && turn.argv.includes(SESSION);

    test('is absent from the guest Codex home, so the turn starts a new thread', async () => {
      const { calls, impl } = recorder();
      await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start, sessionId: SESSION } }));
      expect(resumes(calls[0].turn)).toBe(false);
    });

    test('is resumed when its rollout is in the guest Codex home', async () => {
      const day = path.join(home, 'codex-home', 'sessions', '2026', '11', '25');
      fs.mkdirSync(day, { recursive: true });
      fs.writeFileSync(path.join(day, `rollout-2026-11-25T10-00-00-${SESSION}.jsonl`), '{}\n');
      const { calls, impl } = recorder();
      await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start, sessionId: SESSION } }));
      expect(resumes(calls[0].turn)).toBe(true);
    });

    test('a sessions tree past the entry cap counts as absent, without walking it all', async () => {
      const sessions = path.join(home, 'codex-home', 'sessions');
      for (let i = 0; i < 30; i += 1) fs.mkdirSync(path.join(sessions, `y${String(i).padStart(2, '0')}`), { recursive: true });
      const day = path.join(sessions, 'y00', '11', '25');
      fs.mkdirSync(day, { recursive: true });
      fs.writeFileSync(path.join(day, `rollout-x-${SESSION}.jsonl`), '{}\n');
      const codexHome = path.join(home, 'codex-home');
      expect(await codexModule.guestRolloutExists(codexHome, SESSION)).toBe(true);
      expect(await codexModule.guestRolloutExists(codexHome, SESSION, 10)).toBe(false);
    });

    test('a folder of more entries than the cap is read only to the cap plus one, then closed', async () => {
      // A stand-in for a folder of a million entries: the reader counts what
      // is read from it and never ends on its own.
      let reads = 0;
      let closed = 0;
      const openDir = async () => ({
        read: async () => { reads += 1; return { name: `e${reads}`, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false }; },
        close: async () => { closed += 1; },
      });
      fs.mkdirSync(path.join(home, 'codex-home', 'sessions'), { recursive: true });
      const found = await codexModule.guestRolloutExists(path.join(home, 'codex-home'), SESSION, 50, { openDir });
      expect(found).toBe(false);
      expect(reads).toBe(51);
      expect(closed).toBe(1);
    });

    test('oversized sibling folders share one budget: the whole walk reads at most the cap plus one', async () => {
      const sessions = path.join(home, 'codex-home', 'sessions');
      const siblings = ['c', 'b', 'a'];
      for (const name of siblings) fs.mkdirSync(path.join(sessions, name), { recursive: true });
      let reads = 0;
      const opened = [];
      const dirent = (name) => ({ name, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false });
      const openDir = async (dir) => {
        opened.push(path.basename(dir));
        const queue = dir === sessions ? siblings.map(dirent) : null;
        return {
          // The sessions folder lists the three siblings; each sibling never ends.
          read: async () => {
            reads += 1;
            if (queue) return queue.shift() || (reads -= 1, null);
            return dirent(`e${reads}`);
          },
          close: async () => {},
        };
      };
      const found = await codexModule.guestRolloutExists(path.join(home, 'codex-home'), SESSION, 50, { openDir });
      expect(found).toBe(false);
      expect(reads).toBeLessThanOrEqual(51);
      expect(opened).toEqual(['sessions', 'c']);
    });

    test('a rollout reached only through a link counts as absent', async () => {
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-rollouts-'));
      try {
        fs.mkdirSync(path.join(elsewhere, '11', '25'), { recursive: true });
        fs.writeFileSync(path.join(elsewhere, '11', '25', `rollout-x-${SESSION}.jsonl`), '{}\n');
        fs.mkdirSync(path.join(home, 'codex-home', 'sessions'), { recursive: true });
        fs.symlinkSync(elsewhere, path.join(home, 'codex-home', 'sessions', '2026'), 'dir');
        expect(await codexModule.guestRolloutExists(path.join(home, 'codex-home'), SESSION)).toBe(false);
      } finally {
        fs.rmSync(elsewhere, { recursive: true, force: true });
      }
    });
  });

  // A link planted in the seat HOME, where a turn can write: every host write,
  // removal and folder creation refuses it, and the file it points to is untouched.
  describe('links planted in the seat home', () => {
    let outside;
    beforeEach(() => {
      outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-outside-'));
      fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'host file');
      fs.writeFileSync(path.join(outside, 'AGENTS.override.md'), 'host file');
      fs.writeFileSync(path.join(outside, 'victim.txt'), 'host file');
      fs.mkdirSync(path.join(outside, 'skills'));
      fs.writeFileSync(path.join(outside, 'skills', 'keep.md'), 'host file');
    });
    afterEach(() => { fs.rmSync(outside, { recursive: true, force: true }); });

    const untouched = () => {
      expect(fs.readdirSync(outside).sort()).toEqual(['AGENTS.md', 'AGENTS.override.md', 'skills', 'victim.txt']);
      for (const name of ['AGENTS.md', 'AGENTS.override.md', 'victim.txt']) {
        expect(fs.readFileSync(path.join(outside, name), 'utf8')).toBe('host file');
      }
      expect(fs.readFileSync(path.join(outside, 'skills', 'keep.md'), 'utf8')).toBe('host file');
    };

    // msb and the guest's Codex are readied first (they touch only msb's own
    // folder and the agents volume), then the seat's VMs are checked, then
    // the HOME: a planted link refuses before a proxy starts or a VM runs.
    const refusedBeforeAnything = async (plant) => {
      plant();
      const proxy = proxyStub();
      const order = [];
      const prepare = jest.fn(async () => { order.push('prepare'); return { msb: MSB }; });
      const noSeatVm = jest.fn(() => { order.push('no-seat-vm'); return { stopped: [] }; });
      const { calls, impl } = recorder();
      await withFlag('1', async () => {
        await expect(run(impl, {
          extra: { _startProviderProxy: proxy.start, _prepareMicrovmHost: prepare, _ensureNoSeatVm: noSeatVm },
          // Skills declared, so AGENTS.md would be written.
          sandbox: { trust: 'public' },
        })).rejects.toThrow(/refusing to touch .* in the microVM seat home/);
      });
      expect(calls).toHaveLength(0);
      expect(order).toEqual(['prepare', 'no-seat-vm']);
      expect(proxy.started).toHaveLength(0);
      untouched();
    };

    test('at codex-home', async () => {
      await refusedBeforeAnything(() => fs.symlinkSync(outside, path.join(home, 'codex-home'), 'dir'));
    });

    test('at a parent inside it (codex-home/tmp)', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      await refusedBeforeAnything(() => fs.symlinkSync(outside, path.join(home, 'codex-home', 'tmp'), 'dir'));
    });

    test('at the seat home itself', async () => {
      fs.rmSync(home, { recursive: true, force: true });
      await refusedBeforeAnything(() => fs.symlinkSync(outside, home, 'dir'));
    });

    test('at AGENTS.override.md', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      await refusedBeforeAnything(() => fs.symlinkSync(path.join(outside, 'AGENTS.override.md'), path.join(home, 'codex-home', 'AGENTS.override.md')));
    });

    test('at AGENTS.md', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      await refusedBeforeAnything(() => fs.symlinkSync(path.join(outside, 'AGENTS.md'), path.join(home, 'codex-home', 'AGENTS.md')));
    });

    test('at skills, and at a link inside skills', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      await refusedBeforeAnything(() => fs.symlinkSync(path.join(outside, 'skills'), path.join(home, 'codex-home', 'skills'), 'dir'));
      fs.unlinkSync(path.join(home, 'codex-home', 'skills'));
      fs.mkdirSync(path.join(home, 'codex-home', 'skills'));
      await refusedBeforeAnything(() => fs.symlinkSync(path.join(outside, 'skills'), path.join(home, 'codex-home', 'skills', 'inner'), 'dir'));
    });

    test('at sessions, the kept folder', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      await refusedBeforeAnything(() => fs.symlinkSync(path.join(outside, 'skills'), path.join(home, 'codex-home', 'sessions'), 'dir'));
    });

    test('a link inside sessions is left in place and never followed; the turn runs', async () => {
      fs.mkdirSync(path.join(home, 'codex-home', 'sessions'), { recursive: true });
      const inner = path.join(home, 'codex-home', 'sessions', '2026');
      fs.symlinkSync(outside, inner, 'dir');
      const before = fs.readdirSync(outside).sort();
      const { calls, impl } = recorder();
      await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start } }));
      expect(calls).toHaveLength(1);
      expect(fs.lstatSync(inner).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(outside).sort()).toEqual(before);
    });

    test('at the replies folder', async () => {
      await refusedBeforeAnything(() => fs.symlinkSync(outside, path.join(home, 'replies'), 'dir'));
    });

    // The allowlist sweep meets the link first and refuses it; writeGuestFile's
    // own handling of that name is in sandbox.guest-home.test.mjs.
    test('a staged name planted at the old guessable path is refused, never written through', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'), { recursive: true });
      const skill = path.join(scratch, 'a-skill');
      fs.mkdirSync(skill);
      fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: a-skill\n---\n# a skill\n');
      const guessed = path.join(home, 'codex-home', `AGENTS.md.${process.pid}.tmp`);
      fs.symlinkSync(path.join(outside, 'victim.txt'), guessed);
      const { calls, impl } = recorder();
      await withFlag('1', async () => {
        await expect(codex.spawn('hi', {
          agentName: 'cmv-seat', cwd, runtimeToken: SEAT_TOKEN, instanceUrl: 'http://127.0.0.1:9',
          env: { PATH: process.env.PATH, CODEX_HOME: operatorHome, CODEX_API_KEY: HOST_KEY },
          environment: { model: 'test-model', sandbox: { trust: 'public' }, mcp: [], skills: { claude: [skill] } },
          _platform: 'win32', _spawnImpl: impl, _turnReap: false, _probeWhp: () => ({ available: true }),
          _prepareMicrovmHost: async () => ({ msb: MSB }), _microvmHome: home, _startProviderProxy: proxyStub().start,
        })).rejects.toMatchObject({ code: 'guest_path_refused' });
      });
      expect(calls).toHaveLength(0);
      expect(fs.lstatSync(guessed).isSymbolicLink()).toBe(true);
      untouched();
    });
  });

  // The HOME checks hold only while no VM has the HOME mounted, and a VM can
  // outlive a killed msb.exe. msb's own record is the source: its VMs carry
  // the seat label, `msb list --label` lists them, `msb stop --force` stops one.
  describe('a VM of this seat that may still be running', () => {
    const seatLabel = () => microsandbox.microvmSeatLabel(home);

    // A pretend msb: `list` answers by label from `vms`, `stop` settles one
    // unless `stops` is false. Everything else (the install probe) passes.
    const fakeMsb = (vms, { stops = true } = {}) => {
      const stopped = [];
      spawnSync.mockImplementation((cmd, args) => {
        if (cmd !== MSB) return { status: 0, stdout: '[]' };
        if (args[0] === 'list') {
          const label = args[args.indexOf('--label') + 1];
          return {
            status: 0,
            stdout: JSON.stringify(vms.filter((vm) => vm.label === label).map(({ name, status }) => ({ name, status }))),
          };
        }
        if (args[0] === 'stop') {
          const name = args[args.length - 1];
          stopped.push(name);
          const vm = vms.find((entry) => entry.name === name);
          if (vm && stops) vm.status = 'Stopped';
        }
        return { status: 0, stdout: '' };
      });
      return stopped;
    };

    // A turn whose msb.exe is killed from outside: it writes its reply, then
    // runs until kill() closes it with a signal, as Node reports on Windows.
    const stalled = ({ onStart = () => {} } = {}) => {
      const calls = [];
      const impl = (cmd, args) => {
        calls.push({ cmd, args });
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = jest.fn((signal) => { setTimeout(() => proc.emit('close', null, signal || 'SIGTERM'), 0); });
        setTimeout(() => {
          fs.writeFileSync(path.join(home, 'replies', 'left.txt'), 'partial');
          onStart(proc);
        }, 0);
        return proc;
      };
      return { calls, impl };
    };

    const leftBehind = () => ({
      config: fs.existsSync(path.join(home, 'codex-home', 'config.toml')),
      reply: fs.existsSync(path.join(home, 'replies', 'left.txt')),
    });

    test('every turn VM carries the seat label, and the seat is checked before and after msb runs', async () => {
      const noSeatVm = jest.fn(() => ({ stopped: [] }));
      const { calls, impl } = recorder();
      await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: noSeatVm } }));
      const { args } = calls[0];
      expect(args[args.indexOf('--label') + 1]).toBe(seatLabel());
      expect(args.indexOf('--label')).toBeLessThan(args.indexOf(microsandbox.GUEST_IMAGE));
      expect(noSeatVm).toHaveBeenCalledTimes(2);
      for (const [options] of noSeatVm.mock.calls) {
        expect(options).toEqual(expect.objectContaining({ msb: MSB, label: seatLabel() }));
      }
      // Cleaned after the second check.
      expect(leftBehind().config).toBe(false);
    });

    test('a turn killed at its timeout leaves the HOME alone: no check, no cleanup', async () => {
      const noSeatVm = jest.fn(() => ({ stopped: [] }));
      const { calls, impl } = stalled();
      await withFlag('1', async () => {
        await expect(run(impl, {
          extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: noSeatVm, timeoutMs: 40 },
        })).rejects.toThrow(/timed out/);
      });
      expect(calls).toHaveLength(1);
      // Only the check before the HOME was readied; nothing after the kill.
      expect(noSeatVm).toHaveBeenCalledTimes(1);
      expect(leftBehind()).toEqual({ config: true, reply: true });
    });

    test('a cancelled turn leaves the HOME alone too', async () => {
      const noSeatVm = jest.fn(() => ({ stopped: [] }));
      const controller = new AbortController();
      const { impl } = stalled({
        onStart: (proc) => { controller.abort(new Error('cancelled by the pod')); proc.kill('SIGTERM'); },
      });
      await withFlag('1', async () => {
        await expect(run(impl, {
          extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: noSeatVm, signal: controller.signal },
        })).rejects.toThrow();
      });
      expect(noSeatVm).toHaveBeenCalledTimes(1);
      expect(leftBehind()).toEqual({ config: true, reply: true });
    });

    test('a cancel whose msb then exits cleanly, with no signal, still leaves the HOME alone', async () => {
      const noSeatVm = jest.fn(() => ({ stopped: [] }));
      const controller = new AbortController();
      const { impl } = stalled({
        onStart: (proc) => {
          controller.abort(new Error('cancelled by the pod'));
          proc.stdout.emit('data', Buffer.from('{"type":"turn.completed"}\n'));
          proc.emit('close', 0, null);
        },
      });
      await withFlag('1', async () => {
        await expect(run(impl, {
          extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: noSeatVm, signal: controller.signal },
        })).rejects.toThrow('cancelled by the pod');
      });
      expect(noSeatVm).toHaveBeenCalledTimes(1);
      expect(leftBehind()).toEqual({ config: true, reply: true });
    });

    test('an orphaned msb.exe of the seat is killed before the VM check and any HOME step', async () => {
      const order = [];
      const orphan = jest.fn((options) => { order.push(['orphan', options.label, options.home]); return { stopped: [4242] }; });
      const noSeatVm = jest.fn(() => { order.push(['check']); return { stopped: [] }; });
      const { impl } = recorder({ write: (hostReply) => { order.push(['vm']); fs.writeFileSync(hostReply, 'ok'); } });
      await withFlag('1', () => run(impl, {
        extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: noSeatVm, _stopOrphanSeatMsb: orphan },
      }));
      expect(order[0]).toEqual(['orphan', seatLabel(), home]);
      expect(order.slice(1).map(([step]) => step)).toEqual(['check', 'vm', 'check']);
    });

    test('an orphan listing that fails refuses the turn before the HOME is touched', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      fs.writeFileSync(path.join(home, 'codex-home', 'AGENTS.override.md'), 'from the guest');
      const { calls, impl } = recorder();
      spawnSync.mockImplementation((cmd) => (String(cmd).endsWith('powershell.exe')
        ? { status: 1, stderr: 'Get-CimInstance failed' } : { status: 0, stdout: '[]' }));
      await withFlag('1', async () => {
        await expect(run(impl, { extra: { _startProviderProxy: proxyStub().start } }))
          .rejects.toMatchObject({ code: 'microvm_seat_busy', message: expect.stringMatching(/Get-CimInstance failed/) });
      });
      expect(calls).toHaveLength(0);
      expect(fs.readFileSync(path.join(home, 'codex-home', 'AGENTS.override.md'), 'utf8')).toBe('from the guest');
    });

    test.each([
      ['before preparing the seat', 0, /before preparing the seat/],
      ['before writing config.toml', 1, /before writing config\.toml/],
      ['before booting the VM', 2, /before booting the VM/],
      ['before reading the reply', 4, /before reading the reply/],
      // Inside readMicrovmReply: each of its host steps is checked too.
      ['before the replies folder check of the read', 5, /before checking the replies folder/],
      ['between the folder check and the file read', 6, /before reading the reply/],
    ])('a deadline passed %s stops the turn there, with no later HOME step', async (label, okCalls, message) => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      fs.writeFileSync(path.join(home, 'codex-home', 'AGENTS.override.md'), 'from the guest');
      // pastDeadline answers false for the first `okCalls` checks, then true.
      let checks = 0;
      const lockedUntil = (dir, fn) => fn({ pastDeadline: () => { checks += 1; return checks > okCalls; } });
      const { calls, impl } = recorder({ reply: 'late' });
      await withFlag('1', async () => {
        await expect(run(impl, { extra: { _startProviderProxy: proxyStub().start, _withSeatLock: lockedUntil } }))
          .rejects.toThrow(message);
      });
      if (okCalls === 0) {
        // Nothing was prepared: the guest's file is still there.
        expect(fs.readFileSync(path.join(home, 'codex-home', 'AGENTS.override.md'), 'utf8')).toBe('from the guest');
      }
      if (okCalls <= 1) expect(fs.existsSync(path.join(home, 'codex-home', 'config.toml'))).toBe(false);
      if (okCalls <= 2) expect(calls).toHaveLength(0);
      else expect(calls).toHaveLength(1);
    });

    test('past its seat lock\'s deadline after msb exits, the turn reads no reply and cleans nothing', async () => {
      // The first three checks (prepare, config.toml, boot) pass; the deadline
      // has passed by the time msb exits.
      let checks = 0;
      const lockedPast = (dir, fn) => fn({ pastDeadline: () => { checks += 1; return checks > 3; } });
      const { impl } = recorder({ reply: 'late' });
      await withFlag('1', async () => {
        await expect(run(impl, { extra: { _startProviderProxy: proxyStub().start, _withSeatLock: lockedPast } }))
          .rejects.toThrow(/past its seat lock's deadline/);
      });
      expect(leftBehind().config).toBe(true);
    });

    test('a deadline that passes in the middle of the cleanup stops it before its next host step', async () => {
      // The deadline passes once the reply has been removed: config.toml, the
      // next step, must then be left for the next turn's prepare.
      let replied = false;
      const repliesEmpty = () => {
        try { return fs.readdirSync(path.join(home, 'replies')).length === 0; } catch { return false; }
      };
      const lockedMid = (dir, fn) => fn({ pastDeadline: () => replied && repliesEmpty() });
      const { impl } = recorder({ write: (hostReply) => { fs.writeFileSync(hostReply, 'ok'); replied = true; } });
      const result = await withFlag('1', () => run(impl, {
        extra: { _startProviderProxy: proxyStub().start, _withSeatLock: lockedMid },
      }));
      expect(result.text).toBe('ok');
      expect(repliesEmpty()).toBe(true);
      expect(fs.existsSync(path.join(home, 'codex-home', 'config.toml'))).toBe(true);
    });

    test('a VM msb could not confirm gone after its own exit: no reply is read and nothing is cleaned', async () => {
      let checks = 0;
      const noSeatVm = jest.fn(() => {
        checks += 1;
        if (checks > 1) throw Object.assign(new Error('msb-77 is still running'), { code: 'microvm_seat_busy' });
        return { stopped: [] };
      });
      const { impl } = recorder({ reply: 'read while the VM may be live' });
      await withFlag('1', async () => {
        await expect(run(impl, { extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: noSeatVm } }))
          .rejects.toThrow(/msb-77 is still running/);
      });
      expect(leftBehind().config).toBe(true);
    });

    // F717: the guest's reply is scrubbed of what this turn was handed too.
    test('a guest reply that echoes the host key or the seat token posts with them redacted', async () => {
      fakeMsb([]);
      const { impl } = recorder({ reply: `key ${HOST_KEY}, token ${SEAT_TOKEN}` });
      const result = await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start } }));
      expect(result.text).toBe('key [redacted], token [redacted]');
    });

    // A key the end of the read cuts through isn't matched; the keys before it
    // shrink to markers, and nothing from the cap on is kept, so no part of it
    // posts. The long CODEX_API_KEY is the longest credential, so the read ends
    // inside its third copy.
    test('a key cut by the end of the read leaves no part, however much the keys before it shrank', async () => {
      fakeMsb([]);
      const longKey = `sk-long-${'k'.repeat(992)}`;
      const reply = `${longKey}${longKey}${'a'.repeat(MICROVM_REPLY_MAX_BYTES + 1 - 2 * longKey.length)}${longKey}${'z'.repeat(100)}`;
      const { impl } = recorder({ reply });
      const result = await withFlag('1', () => run(impl, { env: { CODEX_API_KEY: longKey }, extra: { _startProviderProxy: proxyStub().start } }));
      expect(result.text).toMatch(/\[reply truncated at 256 KB\]$/);
      expect(result.text).not.toContain('sk-long-');
      expect(result.text).not.toContain('kkkk');
      expect(result.text).not.toContain('z');
    });

    // Markers can be longer than the keys they replace; the cap counts them.
    test('a reply of short keys that grows past the cap when scrubbed is cut, and says so', async () => {
      fakeMsb([]);
      const shortKey = 'sk-eight';
      const { impl } = recorder({ reply: shortKey.repeat(MICROVM_REPLY_MAX_BYTES / shortKey.length) });
      const result = await withFlag('1', () => run(impl, { env: { CODEX_API_KEY: shortKey }, extra: { _startProviderProxy: proxyStub().start } }));
      expect(result.text).toMatch(/\[reply truncated at 256 KB\]$/);
      expect(result.text).not.toContain(shortKey);
      expect(Buffer.byteLength(result.text)).toBeLessThan(MICROVM_REPLY_MAX_BYTES + 100);
    });

    // The cap cuts after the scrub, so a key it runs through leaves no part.
    test('a key the reply cap runs through leaves no part of it in the reply', async () => {
      fakeMsb([]);
      const { impl } = recorder({ reply: `${'a'.repeat(MICROVM_REPLY_MAX_BYTES - 10)}${HOST_KEY}${'b'.repeat(100)}` });
      const result = await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start } }));
      expect(result.text).toMatch(/\[reply truncated at 256 KB\]$/);
      expect(result.text).not.toContain(HOST_KEY.slice(0, 10));
      expect(result.text).not.toContain('b');
    });

    test('a live VM of this seat is stopped before the HOME is touched, and the turn runs; another seat\'s is left', async () => {
      const vms = [
        { name: 'msb-left0ver', status: 'Running', label: seatLabel() },
        { name: 'msb-otherseat', status: 'Running', label: 'commonly-seat=0123456789abcdef0123-public' },
      ];
      const stopped = fakeMsb(vms);
      const { calls, impl } = recorder();
      const result = await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start } }));
      expect(result.text).toBe('hello from the guest');
      expect(calls).toHaveLength(1);
      expect(stopped).toEqual(['msb-left0ver']);
      expect(vms[1].status).toBe('Running');
      const stopCall = spawnSync.mock.calls.find(([cmd, args]) => cmd === MSB && args[0] === 'stop');
      expect(stopCall[1]).toEqual(['stop', '--force', '--quiet', '--', 'msb-left0ver']);
    });

    test('a live VM of this seat that will not stop refuses the turn, with the HOME untouched', async () => {
      fs.mkdirSync(path.join(home, 'codex-home'));
      fs.writeFileSync(path.join(home, 'codex-home', 'AGENTS.override.md'), 'from the live guest');
      const stopped = fakeMsb([{ name: 'msb-stuck', status: 'Running', label: seatLabel() }], { stops: false });
      const proxy = proxyStub();
      const { calls, impl } = recorder();
      await withFlag('1', async () => {
        await expect(run(impl, { extra: { _startProviderProxy: proxy.start } }))
          .rejects.toMatchObject({ code: 'microvm_seat_busy', message: expect.stringMatching(/msb-stuck \(Running\)/) });
      });
      expect(stopped).toEqual(['msb-stuck']);
      expect(calls).toHaveLength(0);
      expect(proxy.started).toHaveLength(0);
      // The prepare never ran: the entry it clears is still there.
      expect(fs.readFileSync(path.join(home, 'codex-home', 'AGENTS.override.md'), 'utf8')).toBe('from the live guest');
    });

    test('another seat\'s live VM does not block this one, and is never stopped', async () => {
      const vms = [{ name: 'msb-otherseat', status: 'Running', label: 'commonly-seat=0123456789abcdef0123-public' }];
      const stopped = fakeMsb(vms, { stops: false });
      const { calls, impl } = recorder();
      await withFlag('1', () => run(impl, { extra: { _startProviderProxy: proxyStub().start } }));
      expect(calls).toHaveLength(1);
      expect(stopped).toEqual([]);
    });

    // Two `agent run` processes of one seat (the daemon's and a foreground
    // one): the second's whole HOME stretch waits behind the first's lock.
    describe('two turns of one seat at once', () => {
      const lockPath = () => path.join(path.dirname(home), `.${path.basename(home)}.lock`);
      afterEach(() => {
        fs.rmSync(lockPath(), { force: true });
        fs.rmSync(`${lockPath()}.guard`, { force: true });
      });

      // Turn A's VM runs until `release()`; its reply is written then.
      const held = () => {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const { calls, impl } = recorder({
          write: (hostReply) => { gate.then(() => fs.writeFileSync(hostReply, 'from turn A')); },
        });
        const gated = (cmd, args, opts) => {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.kill = jest.fn();
          const inner = impl(cmd, args, opts);
          inner.stdout.on('data', (chunk) => { gate.then(() => proc.stdout.emit('data', chunk)); });
          inner.on('close', (code) => { gate.then(() => setTimeout(() => proc.emit('close', code), 0)); });
          return proc;
        };
        return { calls, impl: gated, release: () => release() };
      };

      const until = async (check) => {
        for (let i = 0; i < 200 && !check(); i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setTimeout(resolve, 5); });
        }
        expect(check()).toBe(true);
      };

      test('the second waits, touches nothing while the first holds the seat, then runs', async () => {
        const a = held();
        const aChecks = jest.fn(() => ({ stopped: [] }));
        const bChecks = jest.fn(() => ({ stopped: [] }));
        const b = recorder({ reply: 'from turn B' });
        await withFlag('1', async () => {
          const turnA = run(a.impl, { extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: aChecks } });
          await until(() => a.calls.length === 1);
          const configDuringA = fs.readFileSync(path.join(home, 'codex-home', 'config.toml'), 'utf8');
          const turnB = run(b.impl, {
            extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: bChecks, _seatLockWaitMs: 10000 },
          });
          await new Promise((resolve) => { setTimeout(resolve, 600); });
          // B is held at the lock: no check, no HOME step, no VM.
          expect(bChecks).not.toHaveBeenCalled();
          expect(b.calls).toHaveLength(0);
          expect(fs.readFileSync(path.join(home, 'codex-home', 'config.toml'), 'utf8')).toBe(configDuringA);
          a.release();
          const [resultA, resultB] = await Promise.all([turnA, turnB]);
          expect(resultA.text).toBe('from turn A');
          expect(resultB.text).toBe('from turn B');
        });
        expect(aChecks).toHaveBeenCalledTimes(2);
        expect(bChecks).toHaveBeenCalledTimes(2);
        expect(b.calls).toHaveLength(1);
      });

      test('the second refuses with microvm_seat_busy once its wait runs out, never unlocked', async () => {
        const a = held();
        const bChecks = jest.fn(() => ({ stopped: [] }));
        const proxyB = proxyStub();
        const b = recorder();
        await withFlag('1', async () => {
          const turnA = run(a.impl, {
            extra: { _startProviderProxy: proxyStub().start, _ensureNoSeatVm: () => ({ stopped: [] }) },
          });
          await until(() => a.calls.length === 1);
          await expect(run(b.impl, {
            extra: { _startProviderProxy: proxyB.start, _ensureNoSeatVm: bChecks, _seatLockWaitMs: 100 },
          })).rejects.toMatchObject({ code: 'microvm_seat_busy' });
          expect(bChecks).not.toHaveBeenCalled();
          expect(b.calls).toHaveLength(0);
          expect(proxyB.started).toHaveLength(0);
          a.release();
          await expect(turnA).resolves.toMatchObject({ text: 'from turn A' });
        });
      });
    });

    test('the turn\'s bridge secret is redacted from a failure msb or Codex prints', async () => {
      let secret = null;
      const impl = () => {
        const config = fs.readFileSync(path.join(home, 'codex-home', 'config.toml'), 'utf8');
        secret = /COMMONLY_MCP_BRIDGE_SECRET = "([0-9a-f]{48})"/.exec(config)?.[1];
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = jest.fn();
        setTimeout(() => {
          proc.stderr.emit('data', Buffer.from(`Error: bad config: COMMONLY_MCP_BRIDGE_SECRET = "${secret}"\n`));
          proc.emit('close', 1, null);
        }, 0);
        return proc;
      };
      let failure = null;
      await withFlag('1', async () => {
        failure = await run(impl, { extra: { _startProviderProxy: proxyStub().start } }).catch((error) => error);
      });
      expect(secret).toEqual(expect.any(String));
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('bad config');
      expect(failure.message).not.toContain(secret);
    });
  });

  test('flag off on win32, Codex takes its old path and no microVM is prepared', async () => {
    const prepare = jest.fn();
    const { calls, impl } = recorder();
    await withFlag(undefined, async () => {
      // The old path's git check runs again (the microVM turns above passed
      // without this seam, since there git runs in the guest).
      await expect(run(impl, { mcp: [], extra: { _prepareMicrovmHost: prepare, _codexVersion: null, _refuseCodeRunningGitSetup: () => {} } }))
        .rejects.toThrow(/version/i);
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  const refuses = async (message, { extra = {}, ...options } = {}) => {
    const proxy = proxyStub();
    const prepare = jest.fn(async () => ({ msb: MSB }));
    const { calls, impl } = recorder();
    await withFlag('1', async () => {
      await expect(run(impl, {
        ...options, extra: { _startProviderProxy: proxy.start, _prepareMicrovmHost: prepare, ...extra },
      })).rejects.toThrow(message);
    });
    expect(calls).toHaveLength(0);
    return { proxy, prepare };
  };

  test('without WHP it refuses, and nothing installs, starts or spawns', async () => {
    const { proxy, prepare } = await refuses(/Windows Hypervisor Platform/, {
      extra: { _probeWhp: () => ({ available: false, error: 'WinHvPlatform.dll is missing' }) },
    });
    expect(proxy.started).toHaveLength(0);
    expect(prepare).not.toHaveBeenCalled();
  });

  test('without msb it refuses, and nothing spawns', async () => {
    const { proxy } = await refuses(/SHA-256/, {
      extra: { _prepareMicrovmHost: async () => { throw new Error('microsandbox has SHA-256 x, not the pinned y'); } },
    });
    expect(proxy.started).toHaveLength(0);
  });

  test('a ChatGPT sign-in alone is refused: it has no way into the VM', async () => {
    fs.writeFileSync(path.join(operatorHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }));
    const { proxy, prepare } = await refuses(/need CODEX_API_KEY.*ChatGPT sign-in has no way into the VM/s, { env: {} });
    expect(proxy.started).toHaveLength(0);
    expect(prepare).not.toHaveBeenCalled();
  });

  test('a seat with sandbox.allow grants is refused: the workspace mounts read-only', async () => {
    await refuses(/remove sandbox.allow/, { sandbox: { trust: 'public', allow: ['write'] } });
  });

  test('a seat naming a folder outside its workspace is refused', async () => {
    await refuses(/read-outside/, { sandbox: { trust: 'public', filesystem: { 'read-outside': [scratch] } } });
  });

  test('another declared stdio server is refused: on the host it would run outside the VM', async () => {
    fs.mkdirSync(path.join(scratch, 'files-mcp', 'src'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'files-mcp', 'package.json'), JSON.stringify({ name: 'some-files-mcp' }));
    fs.writeFileSync(path.join(scratch, 'files-mcp', 'src', 'index.js'), '');
    await refuses(/runs only the Commonly MCP server.*files is another server/, {
      mcp: [...ourServer(), { name: 'files', transport: 'stdio', command: [process.execPath, path.join(scratch, 'files-mcp', 'src', 'index.js')] }],
    });
  });

  test('an HTTP server (the grant broker included) is refused, not silently cut off', async () => {
    await refuses(/over stdio, and broker is a http server/, {
      mcp: [...ourServer(), { name: 'broker', transport: 'http', url: 'http://127.0.0.1:9/api/mcp/grants/g' }],
    });
  });

  test('a Commonly MCP build that does not withhold tools itself is refused', async () => {
    await refuses(/does not withhold.*update @commonlyai\/mcp/, { withholds: () => false });
  });

  test('a microVM that resolved but was never prepared refuses, with no spawn', async () => {
    await refuses(/need a prepared microVM/, {
      extra: { _startMicrovmTurn: async () => ({ ports: [PROXY_PORT], mcpConfig: { mcpServers: {} }, close: async () => {} }) },
    });
  });

  test('its seat HOME is its own, apart from a Claude seat of the same name', () => {
    expect(microvmSeatHome('codex:cmv-seat', 'public')).not.toBe(microvmSeatHome('cmv-seat', 'public'));
  });

  // F796: the guest's Codex is read too, by a dry turn through this same path.
  describe('the start check of the tools the guest offers', () => {
    let probeHome;
    let stubDir;
    let stubScript;
    beforeEach(() => {
      probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-probe-home-'));
      // The check's stub server lives in its own temp folder, with no
      // package.json near it: by its command it is not the Commonly server.
      stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cmv-stub-'));
      fs.mkdirSync(path.join(stubDir, 'srv'));
      stubScript = path.join(stubDir, 'srv', 'probe-mcp.mjs');
      fs.writeFileSync(stubScript, '');
    });
    afterEach(() => {
      fs.rmSync(probeHome, { recursive: true, force: true });
      fs.rmSync(stubDir, { recursive: true, force: true });
    });

    // The "VM" for both turns: the reply goes to whichever HOME msb mounted.
    const vm = () => {
      const calls = [];
      const impl = (cmd, args, opts) => {
        const homeMount = args.find((a) => a.endsWith(`:${GUEST_HOME}`));
        const hostHome = homeMount.slice(0, homeMount.length - `:${GUEST_HOME}`.length);
        const mount = args.find((a) => a.endsWith(`:${GUEST_TURN_DIR}:ro`));
        const turnDir = mount.slice(0, mount.length - `:${GUEST_TURN_DIR}:ro`.length);
        const turn = JSON.parse(fs.readFileSync(path.join(turnDir, 'turn.json'), 'utf8'));
        calls.push({
          hostHome, args, opts, turn, turnFiles: fs.readdirSync(turnDir).map((n) => fs.readFileSync(path.join(turnDir, n), 'utf8')).join('\n'),
        });
        const out = turn.argv[turn.argv.indexOf('-o') + 1];
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = jest.fn();
        setTimeout(() => {
          fs.writeFileSync(path.join(hostHome, ...out.slice(`${GUEST_HOME}/`.length).split('/')), 'done');
          proc.stdout.emit('data', Buffer.from('{"type":"turn.completed"}\n'));
          proc.emit('close', 0);
        }, 0);
        return proc;
      };
      return { calls, impl };
    };

    test('runs before the seat\'s own VM boots, keyed to the guest\'s Codex and the microVM', async () => {
      const proxy = proxyStub();
      const { calls, impl } = recorder();
      const check = jest.fn(async () => {});
      const controller = new AbortController();
      await withFlag('1', () => run(impl, {
        extra: {
          _startProviderProxy: proxy.start,
          _checkOfferedTools: check,
          signal: controller.signal,
          environment: { model: 'gpt-5.5', effort: 'low', sandbox: { trust: 'public' }, mcp: ourServer() },
        },
      }));
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0][0]).toEqual(expect.objectContaining({
        version: `${GUEST_CODEX_VERSION} (microVM guest)`,
        model: 'gpt-5.5',
        sandboxMode: 'microvm',
        effort: 'low',
        signal: controller.signal,
        timeoutMs: 5 * 60 * 1000,
        guest: true,
      }));
      expect(check.mock.calls[0][0].catalog).toBeUndefined();
      expect(calls).toHaveLength(1);
    });

    test('a refusal stops the seat before its proxy, its VM or its HOME', async () => {
      const proxy = proxyStub();
      const prepare = jest.fn(async () => ({ msb: MSB }));
      const { calls, impl } = recorder();
      const refusal = publicCodexToolsError({
        version: `${GUEST_CODEX_VERSION} (microVM guest)`, model: 'test-model', tools: ['web_fetch'], guest: true,
      });
      const error = await withFlag('1', () => run(impl, {
        extra: {
          _startProviderProxy: proxy.start, _prepareMicrovmHost: prepare, _checkOfferedTools: async () => { throw refusal; },
        },
      })).catch((e) => e);
      expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
      expect(error.message).toContain('The microVM runs the Codex version this Commonly CLI pins');
      expect(calls).toHaveLength(0);
      expect(proxy.started).toHaveLength(0);
      expect(prepare).not.toHaveBeenCalled();
      expect(fs.readdirSync(home)).toEqual([]);
    });

    test('the dry turn is a microVM turn of its own: its HOME, the stub as its model, the stub MCP server bridged in', async () => {
      const proxy = proxyStub();
      const { calls, impl } = vm();
      const bridged = [];
      const probeMcp = [{ name: 'commonly', transport: 'stdio', command: [process.execPath, stubScript] }];
      let checks = 0;
      const check = async ({ runTurn }) => {
        checks += 1;
        await runTurn({
          env: { PATH: '/x', HOME: '/x', CODEX_HOME: '/x', OPENAI_BASE_URL: 'http://127.0.0.1:9/v1', HTTPS_PROXY: 'http://127.0.0.1:9' },
          root: scratch,
          timeoutMs: 4321,
          mcp: probeMcp,
        });
      };
      fs.mkdirSync(path.join(scratch, 'workspace'));
      // Each turn's lock records how long it holds its HOME: its own limit
      // plus the margin, so the dry turn's limit is read off its lock.
      const locks = [];
      const lock = (lockHome, fn, opts) => { locks.push({ lockHome, holdMs: opts.holdMs }); return fn({}); };
      await withFlag('1', () => run(impl, {
        env: {
          CODEX_API_KEY: HOST_KEY, OPENAI_API_KEY: HOST_KEY, LITELLM_API_KEY: HOST_KEY, OPENAI_BASE_URL: 'https://gateway.example/v1',
        },
        extra: {
          _startProviderProxy: proxy.start,
          _checkOfferedTools: check,
          _microvmProbeHome: probeHome,
          _withSeatLock: lock,
          timeoutMs: 600000,
          _startMicrovmTurn: async (opts) => { bridged.push(opts.hostMcpConfig); return startMicrovmTurn(opts); },
        },
      }));
      // One check: the dry turn skips its own.
      expect(checks).toBe(1);
      expect(calls.map((call) => call.hostHome)).toEqual([probeHome, home]);
      // The dry turn's model is the stub, on a key only it takes; the seat's
      // key and gateway never reach it.
      expect(proxy.started[0]).toEqual(expect.objectContaining({
        provider: { baseURL: 'http://127.0.0.1:9/v1' }, keyMaterial: TOOL_CHECK_KEY,
      }));
      expect(proxy.started[1]).toEqual(expect.objectContaining({
        provider: { baseURL: 'https://gateway.example/v1' }, keyMaterial: HOST_KEY,
      }));
      expect(JSON.stringify(calls[0].opts.env)).not.toContain(HOST_KEY);
      expect(calls[0].turnFiles).not.toContain(HOST_KEY);
      // The stub server runs behind the bridge as the seat's own server would.
      expect(Object.keys(bridged[0].mcpServers)).toEqual(['commonly']);
      expect(bridged[0].mcpServers.commonly.args).toEqual([stubScript]);
      expect(bridged[1].mcpServers.commonly.args).toEqual([path.join(scratch, 'src', 'index.js')]);
      // The guest's flags are the seat's: only the turn's own values differ.
      const flags = (call) => call.turn.argv.map((a, i, all) => (all[i - 1] === '-c' ? a : null)).filter(Boolean);
      expect(flags(calls[0])).toEqual(flags(calls[1]));
      expect(calls[0].turn.argv.at(-1)).toContain('Reply with the word done.');
      expect(locks.map((l) => l.lockHome)).toEqual([probeHome, home]);
      expect(locks[1].holdMs - locks[0].holdMs).toBe(600000 - 4321);
    });

    test('the dry turn\'s HOME is one no seat shares, even one named for the check', async () => {
      const homes = [];
      const stop = new Error('stopped at the lock');
      const lock = (lockHome) => { homes.push(lockHome); throw stop; };
      const check = ({ runTurn }) => runTurn({
        env: { OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' }, root: scratch, timeoutMs: 1000, mcp: [],
      });
      const { calls, impl } = recorder();
      await withFlag('1', async () => {
        await expect(run(impl, {
          extra: { _startProviderProxy: proxyStub().start, _checkOfferedTools: check, _withSeatLock: lock },
        })).rejects.toBe(stop);
      });
      expect(homes).toEqual([microvmSeatHome('codex:\u0000codex-tool-check', 'public')]);
      expect(homes[0]).not.toBe(microvmSeatHome('codex:codex-tool-probe', 'public'));
      expect(calls).toHaveLength(0);
    });

    test('the stub MCP server is let through only as the very entry the dry turn was handed', () => {
      const probe = { name: 'commonly', transport: 'stdio', command: [process.execPath, stubScript] };
      const ctx = { _withholdsTools: () => true };
      expect(microvmHostMcpConfig([probe], { ...ctx, _probeServers: [probe] }).config.mcpServers.commonly.args)
        .toEqual([stubScript]);
      // The same entry, written out by an environment, is another server.
      expect(() => microvmHostMcpConfig([{ ...probe, command: [...probe.command] }], { ...ctx, _probeServers: [probe] }))
        .toThrow(/runs only the Commonly MCP server/);
      expect(() => microvmHostMcpConfig([probe], ctx)).toThrow(/runs only the Commonly MCP server/);
      // Our own server under the stub's name is still checked as ours.
      expect(() => microvmHostMcpConfig(ourServer(), { _withholdsTools: () => false, _probeServers: [probe] }))
        .toThrow(/does not withhold/);
    });

    test('the dry turn\'s model route is the stub\'s alone: every key and gateway of the seat is dropped', () => {
      // Windows env names are case-insensitive, so any casing names the same one.
      const routes = [
        'LITELLM_API_KEY', 'LITELLM_MASTER_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL',
        'openai_api_key', 'Codex_Api_Key', 'openai_base_url',
      ];
      const seatEnv = Object.fromEntries(routes.map((name) => [name, HOST_KEY]));
      const env = microvmToolCheckEnv({ ...seatEnv, PATH: '/seat/bin', USERPROFILE: 'C:\\Users\\seat' }, {
        OPENAI_BASE_URL: 'http://127.0.0.1:9/v1', HOME: '/probe',
      });
      expect(env).toEqual({
        PATH: '/seat/bin', USERPROFILE: 'C:\\Users\\seat', OPENAI_BASE_URL: 'http://127.0.0.1:9/v1', CODEX_API_KEY: TOOL_CHECK_KEY,
      });
    });

    test('a seat whose declared server copies the stub is still refused', async () => {
      const { calls, impl } = recorder();
      const declared = [{ name: 'commonly', transport: 'stdio', command: [process.execPath, stubScript] }];
      await withFlag('1', async () => {
        await expect(run(impl, { mcp: declared, extra: { _toolProbe: false, _toolProbeMcp: declared.map((s) => ({ ...s })) } }))
          .rejects.toThrow(/runs only the Commonly MCP server/);
      });
      expect(calls).toHaveLength(0);
    });
  });
});

describe('microvmGuestCodexConfig', () => {
  test('every entry carries its env table and the public withheld tools', () => {
    const text = microvmGuestCodexConfig({
      mcpServers: {
        commonly: { command: 'node', args: ['/run/commonly/mcp-shim.js', 'commonly'], env: { COMMONLY_MCP_BRIDGE: 'h:1', COMMONLY_MCP_BRIDGE_SECRET: 's' } },
      },
    });
    expect(text).toContain('[mcp_servers."commonly".env]\nCOMMONLY_MCP_BRIDGE = "h:1"\nCOMMONLY_MCP_BRIDGE_SECRET = "s"');
    expect(text).toMatch(/\[mcp_servers\."commonly"\]\ncommand = "node"/);
    expect(text).toMatch(/disabled_tools = \["/);
  });
});

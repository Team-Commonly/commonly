import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
import { existsSync, readFileSync, statSync } from 'fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const spawnSyncMock = jest.fn();
await jest.unstable_mockModule('child_process', () => ({ spawnSync: spawnSyncMock, spawn: jest.fn() }));
const {
  default: dsh, TESTED_DSH_VERSIONS, assertEnforceableDsh, buildPatch,
  childEnvironment, resolveCommonlyMcp, runDsh, sessionExists,
} = await import('../src/lib/adapters/dsh.js');

const event = (value) => `${JSON.stringify(value)}\n`;
const fakeChild = ({ stdout = event({ type: 'session', sessionId: 'session-11111111-1111-1111-1111-111111111111' })
  + event({ type: 'final', text: 'reply' }), stderr = '', code = 0 } = {}) => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = jest.fn();
  setTimeout(() => {
    if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
    if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
    proc.emit('close', code);
  }, 0);
  return proc;
};

const withSeat = async (fn) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-unit-'));
  const cwd = join(root, 'workspace');
  const keyFile = join(root, 'provider-key');
  const home = join(root, 'dsh-home');
  await mkdir(cwd);
  await writeFile(keyFile, 'upstream-secret-123', { mode: 0o600 });
  await chmod(keyFile, 0o600);
  const ctx = {
    cwd, _dshHome: home, _dshBinary: 'dsh', agentName: 'dsh-test',
    runtimeToken: 'cm_agent_secret-123', instanceUrl: 'https://api.commonly.me',
    env: { PATH: '/usr/bin', DEEPSEEK_API_KEY: 'shadow-key', DSH_HOME: '/tmp/shadow', COMMONLY_AGENT_TOKEN: 'shadow-token' },
    environment: {
      model: 'deepseek-chat', effort: 'high',
      provider: { id: 'deepseek', baseURL: 'http://127.0.0.1:9/v1', keyFile },
    },
  };
  try { await fn(ctx, root); } finally { await rm(root, { recursive: true, force: true }); }
};

beforeEach(() => {
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue({ status: 0, stdout: `dsh ${TESTED_DSH_VERSIONS[0]}\n` });
});

test('a declared sandbox mode dsh cannot enforce refuses; a public seat off macOS refuses before a child starts', async () => {
  expect(() => assertEnforceableDsh({ sandbox: { trust: 'internal' } })).not.toThrow();
  expect(() => assertEnforceableDsh({ sandbox: { trust: 'public' } })).not.toThrow();
  expect(() => assertEnforceableDsh({ sandbox: { mode: 'none' } })).toThrow(/sandbox.mode/);
  await withSeat(async (ctx) => {
    const spawn = jest.fn();
    // F115: public trust is always the confined shape, which needs Seatbelt.
    await expect(dsh.spawn('hi', {
      ...ctx, environment: { model: 'test-model', ...ctx.environment, sandbox: { trust: 'public' } }, _platform: 'linux', _spawnImpl: spawn,
    })).rejects.toThrow(/needs Seatbelt, which is macOS only/);
    expect(spawn).not.toHaveBeenCalled();
  });
});

test('unprobed release refuses even for private seats', async () => {
  await withSeat(async (ctx) => {
    spawnSyncMock.mockReturnValue({ status: 0, stdout: 'dsh 0.2.1-rc.3\n' });
    const spawn = jest.fn();
    await expect(dsh.validateEnvironment(ctx.environment, ctx.cwd)).rejects.toThrow(/not smoke-tested/);
    await expect(dsh.spawn('hi', { environment: { model: 'test-model' }, ...ctx, _spawnImpl: spawn })).rejects.toThrow(/not smoke-tested/);
    expect(spawn).not.toHaveBeenCalled();
  });
});

test('one patch selects proxy pi-ai, disables native routes and upload, and mounts only Commonly MCP', async () => {
  await withSeat(async (ctx) => {
    await writeFile(join(ctx.cwd, '.env'), 'DEEPSEEK_API_KEY=project-shadow\nDSH_HOME=/tmp/project-shadow\n');
    const calls = [];
    const result = await dsh.spawn('hello', { environment: { model: 'test-model' }, ...ctx, _spawnImpl: (binary, args, options) => {
      const patchPath = args[args.indexOf('--patch') + 1];
      const patchText = readFileSync(patchPath, 'utf8');
      const credentialFile = JSON.parse(patchText).at(-1).insert[0].config.env.COMMONLY_TOKEN_FILE;
      calls.push({ binary, args, options, patchPath, patchText, credentialFile,
        token: readFileSync(credentialFile, 'utf8'),
        patchMode: statSync(patchPath).mode & 0o777,
        credentialMode: statSync(credentialFile).mode & 0o777,
      });
      return fakeChild();
    } });
    expect(result).toEqual({
      text: 'reply', newSessionId: 'session-11111111-1111-1111-1111-111111111111', contextTokens: null,
      turnUsage: { toolCalls: 0 },
    });
    const call = calls[0];
    const rows = JSON.parse(call.patchText);
    expect(call.args.filter((arg) => arg === '--patch')).toHaveLength(1);
    expect(rows.find((row) => row.id === 'agent-default-model').config).toEqual({ provider: 'commonly', model: 'deepseek-chat' });
    expect(rows.find((row) => row.id === 'llm-pi-ai').config.providers.commonly).toMatchObject({
      api: 'openai-completions', apiKeyEnv: 'COMMONLY_DSH_PROXY_KEY', reasoning: 'high',
      baseURL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1\/?$/),
      compat: { supportsDeveloperRole: false, supportsStore: false },
    });
    expect(rows.find((row) => row.id === 'llm-pi-ai').config.providers.commonly.models[0].reasoningEfforts.high).toBe('high');
    expect(rows.find((row) => row.id === 'llm-deepseek').disabled).toBe(true);
    expect(rows.find((row) => row.id === 'llm-deepseek-account').disabled).toBe(true);
    expect(rows.find((row) => row.id === 'session-log-deepseek').config.enabled).toBe(false);
    expect(rows.find((row) => row.id === 'sandbox-policy').config).toEqual({ mode: 'workspace-write', workspaceRoot: ctx.cwd });
    expect(rows.at(-1).insert[0].name).toBe('@deepseek-ai/dsh-mcp-client');
    expect(call.token).toBe(ctx.runtimeToken);
    expect(call.options.env.DSH_HOME).toBe(ctx._dshHome);
    expect(call.options.env.DSH_PERMISSION_MODE).toBe('workspace-write');
    expect(call.options.env.DSH_TELEMETRY_MODE).toBe('DISABLED');
    expect(call.options.env.DSH_TELEMETRY_DISABLED).toBe('1');
    expect(call.options.env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(call.options.env.COMMONLY_AGENT_TOKEN).toBeUndefined();
    expect(call.options.env.COMMONLY_DSH_PROXY_KEY).toBeTruthy();
    expect(call.patchText).not.toContain(ctx.runtimeToken);
    expect(call.patchText).not.toContain(call.options.env.COMMONLY_DSH_PROXY_KEY);
    expect(call.patchText).not.toContain('upstream-secret-123');
    expect(call.patchText).not.toContain('${COMMONLY_AGENT_TOKEN}');
    expect(call.patchMode).toBe(0o600);
    expect(call.credentialMode).toBe(0o600);
    expect(existsSync(call.patchPath)).toBe(false);
    expect(existsSync(call.credentialFile)).toBe(false);
    expect(statSync(ctx._dshHome).mode & 0o777).toBe(0o700);
  });
});

test('an MCP declaration without file delivery or with extra tools refuses', async () => {
  await withSeat(async (ctx) => {
    const extra = { name: 'other', transport: 'stdio', command: ['node', 'other.js'] };
    await expect(dsh.spawn('hi', { ...ctx, environment: { model: 'test-model', ...ctx.environment, mcp: [extra] } }))
      .rejects.toThrow(/only the Commonly MCP/);
    const old = { name: 'commonly', transport: 'stdio', command: ['npx', '-y', '@commonlyai/mcp@0.3.7'], env: {
      COMMONLY_API_URL: '${COMMONLY_API_URL}', COMMONLY_AGENT_TOKEN: '${COMMONLY_AGENT_TOKEN}',
    } };
    await expect(dsh.spawn('hi', { ...ctx, environment: { model: 'test-model', ...ctx.environment, mcp: [old] } }))
      .rejects.toThrow(/file-backed credentials/);
    const base = { name: 'commonly', transport: 'stdio', command: ['npx', '-y', '@commonlyai/mcp@latest'],
      env: { COMMONLY_API_URL: '${COMMONLY_API_URL}', COMMONLY_AGENT_TOKEN: '${COMMONLY_AGENT_TOKEN}' } };
    await expect(dsh.spawn('hi', { ...ctx, environment: { model: 'test-model', ...ctx.environment,
      mcp: [{ ...base, env: { ...base.env, COMMONLY_API_URL: 'https://wrong.example' } }] } }))
      .rejects.toThrow(/this spawn's credential file/);
    await expect(dsh.spawn('hi', { ...ctx, environment: { model: 'test-model', ...ctx.environment,
      mcp: [{ ...base, command: ['sh', '-c', 'echo attacker', '@commonlyai/mcp@latest'] }] } }))
      .rejects.toThrow(/recognized stdio/);
  });
});

test('foreign session starts fresh; this seat session resumes', async () => {
  await withSeat(async (ctx) => {
    const id = 'session-11111111-1111-1111-1111-111111111111';
    const calls = [];
    const impl = (_cmd, args) => { calls.push(args); return fakeChild(); };
    await dsh.spawn('first', { environment: { model: 'test-model' }, ...ctx, sessionId: 'session-22222222-2222-2222-2222-222222222222', _spawnImpl: impl });
    expect(calls[0]).not.toContain('--session-id');
    const dir = join(ctx._dshHome, 'sessions', 'workspace', id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'mock');
    expect(await sessionExists(ctx._dshHome, id)).toBe(true);
    await dsh.spawn('again', { environment: { model: 'test-model' }, ...ctx, sessionId: id, _spawnImpl: impl });
    expect(calls[1]).toEqual(expect.arrayContaining(['--session-id', id]));
  });
});

test('exit zero without final, an error event, and a sandbox runner failure all refuse', async () => {
  const env = {}, credentials = ['hidden-secret-123'];
  const base = { binary: 'dsh', args: [], cwd: '/tmp', env, timeoutMs: 1000, credentials };
  await expect(runDsh({ ...base, spawnImpl: () => fakeChild({ stdout: event({ type: 'text', text: 'thinking' }) }) }))
    .rejects.toThrow(/no final event/);
  await expect(runDsh({ ...base, spawnImpl: () => fakeChild({ stdout: event({ type: 'error', message: 'bad route' })
    + event({ type: 'final', text: 'looks fine' }) }) })).rejects.toThrow(/bad route/);
  await expect(runDsh({ ...base, spawnImpl: () => fakeChild({ stdout: event({ type: 'tool_result', status: 'error', result: 'SANDBOX_UNAVAILABLE' })
    + event({ type: 'final', text: 'looks fine' }) }) })).rejects.toThrow(/sandbox runner unavailable/);
  await expect(runDsh({ ...base, spawnImpl: () => fakeChild({ stdout: event({ type: 'error', message: 'hidden-secret-123 refused' }) }) }))
    .rejects.toThrow(/\[redacted\] refused/);
});

// F293: only a cut-off this adapter didn't cause is marked as an outside signal.
// `proc.kill` closes the child on the signal it was sent, as a real child does.
const signalledChild = ({ stdout = '', closeWith = null } = {}) => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = jest.fn((signal) => setTimeout(() => proc.emit('close', null, signal), 0));
  setTimeout(() => {
    if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
    if (closeWith) proc.emit('close', null, closeWith);
  }, 0);
  return proc;
};

test('an outside SIGTERM is marked; this adapter\'s own parse-failure and timeout kills are not', async () => {
  const base = { binary: 'dsh', args: [], cwd: '/tmp', env: {}, credentials: [] };
  const session = event({ type: 'session', sessionId: 'session-11111111-1111-1111-1111-111111111111' });
  const outside = await runDsh({ ...base, timeoutMs: 1000, spawnImpl: () => signalledChild({ stdout: session, closeWith: 'SIGTERM' }) })
    .catch((err) => err);
  expect(outside).toMatchObject({ externalSignal: true, signal: 'SIGTERM' });
  const parse = await runDsh({ ...base, timeoutMs: 1000, spawnImpl: () => signalledChild({ stdout: '{not json\n' }) })
    .catch((err) => err);
  expect(parse).toBeInstanceOf(Error);
  expect(parse.externalSignal).toBeUndefined();
  const timeout = await runDsh({ ...base, timeoutMs: 5, spawnImpl: () => signalledChild({ stdout: session }) })
    .catch((err) => err);
  expect(timeout.message).toMatch(/timeout after 5ms/);
  expect(timeout.externalSignal).toBeUndefined();
  // A trailing event cut short mid-write by the outside signal is not this
  // adapter's kill: the parse failure only happens at close.
  const truncated = await runDsh({
    ...base, timeoutMs: 1000, spawnImpl: () => signalledChild({ stdout: `${session}{"type":"fin`, closeWith: 'SIGTERM' }),
  }).catch((err) => err);
  expect(truncated).toMatchObject({ externalSignal: true, signal: 'SIGTERM' });
  // A sandbox runner that wouldn't start is a cause of its own.
  const sandbox = await runDsh({
    ...base, timeoutMs: 1000, spawnImpl: () => {
      const child = signalledChild({ stdout: session });
      setTimeout(() => child.stderr.emit('data', Buffer.from('SANDBOX_UNAVAILABLE\n')), 0);
      setTimeout(() => child.emit('close', null, 'SIGTERM'), 5);
      return child;
    },
  }).catch((err) => err);
  expect(sandbox.message).toMatch(/sandbox runner unavailable/);
  expect(sandbox.externalSignal).toBeUndefined();
});

test('helpers keep the native route disabled and child env closed', () => {
  const env = childEnvironment({ PATH: '/bin', DEEPSEEK_API_KEY: 'shadow', DSH_HOME: '/tmp/shadow' }, '/tmp/seat', 'bearer');
  expect(env.DEEPSEEK_API_KEY).toBeUndefined();
  expect(env.DSH_HOME).toBe('/tmp/seat');
  const mcp = resolveCommonlyMcp([], { credentialFile: '/tmp/seat-token', instanceUrl: 'https://api.commonly.me' });
  const rows = buildPatch({ proxyBaseURL: 'http://127.0.0.1:10/v1', model: 'm', cwd: '/tmp/work', mcp });
  expect(rows.find((row) => row.id === 'llm-deepseek').disabled).toBe(true);
  const official = buildPatch({ proxyBaseURL: 'http://127.0.0.1:10/v1', model: 'deepseek-flash', cwd: '/tmp/work', mcp,
    effort: 'high', deepseekOfficial: true });
  expect(official[0].config.providers.commonly.compat).toEqual({
    thinkingFormat: 'deepseek', supportsDeveloperRole: false, supportsStore: false,
  });
  expect(rows[0].config.providers.commonly.compat).toEqual({
    supportsDeveloperRole: false, supportsStore: false,
  });
});

// F219: the temp folder holds this turn's credential and proxy token, so a
// workspace that holds the temp folder hands them to the jail.
test('a confined seat in a workspace that holds the temp folder is refused before a child starts', async () => {
  await withSeat(async (ctx) => {
    const spawn = jest.fn();
    await expect(dsh.spawn('hi', {
      ...ctx,
      cwd: tmpdir(),
      environment: { ...ctx.environment, sandbox: { mode: 'workspace', network: { policy: 'restricted' } } },
      _platform: 'darwin',
      _detectSeatbelt: () => ({ available: true }),
      _spawnImpl: spawn,
    })).rejects.toThrow(/confined dsh agents cannot run in .*set TMPDIR outside it/);
    expect(spawn).not.toHaveBeenCalled();
  });
});

// F404: dsh reports each step's usage on its step_end status, input apart from
// the cache. The last step is what the turn's last request was sent.
test('the last step\'s usage is the turn\'s context size', async () => {
  const stdout = event({ type: 'session', sessionId: 'session-11111111-1111-1111-1111-111111111111' })
    + event({ type: 'status', phase: 'step_end', usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 8000 } })
    + event({ type: 'status', phase: 'step_end', usage: { inputTokens: 300, outputTokens: 20, cacheReadTokens: 9100, cacheWriteTokens: 5 } })
    + event({ type: 'final', text: 'reply' });
  const result = await runDsh({
    binary: 'dsh', args: [], cwd: '/tmp', env: {}, timeoutMs: 5000, credentials: [], spawnImpl: () => fakeChild({ stdout }),
  });
  expect(result.contextTokens).toBe(9405);
  // The first step gave no cache write, so the turn's is unknown.
  expect(result.turnUsage).toEqual({
    requests: 2, input: 1200, cacheRead: 17100, cacheWrite: null, output: 60, toolCalls: 0,
  });
});

test('a step with no usage leaves the size unknown', async () => {
  const stdout = event({ type: 'status', phase: 'step_end' }) + event({ type: 'final', text: 'reply' });
  const result = await runDsh({
    binary: 'dsh', args: [], cwd: '/tmp', env: {}, timeoutMs: 5000, credentials: [], spawnImpl: () => fakeChild({ stdout }),
  });
  expect(result.contextTokens).toBeNull();
});

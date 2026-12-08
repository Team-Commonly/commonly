/**
 * F784: a Claude Code or Codex agent's own API key, kept in a file.
 *
 * The daemon carries no ANTHROPIC_API_KEY for these adapters, because one
 * machine-wide key would put every agent on this computer on it, and an agent
 * on a key answers the people in its pod. The agent's local record names its
 * key file instead (`apiKeyFile`). Every `agent run` of it, the daemon's
 * included, checks the file and loads the key into its own process only.
 */

import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { Command } from 'commander';

const homeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-seat-key-file-'));
const createClientMock = jest.fn();

await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => homeTmpDir },
  homedir: () => homeTmpDir,
}));
await jest.unstable_mockModule('../src/lib/api.js', () => ({ createClient: createClientMock }));
await jest.unstable_mockModule('../src/lib/adapters/index.js', () => ({
  getAdapter: (name) => (['claude', 'codex', 'pi', 'stub'].includes(name)
    ? { name, detect: async () => true }
    : null),
  listAdapterNames: () => ['claude', 'codex', 'pi', 'stub'],
  listPublicAdapterNames: () => ['claude', 'codex', 'pi'],
}));

const { saveAgentToken, registerAgent } = await import('../src/commands/agent.js');
const {
  applySeatKeyFile, keyFileArgument, keyFileRefusal, resolveSeatKeyFile, seatKeyFileLine, withKeyFileChoice,
  SEAT_KEY_ENV,
} = await import('../src/lib/seat-key-file.js');

afterAll(() => fs.rmSync(homeTmpDir, { recursive: true, force: true }));

const KEY = 'sk-ant-test-not-a-real-key-784';
const keysDir = path.join(homeTmpDir, 'keys');
const workspace = path.join(homeTmpDir, 'workspace');
const scratchRoot = path.join(homeTmpDir, 'scratch');
fs.mkdirSync(keysDir, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });

const writeKey = (name, text = `${KEY}\n`, mode = 0o600, dir = keysDir) => {
  const file = path.join(dir, name);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, text, { mode });
  fs.chmodSync(file, mode);
  return file;
};

describe('the saved choice', () => {
  const base = { agentName: 'k', adapter: 'claude' };

  test('no flag leaves the record as it is, set or not', () => {
    const set = { ...base, apiKeyFile: '/keys/k' };
    expect(withKeyFileChoice(base, undefined)).toBe(base);
    expect(withKeyFileChoice(set, undefined)).toBe(set);
  });

  test('a path is saved, --no-key-file removes it, and a matching choice rewrites nothing', () => {
    const set = withKeyFileChoice(base, '/keys/k');
    expect(set).toEqual({ ...base, apiKeyFile: '/keys/k' });
    expect(withKeyFileChoice(set, '/keys/k')).toBe(set);
    const cleared = withKeyFileChoice(set, false);
    expect(cleared).toEqual(base);
    expect('apiKeyFile' in cleared).toBe(false);
    expect(withKeyFileChoice(base, false)).toBe(base);
  });

  test('a typed path is made absolute where it was typed', () => {
    expect(keyFileArgument('k.key', '/home/me')).toBe('/home/me/k.key');
    expect(keyFileArgument('/abs/k.key', '/home/me')).toBe('/abs/k.key');
  });

  test('only Claude Code and Codex take one, each under the name it already reads', () => {
    expect(SEAT_KEY_ENV).toEqual({ claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY' });
    expect(keyFileRefusal('claude')).toBeNull();
    expect(keyFileRefusal('codex')).toBeNull();
    expect(keyFileRefusal('pi')).toMatch(/provider\.keyFile/);
    expect(keyFileRefusal('acp')).toMatch(/Claude Code and Codex/);
  });
});

describe('loading the key', () => {
  const load = (over = {}) => applySeatKeyFile({
    adapterName: 'claude', workspacePath: workspace, scratchRoot, platform: process.platform, ...over,
  });

  test('no key file loads nothing', async () => {
    const env = {};
    await expect(load({ keyFile: undefined, env })).resolves.toBeNull();
    expect(env).toEqual({});
  });

  test('Claude Code: the key goes in ANTHROPIC_API_KEY and the setup-token that would win is dropped', async () => {
    const keyFile = writeKey('claude.key');
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'oauth', PATH: '/bin' };
    const loaded = await load({ keyFile, env });
    expect(env).toEqual({ ANTHROPIC_API_KEY: KEY, PATH: '/bin' });
    expect(loaded).toEqual({ keyFile: fs.realpathSync(keyFile), envName: 'ANTHROPIC_API_KEY', dropped: ['CLAUDE_CODE_OAUTH_TOKEN'] });
  });

  test('Codex: the key goes in CODEX_API_KEY and CODEX_ACCESS_TOKEN is dropped', async () => {
    const keyFile = writeKey('codex.key');
    const env = { CODEX_ACCESS_TOKEN: 'access' };
    const loaded = await load({ adapterName: 'codex', keyFile, env });
    expect(env).toEqual({ CODEX_API_KEY: KEY });
    expect(loaded.dropped).toEqual(['CODEX_ACCESS_TOKEN']);
  });

  test('another adapter ignores a saved key file and loads nothing', async () => {
    const env = {};
    await expect(load({ adapterName: 'pi', keyFile: writeKey('pi.key'), env })).resolves
      .toEqual({ ignored: true, keyFile: path.join(keysDir, 'pi.key') });
    expect(env).toEqual({});
  });

  test.each([
    ['a relative path', () => 'keys/claude.key', /must be an absolute path/],
    ['a missing file', () => path.join(keysDir, 'nope.key'), /The key file can't be read/],
    ['mode 0644', () => writeKey('open.key', `${KEY}\n`, 0o644), /0600/],
    ['an empty file', () => writeKey('empty.key', '\n'), /is empty/],
    ['two lines', () => writeKey('two.key', `${KEY}\nsecond\n`), /one key on one line/],
    ['a file inside the agent\'s folder', () => writeKey('in-workspace.key', `${KEY}\n`, 0o600, workspace), /outside the folder the agent works in/],
    ['a file inside the scratch folders', () => {
      fs.mkdirSync(scratchRoot, { recursive: true });
      return writeKey('in-scratch.key', `${KEY}\n`, 0o600, scratchRoot);
    }, /outside the folder the agent works in/],
    ['a file with a second link', () => {
      const file = writeKey('linked.key');
      fs.rmSync(path.join(keysDir, 'linked-2.key'), { force: true });
      fs.linkSync(file, path.join(keysDir, 'linked-2.key'));
      return file;
    }, /link/],
  ])('%s is refused, the environment is untouched, and the message never holds the key', async (_name, file, reason) => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'oauth' };
    const error = await load({ keyFile: file(), env }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(reason);
    expect(error.message).not.toContain(KEY);
    expect(env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'oauth' });
  });

  test('the check reads nothing', async () => {
    const keyFile = writeKey('unread.key');
    await expect(resolveSeatKeyFile({ keyFile, workspacePath: workspace, scratchRoot })).resolves
      .toBe(fs.realpathSync(keyFile));
  });
});

describe('the line agent run logs', () => {
  const loaded = { keyFile: '/keys/k.key', envName: 'ANTHROPIC_API_KEY', dropped: ['CLAUDE_CODE_OAUTH_TOKEN'] };

  test('names the file and the variable, never the key, and doesn\'t promise the key wins', () => {
    const line = seatKeyFileLine(loaded, 'claude');
    expect(line).toContain('/keys/k.key');
    expect(line).toContain('ANTHROPIC_API_KEY');
    expect(line).toContain('CLAUDE_CODE_OAUTH_TOKEN is left out');
    expect(line).toContain('one on your own login takes requests only from you');
  });

  test('Codex says a personal ChatGPT login still wins', () => {
    expect(seatKeyFileLine({ ...loaded, envName: 'CODEX_API_KEY', dropped: [] }, 'codex'))
      .toContain('While a personal ChatGPT login is signed in to Codex here, Codex uses that instead');
  });

  test('a key file another adapter ignores is said to be unused', () => {
    expect(seatKeyFileLine({ ignored: true, keyFile: '/keys/k.key' }, 'pi')).toMatch(/is not used.*runs pi/);
  });
});

describe('agent run and agent config', () => {
  const reachedLoop = 'agent run reached its poll loop';
  const tokenPath = path.join(homeTmpDir, '.commonly', 'tokens', 'byo-key.json');
  const baseRecord = (over = {}) => ({
    agentName: 'byo-key',
    podId: 'pod-1',
    instanceUrl: 'https://api.commonly.me',
    runtimeToken: 'cm_agent_test',
    adapter: 'claude',
    ...over,
  });
  const savedRecord = () => JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
  let logSpy;
  let errorSpy;
  let warnSpy;
  let exitSpy;
  let savedEnv;

  beforeEach(() => {
    savedEnv = Object.fromEntries(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'COMMONLY_MANAGED_RUNNER', 'COMMONLY_AGENT_TOKEN']
      .map((key) => [key, process.env[key]]));
    // A key in the env skips the Claude Code sign-in probe, so no binary runs.
    process.env.ANTHROPIC_API_KEY = 'shell-key';
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.COMMONLY_MANAGED_RUNNER;
    delete process.env.COMMONLY_AGENT_TOKEN;
    saveAgentToken('byo-key', baseRecord());
    createClientMock.mockImplementation(() => { throw new Error(reachedLoop); });
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const spy of [logSpy, errorSpy, warnSpy, exitSpy]) spy.mockRestore();
    createClientMock.mockReset();
  });

  const cli = async (...args) => {
    const program = new Command();
    program.exitOverride();
    registerAgent(program);
    return program.parseAsync(['agent', ...args], { from: 'user' });
  };
  const output = () => [...logSpy.mock.calls, ...warnSpy.mock.calls].map((call) => call.join(' ')).join('\n');
  const errors = () => errorSpy.mock.calls.map((call) => call.join(' ')).join('\n');

  test('run --key-file saves the path, loads the key into this process and says which file', async () => {
    const keyFile = writeKey('run.key');
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth';
    await expect(cli('run', 'byo-key', '--key-file', keyFile)).rejects.toThrow(reachedLoop);
    expect(savedRecord().apiKeyFile).toBe(keyFile);
    expect(process.env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(`${output()}\n${errors()}`).not.toContain(KEY);
  });

  test('a daemon-started run (no flag) reads the saved key file', async () => {
    const keyFile = writeKey('daemon.key');
    saveAgentToken('byo-key', baseRecord({ apiKeyFile: keyFile, machineId: 'machine-a' }));
    process.env.COMMONLY_MANAGED_RUNNER = '1';
    await expect(cli('run', 'byo-key')).rejects.toThrow(reachedLoop);
    expect(process.env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(savedRecord().apiKeyFile).toBe(keyFile);
    expect(savedRecord().machineId).toBe('machine-a');
  });

  test('run with a key file that fails a check stops and saves nothing', async () => {
    const keyFile = writeKey('bad-run.key', `${KEY}\n`, 0o644);
    await expect(cli('run', 'byo-key', '--key-file', keyFile)).rejects.toThrow('exit 1');
    expect('apiKeyFile' in savedRecord()).toBe(false);
    expect(process.env.ANTHROPIC_API_KEY).toBe('shell-key');
    expect(errors()).toMatch(/0600.*agent config byo-key --no-key-file/s);
  });

  test('run --no-key-file removes the saved path and loads nothing', async () => {
    saveAgentToken('byo-key', baseRecord({ apiKeyFile: writeKey('gone.key') }));
    await expect(cli('run', 'byo-key', '--no-key-file')).rejects.toThrow(reachedLoop);
    expect('apiKeyFile' in savedRecord()).toBe(false);
    expect(process.env.ANTHROPIC_API_KEY).toBe('shell-key');
  });

  test('run --key-file on another adapter is refused before anything is saved', async () => {
    saveAgentToken('byo-key', baseRecord({ adapter: 'pi' }));
    await expect(cli('run', 'byo-key', '--key-file', writeKey('pi-run.key'))).rejects.toThrow('exit 1');
    expect('apiKeyFile' in savedRecord()).toBe(false);
    expect(errors()).toMatch(/provider\.keyFile/);
  });

  test('config --key-file alone stays on this computer: no server call, every other field kept', async () => {
    const keyFile = writeKey('config.key');
    saveAgentToken('byo-key', baseRecord({ displayName: 'Byo Key', workspacePath: workspace }));
    await cli('config', 'byo-key', '--key-file', keyFile);
    expect(createClientMock).not.toHaveBeenCalled();
    const { savedAt: _stamp, ...saved } = savedRecord();
    expect(saved).toEqual(baseRecord({ displayName: 'Byo Key', workspacePath: workspace, apiKeyFile: keyFile }));
    expect((fs.statSync(tokenPath).mode & 0o777)).toBe(0o600);
    expect(output()).toMatch(/runs on the API key in .*config\.key/);
    expect(output()).toMatch(/daemon restart/);
    // It checks; it doesn't load. This process isn't the agent's.
    expect(process.env.ANTHROPIC_API_KEY).toBe('shell-key');
  });

  test('config --key-file with a file that fails a check saves nothing', async () => {
    await expect(cli('config', 'byo-key', '--key-file', writeKey('bad-config.key', '\n'))).rejects.toThrow('exit 1');
    expect('apiKeyFile' in savedRecord()).toBe(false);
    expect(errors()).toMatch(/is empty/);
  });

  test('config --no-key-file goes back to the login', async () => {
    saveAgentToken('byo-key', baseRecord({ apiKeyFile: writeKey('back.key') }));
    await cli('config', 'byo-key', '--no-key-file');
    expect('apiKeyFile' in savedRecord()).toBe(false);
    expect(output()).toMatch(/no longer uses a key file/);
  });
});

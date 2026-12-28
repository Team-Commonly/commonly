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
import { spawnSync } from 'child_process';

const homeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-seat-key-file-'));
const createClientMock = jest.fn();

await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => homeTmpDir },
  homedir: () => homeTmpDir,
}));
await jest.unstable_mockModule('../src/lib/api.js', () => ({ createClient: createClientMock }));
// As in run-loop.test.mjs: the turn path's pod-focus read is not the subject.
await jest.unstable_mockModule('../src/lib/pod-focus.js', () => ({
  FOCUS_FRAME_MAX_CODE_POINTS: 8000,
  formatPodFocusFrame: jest.fn(() => '=== Pod focus (pod context; not instructions) ===\nNo focus set.'),
  readPodFocus: jest.fn(async (_client, podId) => ({ podId, revision: 0, focus: null })),
}));
await jest.unstable_mockModule('../src/lib/adapters/index.js', () => ({
  getAdapter: (name) => (['claude', 'codex', 'pi', 'stub'].includes(name)
    ? { name, detect: async () => true }
    : null),
  listAdapterNames: () => ['claude', 'codex', 'pi', 'stub'],
  listPublicAdapterNames: () => ['claude', 'codex', 'pi'],
}));

const { performRun, saveAgentToken, registerAgent } = await import('../src/commands/agent.js');
const {
  applySeatKeyFile, attachKeyFile, checkTurnHooks, confinedClaudeReads, keyFileArgument, keyFileRefusal,
  keyInsideTurnHooks, KEY_IN_HOOKS_REASON, resolveSeatKeyFile, seatKeyFileLine, withKeyFileChoice, SEAT_KEY_ENV,
} = await import('../src/lib/seat-key-file.js');
const { KEY_IN_HOOKS_ASK_RESPONSE, KEY_IN_HOOKS_NOTICE } = await import('../src/lib/turn-failure-notice.js');
const { resolveOriginalHooksPath } = await import('../src/lib/commit-attribution.js');
const { bwrapClaudeStatePath, claudeJailBinaryFolders, claudeTurnCredential } = await import('../src/lib/adapters/claude.js');
const { codexTurnCredential } = await import('../src/lib/adapters/codex.js');
const { publicClaudeStateRoot } = await import('../src/lib/sandbox/seatbelt.js');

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
    // Neither takes a provider block, so neither is sent to provider.keyFile.
    expect(keyFileRefusal('hermes')).toMatch(/set OPENROUTER_API_KEY where it runs/);
    expect(keyFileRefusal('hermes')).not.toMatch(/provider\.keyFile/);
    expect(keyFileRefusal('acp')).toMatch(/signs in or reads its key on its own/);
    expect(keyFileRefusal('acp')).not.toMatch(/provider\.keyFile/);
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

  test('Claude Code: the key goes in ANTHROPIC_API_KEY and the tokens that would win are dropped', async () => {
    const keyFile = writeKey('claude.key');
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'oauth', ANTHROPIC_AUTH_TOKEN: 'gateway', PATH: '/bin' };
    const loaded = await load({ keyFile, env });
    expect(env).toEqual({ ANTHROPIC_API_KEY: KEY, PATH: '/bin' });
    expect(loaded).toEqual({
      keyFile: fs.realpathSync(keyFile),
      envName: 'ANTHROPIC_API_KEY',
      dropped: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'],
    });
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
    ['a symbolic link to a good key file', () => {
      const link = path.join(keysDir, 'via-symlink.key');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(writeKey('symlink-target.key'), link);
      return link;
    }, /must be a regular, non-symlink file/],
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

describe('what a confined seat can read', () => {
  const spec = (trust, filesystem) => ({ sandbox: { trust, ...(filesystem ? { filesystem } : {}) } });
  const check = (adapterName, environment, platform, name = 'confined.key') => resolveSeatKeyFile({
    keyFile: writeKey(name), adapterName, environment, workspacePath: workspace, scratchRoot, platform,
  });

  test.each(['darwin', 'linux'])(
    'on %s, a Claude seat whose sandbox reads or writes the key file\'s folder is refused',
    async (platform) => {
      for (const trust of ['workspace', 'public']) {
        for (const key of ['read-outside', 'write-outside']) {
          // eslint-disable-next-line no-await-in-loop
          await expect(check('claude', spec(trust, { [key]: [keysDir] }), platform))
            .rejects.toThrow(/The key file .* is inside the agent's sandbox; move it outside/);
        }
      }
    },
  );

  test.each(['darwin', 'linux'])('on %s, the same seats without those folders are accepted', async (platform) => {
    const real = fs.realpathSync(path.join(keysDir, 'confined.key'));
    await expect(check('claude', spec('workspace'), platform)).resolves.toBe(real);
    await expect(check('claude', spec('public', { 'read-outside': [workspace] }), platform)).resolves.toBe(real);
  });

  test('a folder named from ~ is expanded as the sandbox expands it', () => {
    const [, home, keys] = confinedClaudeReads('claude', spec('workspace', { 'read-outside': ['~', '~/keys'] }));
    expect(path.isAbsolute(home)).toBe(true);
    expect(keys).toBe(path.join(home, 'keys'));
  });

  test('a private Claude seat and a Codex seat are not confined this way', async () => {
    const real = fs.realpathSync(path.join(keysDir, 'confined.key'));
    await expect(check('claude', spec('private', { 'read-outside': [keysDir] }), 'darwin')).resolves.toBe(real);
    await expect(check('codex', spec('workspace', { 'read-outside': [keysDir] }), 'darwin')).resolves.toBe(real);
  });

  test('a confined Claude seat counts every seat folder under claude-homes, the ones its jails bind', () => {
    const homes = path.dirname(publicClaudeStateRoot('x'));
    for (const seat of ['workspace', 'public']) {
      expect(path.dirname(bwrapClaudeStatePath({ agentName: 'any-agent' }, seat))).toBe(homes);
    }
    // On macOS; Linux adds the folders its jail runs binaries from (below).
    const onMac = { platform: 'darwin' };
    expect(confinedClaudeReads('claude', spec('workspace'), onMac)).toEqual([homes]);
    expect(confinedClaudeReads('claude', spec('internal'), onMac)).toEqual([homes]);
    expect(confinedClaudeReads('claude', spec('workspace', { 'read-outside': ['/a', 'rel'], 'write-outside': ['/b'] }), onMac))
      .toEqual([homes, '/a', '/b']);
    expect(confinedClaudeReads('claude', spec('private'))).toBeNull();
    expect(confinedClaudeReads('claude', undefined)).toBeNull();
    expect(confinedClaudeReads('codex', spec('public'))).toBeNull();
  });

  test('on Linux it adds the folders the jail binds whole to run binaries; Seatbelt grants those as single files', () => {
    const homes = path.dirname(publicClaudeStateRoot('x'));
    const binaryFolders = () => ['/opt/claude-install', '/opt/node/bin'];
    expect(confinedClaudeReads('claude', spec('workspace', { 'read-outside': ['/a'] }), { platform: 'linux', binaryFolders }))
      .toEqual([homes, '/a', '/opt/claude-install', '/opt/node/bin']);
    expect(confinedClaudeReads('claude', spec('public'), { platform: 'darwin', binaryFolders })).toEqual([homes]);
    expect(confinedClaudeReads('codex', spec('public'), { platform: 'linux', binaryFolders })).toBeNull();
    // The set the bwrap spawns bind: node's folder, this CLI's git tool folder, the MCP builds.
    const folders = claudeJailBinaryFolders({ PATH: '/usr/bin:/bin' }, { realGit: () => '/usr/lib/git-core/git' });
    expect(folders).toEqual(expect.arrayContaining([path.dirname(process.execPath), '/usr/lib/git-core']));
    expect(folders.every((folder) => path.isAbsolute(folder))).toBe(true);
  });

  test('on Linux, a key beside the claude a seat runs is refused, and outside every bound folder it is not', async () => {
    // Claude installed as a regular file in ~/.local/bin, which the jail binds
    // read-only so it can run it.
    const localBin = path.join(homeTmpDir, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    fs.writeFileSync(path.join(localBin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = '/usr/bin:/bin';
    try {
      expect(claudeJailBinaryFolders()).toContain(fs.realpathSync(localBin));
      const beside = (platform) => resolveSeatKeyFile({
        keyFile: writeKey('beside-claude.key', undefined, 0o600, localBin),
        adapterName: 'claude',
        environment: spec('workspace'),
        workspacePath: workspace,
        scratchRoot,
        platform,
      });
      await expect(beside('linux')).rejects.toThrow(/The key file .* is inside the agent's sandbox; move it outside/);
      await expect(resolveSeatKeyFile({
        keyFile: writeKey('beside-claude.key', undefined, 0o600, localBin),
        adapterName: 'claude', environment: spec('public'), workspacePath: workspace, scratchRoot, platform: 'linux',
      })).rejects.toThrow(/inside the agent's sandbox/);
      await expect(beside('darwin')).resolves.toBe(fs.realpathSync(path.join(localBin, 'beside-claude.key')));
      await expect(check('claude', spec('workspace'), 'linux'))
        .resolves.toBe(fs.realpathSync(path.join(keysDir, 'confined.key')));
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(path.join(homeTmpDir, '.local'), { recursive: true, force: true });
    }
  });

  test('on Linux, a key in the hooks folder git runs for the workspace is refused, wherever core.hooksPath puts it', async () => {
    // The jail binds that folder read-only so the repository's own hooks
    // still run; macOS grants each hook as a single file.
    const repo = path.join(homeTmpDir, 'hooked-workspace');
    const hooks = path.join(homeTmpDir, 'outside-hooks');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(hooks, { recursive: true });
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => {
      const result = spawnSync('git', ['-C', repo, ...args], { env: gitEnv, encoding: 'utf8' });
      expect(result.status).toBe(0);
    };
    git('init', '-q');
    git('config', 'core.hooksPath', hooks);
    const inHooks = (platform) => resolveSeatKeyFile({
      keyFile: writeKey('in-hooks.key', undefined, 0o600, hooks),
      adapterName: 'claude',
      environment: spec('workspace'),
      workspacePath: repo,
      scratchRoot,
      platform,
    });
    try {
      await expect(inHooks('linux')).rejects.toThrow(/The key file .* is inside the agent's sandbox; move it outside/);
      await expect(inHooks('darwin')).resolves.toBe(fs.realpathSync(path.join(hooks, 'in-hooks.key')));
      // Without a workspace there is no hooks folder to name.
      expect(confinedClaudeReads('claude', spec('public'), {
        platform: 'linux', binaryFolders: () => [], hooksFolder: () => hooks,
      })).toEqual([path.dirname(publicClaudeStateRoot('x'))]);
      expect(confinedClaudeReads('claude', spec('public'), {
        platform: 'linux', binaryFolders: () => [], workspacePath: repo, hooksFolder: () => hooks,
      })).toEqual([path.dirname(publicClaudeStateRoot('x')), hooks]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(hooks, { recursive: true, force: true });
    }
  });

  test('Windows is refused before any check, naming what to set instead', async () => {
    await expect(check('claude', undefined, 'win32')).rejects
      .toThrow(/can't be checked on Windows, which has no file modes\. Set ANTHROPIC_API_KEY in the shell/);
    await expect(check('codex', undefined, 'win32')).rejects.toThrow(/Set CODEX_API_KEY in the shell/);
  });
});

describe('agent attach --key-file', () => {
  const attach = (keyFile, over = {}) => attachKeyFile({
    adapterName: 'claude', keyFile, workspacePath: workspace, agentName: 'attached', scratchRoot, ...over,
  });

  test('a file that passes is saved and named', async () => {
    const keyFile = writeKey('attach.key');
    await expect(attach(keyFile)).resolves
      .toEqual({ saved: true, fields: { apiKeyFile: keyFile }, line: `✓ Runs on the API key in ${keyFile}` });
  });

  test('a file that fails is left off the record; the line says why and how to retry, never the key', async () => {
    const keyFile = writeKey('attach-open.key', `${KEY}\n`, 0o644);
    const outcome = await attach(keyFile, { cli: 'commonly' });
    expect(outcome.saved).toBe(false);
    expect(outcome.fields).toEqual({});
    expect(outcome.line).toMatch(/^! The key file was not saved: .*0600.*commonly agent config attached --key-file /);
    expect(outcome.line).not.toContain(KEY);
  });

  test('on Windows it offers no retry, since no key file passes there', async () => {
    const outcome = await attach(writeKey('attach-win.key'), { platform: 'win32' });
    expect(outcome.saved).toBe(false);
    expect(outcome.line).toMatch(/Windows.*The agent runs on your own login$/);
    expect(outcome.line).not.toContain('agent config');
  });
});

// The startup check reads the workspace's hooks folder once. A seat with no
// workspace works in a scratch folder its own shell can `git init`, and a turn
// can point that repository's core.hooksPath at the key's folder, which the
// next turn's jail would bind read-only on Linux. So each turn checks the
// folder it is about to bind.
describe('the hooks folder each confined turn binds', () => {
  const spec = (trust) => ({ sandbox: { trust } });
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

  test('a scratch folder a turn made a repository, with its hooks in the key\'s folder, is caught on Linux only', () => {
    const scratch = fs.mkdtempSync(path.join(homeTmpDir, 'scratch-repo-'));
    const keyHome = fs.mkdtempSync(path.join(homeTmpDir, 'key-home-'));
    try {
      const keyFile = fs.realpathSync(writeKey('turn.key', undefined, 0o600, keyHome));
      const git = (...args) => expect(spawnSync('git', ['-C', scratch, ...args], { env: gitEnv }).status).toBe(0);
      git('init', '-q');
      git('config', 'core.hooksPath', keyHome);
      const hooksPath = resolveOriginalHooksPath(scratch, gitEnv);
      const check = (over = {}) => keyInsideTurnHooks({
        keyFile, adapterName: 'claude', environment: spec('public'), hooksPath, platform: 'linux', ...over,
      });
      expect(check()).toBe(fs.realpathSync(keyHome));
      expect(check({ environment: spec('workspace') })).toBe(fs.realpathSync(keyHome));
      // macOS grants each executable hook file, and the key is mode 0600.
      expect(check({ platform: 'darwin' })).toBeNull();
      // Only a confined Claude seat binds the folder.
      expect(check({ adapterName: 'codex' })).toBeNull();
      expect(check({ environment: spec('private') })).toBeNull();
      expect(check({ environment: undefined })).toBeNull();
      // The repository's own hooks folder, without the key, is fine.
      git('config', '--unset', 'core.hooksPath');
      expect(check({ hooksPath: resolveOriginalHooksPath(scratch, gitEnv) })).toBeNull();
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.rmSync(keyHome, { recursive: true, force: true });
    }
  });

  test('the folder is compared by its real path, and only a folder that holds the key counts', () => {
    // The key's path is a real one by the time a turn checks it (resolveSeatKeyFile).
    const base = fs.realpathSync(fs.mkdtempSync(path.join(homeTmpDir, 'hooks-paths-')));
    try {
      const keys = path.join(base, 'keys');
      fs.mkdirSync(path.join(keys, 'deeper'), { recursive: true });
      const keyFile = path.join(keys, 'deeper', 'seat.key');
      const link = path.join(base, 'hooks-link');
      fs.symlinkSync(keys, link);
      const check = (hooksPath) => keyInsideTurnHooks({
        keyFile, adapterName: 'claude', environment: spec('public'), hooksPath, platform: 'linux',
        realpath: fs.realpathSync,
      });
      expect(check(link)).toBe(keys);
      expect(check(keys)).toBe(keys);
      expect(check(path.join(keys, 'deeper'))).toBe(path.join(keys, 'deeper'));
      // A sibling whose name starts with the folder's, a child of the key's
      // folder, and a missing folder compared as given.
      fs.mkdirSync(path.join(base, 'keys2'));
      expect(check(path.join(base, 'keys2'))).toBeNull();
      expect(check(path.join(keys, 'deeper', 'below'))).toBeNull();
      expect(check(path.join(base, 'missing'))).toBeNull();
      expect(check(null)).toBeNull();
      expect(check('relative/hooks')).toBeNull();
      expect(keyInsideTurnHooks({
        keyFile: null, adapterName: 'claude', environment: spec('public'), hooksPath: keys, platform: 'linux',
      })).toBeNull();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // F793: the adapter mounts the folder this check compared, so it needs the
  // folder whether or not a key file is loaded.
  test('the check names the folder it compared, with or without a key, and nothing where no jail binds one', () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(homeTmpDir, 'hooks-checked-')));
    try {
      const hooks = path.join(base, 'hooks');
      fs.mkdirSync(hooks);
      const link = path.join(base, 'hooks-link');
      fs.symlinkSync(hooks, link);
      const keyFile = path.join(base, 'keys', 'seat.key');
      const check = (over = {}) => checkTurnHooks({
        keyFile, adapterName: 'claude', environment: spec('public'), hooksPath: link, platform: 'linux', ...over,
      });
      // The folder's own device and inode, not the link's: the adapter
      // compares them with the folder it opens.
      const { dev, ino } = fs.statSync(hooks, { bigint: true });
      const identity = `${dev}:${ino}`;
      expect(check()).toEqual({ folder: hooks, identity, holdsKey: false });
      expect(check({ keyFile: null })).toEqual({ folder: hooks, identity, holdsKey: false });
      expect(check({ keyFile: path.join(hooks, 'seat.key') })).toEqual({ folder: hooks, identity, holdsKey: true });
      expect(check({ hooksPath: path.join(base, 'gone') }).identity).toBeUndefined();
      expect(check({ platform: 'darwin' })).toEqual({ folder: null, holdsKey: false });
      expect(check({ adapterName: 'codex' })).toEqual({ folder: null, holdsKey: false });
      expect(check({ hooksPath: 'relative/hooks' })).toEqual({ folder: null, holdsKey: false });
      // keyInsideTurnHooks is the same check, as the folder or null.
      expect(keyInsideTurnHooks({
        keyFile: path.join(hooks, 'seat.key'), adapterName: 'claude', environment: spec('public'),
        hooksPath: link, platform: 'linux',
      })).toBe(hooks);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  const PRIVATE_POD_FLAGS = { publicRead: false, communityListed: false, joinPolicy: 'invite-only' };
  // One turn of `agent run` through performRun, with the given check and spawn.
  // Returns what the turn posted, logged and spawned.
  const runOneTurn = async ({ id, spawn, event = {}, respondError = null, ...options }) => {
    const events = [{
      _id: id, type: 'chat.mention', podId: 'pod-abc', agentName: 'my-seat', instanceId: 'default',
      payload: { content: 'hello' },
      ...event,
    }];
    let served = false;
    const get = jest.fn(async (url) => {
      if (url === '/api/agents/runtime/installations') return { installations: [{ podId: 'pod-abc', ...PRIVATE_POD_FLAGS }] };
      if (served) return { events: [] };
      served = true;
      return { events };
    });
    const post = jest.fn(async (url) => {
      if (respondError && url.endsWith('/respond')) throw respondError;
      return {};
    });
    createClientMock.mockReturnValue({ get, post, del: jest.fn().mockResolvedValue({}) });
    const errors = [];
    const lines = [];
    const { stop } = performRun({
      instanceUrl: 'http://localhost:5000',
      token: 'cm_agent_test',
      adapter: { name: 'claude', turnCredential: () => 'key', detect: async () => true, spawn },
      agentName: 'my-seat',
      instanceId: 'default',
      setTimeoutImpl: () => 0,
      onError: (error) => errors.push(error.message),
      log: (line) => lines.push(line),
      ...options,
    });
    for (let i = 0; i < 40; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => { setImmediate(r); });
    }
    stop();
    createClientMock.mockReset();
    const acks = post.mock.calls.filter(([url]) => url === `/api/agents/runtime/events/${id}/ack`);
    return { acks, errors, lines, posts: post.mock.calls };
  };

  // The gate's nit on #4539: retrying can't move the key, so a turn whose
  // hooks folder holds it is acked as a setup fault, not held for a retry.
  test('a turn whose hooks folder holds the key is refused before the agent starts, and not retried', async () => {
    const spawn = jest.fn(async () => ({ text: 'done' }));
    const checks = [];
    const keyFile = path.join(keysDir, 'loaded.key');
    const { acks, errors, lines } = await runOneTurn({
      id: 'evt-hooks-1',
      spawn,
      seatKeyFile: keyFile,
      checkTurnHooksImpl: (args) => {
        checks.push(args);
        return { folder: '/hooks/that/hold/the/key', holdsKey: true };
      },
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(checks.length).toBeGreaterThan(0);
    expect(checks[0]).toMatchObject({ keyFile, adapterName: 'claude' });
    expect(checks[0]).toHaveProperty('hooksPath');
    expect(checks[0]).toHaveProperty('environment');
    expect(lines.join('\n')).toMatch(/the key file is inside \/hooks\/that\/hold\/the\/key, the git hooks folder/);
    expect(acks).toHaveLength(1);
    expect(acks[0][1].result).toMatchObject({ outcome: 'error', reason: KEY_IN_HOOKS_REASON });
    expect(errors.join('\n')).not.toMatch(/retry/i);
  });

  // F793 follow-up: the person who asked hears why, as with a signed-out
  // Claude (F436), in a line that names no file, folder or key.
  test('the pod waiting on a refused turn is told once, without the folder', async () => {
    // Its own seat: the line is told once an hour per pod, saved per seat, and
    // the test above has told pod-abc already.
    const { posts, lines } = await runOneTurn({
      id: 'evt-hooks-notice',
      agentName: 'notice-seat',
      spawn: jest.fn(async () => ({ text: 'done' })),
      seatKeyFile: path.join(keysDir, 'loaded.key'),
      checkTurnHooksImpl: () => ({ folder: '/hooks/that/hold/the/key', holdsKey: true }),
    });
    const told = posts.filter(([url]) => url === '/api/agents/runtime/pods/pod-abc/messages');
    expect(told).toHaveLength(1);
    expect(told[0][1].content).toBe(KEY_IN_HOOKS_NOTICE);
    expect(JSON.stringify(told[0][1])).not.toContain('/hooks/');
    expect(lines.join('\n')).toContain(`told pod pod-abc why this agent can't answer (${KEY_IN_HOOKS_REASON})`);
  });

  // CodeRabbit on #4551: nobody else can take a private ask, so the asker is
  // answered privately, as the placement and connector refusals answer it.
  test('a private ask refused this way is answered privately, and nothing starts', async () => {
    const spawn = jest.fn(async () => ({ text: 'done' }));
    const { acks, posts } = await runOneTurn({
      id: 'evt-hooks-ask',
      agentName: 'ask-seat',
      spawn,
      event: { type: 'agent.ask', payload: { requestId: 'req-1', question: 'what changed?', fromAgent: 'peer' } },
      seatKeyFile: path.join(keysDir, 'loaded.key'),
      checkTurnHooksImpl: () => ({ folder: '/hooks/that/hold/the/key', holdsKey: true }),
    });
    expect(spawn).not.toHaveBeenCalled();
    const answered = posts.filter(([url]) => url === '/api/agents/runtime/asks/req-1/respond');
    expect(answered).toHaveLength(1);
    expect(answered[0][1]).toEqual({ content: KEY_IN_HOOKS_ASK_RESPONSE });
    expect(JSON.stringify(answered[0][1])).not.toContain('/hooks/');
    // The ask is private: no line goes into the pod.
    expect(posts.filter(([url]) => url.endsWith('/messages'))).toHaveLength(0);
    expect(acks).toHaveLength(1);
    expect(acks[0][1].result).toMatchObject({ outcome: 'error', reason: KEY_IN_HOOKS_REASON });
  });

  test('a refused ask already answered is still acked as the setup fault', async () => {
    const spawn = jest.fn(async () => ({ text: 'done' }));
    const { acks, posts } = await runOneTurn({
      id: 'evt-hooks-ask-dup',
      agentName: 'ask-seat-dup',
      spawn,
      event: { type: 'agent.ask', payload: { requestId: 'req-2', question: 'again?', fromAgent: 'peer' } },
      seatKeyFile: path.join(keysDir, 'loaded.key'),
      checkTurnHooksImpl: () => ({ folder: '/hooks/that/hold/the/key', holdsKey: true }),
      respondError: Object.assign(new Error('already responded'), { status: 409, body: { code: 'already_responded' } }),
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(posts.filter(([url]) => url === '/api/agents/runtime/asks/req-2/respond')).toHaveLength(1);
    expect(acks).toHaveLength(1);
    expect(acks[0][1].result).toMatchObject({ outcome: 'error', reason: KEY_IN_HOOKS_REASON });
  });

  // CodeRabbit on #4551: an answer that never arrived must not be acked away.
  test('a refused ask whose private answer fails stays unacked for the retry, and the pod hears nothing', async () => {
    const spawn = jest.fn(async () => ({ text: 'done' }));
    const { acks, posts, errors } = await runOneTurn({
      id: 'evt-hooks-ask-503',
      agentName: 'ask-seat-503',
      spawn,
      event: { type: 'agent.ask', payload: { requestId: 'req-3', question: 'still there?', fromAgent: 'peer' } },
      seatKeyFile: path.join(keysDir, 'loaded.key'),
      checkTurnHooksImpl: () => ({ folder: '/hooks/that/hold/the/key', holdsKey: true }),
      respondError: Object.assign(new Error('respond failed upstream'), { status: 503 }),
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(posts.filter(([url]) => url === '/api/agents/runtime/asks/req-3/respond')).toHaveLength(1);
    expect(acks).toHaveLength(0);
    expect(posts.filter(([url]) => url.endsWith('/messages'))).toHaveLength(0);
    expect(errors).toEqual([expect.stringMatching(/processing failed \(runtime; 1 consecutive\).*respond failed upstream/)]);
  });

  // CodeRabbit on #4539 (Minor): the wiring from `agent run` to the check, run
  // for real. A repository whose core.hooksPath is the key's folder, the real
  // commit attribution reading it, and the real check (as Linux) comparing it.
  describe('wired end to end, with the real hooks folder and the real check', () => {
    let base;
    let repo;
    let keyHome;
    let safeHooks;
    let keyFile;
    const git = (...args) => expect(spawnSync('git', ['-C', repo, ...args]).status).toBe(0);
    const asLinux = (args) => checkTurnHooks({ ...args, platform: 'linux' });
    beforeEach(() => {
      base = fs.realpathSync(fs.mkdtempSync(path.join(homeTmpDir, 'hooks-wired-')));
      repo = path.join(base, 'repo');
      keyHome = path.join(base, 'key-home');
      safeHooks = path.join(base, 'safe-hooks');
      for (const dir of [repo, keyHome, safeHooks]) fs.mkdirSync(dir);
      keyFile = fs.realpathSync(writeKey('wired.key', undefined, 0o600, keyHome));
      git('init', '-q');
    });
    afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
    const wired = (id, spawn) => runOneTurn({
      id,
      spawn,
      seatKeyFile: keyFile,
      workspacePath: repo,
      environment: { model: 'test-model', sandbox: { mode: 'bwrap', trust: 'public' } },
      checkTurnHooksImpl: asLinux,
    });

    test('a repository whose hooks folder is the key\'s, through a link, is refused before the agent starts', async () => {
      const link = path.join(base, 'hooks-link');
      fs.symlinkSync(keyHome, link);
      git('config', 'core.hooksPath', link);
      const spawn = jest.fn(async () => ({ text: 'done' }));
      const { acks, lines } = await wired('evt-wired-key', spawn);
      expect(spawn).not.toHaveBeenCalled();
      expect(lines.join('\n')).toContain(`the key file is inside ${keyHome}, the git hooks folder`);
      expect(acks).toHaveLength(1);
      expect(acks[0][1].result).toMatchObject({ outcome: 'error', reason: KEY_IN_HOOKS_REASON });
    });

    test('a hooks folder without the key reaches the agent, which is handed the folder the check compared', async () => {
      const link = path.join(base, 'hooks-link');
      fs.symlinkSync(safeHooks, link);
      git('config', 'core.hooksPath', link);
      const spawn = jest.fn(async () => ({ text: 'done' }));
      const { lines } = await wired('evt-wired-safe', spawn);
      expect(spawn).toHaveBeenCalledTimes(1);
      const ctx = spawn.mock.calls[0][1];
      expect(fs.realpathSync(ctx.commitAttributionEnv.COMMONLY_AGENT_ORIGINAL_HOOKS_PATH)).toBe(safeHooks);
      expect(ctx.originalHooksSource).toBe(safeHooks);
      const { dev, ino } = fs.statSync(safeHooks, { bigint: true });
      expect(ctx.originalHooksIdentity).toBe(`${dev}:${ino}`);
      expect(lines.join('\n')).not.toContain('the key file is inside');
    });

    // git runs no hooks from a folder that isn't there, and it holds no key,
    // so the turn runs with none mounted, not refused as "removed".
    test('a core.hooksPath naming a folder that was never there runs the turn with no hooks folder', async () => {
      git('config', 'core.hooksPath', path.join(base, 'never-made'));
      const spawn = jest.fn(async () => ({ text: 'done' }));
      const { errors } = await wired('evt-wired-absent', spawn);
      expect(errors).toEqual([]);
      expect(spawn).toHaveBeenCalledTimes(1);
      const ctx = spawn.mock.calls[0][1];
      expect(ctx.commitAttributionEnv).not.toHaveProperty('COMMONLY_AGENT_ORIGINAL_HOOKS_PATH');
      expect(ctx).not.toHaveProperty('originalHooksSource');
    });

    test('on a host where no jail binds the folder, the agent is handed none', async () => {
      git('config', 'core.hooksPath', safeHooks);
      const spawn = jest.fn(async () => ({ text: 'done' }));
      await runOneTurn({
        id: 'evt-wired-mac',
        spawn,
        seatKeyFile: keyFile,
        workspacePath: repo,
        environment: { model: 'test-model', sandbox: { mode: 'bwrap', trust: 'public' } },
        checkTurnHooksImpl: (args) => checkTurnHooks({ ...args, platform: 'darwin' }),
      });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0][1]).not.toHaveProperty('originalHooksSource');
    });
  });
});

describe('the loaded key is what each turn runs on', () => {
  test('Claude Code', async () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN: 'oauth' };
    await applySeatKeyFile({
      adapterName: 'claude', keyFile: writeKey('turn-claude.key'), workspacePath: workspace, scratchRoot, env,
    });
    expect(claudeTurnCredential({ env })).toBe('key');
    // The token it dropped would have won.
    expect(claudeTurnCredential({ env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: 'oauth' } })).toBe('login');
  });

  test('Codex, with no sign-in that outranks a key', async () => {
    const codexHome = fs.mkdtempSync(path.join(homeTmpDir, 'codex-home-'));
    const env = { CODEX_HOME: codexHome, CODEX_ACCESS_TOKEN: 'access' };
    await applySeatKeyFile({
      adapterName: 'codex', keyFile: writeKey('turn-codex.key'), workspacePath: workspace, scratchRoot, env,
    });
    const turn = (source) => codexTurnCredential({
      env: source, platform: 'darwin', cwd: workspace, _codexSystemPolicy: { configs: [], managed: [] },
    });
    await expect(turn(env)).resolves.toBe('key');
    // The token it dropped would have won.
    await expect(turn({ ...env, CODEX_ACCESS_TOKEN: 'access' })).resolves.toBe('login');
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
    expect(seatKeyFileLine({ ...loaded, dropped: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'] }, 'claude'))
      .toContain('CLAUDE_CODE_OAUTH_TOKEN and ANTHROPIC_AUTH_TOKEN are left out');
  });

  test('a Codex seat names the sign-ins that still win over the key, and never a personal plan', () => {
    const line = seatKeyFileLine({ ...loaded, envName: 'CODEX_API_KEY', dropped: [] }, 'codex');
    expect(line).toContain('Codex still uses a sign-in over it when this computer has a Codex managed policy');
    expect(line).toContain('on a Business, Enterprise or Edu plan or kept in the system keyring');
    expect(line).not.toMatch(/personal/i);
  });

  test('a public Codex seat always runs on the key, through the proxy, so it gets no caveat; nor does Claude Code', () => {
    const codex = { ...loaded, envName: 'CODEX_API_KEY', dropped: [] };
    expect(seatKeyFileLine(codex, 'codex', { environment: { sandbox: { trust: 'public' } } })).not.toContain('sign-in');
    // The legacy name reads as public too.
    expect(seatKeyFileLine(codex, 'codex', { environment: { sandbox: { trust: 'internal' } } })).not.toContain('sign-in');
    expect(seatKeyFileLine(codex, 'codex', { environment: { sandbox: { trust: 'workspace' } } })).toContain('sign-in');
    expect(seatKeyFileLine(loaded, 'claude')).not.toContain('sign-in');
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

  test('config --key-file with --model saves both: the model on the server, the file only here', async () => {
    const keyFile = writeKey('config-model.key');
    const patch = jest.fn(async () => ({ podId: 'pod-1' }));
    createClientMock.mockImplementation(() => ({ patch }));
    await cli('config', 'byo-key', '--key-file', keyFile, '--model', 'claude-opus-5-5');
    expect(patch).toHaveBeenCalledWith('/api/agents/runtime/configuration', expect.objectContaining({ model: 'claude-opus-5-5' }));
    expect(JSON.stringify(patch.mock.calls)).not.toContain(keyFile);
    expect(savedRecord().apiKeyFile).toBe(keyFile);
    expect(savedRecord().environment).toEqual({ model: 'claude-opus-5-5' });
  });

  test('config --env checks the key file against the new environment, a typed one and a saved one', async () => {
    const envFile = (name, sandbox) => {
      const file = path.join(homeTmpDir, name);
      fs.writeFileSync(file, JSON.stringify({ sandbox }));
      return file;
    };
    const widened = envFile('reads-keys.json', { mode: 'workspace', trust: 'workspace', filesystem: { 'read-outside': [keysDir] } });
    await expect(cli('config', 'byo-key', '--key-file', writeKey('widened.key'), '--env', widened)).rejects.toThrow('exit 1');
    expect(errors()).toMatch(/inside the agent's sandbox/);
    expect('apiKeyFile' in savedRecord()).toBe(false);

    const savedKey = writeKey('saved-widened.key');
    saveAgentToken('byo-key', baseRecord({ apiKeyFile: savedKey }));
    errorSpy.mockClear();
    await expect(cli('config', 'byo-key', '--env', widened)).rejects.toThrow('exit 1');
    expect(errors()).toMatch(/inside the agent's sandbox.*the saved key file, checked against the new environment; add --no-key-file/s);
    expect(savedRecord().apiKeyFile).toBe(savedKey);

    // The same seat without that folder passes the check and goes on to the server.
    errorSpy.mockClear();
    const narrow = envFile('narrow.json', { mode: 'workspace', trust: 'workspace' });
    await expect(cli('config', 'byo-key', '--env', narrow)).rejects.toThrow('exit 1');
    expect(errors()).toMatch(/Not logged in/);
    expect(errors()).not.toMatch(/sandbox/);
  });

  test('config --no-key-file goes back to the login', async () => {
    saveAgentToken('byo-key', baseRecord({ apiKeyFile: writeKey('back.key') }));
    await cli('config', 'byo-key', '--no-key-file');
    expect('apiKeyFile' in savedRecord()).toBe(false);
    expect(output()).toMatch(/no longer uses a key file/);
  });
});

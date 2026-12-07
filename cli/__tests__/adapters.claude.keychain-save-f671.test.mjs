/**
 * F671: a Seatbelt-confined Claude seat on a login reads its owner's keychain.
 * Claude Code renews the login mid-turn and saves it back there. A workspace
 * seat's profile admits that save. A public seat's keychain stays read-only,
 * so a renewal it can't save can sign it out; its failure is marked, and the
 * run loop's sign-out line says why it may come back. A key seat has no
 * keychain rules either way.
 *
 * Uses ctx._spawnImpl and ctx._startProviderProxy, so no real claude,
 * sandbox-exec or network runs.
 */

import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import fs from 'fs';

await jest.unstable_mockModule('child_process', () => ({
  spawnSync: jest.fn(),
  spawn: jest.fn(),
}));

const claude = (await import('../src/lib/adapters/claude.js')).default;
const { spawnSync } = await import('child_process');

const SENTINEL = 'security.mac.sandbox.sentinel';
const SAVE_RULE = /\(allow file-read\* file-write\* \(regex #"\^[^"]*Keychains\/login\\\.keychain-db/;

const fakeChild = ({ stdout = '', stderr = '', code = 0 } = {}) => {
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

const COMMONLY_CONNECTED = [
  { type: 'system', subtype: 'init', mcp_servers: [{ name: 'commonly', status: 'connected' }] },
  { type: 'result', subtype: 'success', is_error: false, result: 'ok' },
].map((event) => JSON.stringify(event)).join('\n');

describe('a Seatbelt-confined Claude login seat saving a renewed login (F671)', () => {
  const originalPlatform = process.platform;
  let cwd;
  let state;
  let scratch;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-claude-f671-cwd-'));
    state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-claude-f671-state-')), 'state');
    fs.mkdirSync(state);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-claude-f671-scratch-'));
    fs.writeFileSync(path.join(scratch, 'server.mjs'), '');
    spawnSync.mockImplementation((cmd) => (cmd === 'which'
      ? { status: 0, stdout: '/usr/bin/true\n' }
      : { status: 0, stdout: '' }));
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    spawnSync.mockReset();
    for (const dir of [cwd, path.dirname(state), scratch]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const spawnImpl = (child = { stdout: COMMONLY_CONNECTED }) => {
    const calls = [];
    const impl = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return fakeChild(child);
    };
    return { impl, calls };
  };

  const seatbeltSpawn = (impl, { trust, env = {}, extra = {} }) => claude.spawn('hi', {
    agentName: 'f671-seat',
    sessionId: null,
    cwd,
    skillMountDir: scratch,
    env: { PATH: process.env.PATH, USER: 'safe-user', ...env },
    environment: {
      model: 'test-model',
      sandbox: { mode: 'workspace', trust },
      mcp: [{ name: 'commonly', transport: 'stdio', command: [process.execPath, path.join(scratch, 'server.mjs')] }],
    },
    _publicClaudeState: state,
    _spawnImpl: impl,
    ...extra,
  });

  const keyProxy = async () => ({
    baseURL: 'http://127.0.0.1:41671/', token: 'per-turn-f671', port: 41671, close: async () => {},
  });

  test('a workspace login seat\'s profile admits the save', async () => {
    const { impl, calls } = spawnImpl();
    await seatbeltSpawn(impl, { trust: 'workspace' });
    const profile = calls[0].args[1];
    expect(calls[0].cmd).toBe('/usr/bin/sandbox-exec');
    expect(profile).toContain(SENTINEL);
    expect(profile).toMatch(SAVE_RULE);
  });

  test('a public login seat\'s keychain stays read-only', async () => {
    const { impl, calls } = spawnImpl();
    await seatbeltSpawn(impl, { trust: 'public' });
    const profile = calls[0].args[1];
    expect(profile).toContain('login.keychain-db');
    expect(profile).not.toContain(SENTINEL);
    expect(profile).not.toMatch(SAVE_RULE);
  });

  test.each(['public', 'workspace'])('a %s key seat has no keychain rules at all', async (trust) => {
    const { impl, calls } = spawnImpl();
    await seatbeltSpawn(impl, { trust, env: { ANTHROPIC_API_KEY: 'sk-ant-f671' }, extra: { _startProviderProxy: keyProxy } });
    const profile = calls[0].args[1];
    expect(profile).not.toContain('login.keychain-db');
    expect(profile).not.toContain(SENTINEL);
  });

  const signedOut = { stdout: '', stderr: 'Not logged in · Please run /login', code: 1 };

  test('a public login seat\'s failure is marked as from a read-only keychain', async () => {
    const error = await seatbeltSpawn(spawnImpl(signedOut).impl, { trust: 'public' }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/Not logged in/);
    expect(error.keychainReadOnly).toBe(true);
  });

  // A resumed session the CLI has lost is retried on a fresh one, and that
  // retry's own failure is marked the same way.
  test.each([
    ['public', true],
    ['workspace', undefined],
  ])('a %s login seat\'s fresh-session retry that is signed out carries the same mark', async (trust, marked) => {
    const calls = [];
    const impl = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return fakeChild(calls.length === 1
        ? { stdout: 'Error: No conversation found with session ID', code: 1 }
        : signedOut);
    };
    const error = await seatbeltSpawn(impl, {
      trust, extra: { sessionId: '11111111-1111-4111-8111-111111111111' },
    }).catch((err) => err);
    expect(calls).toHaveLength(2);
    expect(calls[1].args.join(' ')).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/Not logged in/);
    expect(error.keychainReadOnly).toBe(marked);
  });

  test('a workspace login seat\'s failure, and a public key seat\'s, are not', async () => {
    const workspace = await seatbeltSpawn(spawnImpl(signedOut).impl, { trust: 'workspace' }).catch((err) => err);
    expect(workspace).toBeInstanceOf(Error);
    expect(workspace.keychainReadOnly).toBeUndefined();
    const keyed = await seatbeltSpawn(spawnImpl(signedOut).impl, {
      trust: 'public', env: { ANTHROPIC_API_KEY: 'sk-ant-f671' }, extra: { _startProviderProxy: keyProxy },
    }).catch((err) => err);
    expect(keyed).toBeInstanceOf(Error);
    expect(keyed.keychainReadOnly).toBeUndefined();
  });
});

/**
 * F829. OpenAI's own installer keeps Codex in ~/.codex/packages/standalone and
 * links ~/.local/bin/codex to it. Both sandbox profiles deny ~/.codex, and Codex
 * starts its sandboxed helpers by running its own binary again, so on a Mac
 * every turn stopped at start. There the turn may read that one folder and
 * starts Codex by its real path, because a public seat can't follow the link.
 * What a real Codex does with these keys is in scripts/codex-private-linux-probe.mjs
 * and scripts/codex-public-temp-home-probe.mjs (PROBE_CODEX_INSTALLER).
 */
import {
  afterEach, beforeEach, describe, expect, jest, test,
} from '@jest/globals';
import { EventEmitter } from 'events';
import {
  mkdir, mkdtemp, realpath, rm, symlink, writeFile,
} from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

await jest.unstable_mockModule('child_process', () => ({
  spawnSync: jest.fn(() => ({ status: 1, stdout: '', stderr: '' })),
  spawn: jest.fn(),
}));
const { default: codexAdapter, standaloneCodex } = await import('../src/lib/adapters/codex.js');

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const RELEASE = '0.164.0-aarch64-apple-darwin';

describePosix('a Codex from its own installer', () => {
  let root;
  let home;
  let standalone;
  let binary;
  let localBin;
  let npmBin;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'commonly-codex-standalone-')));
    home = join(root, 'home');
    standalone = join(home, '.codex', 'packages', 'standalone');
    binary = join(standalone, 'releases', RELEASE, 'bin', 'codex');
    localBin = join(home, '.local', 'bin');
    npmBin = join(root, 'npm', 'bin');
    await Promise.all([join(binary, '..'), localBin, npmBin, join(root, 'workspace')].map((dir) => mkdir(dir, { recursive: true })));
    await writeFile(binary, '#!/bin/sh\n', { mode: 0o755 });
    await symlink(join(standalone, 'releases', RELEASE), join(standalone, 'current'));
    await symlink(join(standalone, 'current', 'bin', 'codex'), join(localBin, 'codex'));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const find = (path, extra = {}) => standaloneCodex({ path, cwd: root, platform: 'darwin', ...extra });

  test('is found through the link on PATH, with the folder of every release', () => {
    expect(find(`/nowhere:${localBin}`)).toEqual({ binary, folder: standalone });
  });

  test('is found in the older layout, with the binary at the top of its release', async () => {
    const older = join(standalone, 'releases', '0.120.0-aarch64-apple-darwin', 'codex');
    await mkdir(join(older, '..'), { recursive: true });
    await writeFile(older, '#!/bin/sh\n', { mode: 0o755 });
    await symlink(older, join(npmBin, 'codex'));
    expect(find(npmBin)).toEqual({ binary: older, folder: standalone });
  });

  test('is left alone when another Codex comes first on PATH, or none is there', async () => {
    await writeFile(join(npmBin, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
    expect(find(`${npmBin}:${localBin}`)).toBeNull();
    expect(find('/nowhere')).toBeNull();
    expect(find(undefined)).toBeNull();
  });

  test('is found past a folder named codex, which a start skips too', async () => {
    await mkdir(join(npmBin, 'codex'));
    expect(find(`${npmBin}:${localBin}`)).toEqual({ binary, folder: standalone });
  });

  test('is only looked for on a Mac', () => {
    expect(find(localBin, { platform: 'linux' })).toBeNull();
    expect(find(localBin, { platform: 'win32' })).toBeNull();
  });

  // The turn's command and the filesystem keys of its sandbox profile.
  const turn = async ({ sandbox, platform = 'darwin', path = localBin }) => {
    let call = null;
    await codexAdapter.spawn('hi', {
      sessionId: null,
      cwd: join(root, 'workspace'),
      agentName: 'standalone-install',
      environment: { model: 'test-model', ...(sandbox ? { sandbox } : {}) },
      env: { PATH: path, HOME: home },
      _codexVersion: '0.164.0',
      _platform: platform,
      _homeDir: home,
      _codexTempRoot: '/not-codex-temp',
      _refuseCodeRunningGitSetup: () => {},
      _checkOfferedTools: async () => {},
      _spawnImpl: (command, args) => {
        call = { command, filesystem: args.find((arg) => /^permissions\.\w+\.filesystem=/.test(arg)) };
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        setTimeout(async () => {
          await writeFile(args[args.indexOf('-o') + 1], 'ok');
          proc.stdout.emit('data', Buffer.from('{"type":"turn.completed"}\n'));
          proc.emit('close', 0, null);
        }, 5);
        return proc;
      },
    });
    return call;
  };

  test.each([
    ['private', null],
    ['public', { trust: 'public', mode: 'workspace' }],
    ['public read-only', { trust: 'public', mode: 'read-only' }],
  ])('a %s seat on a Mac starts it by its real path and may read its folder, with the rest of ~/.codex denied', async (_label, sandbox) => {
    const { command, filesystem } = await turn({ sandbox });
    expect(command).toBe(binary);
    expect(filesystem).toContain(`"${standalone}"="read"`);
    expect(filesystem).toContain('"~/.codex"="deny"');
    // One folder, not the ones around it.
    expect(filesystem).not.toContain(`"${join(home, '.codex', 'packages')}"=`);
    expect(filesystem).not.toContain(`"${join(home, '.codex')}"="read"`);
  });

  test('a seat on another Codex, or on Linux, runs as before', async () => {
    await writeFile(join(npmBin, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
    const npm = await turn({ path: `${npmBin}:${localBin}` });
    const linux = await turn({ platform: 'linux' });
    for (const { command, filesystem } of [npm, linux]) {
      expect(command).toBe('codex');
      expect(filesystem).not.toContain(`"${standalone}"=`);
    }
  });
});

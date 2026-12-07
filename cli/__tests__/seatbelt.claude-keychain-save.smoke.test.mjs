import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { buildSeatbeltProfile } from '../src/lib/sandbox/seatbelt.js';

/**
 * F671: does a jailed save of a renewed login land? Claude Code saves its
 * login with `security -i`, feeding `add-generic-password -U … -X <hex>` on
 * stdin. With the save rules (a workspace seat) it must succeed; without them
 * (a public seat) it must fail and leave the stored item as it was.
 *
 * This writes a probe item into the login keychain, so it runs only when the
 * disposable macOS job sets COMMONLY_KEYCHAIN_PROBE=1. It never runs on an
 * operator host.
 */
const probeEnabled = process.platform === 'darwin' && process.env.COMMONLY_KEYCHAIN_PROBE === '1';
const macProbe = probeEnabled ? test : test.skip;

const SERVICE = 'commonly-seatbelt-save-probe';
const loginKeychain = join(homedir(), 'Library', 'Keychains', 'login.keychain-db');
const first = randomBytes(16).toString('hex');
const root = probeEnabled ? mkdtempSync(join(tmpdir(), 'commonly-keychain-save-')) : null;
const workspace = root && join(root, 'workspace');
const state = root && join(root, 'state');
if (root) {
  mkdirSync(workspace);
  mkdirSync(state);
}

const stored = () => spawnSync('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-w', loginKeychain], {
  encoding: 'utf8',
}).stdout.trim();

beforeAll(() => {
  if (!probeEnabled) return;
  const added = spawnSync('/usr/bin/security', [
    'add-generic-password', '-U', '-s', SERVICE, '-a', 'commonly', '-w', first, loginKeychain,
  ], { encoding: 'utf8' });
  if (added.status !== 0) throw new Error(`could not write the probe item: ${added.stderr}`);
});

afterAll(() => {
  if (!probeEnabled) return;
  spawnSync('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, loginKeychain], { encoding: 'utf8' });
  rmSync(root, { recursive: true, force: true });
});

// A confined Node saves through `security -i`, as the Claude CLI does.
const jailedSave = (value, allowKeychainSave) => {
  const profile = buildSeatbeltProfile({
    workspacePath: workspace,
    executablePath: process.execPath,
    statePath: state,
    allowClaudeRuntimeAccess: true,
    allowKeychainSave,
  });
  const hex = Buffer.from(value).toString('hex');
  return spawnSync('/usr/bin/sandbox-exec', [
    '-p', profile, process.execPath, '-e',
    `const { spawnSync } = require('child_process');
     const r = spawnSync('/usr/bin/security', ['-i'], {
       input: 'add-generic-password -U -a commonly -s ${SERVICE} -X ${hex}\\n', encoding: 'utf8',
     });
     process.stderr.write(String(r.stderr).trim()); process.exitCode = r.status || (/error/i.test(String(r.stderr)) ? 1 : 0);`,
  ], { cwd: workspace, encoding: 'utf8', timeout: 20_000 });
};

macProbe('without the save rules the save fails and the stored item is unchanged', () => {
  const result = jailedSave(randomBytes(16).toString('hex'), false);
  expect(result.status).not.toBe(0);
  expect(stored()).toBe(first);
});

macProbe('with the save rules the renewed value lands', () => {
  const renewed = randomBytes(16).toString('hex');
  const result = jailedSave(renewed, true);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(stored()).toBe(renewed);
});

/**
 * On Windows the CLI's tools come from PATH alone, not from the folder it runs
 * in (F876). Real processes on a real Windows: Node and cmd.exe read the
 * setting from the process itself, which Jest's own process.env isn't.
 */
import {
  afterEach, beforeEach, describe, expect, test,
} from '@jest/globals';
import { execFileSync, spawnSync } from 'child_process';
import {
  copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const windowsTest = process.platform === 'win32' ? test : test.skip;
const source = (path) => new URL(`../src/${path}`, import.meta.url);

let folder;
beforeEach(() => { folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'cli-f876-'))); });
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const runNode = (args) => {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.toUpperCase() !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH'));
  const { stdout, stderr } = spawnSync(process.execPath, args, {
    cwd: folder,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...env,
      USERPROFILE: folder,
      COMMONLY_API_URL: 'http://127.0.0.1:9',
      COMMONLY_AGENT_TOKEN: 'cm_agent_fake_f876',
      COMMONLY_NO_UPDATE_CHECK: '1',
    },
  });
  return { stdout, stderr };
};

describe('a program in the folder the CLI runs in', () => {
  windowsTest('isn\'t the tool a first run finds', () => {
    copyFileSync(process.execPath, join(folder, 'goose.exe'));
    const { stdout, stderr } = runNode([fileURLToPath(source('index.js')), 'agent', 'run', 'helper', '--adapter', 'goose']);
    expect(stdout + stderr).toContain('Adapter \'goose\' not found on PATH');
  }, 90_000);

  windowsTest('isn\'t the git, nor the tool whose sign-in is checked', () => {
    execFileSync('git', ['init', '--quiet', folder], { cwd: tmpdir() });
    copyFileSync(process.execPath, join(folder, 'git.exe'));
    writeFileSync(join(folder, 'claude.cmd'), `@echo started> "${join(folder, 'started')}"\r\n`);
    // As `agent run` does, this looks for an agent tool before anything else.
    const { stdout, stderr } = runNode(['--input-type=module', '-e', `
      import { getAdapter } from '${source('lib/adapters/index.js')}';
      import { runLoginStatus } from '${source('lib/adapter-login.js')}';
      import { resolveOriginalHooksPath } from '${source('lib/commit-attribution.js')}';
      await getAdapter('goose').detect();
      await runLoginStatus('claude', ['auth', 'status', '--json']);
      console.log('hooks: ' + resolveOriginalHooksPath(process.cwd(), process.env));
    `]);
    expect(existsSync(join(folder, 'started'))).toBe(false);
    expect((stdout + stderr).toLowerCase().trim()).toBe(`hooks: ${join(folder, '.git', 'hooks')}`.toLowerCase());
  }, 90_000);
});

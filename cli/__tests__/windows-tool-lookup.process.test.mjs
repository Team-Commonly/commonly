/**
 * On Windows the CLI's tools come from PATH alone, not from the folder it runs
 * in (F876). A real process on a real Windows: Node and cmd.exe read the
 * setting from the process itself, which Jest's own process.env isn't.
 */
import { expect, test } from '@jest/globals';
import { execFileSync, spawnSync } from 'child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { windowsServicePaths } from '../src/lib/daemon-service-windows.js';

const windowsTest = process.platform === 'win32' ? test : test.skip;
const source = (path) => new URL(`../src/lib/${path}`, import.meta.url);
// This environment as a person's terminal has it: without the setting.
const terminal = (more = {}) => ({
  ...Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.toUpperCase() !== 'NODEFAULTCURRENTDIRECTORYINEXEPATH')),
  ...more,
});

windowsTest('programs in the folder the CLI runs in aren\'t the tool it looks for, its sign-in check or its git', () => {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'cli-f876-')));
  try {
    execFileSync('git', ['init', '--quiet', folder], { cwd: tmpdir() });
    // Node itself under both names: it answers `--version`, and no question git is asked.
    copyFileSync(process.execPath, join(folder, 'goose.exe'));
    copyFileSync(process.execPath, join(folder, 'git.exe'));
    writeFileSync(join(folder, 'claude.cmd'), `@echo started> "${join(folder, 'started')}"\r\n`);
    // As `agent run` does, this looks for an agent tool before anything else.
    const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { getAdapter } from '${source('adapters/index.js')}';
      import { runLoginStatus } from '${source('adapter-login.js')}';
      import { resolveOriginalHooksPath } from '${source('commit-attribution.js')}';
      const goose = await getAdapter('goose').detect();
      await runLoginStatus('claude', ['auth', 'status', '--json']);
      console.log(JSON.stringify({ goose, hooks: resolveOriginalHooksPath(process.cwd(), process.env) }));
    `], {
      cwd: folder,
      encoding: 'utf8',
      timeout: 60_000,
      // Node's own warnings say nothing about git.
      env: terminal({ NODE_NO_WARNINGS: '1' }),
    });
    const { goose, hooks } = JSON.parse(stdout.trim().split('\n').pop() || '{}');
    // `warnings`: git gave no answer, so the repository's files were read instead.
    expect({ goose, claudeStarted: existsSync(join(folder, 'started')), hooks: hooks?.toLowerCase(), warnings: stderr }).toEqual({
      goose: null, claudeStarted: false, hooks: join(folder, '.git', 'hooks').toLowerCase(), warnings: '',
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 90_000);

// Only on a CI machine: this asks the real scheduler, which on a computer with
// the daemon installed would switch its task off.
(process.env.CI ? windowsTest : test.skip)('`daemon stop` asks Windows\' own task scheduler, whatever folder it is typed in', () => {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'cli-f877-')));
  try {
    const mark = join(folder, 'started');
    // The daemon counts as installed once its task's definition is there.
    const definition = windowsServicePaths(folder).file;
    mkdirSync(dirname(definition), { recursive: true });
    writeFileSync(definition, '');
    copyFileSync(process.execPath, join(folder, 'schtasks.exe'));
    // Every Node loads this first, so the copy would leave its mark.
    writeFileSync(join(folder, 'mark.cjs'), `if (/schtasks\\.exe$/i.test(process.execPath)) require('fs').writeFileSync(${JSON.stringify(mark)}, '');`);
    const { stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), 'daemon', 'stop'], {
      cwd: folder,
      encoding: 'utf8',
      timeout: 60_000,
      env: terminal({ USERPROFILE: folder, NODE_OPTIONS: `--require ${JSON.stringify(join(folder, 'mark.cjs'))}` }),
    });
    // There is no such task here, so the scheduler was asked and said no.
    expect(stderr).toContain('Daemon stop failed: schtasks /Change /TN CommonlyDaemon /DISABLE exited 1');
    expect(existsSync(mark)).toBe(false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 90_000);

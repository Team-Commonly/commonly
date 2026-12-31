/**
 * On Windows git is started by its full path, the one PATH gives (F876). Run on
 * a real Windows; windows-command.test.mjs has the simulated half.
 */
import { expect, jest, test } from '@jest/globals';
import { execFileSync } from 'child_process';
import {
  copyFileSync, mkdtempSync, realpathSync, rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { resolveOriginalHooksPath } from '../src/lib/commit-attribution.js';

const windowsTest = process.platform === 'win32' ? test : test.skip;

windowsTest('the hooks folder comes from the git on PATH', () => {
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'cli-f876-git-')));
  // It warns when git gave no answer and the repository's files were read instead.
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    execFileSync('git', ['init', '--quiet', repo], { cwd: tmpdir() });
    // Another program under git's name, which can't answer git's question.
    copyFileSync(process.execPath, join(repo, 'git.exe'));
    expect(resolveOriginalHooksPath(repo, process.env)?.toLowerCase()).toBe(join(repo, '.git', 'hooks').toLowerCase());
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);

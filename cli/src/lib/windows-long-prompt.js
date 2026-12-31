/**
 * How a prompt reaches a CLI on native Windows (F873).
 *
 * Windows allows 32,767 characters for a whole command line. The prompt was an
 * argument there, so once a turn's text and its instructions passed that, Node
 * threw `spawn ENAMETOOLONG` before the CLI ran: a few long messages waiting
 * together were enough, and every retry carried the same text. On Windows the
 * prompt now goes to the CLI's standard input, and Claude Code's instructions
 * to a file. macOS and Linux allow far more and keep the arguments they had.
 */
import {
  chmod, mkdtemp, readdir, rm, stat, writeFile,
} from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

export const isNativeWindows = (platform = process.platform) => platform === 'win32';

/**
 * Hands `input` to the started child and closes its standard input at once, so
 * a CLI that reads to the end never waits. A child that ended first breaks the
 * pipe; its exit says why, so that error is dropped here.
 */
export const sendPrompt = (proc, input) => {
  if (typeof input !== 'string' || !proc?.stdin) return;
  proc.stdin.on('error', () => {});
  proc.stdin.end(input);
};

const FOLDER_PREFIX = 'commonly-claude-instructions-';
const FOLDER = /^commonly-claude-instructions-(\d+)-/;
// A CLI reads the file as it starts, so a folder this old has no reader,
// whatever process has its number now.
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1000;

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
};

/**
 * Removes the folders of runs that ended without removing them (the computer
 * was switched off, the run was killed). The name carries the run's process id.
 */
export const removeLeftInstructions = async ({
  root = tmpdir(), running = isRunning, now = Date.now(),
} = {}) => {
  let names = [];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  await Promise.all(names.map(async (name) => {
    const pid = Number(FOLDER.exec(name)?.[1]);
    if (!pid || pid === process.pid) return;
    const path = join(root, name);
    try {
      if (running(pid) && now - (await stat(path)).mtimeMs < LEFT_BEHIND_MS) return;
      await rm(path, { recursive: true, force: true });
    } catch { /* another run may have removed it */ }
  }));
};

/**
 * Writes a turn's instructions in a folder of their own under the person's temp
 * folder, outside the agent's working folder. They hold no key. The caller
 * removes `dir` when the turn is over.
 */
export const writeInstructionsFile = async (text, { root = tmpdir() } = {}) => {
  await removeLeftInstructions({ root });
  const dir = await mkdtemp(join(root, `${FOLDER_PREFIX}${process.pid}-`));
  try {
    await chmod(dir, 0o700);
    const file = join(dir, 'instructions.md');
    await writeFile(file, text, { encoding: 'utf8', mode: 0o600 });
    return { dir, file };
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
};

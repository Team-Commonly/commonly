import { homedir } from 'os';
import { delimiter, join } from 'path';

/**
 * A copy of `input` (default: this process's environment) with ~/.local/bin
 * last on its PATH. The installers Claude Code and Codex ship put their
 * command there, and a daemon started by launchd or systemd has a short PATH
 * without it, so it would report a tool the person has as missing. Last, so it
 * never shadows a command already found.
 *
 * Empty entries go. One means the current folder, which for a turn is the
 * agent's own working folder, and a tool must not be started from there.
 */
export const withHomeBin = (input = process.env, home = homedir()) => {
  const output = { ...(input || process.env) };
  const homeBin = join(home, '.local', 'bin');
  // Windows keys are case-insensitive, and a child given both `Path` and a
  // new `PATH` keeps only one of them, so update the key that is already there.
  const key = Object.keys(output).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const entries = String(output[key] || '')
    .split(delimiter)
    .filter(Boolean);
  if (!entries.includes(homeBin)) entries.push(homeBin);
  output[key] = entries.join(delimiter);
  return output;
};

/**
 * What `daemon run` adds to its own environment (F829). macOS only: on Linux
 * Codex runs its sandbox helper through its own binary, its installer keeps
 * that under ~/.codex, and the sandbox denies ~/.codex, so every turn would
 * fail there (measured on codex-cli 0.164.0, ubuntu-22.04). Reporting that
 * copy as missing is the better answer. With no PATH set the system's default
 * applies, and a PATH of one folder would replace it.
 */
export const daemonPathAdditions = (env = process.env, { platform = process.platform, home = homedir() } = {}) => (
  platform === 'darwin' && env.PATH ? { PATH: withHomeBin({ PATH: env.PATH }, home).PATH } : {}
);

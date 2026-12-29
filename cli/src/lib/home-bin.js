import { homedir } from 'os';
import { delimiter, join } from 'path';

/**
 * A copy of `input` (default: this process's environment) with ~/.local/bin
 * last on its PATH. The installers Claude Code and Codex ship put their
 * command there, and a daemon started by launchd or systemd has a short PATH
 * without it, so it would report a tool the person has as missing. Last, so it
 * never shadows a command already found.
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

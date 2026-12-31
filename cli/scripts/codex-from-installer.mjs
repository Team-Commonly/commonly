/**
 * F829: Codex as OpenAI's own installer leaves it, inside a probe's fake home:
 * the binary under <home>/.codex/packages/standalone and `codex` a link to it
 * in <home>/.local/bin. Both seat profiles deny ~/.codex, so this layout asks
 * something of them that an npm install doesn't.
 *
 * PROBE_CODEX_INSTALLER is the path of a downloaded install.sh, and
 * PROBE_CODEX_VERSION the release to install. Without the first, a probe uses
 * the `codex` already on PATH.
 */
import { spawnSync } from 'child_process';
import { join } from 'path';

export const INSTALLER = process.env.PROBE_CODEX_INSTALLER || '';

/** The PATH a seat in `home` runs with, once Codex is installed there if asked for. */
export const seatPath = (home) => (INSTALLER ? `${join(home, '.local', 'bin')}:${process.env.PATH}` : process.env.PATH);

export const installCodexIn = (home) => {
  if (!INSTALLER) return;
  const version = process.env.PROBE_CODEX_VERSION;
  const run = spawnSync('sh', [INSTALLER, ...(version ? ['--release', version] : [])], {
    env: { PATH: process.env.PATH, HOME: home, SHELL: '/bin/sh', CODEX_NON_INTERACTIVE: '1' }, encoding: 'utf8', timeout: 240_000,
  });
  if (run.status !== 0) throw new Error(`Codex's installer failed (${run.status}): ${run.stderr || run.error?.message}`);
};

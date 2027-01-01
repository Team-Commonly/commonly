// What a computer still needs before an agent can answer on it, from what its
// daemon reported (F826). Said before the agent is created: an agent placed on
// a computer without its tool, or with it signed out, never answers.
import { HarnessDeviceRow, autoDetectedHarness, harnessSignedOut } from './harnessCatalog';

type SetupTool = 'claude' | 'codex';
const SETUP_TOOLS: SetupTool[] = ['claude', 'codex'];
const isSetupTool = (id: string): id is SetupTool => (SETUP_TOOLS as string[]).includes(id);

export type ToolGap = { id: SetupTool; lacks: 'install' | 'signIn' | 'key' };

// On Linux, an agent the daemon starts on Claude Code never runs on the
// person's own sign-in (F661), so it can't answer before it has a key file,
// and the daemon can't report whether it will get one.
export const needsKey = (id: string, platform?: string | null): boolean => id === 'claude' && platform === 'linux';

/**
 * The tool to preselect on a computer that just connected: the one asked for
 * when it is there, else the first that can answer now, else the one the
 * daemon would pick.
 */
export const harnessToStart = (
  inventory: HarnessDeviceRow[] = [], wanted = '', platform: string | null = null,
): string => {
  const has = (id: string) => inventory.some((row) => row.harness === id && row.installed);
  if (wanted && has(wanted)) return wanted;
  return SETUP_TOOLS.find((id) => has(id) && !harnessSignedOut(inventory, id) && !needsKey(id, platform))
    || autoDetectedHarness(inventory);
};

/**
 * What stops `picked` ('' is auto-detect) on this computer, or nothing. With
 * neither tool there, auto-detect lacks both, except on Linux, where only Codex
 * is suggested: Claude Code would need a key as well. A tool the computer
 * didn't check holds nothing back, and neither does one this page has no setup
 * steps for.
 */
export const toolGaps = (
  inventory: HarnessDeviceRow[] = [], picked = '', platform: string | null = null,
): ToolGap[] => {
  const runs = picked || autoDetectedHarness(inventory);
  if (runs && !isSetupTool(runs)) return [];
  const ids = runs ? [runs as SetupTool] : SETUP_TOOLS.filter((id) => !needsKey(id, platform));
  if (!ids.every((id) => inventory.some((row) => row.harness === id))) return [];
  return ids.flatMap((id): ToolGap[] => {
    if (!inventory.some((row) => row.harness === id && row.installed)) return [{ id, lacks: 'install' }];
    if (needsKey(id, platform)) return [{ id, lacks: 'key' }];
    return harnessSignedOut(inventory, id) ? [{ id, lacks: 'signIn' }] : [];
  });
};

/**
 * The commands that install a tool and sign it in, for the computer's own
 * platform (Node's name for it, null when unreported). Claude Code's installer
 * needs no npm folder permissions, and the daemon looks where it installs.
 * Codex's doesn't work under an agent's sandbox on Linux (F832), so Codex goes
 * through npm. PowerShell can refuse npm's .ps1 shim, so Windows names npm.cmd.
 */
export const toolSetupCommands = (id: SetupTool, platform?: string | null): { install: string; signIn: string } => {
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  if (id === 'codex') return { install: `${npm} i -g @openai/codex`, signIn: 'codex login' };
  return {
    install: platform === 'darwin' || platform === 'linux'
      ? 'curl -fsSL https://claude.ai/install.sh | bash' : `${npm} i -g @anthropic-ai/claude-code`,
    signIn: 'claude',
  };
};

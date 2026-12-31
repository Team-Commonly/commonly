// The fixed codes a runner may give for a failed turn (F370 #11). The CLI's
// spawnFailureReason picks one; anything it can't name is reported with none.
// Shared by the runner observation (machine seats) and a seat's own turn report
// (seats with no machine row), so both accept exactly the same codes.
// F873: what the agent should read is longer than its computer takes in one command.
export const PROMPT_TOO_LONG = 'prompt-too-long';
export const SPAWN_FAILURE_REASONS = [
  'claude-signed-out', 'login', 'wont-start', 'out-of-allowance', 'tools-unavailable', 'codex-version', 'model-unavailable',
  PROMPT_TOO_LONG,
] as const;

// Windows refused the 2026-12 failures in 33 to 40 ms; no tool gets to its model in a second.
const NEVER_STARTED_MS = 1000;
/**
 * F873: this failed turn ended before the agent's tool ran. A CLI from before the
 * code above sends none, and what it does send is the second form: on Windows,
 * over at once, with no exit code, no status and no reason.
 */
export const turnNeverStarted = (report: {
  outcome?: unknown;
  reason?: unknown;
  failure?: { platform?: unknown; exitCode?: unknown; status?: unknown; providerCode?: unknown; ms?: unknown } | null;
}): boolean => {
  if (report?.outcome !== 'failed') return false;
  if (report.reason === PROMPT_TOO_LONG) return true;
  const { failure } = report;
  return report.reason === null && failure?.platform === 'win32'
    && failure.exitCode === null && failure.status === null && failure.providerCode === null
    && typeof failure.ms === 'number' && failure.ms < NEVER_STARTED_MS;
};

// F783: the codes only a fix on the owner's computer settles, so the owner
// hears of them outside the app: Claude Code signed out, and a 401 from the
// key or the login, whichever CLI.
export const OWNER_FIX_FAILURE_REASONS: readonly string[] = ['claude-signed-out', 'login'];

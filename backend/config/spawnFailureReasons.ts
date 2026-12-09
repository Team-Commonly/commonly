// The fixed codes a runner may give for a failed turn (F370 #11). The CLI's
// spawnFailureReason picks one; anything it can't name is reported with none.
// Shared by the runner observation (machine seats) and a seat's own turn report
// (seats with no machine row), so both accept exactly the same codes.
export const SPAWN_FAILURE_REASONS = [
  'claude-signed-out', 'login', 'wont-start', 'out-of-allowance', 'tools-unavailable', 'codex-version', 'model-unavailable',
] as const;

// F783: the codes only a fix on the owner's computer settles, so the owner
// hears of them outside the app: Claude Code signed out, and a 401 from the
// key or the login, whichever CLI.
export const OWNER_FIX_FAILURE_REASONS: readonly string[] = ['claude-signed-out', 'login'];

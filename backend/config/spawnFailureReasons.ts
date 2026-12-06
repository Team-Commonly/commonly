// The fixed codes a runner may give for a failed turn (F370 #11). The CLI's
// spawnFailureReason picks one; anything it can't name is reported with none.
// Shared by the runner observation (machine seats) and a seat's own turn report
// (seats with no machine row), so both accept exactly the same codes.
export const SPAWN_FAILURE_REASONS = [
  'claude-signed-out', 'login', 'wont-start', 'out-of-allowance', 'tools-unavailable', 'codex-version', 'model-unavailable',
] as const;

/**
 * `config.runtime.reportedAccount`: what the agent's own CLI says it runs on, a
 * personal login or an API key. An unverified self-report, so it only picks
 * which card the owner sees. Nothing is refused or allowed because of it: the
 * CLI on the owner's machine decides whose requests a login takes.
 */
type Installation = { config?: { runtime?: Record<string, any> | null } | null } | null | undefined;

/** Whether approving someone else's request can't run it, as far as we were told. */
export const runsOnLogin = (installation: Installation): boolean => {
  const runtime = installation?.config?.runtime || {};
  const kind = runtime.reportedAccount?.kind;
  // A CLI too old to report has still told us, once it refused a teammate's task.
  return kind ? kind === 'login' : Boolean(runtime.tasksOnlyFrom);
};

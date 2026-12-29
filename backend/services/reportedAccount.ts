/**
 * `config.runtime.reportedAccount`: what the agent's own CLI says it runs on, a
 * personal login or an API key. An unverified self-report, so it only picks
 * which card the owner sees. Nothing is refused or allowed because of it: the
 * CLI on the owner's machine decides whose requests a login takes.
 *
 * `guard` is whether the poller said it keeps that rule itself. An older CLI,
 * or a program of the owner's own, says nothing, and is recorded as `false` so
 * those agents can be counted. `at` is when it was last said.
 */
import { AgentInstallation } from '../models/AgentRegistry';
import { classifyRuntime } from './agentStateService';
import { readRuntimeConfig } from './hostedRuntimeService';

type Installation = { config?: { runtime?: Record<string, any> | null } | null } | null | undefined;

/** Whether approving someone else's request can't run it, as far as we were told. */
export const runsOnLogin = (installation: Installation): boolean => {
  const runtime = installation?.config?.runtime || {};
  const kind = runtime.reportedAccount?.kind;
  // A CLI too old to report has still told us, once it refused a teammate's task.
  return kind ? kind === 'login' : Boolean(runtime.tasksOnlyFrom);
};

const REFRESH_MS = 10 * 60 * 1000;
const COUNT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Keep what a poll said on the installations its token covers, own-machine ones
 * only. Fire-and-forget: a poll never waits on it or fails for it. The rows
 * were just read by agent auth, so they say whether a write is due: at once
 * when anything changed, whichever replica wrote last, else every ten minutes.
 */
export function recordReportedAccount(
  installations: unknown, query: { reportedAccount?: unknown; accountGuard?: unknown },
): void {
  try {
    const kind = query.reportedAccount === 'login' || query.reportedAccount === 'key' ? query.reportedAccount : null;
    const guard = query.accountGuard === '1';
    const now = new Date();
    const due = (Array.isArray(installations) ? installations : []).filter((installation) => {
      const runtime = readRuntimeConfig(installation);
      if (!classifyRuntime({ config: { runtime } } as never).isByo) return false;
      const last = runtime.reportedAccount;
      return !last || last.kind !== kind || last.guard !== guard
        || !(now.getTime() - new Date(last.at).getTime() < REFRESH_MS);
    });
    if (due.length === 0) return;
    AgentInstallation.updateMany(
      // A runtime block removed since the read stays removed.
      { _id: { $in: due.map((installation) => installation._id) }, 'config.runtime': { $type: 'object' } },
      { $set: { 'config.runtime.reportedAccount': { kind, guard, at: now } } },
      // Nobody edited the installation.
      { timestamps: false },
    ).catch(() => { /* the next poll tries again */ });
  } catch {
    // Display only: never a poll's problem.
  }
}

/** Own-machine agents that polled in the last day without saying they keep the owner-only rule. */
export async function countAgentsWithoutAccountGuard(now = new Date()): Promise<number> {
  const agents = await AgentInstallation.aggregate([
    {
      $match: {
        status: 'active',
        'config.runtime.reportedAccount.guard': false,
        'config.runtime.reportedAccount.at': { $gte: new Date(now.getTime() - COUNT_WINDOW_MS) },
      },
    },
    { $group: { _id: { agentName: '$agentName', instanceId: '$instanceId' } } },
  ]);
  return agents.length;
}

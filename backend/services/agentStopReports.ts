import User from '../models/User';
import { AgentInstallation } from '../models/AgentRegistry';
import AgentIdentityService from './agentIdentityService';

/**
 * Why an agent's first run stopped after it had connected: no harness, one
 * signed out, or no sandbox (routes/agentsRuntime.ts /harness-missing and
 * /listen-blocked). The privacy page says it stays until the agent next
 * connects, gets a new line or leaves its last pod, or its owner's account
 * goes, so every one of those clears it. The agent's User row outlives all
 * four and would keep it otherwise.
 */
export const UNSET_STOP_REPORTS = { 'botMetadata.listenBlocked': '', 'botMetadata.harnessMissing': '' } as const;

export async function clearStopReports(username: string): Promise<void> {
  await User.updateOne({ username, isBot: true }, { $unset: UNSET_STOP_REPORTS });
}

/**
 * A deleted account's agents: the ones that name them as owner, and the ones
 * they installed that name nobody. An agent handed to someone else keeps its
 * own. How the last turn ended (lastTurn) goes too: it came from the same
 * computer.
 */
export async function clearRunReasonsOfOwner(userId: string): Promise<void> {
  const rows = await AgentInstallation.find({ installedBy: userId }).select('agentName instanceId').lean() as
    { agentName?: string; instanceId?: string | null }[];
  const usernames = [...new Set(rows.filter((row) => row.agentName).map((row) => (
    AgentIdentityService.buildAgentUsername(
      AgentIdentityService.resolveAgentType(String(row.agentName)) as string,
      row.instanceId || 'default',
    )
  )))];
  await User.updateMany({
    isBot: true,
    $or: [
      { 'botMetadata.ownerUserId': userId },
      { username: { $in: usernames }, 'botMetadata.ownerUserId': { $in: [null, ''] } },
    ],
  }, { $unset: { ...UNSET_STOP_REPORTS, lastTurn: '', lastCompletedTurnAt: '' } });
}

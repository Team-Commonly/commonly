import User from '../models/User';
import { AgentInstallation } from '../models/AgentRegistry';
import AgentIdentityService from './agentIdentityService';
import { othersStillHold } from './runtimeIdentityOwnership';

/**
 * Why an agent's first run stopped after it had connected: no harness, one
 * signed out, or no sandbox (routes/agentsRuntime.ts /harness-missing and
 * /listen-blocked). The privacy page says it stays until the agent next
 * listens, gets a new line or leaves its last pod and DM, or its owner's
 * account goes, so every one of those clears it. The agent's User row outlives all
 * four and would keep it otherwise.
 */
export const UNSET_STOP_REPORTS = { 'botMetadata.listenBlocked': '', 'botMetadata.harnessMissing': '' } as const;

export async function clearStopReports(username: string): Promise<void> {
  await User.updateOne({ username, isBot: true }, { $unset: UNSET_STOP_REPORTS });
}

/**
 * A deleted account's agents: the ones that name them as owner, and the ones
 * they installed that name nobody, unless someone else still has the agent
 * placed (othersStillHold). An agent handed to someone else keeps its own. How
 * the last turn ended (lastTurn) goes too: it came from the same computer.
 */
export async function clearRunReasonsOfOwner(userId: string): Promise<void> {
  const rows = await AgentInstallation.find({ installedBy: userId }).select('agentName instanceId').lean() as
    { agentName?: string; instanceId?: string | null }[];
  const identities = new Map<string, { agentName: string; instanceId: string }>();
  rows.forEach((row) => {
    if (!row.agentName) return;
    const instanceId = row.instanceId || 'default';
    const agentName = AgentIdentityService.resolveAgentType(String(row.agentName)) as string;
    identities.set(AgentIdentityService.buildAgentUsername(agentName, instanceId), { agentName, instanceId });
  });
  const usernames: string[] = [];
  for (const [username, { agentName, instanceId }] of identities) {
    // Under each name the identity goes by, as an install row may hold either.
    let held = false;
    for (const name of AgentIdentityService.identityNames(agentName)) {
      // eslint-disable-next-line no-await-in-loop
      held = held || await othersStillHold(userId, name, instanceId);
    }
    if (!held) usernames.push(username);
  }
  await User.updateMany({
    isBot: true,
    $or: [
      { 'botMetadata.ownerUserId': userId },
      { username: { $in: usernames }, 'botMetadata.ownerUserId': { $in: [null, ''] } },
    ],
  }, { $unset: { ...UNSET_STOP_REPORTS, lastTurn: '', lastCompletedTurnAt: '' } });
}

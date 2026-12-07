/**
 * F725: what an uninstall takes out of the pod (the agent's profile there and
 * its membership) without undoing a reinstall that lands while it runs. The
 * three records live in different collections with no transaction across
 * them, so each step is fenced on its own:
 *
 * - The row is read first. If it is active again, a reinstall came in, and
 *   nothing is taken out.
 * - The profile goes only while its install generation is no newer than the
 *   row's at that read. A reinstall moves the row's generation and stamps the
 *   new one on the profile it writes, so a delete that lands after it misses.
 *   A profile with no stamp (written before F725) is treated as older.
 * - After the membership is removed, the row is read again, and an active row
 *   puts the agent back. The install route also adds the agent again once its
 *   row is active, so whichever of the two lands last, an active install keeps
 *   its membership.
 *
 * Bound: in a 1:1 DM pod the agent can't be added back (the DM guard refuses a
 * new member), so a reinstall there that races this cleanup can still lose
 * the membership.
 */
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentProfile = require('../../models/AgentProfile');
const User = require('../../models/User');
const AgentIdentityService = require('../../services/agentIdentityService');
const { buildAgentProfileId } = require('./helpers');

type InstallRow = { status?: string; installGeneration?: number } | null;

const takeAgentOutOfPod = async (agentName: string, instanceId: string, podId: unknown): Promise<void> => {
  const row: InstallRow = await AgentInstallation.rowInPod(agentName, podId, instanceId);
  if (row?.status === 'active') return;
  await AgentProfile.deleteOne({
    agentId: buildAgentProfileId(agentName, instanceId),
    podId,
    ...(row ? { installGeneration: { $not: { $gt: row.installGeneration || 0 } } } : {}),
  });
  let username: string;
  try {
    username = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(agentName), instanceId);
    await AgentIdentityService.removeAgentFromPod(username, podId);
  } catch (identityError: unknown) {
    console.warn('Failed to remove agent user from pod:', (identityError as Error).message);
    return;
  }
  const now: InstallRow = await AgentInstallation.rowInPod(agentName, podId, instanceId);
  if (now?.status !== 'active') return;
  try {
    const agentUser = await User.findOne({ username });
    if (agentUser) await AgentIdentityService.ensureAgentInPod(agentUser, podId);
  } catch (identityError: unknown) {
    console.warn('Failed to put a reinstalled agent back in its pod:', (identityError as Error).message);
  }
};

module.exports = { takeAgentOutOfPod };

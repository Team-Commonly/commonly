/**
 * F725: what an uninstall takes out of the pod (the agent's profile there and
 * its membership) without undoing a reinstall that lands while it runs. The
 * three records live in different collections with no transaction across
 * them, so each step is fenced on its own:
 *
 * - The row is read first. If it is active again, a reinstall came in, and
 *   nothing is taken out.
 * - The profile goes unless the same row wrote it at a newer generation. A
 *   reinstall moves the row's generation and stamps the row's id and the new
 *   generation on the profile it writes, so a delete that lands after it
 *   misses. A profile stamped by an earlier row (one deleted and made again
 *   starts over at generation 0) or with no stamp (written before F725) goes.
 * - After the membership is removed, the row is read again, and an active row
 *   puts the agent back. The install route also adds the agent again once its
 *   row is active, so whichever of the two lands last, an active install keeps
 *   its membership.
 *
 * Bounds: in a 1:1 DM pod the agent can't be added back (the DM guard refuses
 * a new member), so a reinstall there that races this cleanup can still lose
 * the membership. And a put-back (here or the install route's second add)
 * that a further uninstall overtakes can leave the agent a member beside an
 * uninstalled row. It can't post there without an active installation. A
 * reinstall settles it, and until then the pod's creator or an admin can
 * remove the leftover member (the pod route's no-installation branch).
 */
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentProfile = require('../../models/AgentProfile');
const User = require('../../models/User');
const AgentIdentityService = require('../../services/agentIdentityService');
const { buildAgentProfileId } = require('./helpers');

type InstallRow = { _id?: unknown; status?: string; installGeneration?: number } | null;

const takeAgentOutOfPod = async (agentName: string, instanceId: string, podId: unknown): Promise<void> => {
  const row: InstallRow = await AgentInstallation.rowInPod(agentName, podId, instanceId);
  if (row?.status === 'active') return;
  await AgentProfile.deleteOne({
    agentId: buildAgentProfileId(agentName, instanceId),
    podId,
    ...(row ? {
      $or: [
        { installGeneration: { $not: { $gt: row.installGeneration || 0 } } },
        { installationId: { $ne: row._id } },
      ],
    } : {}),
  });
  let username: string;
  try {
    username = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(agentName), instanceId);
    await AgentIdentityService.removeAgentFromPod(username, podId);
  } catch (identityError: unknown) {
    console.warn('Failed to remove agent user from pod:', (identityError as Error).message);
    return;
  }
  // The uninstall has done its part by now, so a failure from here on is
  // logged rather than failing the request.
  try {
    const now: InstallRow = await AgentInstallation.rowInPod(agentName, podId, instanceId);
    if (now?.status !== 'active') return;
    const agentUser = await User.findOne({ username });
    if (agentUser) await AgentIdentityService.ensureAgentInPod(agentUser, podId);
  } catch (identityError: unknown) {
    console.warn('Failed to put a reinstalled agent back in its pod:', (identityError as Error).message);
  }
};

module.exports = { takeAgentOutOfPod };

/**
 * F725: what an uninstall takes out of the pod (the agent's profile there, its
 * membership, and, since F741, the events still waiting for it there) without
 * undoing a reinstall that lands while it runs. The records live in different
 * collections with no transaction across them, so each step is fenced on its
 * own:
 *
 * - The agent's waiting events here are read first, then the row. If the row
 *   is installed again (active, or paused since), a reinstall came in, and
 *   nothing is taken out. Nor is it while another row of the name is installed
 *   (a legacy row can sit beside the current one).
 * - The waiting events go if each is as that first read found it (see
 *   AgentEventService.expireWaitingInPod). A reinstall after it keeps the
 *   events it brings, and an older row a new mention joined or its agent
 *   claimed. This step goes before the profile
 *   and membership, and a failure stops the removal: both stay, so a retry
 *   (the admin route's retry of an uninstalled row, or the pod route, by the
 *   row's installer or the pod's creator or an admin) reaches it again.
 *   Nothing else expires a first_contact.
 * - The profile goes unless the same row wrote it at a newer generation. A
 *   reinstall moves the row's generation and stamps the row's id and the new
 *   generation on the profile it writes, so a delete that lands after it
 *   misses. A profile stamped by an earlier row (one deleted and made again
 *   starts over at generation 0) or with no stamp (written before F725) goes.
 * - The membership is the agent user's, and a legacy alias (commonly-summarizer
 *   for commonly-bot) shares that user. So it stays while the agent is
 *   installed here under any of its names (F754). The profile and the waiting
 *   events are kept per name, and they go as above.
 * - After the membership is removed, the rows are read again, and an installed
 *   row (active or paused) under any of the names puts the agent back, even
 *   when the read of another name fails. A failed read with none confirmed
 *   puts it back too (over-delivery: see Bounds). And whenever the cleanup
 *   finds the agent installed and takes nothing out, it makes sure the agent
 *   is a member, so a retry restores a membership an earlier run removed
 *   after a reinstall's add. The
 *   install route also adds the agent again once its row is active, so
 *   whichever of the two lands last, an active install keeps its membership.
 *
 * Bounds: in a 1:1 DM pod the agent can't be added back (the DM guard refuses
 * a new member), so a reinstall there that races this cleanup can still lose
 * the membership. And a put-back (here or the install route's second add)
 * that a further uninstall overtakes can leave the agent a member beside an
 * uninstalled row, and so can a put-back after a failed read when nothing was
 * reinstalled. It can't post there without an active installation. A
 * reinstall settles it, and until then the pod's creator or an admin can
 * remove the leftover member (the pod route's no-installation branch).
 */
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentProfile = require('../../models/AgentProfile');
const User = require('../../models/User');
const AgentIdentityService = require('../../services/agentIdentityService');
const AgentEventService = require('../../services/agentEventService');
const { buildAgentProfileId } = require('./helpers');

type InstallRow = { _id?: unknown; status?: string; installGeneration?: number } | null;
// Installed, whether running or paused: a paused install resumes into the
// profile and membership it had, so neither is taken out from under it.
const isInstalled = (row: InstallRow): boolean => row?.status === 'active' || row?.status === 'paused';

// F754: an agent's legacy aliases (commonly-summarizer for commonly-bot) share
// its user, so an install under any of its names keeps that user in the pod.
// Every row of each name is read (installedInPod), since the one row rowInPod
// picks can be an older uninstalled row beside a paused install. Each name is
// read on its own, so one failed read never hides another's installed row:
// the put-back below acts on any install a read confirmed.
const readInstalled = async (names: string[], podId: unknown, instanceId: string): Promise<{
  installed: boolean; failures: Error[];
}> => {
  const results = await Promise.allSettled(names
    .map(async (name) => AgentInstallation.installedInPod(name, podId, instanceId) as Promise<boolean>));
  return {
    installed: results.some((result) => result.status === 'fulfilled' && result.value === true),
    failures: results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason as Error),
  };
};

// The user every name of the agent shares in this instance.
const agentUsername = (agentName: string, instanceId: string): string => (
  AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(agentName), instanceId)
);

// Best effort: a membership write that fails is logged, never the request's
// failure. ensureAgentInPod is a no-op for a member, and the DM guard refuses
// a new member in a 1:1 DM (see Bounds).
const putBack = async (agentName: string, instanceId: string, podId: unknown): Promise<void> => {
  try {
    const username = agentUsername(agentName, instanceId);
    const agentUser = await User.findOne({ username });
    if (agentUser) await AgentIdentityService.ensureAgentInPod(agentUser, podId);
  } catch (identityError: unknown) {
    console.warn('Failed to put a reinstalled agent back in its pod:', (identityError as Error).message);
  }
};

const takeAgentOutOfPod = async (agentName: string, instanceId: string, podId: unknown): Promise<void> => {
  // F741: read before the row, so a reinstall after the row read can't put
  // anything into what this cleanup ends.
  const waiting = await AgentEventService.waitingInPod(podId, { agentName, instanceId });
  const row: InstallRow = await AgentInstallation.rowInPod(agentName, podId, instanceId);
  if (isInstalled(row) || await AgentInstallation.installedInPod(agentName, podId, instanceId)) {
    // A reinstall came in, so nothing is taken out. Its membership is made
    // sure of: an earlier cleanup of this name can have removed it after the
    // reinstall's own add, and this call (a retry) is the one left to restore it.
    await putBack(agentName, instanceId, podId);
    return;
  }
  // F741: nothing in this pod answers them now. Not caught: see the header.
  await AgentEventService.expireWaitingInPod(podId, { only: waiting });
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
  // F754: the profile and the waiting events above are this name's own; the
  // membership belongs to every name the agent's user goes by. This name's row
  // was read above. Not caught, like that read: a failure answers 500 with the
  // agent still a member, and a retry reaches this again.
  const otherNames = AgentIdentityService.identityNames(agentName)
    .filter((name: string) => name !== agentName.toLowerCase());
  const others = await readInstalled(otherNames, podId, instanceId);
  if (others.installed) {
    await putBack(agentName, instanceId, podId);
    return;
  }
  if (others.failures.length) throw others.failures[0];
  try {
    const username = agentUsername(agentName, instanceId);
    await AgentIdentityService.removeAgentFromPod(username, podId);
  } catch (identityError: unknown) {
    console.warn('Failed to remove agent user from pod:', (identityError as Error).message);
    return;
  }
  // The uninstall has done its part by now, so a failure from here on is
  // logged rather than failing the request. An install any read confirms puts
  // the agent back, whatever another read did. So does a read that fails: it
  // may be the reinstall's own, and the agent left a member beside an
  // uninstalled row is the lesser harm (see Bounds). Only reads that all
  // answer "not installed" leave the agent out.
  const now = await readInstalled(AgentIdentityService.identityNames(agentName), podId, instanceId);
  now.failures.forEach((error) => console.warn(
    'Failed to read whether a reinstalled agent is back; putting it back:', error?.message,
  ));
  if (!now.installed && !now.failures.length) return;
  await putBack(agentName, instanceId, podId);
};

module.exports = { takeAgentOutOfPod };

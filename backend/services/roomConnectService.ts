import Pod from '../models/Pod';
import { IDENTITY_COLLATION, installationIdentityFilter } from './agentInstallationIdentity';
import { keyOnlyOnPage } from './agentStateService';
import { ownsRuntimeIdentity } from './runtimeIdentityOwnership';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');

const DM_TYPES = ['agent-room', 'agent-dm', 'agent-admin'] as const;

interface RoomInstallation {
  agentName?: string;
  instanceId?: string;
}

/**
 * The pod an agent room's Connect should open. The room's install is a copy,
 * and Bring your own lists neither DM pods nor public ones, so it would land on
 * another pod that may not hold the agent. This is the caller's oldest install
 * of the agent in a pod the page will accept, or null when there is none.
 *
 * The link is advisory: a failed read costs it, and the notice still shows.
 */
export async function connectPodFor(
  installation: RoomInstallation,
  callerId: string,
  roomPodId: string,
): Promise<string | null> {
  try {
    const homes = await AgentInstallation.find({
      ...installationIdentityFilter(
        String(installation.agentName || '').toLowerCase(),
        String(installation.instanceId || 'default').toLowerCase(),
      ),
      installedBy: callerId,
      status: 'active',
      podId: { $ne: roomPodId },
    }).select('podId').sort({ createdAt: 1 }).collation(IDENTITY_COLLATION).lean();
    const installable = await Pod.find({
      _id: { $in: homes.map((home: { podId: unknown }) => home.podId) },
      members: callerId,
      type: { $nin: [...DM_TYPES] },
      publicRead: { $ne: true },
    }).select('_id').lean();
    const ids = new Set(installable.map((pod) => String(pod._id)));
    const home = homes.find((candidate: { podId: unknown }) => ids.has(String(candidate.podId)));
    return home ? String(home.podId) : null;
  } catch (error) {
    console.warn('Could not resolve the room connect pod:', error);
    return null;
  }
}

/**
 * For a never-connected agent whose key is saved on no computer: the pod its
 * Connect should open, or null when the run command is still the thing to show.
 * That command can't start such an agent, so a surface that gets a pod back
 * offers Connect alone. A co-installer can't reissue the key, so they get null
 * and keep the command, as does anyone whose ownership couldn't be read.
 */
export async function connectPodWithoutSavedKey(
  installation: Parameters<typeof keyOnlyOnPage>[0],
  callerId: string,
  pod: { _id?: unknown; type?: string; publicRead?: boolean; members?: unknown[] },
  machineId?: unknown,
): Promise<string | null> {
  if (!keyOnlyOnPage(installation, machineId)) return null;
  const { agentName, instanceId } = installation as RoomInstallation;
  const ownership = await ownsRuntimeIdentity(
    callerId, String(agentName || '').toLowerCase(), String(instanceId || 'default').toLowerCase(),
  ).catch((error: Error) => {
    console.warn('Could not read the agent\'s owner:', error.message);
    return { owned: false };
  });
  if (!ownership.owned) return null;
  const podId = String(pod._id);
  const listed = !DM_TYPES.some((type) => type === pod.type) && !pod.publicRead
    && (pod.members || []).some((id) => String(id) === callerId);
  return listed ? podId : connectPodFor(installation as RoomInstallation, callerId, podId);
}

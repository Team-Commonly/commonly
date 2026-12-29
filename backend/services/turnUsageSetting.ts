/**
 * Whether a self-run agent's turn usage may be stored: its owner's "Share
 * product usage with Commonly" setting (services/usageEvents.ts).
 *
 * The owner is the person on the agent's record, else the person who installed
 * it in this pod. An owner who never chose gets the regional default, read from
 * this request's country: the one the agent's computer connects from, since an
 * account holds no country. With no known owner, nothing is stored.
 *
 * A failed read throws, so the route stores nothing and the CLI, which stops
 * for good only on a clear "off", tries again next turn.
 */
import { resolveAgentOwnersOrThrow } from './agentOwnerService';
import { usageAllowed } from './usageEvents';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');

type Request = Parameters<typeof usageAllowed>[0];

export const turnUsageAllowed = async (req: Request, agentUser: { _id?: unknown }, podId: string): Promise<boolean> => {
  const owners = await resolveAgentOwnersOrThrow({ podId, agentUser });
  const ownerId = owners.ownerUserId || owners.installedBy;
  if (!ownerId) return false;
  const owner = await User.findById(ownerId).select('preferences').lean() as { preferences?: { usageEvents?: unknown } } | null;
  return Boolean(owner) && usageAllowed(req, owner?.preferences?.usageEvents);
};

/**
 * Whose setting lets a self-run agent's turn usage be stored, and under whose
 * id: its owner, only once they have turned "Share product usage with
 * Commonly" on themselves.
 *
 * The web app's regional default (services/usageEvents.ts) doesn't count here.
 * The request comes from the agent's computer, whose country says nothing about
 * where its owner is, so an owner who never chose is a no.
 *
 * The owner is the person on the agent's record, else the person who installed
 * it in this pod. A failed read throws, so the route stores nothing and the
 * CLI, which stops only on a clear "off", tries again next turn.
 */
import { resolveAgentOwnersOrThrow } from './agentOwnerService';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');

/** The owner's id when they turned the setting on themselves, else null. */
export const turnUsageOwner = async (agentUser: { _id?: unknown }, podId: string): Promise<string | null> => {
  const owners = await resolveAgentOwnersOrThrow({ podId, agentUser });
  const ownerId = owners.ownerUserId || owners.installedBy;
  if (!ownerId) return null;
  const owner = await User.findById(ownerId).select('preferences').lean() as { preferences?: { usageEvents?: unknown } } | null;
  return owner?.preferences?.usageEvents === true ? ownerId : null;
};

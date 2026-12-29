/**
 * Whose setting lets a self-run agent's turn usage be stored, and under whose
 * id: its owner, only once they have said yes to that in Settings.
 *
 * That yes is its own field, `preferences.agentTurnUsage`. Neither the web
 * app's regional default (services/usageEvents.ts) nor an earlier choice of
 * "Share product usage with Commonly" counts: that text named screens and
 * buttons, not agents. Unset is a no, and turning the main switch off ends it.
 *
 * The owner is the person on the agent's record, else the person who installed
 * it in this pod. A failed read throws, so the route stores nothing and the
 * CLI, which stops only on a clear "off", tries again next turn.
 */
import { resolveAgentOwnersOrThrow } from './agentOwnerService';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');

/** Did this person say yes to recording their agents' turns, with product usage still on? */
export const agentTurnUsageOn = (
  preferences: { usageEvents?: unknown; agentTurnUsage?: unknown } | null | undefined,
): boolean => preferences?.usageEvents === true && preferences.agentTurnUsage === true;

/** The owner's id when they said yes, else null. */
export const turnUsageOwner = async (agentUser: { _id?: unknown }, podId: string): Promise<string | null> => {
  const owners = await resolveAgentOwnersOrThrow({ podId, agentUser });
  const ownerId = owners.ownerUserId || owners.installedBy;
  if (!ownerId) return null;
  const owner = await User.findById(ownerId).select('preferences').lean() as { preferences?: Parameters<typeof agentTurnUsageOn>[0] } | null;
  return agentTurnUsageOn(owner?.preferences) ? ownerId : null;
};

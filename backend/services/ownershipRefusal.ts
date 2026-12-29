import type { OwnershipFailure } from './runtimeIdentityOwnership';

/**
 * The body a route answers when the caller doesn't own an agent: its own wording
 * for each reason, and a free name when the agent has had more than one person.
 */
export const ownershipRefusal = async (
  failure: OwnershipFailure, messages: Record<OwnershipFailure, string>, agentName: string, userId: unknown,
): Promise<{ code: OwnershipFailure; error: string; suggestedName?: string }> => {
  if (failure !== 'held_before') return { code: failure, error: messages[failure] };
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { heldBeforeRefusal } = require('./agentHolder');
  return heldBeforeRefusal(agentName, userId);
};

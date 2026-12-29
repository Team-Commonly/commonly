/**
 * The one way an owner goes on the record of an agent whose account is already
 * there (`botMetadata.ownerUserId`). Adding an agent to a pod, accepting a
 * handover and deleting an agent all come here, and so does anything new that
 * names an owner. An account made with its owner doesn't need to.
 *
 * When nobody was on record, the same write notes the time (`ownerNamedAt`).
 * Such an owner was worked out from the installs that were left by then, and
 * somebody else can have had the agent before, with nothing left to say so.
 * Someone who takes over from an owner on record leaves that note as it is, so
 * an owner with no note counts as the agent's from the start.
 */
import User from '../models/User';

type Written = { matchedCount: number; modifiedCount: number };
// An update by stages, which the model's own types leave out.
const accounts = User as unknown as {
  updateOne: (
    filter: Record<string, unknown>, stages: Record<string, unknown>[], options: { updatePipeline: true },
  ) => PromiseLike<Written>;
};

/** Writes this owner, with `also` beside it, to the account `filter` still matches. */
export const putOwnerOnRecord = async (
  filter: Record<string, unknown>, ownerId: unknown, also: Record<string, unknown> = {},
): Promise<Written> => {
  // Every value here reads the account as it was before this write.
  const values: Record<string, unknown> = {
    'botMetadata.ownerUserId': { $literal: String(ownerId) },
    ownerNamedAt: {
      $cond: [{ $in: [{ $ifNull: ['$botMetadata.ownerUserId', ''] }, ['']] }, new Date(), '$ownerNamedAt'],
    },
  };
  for (const [field, value] of Object.entries(also)) values[field] = { $literal: value };
  return accounts.updateOne(filter, [{ $set: values }], { updatePipeline: true });
};

/** True when this agent had nobody on record at first, and its owner was put there later. */
export const ownerWasNamedLater = async (agentUserId: unknown): Promise<boolean> => (
  Boolean(await User.exists({ _id: agentUserId as never, ownerNamedAt: { $ne: null } }))
);

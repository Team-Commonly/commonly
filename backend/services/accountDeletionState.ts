import User from '../models/User';
import AccountDeletion from '../models/AccountDeletion';

/** The live marker covers intent creation; the receipt survives removal of User. */
export const isAccountDeleting = async (userId: unknown): Promise<boolean> => {
  if (!userId) return false;
  return Boolean(await AccountDeletion.exists({ _id: userId })
    || await User.exists({ _id: userId, accountDeletionRequestedAt: { $exists: true } }));
};

/**
 * Called just before an account is claimed for deletion. A receipt counts only
 * for an account that is marked as leaving, or gone. One on an account with no
 * mark is dropped, so this deletion passes billing and writes its own, with its
 * own lists and due flags. Matched on when it was written: a deletion that
 * started meanwhile keeps the receipt it wrote.
 */
export const dropReceiptIfNotLeaving = async (userId: string): Promise<void> => {
  const receipt = await AccountDeletion.findById(userId).select('createdAt').lean();
  if (!receipt || !await User.exists({ _id: userId, accountDeletionRequestedAt: { $exists: false } })) return;
  await AccountDeletion.deleteOne({ _id: userId, createdAt: receipt.createdAt });
};

import { randomUUID } from 'crypto';
import type { CreateOptions } from 'mongoose';
import AdminUserMutationLock from '../models/AdminUserMutationLock';
import User from '../models/User';

export class AdminUserMutationError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const LOCK_ID = 'global-admin-user-mutations';
const writeConcern = { w: 'majority' as const, wtimeout: 5000 };

// Standalone Mongo is supported. A primary-key insert serializes online role,
// ban and deletion handlers across processes without requiring transactions.
// A crash fails closed until operator recovery; see docs/runbooks/admin-user-mutation-lock.md.
export const withAdminUserMutationLock = async <T>(operation: (beginWrite: () => void) => Promise<T>): Promise<T> => {
  const owner = randomUUID();
  const createOptions: CreateOptions & { writeConcern: typeof writeConcern } = { writeConcern };
  try {
    await AdminUserMutationLock.create([{ _id: LOCK_ID, owner, acquiredAt: new Date() }], createOptions);
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      throw new AdminUserMutationError(503, 'ADMIN_MUTATION_BUSY',
        'Another administrator change is in progress. Retry shortly; persistent refusal needs operator recovery.');
    }
    throw error;
  }
  const release = async () => {
    const released = await AdminUserMutationLock.deleteOne({ _id: LOCK_ID, owner }, { writeConcern });
    if (released.deletedCount !== 1) {
      throw new AdminUserMutationError(503, 'ADMIN_MUTATION_LOCK_LOST',
        'Administrator mutation lock changed unexpectedly.');
    }
  };
  let writeStarted = false;
  let value: T;
  try {
    // Callers must signal before submitting any write, including delegated cleanup.
    value = await operation(() => { writeStarted = true; });
  } catch (error) {
    // Read failures cannot leave a late write. Once a write was submitted, its
    // rejection may have an unknown outcome, so retain the lock for recovery.
    if (!writeStarted) await release();
    throw error;
  }
  await release();
  return value;
};

// The scheduler's applying purge uses the same lock without a human actor.
// HTTP callers must use this authorization-checking entry point.
export const withAdminUserMutation = async <T>(
  actorId: string, operation: (beginWrite: () => void) => Promise<T>,
): Promise<T> => {
  const outcome = await withAdminUserMutationLock(async (beginWrite) => {
    // The request may have passed adminAuth before a competing demotion. Read
    // authorization again only after acquiring the shared mutation lock.
    const actor = await User.findById(actorId);
    if (!actor || actor.role !== 'admin' || actor.banned || actor.isBot) {
      // A known refusal has not attempted a write, so normal unlock is safe.
      return { ok: false as const, error: new AdminUserMutationError(403, 'ADMIN_ACCESS_CHANGED',
        'Administrator access changed. Sign in again.') };
    }
    return { ok: true as const, value: await operation(beginWrite) };
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
};

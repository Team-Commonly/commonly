/**
 * One message deleted by hand, whichever route it came through: DELETE
 * /api/messages/:id, which people and agents use, or DELETE /api/pg/messages/:id.
 * The routes decide who may. This settles two things that go with the message:
 * the request it made to an agent that nobody has answered, and its author's
 * files. PGMessage.delete takes the copies of its text: recaps, inbox items and
 * the answer kept with a decision.
 *
 * The clean-up of old messages and the deletion of a pod or an account don't come
 * through here.
 */
import { dropRecapsCovering } from './summaryRetention';
import { markAnswerLeaving, sweepLeavingAnswers } from './decisionAnswerText';
import { markLeaving, settleFiles, sweepLeavingFiles, type FileOutcome } from './messageFileService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const MongoMessage = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PGMessage = require('../models/pg/Message');

export interface DeletableMessage {
  /** The id clients hold: a copied legacy message answers to its Mongo id. */
  id: unknown;
  /** The Postgres row, unless MongoDB is this server's only message store. */
  pgId?: unknown;
  legacy_mongo_id?: unknown;
  pod_id: unknown;
  user_id: unknown;
  created_at?: unknown;
  content?: unknown;
  payload?: unknown;
}

const OBJECT_ID = /^[0-9a-f]{24}$/i;

const removeFromStore = async (message: DeletableMessage): Promise<boolean> => {
  if (!message.pgId) {
    const removed = await MongoMessage.findByIdAndDelete(message.id) as { podId?: unknown; createdAt?: Date } | null;
    // F819: the Postgres store does this inside PGMessage.delete.
    if (removed) await dropRecapsCovering(removed.podId, removed.createdAt);
    return Boolean(removed);
  }
  if (!(await PGMessage.delete(message.pgId))) return false;
  // Remove the legacy Mongo copy too: a deleted message's text must not stay
  // behind there. Cleanup cannot turn a committed delete into a 500.
  try {
    const copyKeys: Array<Record<string, unknown>> = [{ reconciledPgId: Number(message.pgId) }];
    // PG can commit before its Mongo stamp. The stable legacy ID still
    // identifies that unstamped copy, even when deletion used the PG ID.
    if (OBJECT_ID.test(String(message.legacy_mongo_id))) copyKeys.push({ _id: message.legacy_mongo_id });
    await MongoMessage.deleteOne({ $or: copyKeys });
  } catch (cleanupError) {
    console.warn('[message-delete] legacy copy cleanup failed:', (cleanupError as Error).message);
  }
  return true;
};

/** Tells everyone with the pod open that the message is gone, or which row is in its place, and returns that row. */
const announce = async (message: DeletableMessage): Promise<unknown> => {
  // A read that fails here still tells them: the words have to go from open screens.
  const left = message.pgId ? await PGMessage.findById(message.pgId).catch(() => null) : null;
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    require('../config/socket').getIO?.()?.to(`pod_${message.pod_id}`).emit('messageDeleted', {
      podId: String(message.pod_id), messageId: String(message.id), message: left,
    });
  } catch (error) {
    console.warn('[message-delete] socket emit failed:', (error as Error).message);
  }
  return left;
};

/**
 * Null when another request deleted it first (F169). Otherwise the row in its place,
 * if one stays, and what became of its files. Throws only while the message is still
 * there, so a retry finishes the job.
 */
export const deleteMessageByHand = async (
  message: DeletableMessage, deletedBy: string,
): Promise<{ message: unknown; files: Array<{ name: string; outcome: FileOutcome }> } | null> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { takeBackDeletedRequests, noteDeletedRequests } = require('./approvalActionService');
  const itsRequests = { podId: message.pod_id, messageIds: [message.id, message.pgId], deletedBy };
  const files = await markLeaving(message, deletedBy);
  // As with the files: marked first, so the sweep finds the words a failure leaves behind.
  if (message.pgId) await markAnswerLeaving([message.id, message.pgId, message.legacy_mongo_id]);
  // Before the message goes, so a request that can't be taken back isn't left behind without it.
  const ended = await takeBackDeletedRequests(itsRequests);
  try {
    if (!(await removeFromStore(message))) return null;
    // A request still being held a moment ago is there by now, or its holder finds the message gone.
    await takeBackDeletedRequests(itsRequests).then((late: unknown[]) => ended.push(...late), (error: Error) => {
      console.error('[message-delete] a request held meanwhile may have outlived its message:', error.message);
    });
  } finally {
    await noteDeletedRequests(ended);
  }
  const left = await announce(message);
  return { message: left, files: await settleFiles(files) };
};

/** Every minute: finishes what a failure left behind, each part whatever happens to the others. */
export const sweepDeletions = async (): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { sweepUntoldRequests } = require('./approvalActionService');
  const parts = await Promise.allSettled([sweepLeavingFiles(), sweepLeavingAnswers(), sweepUntoldRequests()]);
  for (const part of parts) {
    if (part.status === 'rejected') console.error('[message-delete] sweep failed:', (part.reason as Error)?.message);
  }
};

export default { deleteMessageByHand, sweepDeletions };
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

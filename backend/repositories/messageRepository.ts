/**
 * Pod message reads (TASK-503). With PG_HOST set, PostgreSQL is the only
 * message store: every write path goes there, and a PG read failure surfaces
 * as an error rather than a silent read from MongoDB, whose rows the PG read
 * never shows. Without PG_HOST, MongoDB is the instance's only store, the same
 * gate the write paths use.
 *
 * Every read that pages a pod's messages goes through `listPodMessages`, so
 * that choice lives here and nowhere else.
 *
 * Callers get one row shape whichever store answered: the shape of
 * `models/pg/Message` `findByPodId`, oldest first.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PGMessage = require('../models/pg/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MongoMessage = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
import { messageStoreUnavailable } from '../services/messageStoreError';

export type PodMessageAuthor = { _id: string; username: string; profilePicture?: string; isBot?: boolean };

export interface PodMessage {
  id: string;
  _id: string;
  /**
   * The PG row id. Reactions are keyed by it. A MongoDB row carries its
   * reconciled PG id, or '' if it was never copied to PG.
   */
  pgId: string;
  pod_id: string;
  user_id: string;
  content: string;
  text: string;
  message_type: string;
  messageType: string;
  author_kind: 'kernel' | null;
  summary?: string;
  kind?: string;
  receipt?: unknown;
  payload?: unknown;
  created_at: unknown;
  createdAt: unknown;
  updated_at?: unknown;
  username?: string;
  profile_picture?: string;
  is_bot?: boolean;
  userId: PodMessageAuthor | string;
  replyTo: { id: string; content: string; username: string; userId: string } | null;
  [key: string]: unknown;
}

interface ListPodMessagesOptions {
  limit?: number;
  /** ISO timestamp; only messages created strictly before it. */
  before?: string | null;
}

/** Same clamp as the PG read, so the Mongo read can never page more rows. */
const clampLimit = (limit: unknown): number => Math.min(200, Math.max(1, Number.parseInt(String(limit), 10) || 50));

type MongoAuthor = { _id?: { toString(): string }; username?: string; profilePicture?: string; isBot?: boolean };

/** A MongoDB message document in the PG read's row shape. */
export const toPodMessage = (doc: Record<string, unknown>): PodMessage => {
  const raw = doc.userId as MongoAuthor | { toString(): string } | null | undefined;
  const populated = raw && typeof raw === 'object' && '_id' in raw && (raw as MongoAuthor)._id
    ? raw as MongoAuthor
    : null;
  const userIdString = populated ? String(populated._id) : (raw ? String(raw) : '');
  const id = String(doc._id);
  const content = String(doc.content ?? '');
  const messageType = String(doc.messageType || 'text');
  return {
    id,
    _id: id,
    pgId: doc.reconciledPgId != null ? String(doc.reconciledPgId) : '',
    pod_id: String(doc.podId ?? ''),
    user_id: userIdString,
    content,
    text: content,
    message_type: messageType,
    messageType,
    author_kind: doc.authorKind === 'kernel' || doc.author_kind === 'kernel' ? 'kernel' : null,
    // The optional message contract, read back like the PG row's columns.
    ...(typeof doc.summary === 'string' && doc.summary ? { summary: doc.summary } : {}),
    ...(typeof doc.kind === 'string' && doc.kind ? { kind: doc.kind } : {}),
    ...(doc.receipt && typeof doc.receipt === 'object' ? { receipt: doc.receipt } : {}),
    ...(doc.payload != null ? { payload: doc.payload } : {}),
    created_at: doc.createdAt,
    createdAt: doc.createdAt,
    updated_at: doc.updatedAt,
    ...(populated ? {
      username: populated.username,
      profile_picture: populated.profilePicture,
      ...(typeof populated.isBot === 'boolean' ? { is_bot: populated.isBot } : {}),
    } : {}),
    userId: populated?.username
      ? {
        _id: userIdString,
        username: populated.username,
        profilePicture: populated.profilePicture,
        isBot: populated.isBot === true,
      }
      : userIdString,
    replyTo: null,
  };
};

/**
 * Which of these messages are no longer in the pod, for a page that was offline while
 * they went. A list of what is there can't tell it: that may not reach back as far as
 * the page does. Each comes with the row in its place, if one stays (services/deletedMessage).
 */
export async function deletedMessages(
  podId: string, ids: string[],
): Promise<Array<{ messageId: string; message: PodMessage | null }>> {
  if (process.env.PG_HOST) {
    try {
      return await PGMessage.deletedAmong(podId, ids);
    } catch (pgError) {
      throw messageStoreUnavailable('read', pgError);
    }
  }
  const known = [...new Set(ids.filter((id) => /^[a-f\d]{24}$/i.test(id)))];
  const there = await MongoMessage.find({ _id: { $in: known }, podId }).distinct('_id') as unknown[];
  const kept = new Set(there.map(String));
  return known.filter((id) => !kept.has(id.toLowerCase())).map((messageId) => ({ messageId, message: null }));
}

/** The pod's newest `limit` messages before `before`, oldest first. */
export async function listPodMessages(
  podId: string,
  { limit = 50, before = null }: ListPodMessagesOptions = {},
): Promise<PodMessage[]> {
  const safeLimit = clampLimit(limit);
  if (process.env.PG_HOST) {
    return await PGMessage.findByPodId(podId, safeLimit, before || null)
      .catch((pgError: unknown) => { throw messageStoreUnavailable('read', pgError); }) as PodMessage[];
  }
  const query: Record<string, unknown> = { podId };
  if (before) query.createdAt = { $lt: new Date(before) };
  const docs = await MongoMessage.find(query)
    .populate('userId', 'username profilePicture isBot')
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .lean() as Array<Record<string, unknown>>;
  return docs.slice().reverse().map(toPodMessage);
}

/**
 * What people wrote in this pod since one user's own last post there: when that
 * was (null if never), how many messages, and the newest `limit` of them,
 * oldest first. A failed read throws, so "nothing new" is never a guess.
 */
export async function listFromPeopleSinceOwnPost(
  podId: string,
  ownUserId: string,
  limit: number,
): Promise<{ since: Date | null; total: number; messages: PodMessage[] }> {
  const safeLimit = clampLimit(limit);
  if (process.env.PG_HOST) {
    try {
      const found = await PGMessage.findFromPeopleSinceOwnPost(podId, ownUserId, safeLimit);
      return { ...found, messages: found.messages as PodMessage[] };
    } catch (pgError) {
      throw messageStoreUnavailable('read', pgError);
    }
  }
  const notSystem = { podId, messageType: { $ne: 'system' } };
  const own = await MongoMessage.findOne({ ...notSystem, userId: ownUserId })
    .sort({ createdAt: -1 }).select('createdAt').lean() as { createdAt?: Date } | null;
  const since = own?.createdAt || null;
  const window = { ...notSystem, content: { $ne: '' }, ...(since ? { createdAt: { $gt: since } } : {}) };
  const authors = await MongoMessage.distinct('userId', window) as unknown[];
  const people = await User.find({ _id: { $in: authors }, isBot: { $ne: true } }).select('_id').lean() as Array<{ _id: unknown }>;
  const fromPeople = { ...window, userId: { $in: people.map(({ _id }) => _id) } };
  const total: number = await MongoMessage.countDocuments(fromPeople);
  const docs = await MongoMessage.find(fromPeople)
    .populate('userId', 'username profilePicture isBot')
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .lean() as Array<Record<string, unknown>>;
  // A message can land between the two reads, so never fewer than are listed.
  return { since, total: Math.max(total, docs.length), messages: docs.slice().reverse().map(toPodMessage) };
}

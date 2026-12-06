// F718: the pods only one person used. Deleting that person's account deletes
// them (accountDeletionService), through the same cascade as a pod delete.
//
// A pod counts as theirs alone when, besides them, nobody who could be a
// person is a member (in Mongo or in the Postgres mirror, which can drift) and
// nobody who could be a person ever wrote there: a chat message other than a
// system line (Postgres, or the Mongo fallback) or a post. Agents don't count.
// Only an id that resolves to an agent's account is set aside. Anything else,
// including someone whose account is already gone, counts as a person, so a pod
// is deleted only on positive evidence that nobody else used it.
import mongoose from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Message = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Post = require('../models/Post');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../config/db-pg');

const OBJECT_ID = /^[0-9a-f]{24}$/i;

/** Everyone besides `personId` who is a member of the pod or wrote in it. */
const othersIn = async (pod: { _id: unknown; members?: unknown[] }, personId: string): Promise<Set<string>> => {
  const podId = String(pod._id);
  const others = new Set<string>((pod.members || []).map(String));
  if (pool) {
    const members = await pool.query('SELECT user_id FROM pod_members WHERE pod_id = $1', [podId]);
    const writers = await pool.query(
      "SELECT DISTINCT user_id FROM messages WHERE pod_id = $1 AND message_type <> 'system'",
      [podId],
    );
    [...members.rows, ...writers.rows].forEach((row: { user_id: unknown }) => others.add(String(row.user_id)));
  }
  if (mongoose.isValidObjectId(podId)) {
    const writers = await Message.distinct('userId', { podId, messageType: { $ne: 'system' } });
    const posters = await Post.distinct('userId', { podId });
    [...writers, ...posters].forEach((id: unknown) => others.add(String(id)));
  }
  others.delete(personId);
  return others;
};

/** Whether nobody but `personId`, apart from agents, is in the pod or wrote there. */
export const usedOnlyBy = async (pod: { _id: unknown; members?: unknown[] }, personId: string): Promise<boolean> => {
  const others = [...await othersIn(pod, personId)];
  if (!others.length) return true;
  if (!others.every((id) => OBJECT_ID.test(id))) return false;
  const agents = await User.countDocuments({ _id: { $in: others }, isBot: true });
  return agents === others.length;
};

/**
 * The pods a person created or is a member of that only they used. Called
 * before their memberships are removed, so it finds the pods they joined as
 * well as the ones they created.
 */
export const soloPodIdsOf = async (personId: string): Promise<string[]> => {
  if (!OBJECT_ID.test(personId)) return [];
  const pods = await Pod.find({ $or: [{ members: personId }, { createdBy: personId }] })
    .select('_id members').lean();
  const solo: string[] = [];
  for (const pod of pods) {
    // eslint-disable-next-line no-await-in-loop
    if (await usedOnlyBy(pod, personId)) solo.push(String(pod._id));
  }
  return solo;
};

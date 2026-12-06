// F718: the pods only one person used. Deleting that person's account deletes
// them (accountDeletionService), through the same cascade as a pod delete.
//
// A pod counts as theirs alone when, besides them, nobody who could be a
// person created it, is a member (in Mongo or in the Postgres mirror, which can
// drift) or ever wrote there: a chat message other than a system line
// (Postgres, or the Mongo fallback), a post, a comment on a post, or an asset
// they made. Agents don't count.
// Only an id that resolves to an agent's account is set aside. Anything else,
// including someone whose account is already gone, counts as a person, so a pod
// is deleted only on positive evidence that nobody else used it.
import mongoose from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';
import { deletePodCascade } from './podDeletionService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Message = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Post = require('../models/Post');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Task = require('../models/Task');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentRun = require('../models/AgentRun');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ApprovalAction = require('../models/ApprovalAction');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodMemberFirstMessage = require('../models/PodMemberFirstMessage');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const OnboardingSilenceEpisode = require('../models/OnboardingSilenceEpisode');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../config/db-pg');

const OBJECT_ID = /^[0-9a-f]{24}$/i;

type PodRow = { _id: unknown; members?: unknown[]; createdBy?: unknown };

/** Everyone besides `personId` who created the pod, is a member or wrote in it. */
const othersIn = async (pod: PodRow, personId: string): Promise<Set<string>> => {
  const podId = String(pod._id);
  const others = new Set<string>((pod.members || []).map(String));
  if (pod.createdBy) others.add(String(pod.createdBy));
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
    const commenters = await Post.distinct('comments.userId', { podId });
    const assetMakers = await PodAsset.distinct('createdBy', { podId, createdBy: { $ne: null } });
    [...writers, ...posters, ...commenters, ...assetMakers].forEach((id: unknown) => others.add(String(id)));
  }
  others.delete(personId);
  return others;
};

/** Whether nobody but `personId`, apart from agents, is in the pod or wrote there. */
export const usedOnlyBy = async (pod: PodRow, personId: string): Promise<boolean> => {
  const others = [...await othersIn(pod, personId)];
  if (!others.length) return true;
  if (!others.every((id) => OBJECT_ID.test(id))) return false;
  const agents = await User.countDocuments({ _id: { $in: others }, isBot: true });
  return agents === others.length;
};

/**
 * Every pod a person created or is a member of, read from Mongo alone. The
 * account-deletion pass saves this list before checking any pod, so a check
 * that fails (a Postgres error, say) can't lose a pod they only joined once
 * their memberships are gone; deleteSoloPod checks each one.
 */
export const candidatePodIdsOf = async (personId: string): Promise<string[]> => {
  if (!OBJECT_ID.test(personId)) return [];
  const pods = await Pod.find({ $or: [{ members: personId }, { createdBy: personId }] }).select('_id').lean();
  return pods.map((pod) => String(pod._id));
};

/**
 * The pods a person created or is a member of that only they used. Called
 * before their memberships are removed, so it finds the pods they joined as
 * well as the ones they created.
 */
export const soloPodIdsOf = async (personId: string): Promise<string[]> => {
  if (!OBJECT_ID.test(personId)) return [];
  const pods = await Pod.find({ $or: [{ members: personId }, { createdBy: personId }] })
    .select('_id members createdBy').lean();
  const solo: string[] = [];
  for (const pod of pods) {
    // eslint-disable-next-line no-await-in-loop
    if (await usedOnlyBy(pod, personId)) solo.push(String(pod._id));
  }
  return solo;
};

/**
 * The rows keyed to a pod that its cascade doesn't remove: its tasks, agent
 * events (a mention's payload holds the message text), agent runs, approvals,
 * first-message and silence marks, and Postgres message claims. The same list
 * the synthetic-account purge removes beside the cascade
 * (syntheticAccountPurgeService); keep the two in step.
 */
const deletePodLeftovers = async (podId: string): Promise<void> => {
  await Task.deleteMany({ podId });
  await AgentEvent.deleteMany({ podId });
  await AgentRun.deleteMany({ podId });
  await ApprovalAction.deleteMany({ podId });
  await PodMemberFirstMessage.deleteMany({ podId });
  await OnboardingSilenceEpisode.deleteMany({ podId });
  if (pool) await pool.query('DELETE FROM message_claims WHERE pod_id = $1', [podId]);
};

/**
 * Deletes one pod from a person's list, if it's still theirs alone. Checked
 * again here, so someone who joined or wrote since the list was made keeps it.
 * A pod already gone counts as done: the cascade removes the Mongo pod last.
 */
export const deleteSoloPod = async (podId: string, personId: string): Promise<void> => {
  const pod = await Pod.findById(podId).select('_id members createdBy').lean();
  if (!pod || !(await usedOnlyBy(pod, personId))) return;
  await deletePodLeftovers(podId);
  await deletePodCascade(podId);
};

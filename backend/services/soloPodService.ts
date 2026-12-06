// F718: the pods only one person used. Deleting that person's account deletes
// them (accountDeletionService), through the same cascade as a pod delete.
//
// A pod counts as theirs alone when, besides them, nobody who could be a
// person created it, is a member (in Mongo or in the Postgres mirror, which can
// drift), ever wrote there or ever opened it: a chat message other than a
// system line (Postgres, or the Mongo fallback), a post, a comment on a post,
// an asset they made, a first-message mark, or a read point. Agents don't
// count.
// Only an id that resolves to an agent's account is set aside. Anything else,
// including someone whose account is already gone, counts as a person, so a pod
// is deleted only on positive evidence that nobody else used it. When in doubt
// the pod stays: a delete can't be undone.
//
// Chat messages are deleted after 30 days (pgRetentionService), so a person
// who wrote and left can vanish from the messages. The first-message mark
// (PodMemberFirstMessage) and the read point (pod_read_points) outlive that,
// but the mark only exists since FIRST_MESSAGE_MARK_SINCE. A pod older than
// that can't be told apart from one where someone wrote before the mark and
// left, so it's 'unclear' and stays.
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

// The first-message mark merged on 2026-08-04 (#838); a week's margin covers
// its deploy. Pods created before this are 'unclear'.
export const FIRST_MESSAGE_MARK_SINCE = new Date('2026-08-11T00:00:00Z');

type PodRow = { _id: unknown; members?: unknown[]; createdBy?: unknown; createdAt?: unknown };
export type SoloVerdict = 'solo' | 'shared' | 'unclear';

const POD_FIELDS = '_id members createdBy createdAt';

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
    // Anyone who ever opened the pod, a former member included: kept on leave.
    const readers = await pool.query('SELECT user_id FROM pod_read_points WHERE pod_id = $1', [podId]);
    [...members.rows, ...writers.rows, ...readers.rows]
      .forEach((row: { user_id: unknown }) => others.add(String(row.user_id)));
  }
  if (mongoose.isValidObjectId(podId)) {
    const writers = await Message.distinct('userId', { podId, messageType: { $ne: 'system' } });
    const posters = await Post.distinct('userId', { podId });
    const commenters = await Post.distinct('comments.userId', { podId });
    const assetMakers = await PodAsset.distinct('createdBy', { podId, createdBy: { $ne: null } });
    // Everyone who ever spoke here, after their messages have expired.
    const spoke = await PodMemberFirstMessage.distinct('userId', { podId, userId: { $ne: null } });
    [...writers, ...posters, ...commenters, ...assetMakers, ...spoke]
      .forEach((id: unknown) => others.add(String(id)));
  }
  others.delete(personId);
  return others;
};

/**
 * 'solo' when nobody but `personId`, apart from agents, is in the pod or used
 * it; 'shared' when someone else did; 'unclear' when retention may have erased
 * the evidence (a pod older than the first-message mark, or with no creation
 * date). Only 'solo' is ever deleted.
 */
export const soloVerdict = async (pod: PodRow, personId: string): Promise<SoloVerdict> => {
  const others = [...await othersIn(pod, personId)];
  if (others.length) {
    if (!others.every((id) => OBJECT_ID.test(id))) return 'shared';
    const agents = await User.countDocuments({ _id: { $in: others }, isBot: true });
    if (agents !== others.length) return 'shared';
  }
  const createdAt = pod.createdAt instanceof Date ? pod.createdAt : new Date(String(pod.createdAt ?? ''));
  if (Number.isNaN(createdAt.getTime()) || createdAt < FIRST_MESSAGE_MARK_SINCE) return 'unclear';
  return 'solo';
};

/** Whether the pod is theirs alone, beyond doubt (soloVerdict is 'solo'). */
export const usedOnlyBy = async (pod: PodRow, personId: string): Promise<boolean> => (
  (await soloVerdict(pod, personId)) === 'solo'
);

/**
 * Every pod a person created or is a member of, read from Mongo alone. Account
 * deletion writes this list into the deletion receipt in the same write that
 * creates it, so no receipt exists without it and no membership is removed
 * before it's saved; deleteSoloPod checks each pod.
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
    .select(POD_FIELDS).lean();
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

/** Thrown when a pod's members changed between its check and its delete. */
export class SoloPodChangedError extends Error {
  constructor() {
    super('the pod changed while it was checked');
    this.name = 'SoloPodChangedError';
  }
}

/**
 * Deletes one pod from a person's list, if it's still theirs alone. Resolves
 * when there's nothing left to do: deleted, shared, or unclear. Throws while
 * work remains, so the caller keeps the pod on its list and retries.
 *
 * - The check runs here, just before the delete, and the pod record goes only
 *   if its members are still exactly the ones checked. Every way into a pod
 *   (join, invite, an agent's install) adds to that list, so a join and this
 *   delete can't both succeed: a join that lands first changes the list and
 *   this throws; one that lands after finds no pod.
 * - The rest is keyed to the pod's id and runs after, every part required. A
 *   part that fails throws, and the retry finds the record gone and runs the
 *   rest again. So does a pod someone else deleted; every step is idempotent.
 */
export const deleteSoloPod = async (podId: string, personId: string): Promise<void> => {
  const pod = await Pod.findById(podId).select(POD_FIELDS).lean() as PodRow | null;
  if (pod) {
    if ((await soloVerdict(pod, personId)) !== 'solo') return;
    const removed = await Pod.deleteOne({
      _id: podId,
      members: Array.isArray(pod.members) ? pod.members : { $exists: false },
    });
    if (removed.deletedCount !== 1) throw new SoloPodChangedError();
  }
  await deletePodLeftovers(podId);
  await deletePodCascade(podId, { requireAll: true });
};

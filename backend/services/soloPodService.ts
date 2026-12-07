// F718: the pods with nothing in them from anyone else. Deleting a person's
// account deletes them (accountDeletionService), through the same cascade as a
// pod delete.
//
// What's protected is another person's content that still exists, not the
// fact that they once used the pod. A pod is theirs alone ('solo') when:
// - its current human members (in Mongo and in the Postgres mirror, which can
//   drift) are only them, and nobody else created it; and
// - nothing still stored in it was made by another person: a chat message
//   other than a system line (Postgres, or the Mongo fallback), a reaction, a
//   post or a comment, a file, a pod asset (memory, notes), a task or a task
//   note, an announcement, a link, a decision ruling, or a hand-back's request
//   or ruling.
// So a former member whose messages have since expired (pgRetentionService)
// leaves nothing behind, and the pod can go.
//
// Only an id that resolves to an agent's account is set aside. Anything else,
// including someone whose account is gone, counts as a person ('shared').
// A person-made record that names no maker (a user-made asset with no maker, a
// task from before tasks recorded their creator, a task note with no author
// id) is the only case where we can't tell: the pod is 'unclear' and stays,
// since a delete can't be undone.
//
// An agent-room is 1:1 by the DM guard (agentIdentityService), so one created
// after the guard covered every join path is solo by type, once its members
// are them and agents.
//
// Not anyone's content, so not counted: settings (integrations, agent installs
// and profiles, invites, pod links), agent plumbing (events, runs, claims,
// marks, read points, attention rows) and the summarizer's summaries.
import mongoose from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';
import { deletePodCascade } from './podDeletionService';
import { POD_CLOSING_TTL_MS } from './podWriteFence';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Message = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Post = require('../models/Post');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Task = require('../models/Task');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const File = require('../models/File');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Announcement = require('../models/Announcement');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ExternalLink = require('../models/ExternalLink');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DecisionRequest = require('../models/DecisionRequest');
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

// The DM guard covered every way into an agent-room from #277 (merged
// 2026-05-03); a week's margin covers its deploy.
export const AGENT_ROOM_ONE_TO_ONE_SINCE = new Date('2026-05-10T00:00:00Z');

type PodRow = {
  _id: unknown; type?: unknown; members?: unknown[]; createdBy?: unknown; createdAt?: unknown; __v?: unknown;
  soloCheck?: { personId?: unknown; at?: unknown; version?: unknown; closing?: unknown } | null;
};

/**
 * How long a pod found solo waits before it's checked again and deleted.
 * A write is let in when its request starts and stored when it finishes, and
 * its author can leave the pod in between, so a check can miss a message that
 * was already on its way. Once this has passed since the first check, every
 * such write has landed and the second check sees it. Comfortably longer than
 * any request runs. An object, so a test can shorten it.
 */
export const soloPodSettle = { ms: 15 * 60 * 1000 };

/**
 * 'solo', 'shared' or 'unclear', and for the last two the kind of record that
 * decided it ('members', 'messages', 'tasks', …). Only 'solo' is deleted.
 */
export type SoloVerdict = { verdict: 'solo' | 'shared' | 'unclear'; because?: string };

const POD_FIELDS = '_id type members createdBy createdAt __v soloCheck';

/** One kind of record: who made its rows, and whether a person-made row names nobody. */
type Makers = { kind: string; ids: unknown[]; unnamed?: boolean };

const createdAtOf = (pod: PodRow): number => {
  const at = pod.createdAt instanceof Date ? pod.createdAt : new Date(String(pod.createdAt ?? ''));
  return Number.isNaN(at.getTime()) ? 0 : at.getTime();
};

const isOneToOneRoom = (pod: PodRow): boolean => (
  pod.type === 'agent-room' && createdAtOf(pod) >= AGENT_ROOM_ONE_TO_ONE_SINCE.getTime()
);

/** A field of a JSONB column, whichever way the driver hands it back. */
const jsonField = (value: unknown, key: string): unknown => {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { parsed = null; }
  }
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[key] : undefined;
};

type Row = Record<string, unknown>;

/** The people in the pod, and, unless it's a 1:1 room, who made each kind of content in it. */
const makersIn = async (pod: PodRow): Promise<Makers[]> => {
  const podId = String(pod._id);
  const found: Makers[] = [
    { kind: 'members', ids: pod.members || [] },
    { kind: 'creator', ids: pod.createdBy ? [pod.createdBy] : [] },
  ];
  const content = !isOneToOneRoom(pod);
  if (pool) {
    const read = async (sql: string): Promise<Row[]> => (await pool.query(sql, [podId])).rows;
    const userIds = (rows: Row[]) => rows.map((row) => row.user_id);
    found.push({ kind: 'members', ids: userIds(await read('SELECT user_id FROM pod_members WHERE pod_id = $1')) });
    if (content) {
      found.push({
        kind: 'messages',
        ids: userIds(await read(
          "SELECT DISTINCT user_id FROM messages WHERE pod_id = $1 AND message_type <> 'system'",
        )),
      });
      found.push({
        kind: 'reactions',
        ids: userIds(await read(
          'SELECT DISTINCT r.user_id FROM message_reactions r JOIN messages m ON m.id = r.message_id'
          + ' WHERE m.pod_id = $1',
        )),
      });
      const handBacks = await read('SELECT asked, plan_ruling, handback_ruling FROM hand_backs WHERE pod_id = $1');
      found.push({
        kind: 'hand-backs',
        ids: handBacks.flatMap((row) => [
          jsonField(row.asked, 'requesterUserId'),
          jsonField(row.plan_ruling, 'byUserId'),
          jsonField(row.handback_ruling, 'byUserId'),
        ]),
        unnamed: handBacks.some((row) => !jsonField(row.asked, 'requesterUserId')),
      });
    }
  }
  // Every read from the primary, whatever the connection's default: the
  // delete's last scan must see each write acknowledged before it, and a
  // lagging copy might not have it yet.
  if (content && mongoose.isValidObjectId(podId)) {
    found.push({
      kind: 'messages',
      ids: await Message.distinct('userId', { podId, messageType: { $ne: 'system' } }).read('primary'),
    });
    found.push({ kind: 'posts', ids: await Post.distinct('userId', { podId }).read('primary') });
    found.push({ kind: 'comments', ids: await Post.distinct('comments.userId', { podId }).read('primary') });
    found.push({ kind: 'files', ids: await File.distinct('uploadedBy', { podId }).read('primary') });
    found.push({
      kind: 'pod assets',
      ids: await PodAsset.distinct('createdBy', { podId }).read('primary'),
      unnamed: Boolean(await PodAsset.exists({ podId, createdBy: null, createdByType: 'user' }).read('primary')),
    });
    // A task from a person before tasks stamped their creator names nobody;
    // starter and agent tasks carry their own source.
    found.push({
      kind: 'tasks',
      ids: await Task.distinct('createdByUserId', { podId }).read('primary'),
      unnamed: Boolean(await Task.exists({
        podId, createdByUserId: null, source: { $in: ['human', null] },
      }).read('primary')),
    });
    found.push({
      kind: 'task notes',
      ids: await Task.distinct('updates.authorId', { podId }).read('primary'),
      unnamed: Boolean(await Task.exists({ podId, updates: { $elemMatch: { authorId: null } } }).read('primary')),
    });
    found.push({ kind: 'announcements', ids: await Announcement.distinct('createdBy', { podId }).read('primary') });
    found.push({ kind: 'links', ids: await ExternalLink.distinct('createdBy', { podId }).read('primary') });
    found.push({ kind: 'rulings', ids: await DecisionRequest.distinct('ruling.byUserId', { podId }).read('primary') });
  }
  return found;
};

/**
 * Whether the pod is `personId`'s alone: 'shared' as soon as anything in it
 * is someone else's, else 'unclear' if a record names no maker, else 'solo'.
 */
export const soloVerdict = async (pod: PodRow, personId: string): Promise<SoloVerdict> => {
  const found = await makersIn(pod);
  // Each id with the first kind it turned up in.
  const kindOf = new Map<string, string>();
  found.forEach(({ kind, ids }) => ids.forEach((id) => {
    const key = id == null ? '' : String(id);
    if (key && key !== personId && !kindOf.has(key)) kindOf.set(key, kind);
  }));
  const ids = [...kindOf.keys()];
  if (ids.length) {
    const named = ids.filter((id) => OBJECT_ID.test(id));
    const agents = new Set((await User.find({ _id: { $in: named }, isBot: true }).select('_id').read('primary').lean())
      .map((user) => String(user._id)));
    const person = ids.find((id) => !agents.has(id));
    if (person) return { verdict: 'shared', because: kindOf.get(person) };
  }
  const unnamed = found.find((makers) => makers.unnamed);
  if (unnamed) return { verdict: 'unclear', because: unnamed.kind };
  return { verdict: 'solo' };
};

/** Whether the pod is theirs alone, beyond doubt (soloVerdict is 'solo'). */
export const usedOnlyBy = async (pod: PodRow, personId: string): Promise<boolean> => (
  (await soloVerdict(pod, personId)).verdict === 'solo'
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
 * The pods a person created or is a member of that are theirs alone. Called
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
 * The rows keyed to a pod that its cascade doesn't remove: its tasks,
 * announcements, agent events (a mention's payload holds the message text),
 * agent runs, approvals, first-message and silence marks, and Postgres message
 * claims. The synthetic-account purge (syntheticAccountPurgeService) removes
 * the same list beside the cascade, less announcements; keep the two in step.
 */
const deletePodLeftovers = async (podId: string): Promise<void> => {
  await Task.deleteMany({ podId });
  await Announcement.deleteMany({ podId });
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

/** What deleteSoloPod did: deleted it, kept it (shared or unclear), or it's waiting to be checked again. */
export type SoloPodOutcome = 'deleted' | 'kept' | 'waiting';

/**
 * Deletes one pod from a person's list, if it's still theirs alone. 'deleted'
 * and 'kept' mean there's nothing left to do; 'waiting' means call again on a
 * later pass. Throws while work remains, so the caller keeps the pod on its
 * list and retries.
 *
 * - Two checks, at least soloPodSettle apart. The first that finds the pod
 *   solo marks it with the time and its version, and the pod waits. A check
 *   after the wait goes on to the delete if it's still solo and its version
 *   hasn't moved. The wait lets most writes already under way land first, so
 *   the pod is seen as shared before it's ever closed.
 * - Then the pod is closed to writes and scanned one last time
 *   (podWriteFence). A person's write that lands before that scan keeps the
 *   pod. One that lands after finds the pod closing or gone, withdraws itself
 *   and is refused. Nothing bounds how long a write takes, so this order is
 *   what protects it, not the wait. A close that's abandoned (the scan finds
 *   someone else, the pod changed, anything throws) opens the pod again.
 * - The pod record goes only if its members, its version and its mark are
 *   still the ones checked. Every way into a pod (join, invite, an agent's
 *   install) adds to that list and bumps the version, so a join and this
 *   delete can't both succeed, even if the person joins, writes and leaves in
 *   between: a join before the mark leaves the pod shared, one after the mark
 *   starts the wait again, and one after the delete finds no pod (joinPod
 *   answers 404).
 * - The rest is keyed to the pod's id and runs after, every part required. A
 *   part that fails throws, and the retry finds the record gone and runs the
 *   rest again. So does a pod someone else deleted; every step is idempotent.
 */
export const deleteSoloPod = async (podId: string, personId: string): Promise<SoloPodOutcome> => {
  const pod = await Pod.findById(podId).select(POD_FIELDS).lean() as PodRow | null;
  if (pod) {
    const version = typeof pod.__v === 'number' ? pod.__v : null;
    const atVersion = { __v: version ?? { $exists: false } };
    const mark = pod.soloCheck;
    const markedAt = mark?.at instanceof Date ? mark.at : null;
    if ((await soloVerdict(pod, personId)).verdict !== 'solo') {
      // A pod that stays drops its mark, so a later check starts the wait again.
      if (mark) await Pod.updateOne({ _id: podId }, { $unset: { soloCheck: 1 } }, { timestamps: false });
      return 'kept';
    }
    let since = markedAt && String(mark?.personId) === String(personId) && (mark?.version ?? null) === version
      ? markedAt : null;
    if (!since) {
      since = new Date();
      // Not a version bump, and not activity: the pod's lists don't move.
      const marked = await Pod.updateOne({ _id: podId, ...atVersion },
        { $set: { soloCheck: { personId: String(personId), at: since, version } } }, { timestamps: false });
      if (marked.matchedCount !== 1) throw new SoloPodChangedError();
    }
    if (Date.now() - since.getTime() < soloPodSettle.ms) return 'waiting';
    // Closed by the database's clock, which is the one the write fence reads.
    const closingToken = new mongoose.Types.ObjectId().toString();
    const closed = await Pod.updateOne({ _id: podId, ...atVersion, 'soloCheck.at': since },
      { $set: { 'soloCheck.closingToken': closingToken }, $currentDate: { 'soloCheck.closing': true } },
      { timestamps: false });
    if (closed.matchedCount !== 1) throw new SoloPodChangedError();
    let removed = false;
    try {
      if ((await soloVerdict(pod, personId)).verdict !== 'solo') {
        await Pod.updateOne({ _id: podId }, { $unset: { soloCheck: 1 } }, { timestamps: false });
        return 'kept';
      }
      const result = await Pod.deleteOne({
        _id: podId,
        members: Array.isArray(pod.members) ? pod.members : { $exists: false },
        ...atVersion,
        'soloCheck.closingToken': closingToken,
        // Only while the flag still holds with time to spare: the fence stops
        // honouring it after POD_CLOSING_TTL_MS.
        $expr: { $gt: ['$soloCheck.closing', { $subtract: ['$$NOW', POD_CLOSING_TTL_MS / 2] }] },
      });
      if (result.deletedCount !== 1) throw new SoloPodChangedError();
      removed = true;
    } finally {
      // An abandoned close opens the pod again now, not when the flag expires.
      if (!removed) {
        await Pod.updateOne({ _id: podId, 'soloCheck.closingToken': closingToken },
          { $unset: { 'soloCheck.closing': 1, 'soloCheck.closingToken': 1 } }, { timestamps: false })
          .catch((err: Error) => console.warn('[soloPodService] closing flag left to expire:', err.message));
      }
    }
  }
  await deletePodLeftovers(podId);
  await deletePodCascade(podId, { requireAll: true });
  return 'deleted';
};

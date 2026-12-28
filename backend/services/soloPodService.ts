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
import { deletePodCascade, forCopy, type PodRowCopy } from './podDeletionService';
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
const { pool } = require('../config/db-pg');

const OBJECT_ID = /^[0-9a-f]{24}$/i;

// The DM guard covered every way into an agent-room from #277 (merged
// 2026-05-03); a week's margin covers its deploy.
export const AGENT_ROOM_ONE_TO_ONE_SINCE = new Date('2026-05-10T00:00:00Z');

type PodRow = {
  _id: unknown; type?: unknown; members?: mongoose.Types.ObjectId[]; createdBy?: unknown; createdAt?: unknown; __v?: unknown;
  soloCheck?: {
    personId?: unknown; at?: unknown; version?: unknown; closing?: unknown; closingToken?: unknown;
  } | null;
};

/**
 * How long a pod found solo stays closed before its final scan and delete.
 * A write is let in when its request starts and stored when it finishes, and
 * its author can leave the pod in between, so the first check can miss a
 * message that was already on its way. The close refuses new writes; this
 * gives the ones already under way time to land, so the final scan sees them.
 * Comfortably longer than any request runs, and well inside half of
 * POD_CLOSING_TTL_MS. An object, so a test can shorten it.
 */
export const soloPodSettle = { ms: 15 * 60 * 1000 };

// Room for the app's and the database's clocks to disagree.
const CLOSE_MARGIN_MS = 5 * 60 * 1000;

/**
 * When the wait of a close starts: when it took effect. `at` is read on the
 * app's clock before the close is written, and `closing` is stamped by the
 * database, whose clock the write fence reads, when the write applies. The
 * later of the two, so neither clock alone shortens the wait.
 */
const settleStart = (at: Date, closing?: Date): number => (
  closing instanceof Date ? Math.max(at.getTime(), closing.getTime()) : at.getTime()
);

/**
 * When a close made at `at` (stamped `closing` by the database) can be
 * finished: once its wait is over, and before a later check stops reusing it
 * (that check closes the pod again and waits again), with time to spare before
 * the fence lets the flag go. Both ends count from when the close took effect,
 * so the window is never empty, however far apart the two stamps are. The
 * delete itself checks the flag on the database's clock (deleteSoloPod), so a
 * window the app's clock places late is refused there, never honoured. With
 * the database's clock more than the margin (5 minutes) ahead of the app's, a
 * pass late in the window can reuse a close that check then refuses: the pod
 * opens again undeleted and counts as failed, and a later pass closes it anew.
 */
export const soloCloseWindow = (at: Date, closing?: Date): { from: Date; until: Date } => ({
  from: new Date(settleStart(at, closing) + soloPodSettle.ms),
  until: new Date(settleStart(at, closing) + POD_CLOSING_TTL_MS / 2 - CLOSE_MARGIN_MS),
});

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
    // F724: everyone who wrote to an asset, so a person's edit of one an agent
    // made counts as theirs. Edits before the list existed aren't in it.
    found.push({ kind: 'pod asset edits', ids: await PodAsset.distinct('writers', { podId }).read('primary') });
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

/** soloVerdict for a pod by its id, or 'gone' when there's no such pod. */
export const soloVerdictById = async (
  podId: string, personId: string,
): Promise<SoloVerdict['verdict'] | 'gone'> => {
  if (!OBJECT_ID.test(String(podId))) return 'gone';
  const pod = await Pod.findById(podId).select(POD_FIELDS).lean() as PodRow | null;
  return pod ? (await soloVerdict(pod, personId)).verdict : 'gone';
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
 * This person's close as it stands, whatever its age, or null: at the pod's
 * current version, with its token and the database's stamp. A close that
 * fails this (the pod changed since, say) can't be finished by any pass.
 */
type StandingClose = { at: Date; closing: Date; token: string };

export const standingClose = (pod: PodRow, personId: string): StandingClose | null => {
  const mark = pod.soloCheck;
  const version = typeof pod.__v === 'number' ? pod.__v : null;
  if (!(mark?.at instanceof Date) || !(mark.closing instanceof Date)) return null;
  if (typeof mark.closingToken !== 'string') return null;
  if (String(mark.personId) !== String(personId) || (mark.version ?? null) !== version) return null;
  return { at: mark.at, closing: mark.closing, token: mark.closingToken };
};

/**
 * The close a pass for this person can still finish, or null: a standing one
 * inside its window's end. deleteSoloPod reuses exactly these; any other close
 * is replaced by a fresh one that waits again.
 */
export const reusableClose = (pod: PodRow, personId: string, now: number = Date.now()): StandingClose | null => {
  const close = standingClose(pod, personId);
  if (!close || now >= soloCloseWindow(close.at, close.closing).until.getTime()) return null;
  return close;
};

/**
 * Deletes one pod from a person's list, if it's still theirs alone. 'deleted'
 * and 'kept' mean there's nothing left to do; 'waiting' means call again on a
 * later pass. Throws while work remains, so the caller keeps the pod on its
 * list and retries.
 *
 * - The first check that finds the pod solo marks it with the time and its
 *   version and closes it to writes, in one write (podWriteFence). The pod
 *   then waits, closed, for soloPodSettle, so writes already under way can
 *   land.
 * - A check after the wait is the final scan. If it still finds the pod solo
 *   at the marked version, the pod is deleted. A person's write that landed
 *   before it keeps the pod. A pod that stays drops its mark, which opens it
 *   again.
 * - The pod record goes only if its members, its version and its close are
 *   still the ones checked. Every way into a pod (join, invite, an agent's
 *   install) adds to that list and bumps the version. So a join during the
 *   wait opens the pod to writes at once and stops this delete, even if the
 *   person joins, writes and leaves in between: the next check starts over
 *   and its final scan sees what they wrote. A join after the delete finds no
 *   pod (joinPod answers 404).
 * - A close this pass can't finish in time (half the flag's lifetime, by the
 *   database's clock) is replaced by a fresh one and waits again, so the
 *   flag never lapses under a delete. A delete that finds the pod changed
 *   opens it again at once, and the next pass starts over.
 * - The rest is keyed to the pod's id and runs after, every part required. A
 *   part that fails throws, and the retry finds the record gone and runs the
 *   rest again. So does a pod someone else deleted; every step is idempotent.
 *   The pod record goes first here, unlike a plain pod delete: its guarded
 *   delete is what stops a join from racing the rest.
 * - With `copy` (F755, see PodRowCopy), the pod record is handed over before
 *   its delete, which then also requires it to be exactly as it was read, and
 *   the cascade hands over every row it removes. A read or copy that fails
 *   opens the pod again before the error goes up, as a failed delete does.
 * - With `onDeleted` (F722), the caller is told once this pass's guarded
 *   delete has removed the pod record, before the rest goes. Account deletion
 *   writes the pod's id down there, so a pod it finds gone later counts as
 *   one only this person used only if this pass deleted it. A delete that's
 *   refused never calls it, and neither does a later pass that finds the
 *   record already gone. A hook that fails is the caller's to log: the rest
 *   still goes, and the pod only stays unrecorded.
 */
export const deleteSoloPod = async (
  podId: string,
  personId: string,
  { copy, onDeleted }: { copy?: PodRowCopy; onDeleted?: () => Promise<unknown> } = {},
): Promise<SoloPodOutcome> => {
  const pod = await Pod.findById(podId).select(POD_FIELDS).lean() as PodRow | null;
  if (pod) {
    // Taken before the scan: the wait has to be over before the final scan starts.
    const scanStartedAt = Date.now();
    const version = typeof pod.__v === 'number' ? pod.__v : null;
    const atVersion = { __v: version ?? { $exists: false } };
    const mark = pod.soloCheck;
    if ((await soloVerdict(pod, personId)).verdict !== 'solo') {
      // A pod that stays drops this person's mark: it's open again, and a later
      // check starts over. Another person's close is theirs to end.
      if (mark) {
        await Pod.updateOne({ _id: podId, 'soloCheck.personId': String(personId) }, { $unset: { soloCheck: 1 } },
          { timestamps: false });
      }
      return 'kept';
    }
    // This person's close, at this version, still up and young enough to finish in time.
    const reused = reusableClose(pod, personId);
    const closedForThis = Boolean(reused);
    let since = reused ? reused.at : null;
    let token = reused ? reused.token : null;
    if (!since || !token) {
      since = new Date();
      token = new mongoose.Types.ObjectId().toString();
      // Marked and closed in one write, by the database's clock, which is the
      // one the write fence reads. Not a version bump, and not activity: the
      // pod's lists don't move.
      const closed = await Pod.updateOne({ _id: podId, ...atVersion }, {
        // Field by field: a whole-object $set beside soloCheck.closing would conflict.
        $set: {
          'soloCheck.personId': String(personId),
          'soloCheck.at': since,
          'soloCheck.version': version,
          'soloCheck.closingToken': token,
        },
        $currentDate: { 'soloCheck.closing': true },
      }, { timestamps: false });
      if (closed.matchedCount !== 1) throw new SoloPodChangedError();
    }
    // A close reused from an earlier pass waits from when it took effect, the
    // later of its two stamps. A close made this pass always waits for a later
    // pass, which reads the database's stamp: timed from this pass's own clock
    // alone, a slow close write could end the wait before the close applied.
    // Only a wait of zero (as in tests) goes on now, and is scanned again below.
    if (reused ? scanStartedAt - settleStart(reused.at, reused.closing) < soloPodSettle.ms : soloPodSettle.ms > 0) {
      return 'waiting';
    }
    // The final scan runs after the close and the wait. The check above did,
    // unless this pass made the close (a wait of zero, as in tests).
    if (!closedForThis && (await soloVerdict(pod, personId)).verdict !== 'solo') {
      await Pod.updateOne({ _id: podId, 'soloCheck.closingToken': token }, { $unset: { soloCheck: 1 } },
        { timestamps: false });
      return 'kept';
    }
    // Only while the flag still holds with time to spare: the fence stops
    // honouring it after POD_CLOSING_TTL_MS.
    const closeHolds = { $gt: ['$soloCheck.closing', { $subtract: ['$$NOW', POD_CLOSING_TTL_MS / 2] }] };
    // Only this attempt's close: a newer one holds a token of its own.
    const reopen = () => Pod.updateOne({ _id: podId, 'soloCheck.closingToken': token },
      { $unset: { 'soloCheck.closing': 1, 'soloCheck.closingToken': 1 } }, { timestamps: false });
    let asCopied: Record<string, unknown> | null = null;
    if (copy) {
      try {
        // Every field, read through the driver; a pod already gone fails the delete below.
        asCopied = await Pod.collection.findOne({ _id: pod._id as mongoose.Types.ObjectId });
        if (asCopied) await copy('Pod', forCopy([asCopied]));
      } catch (error) {
        // Nothing went, so writes are let in again now, not when the close lapses.
        await reopen().catch((reopenError: Error) => {
          console.error('[solo-pods] pod %s not opened again after a failed copy:', podId, reopenError.message);
        });
        throw error;
      }
    }
    const result = await Pod.deleteOne({
      _id: podId,
      members: Array.isArray(pod.members) ? pod.members : { $exists: false },
      ...atVersion,
      'soloCheck.closingToken': token,
      $expr: asCopied ? { $and: [closeHolds, { $eq: ['$$ROOT', { $literal: asCopied }] }] } : closeHolds,
    });
    if (result.deletedCount !== 1) {
      // The pod changed, or this close ran out of time. It opens again now; the
      // next pass checks it afresh and, if it's still solo, closes it and waits.
      await reopen();
      throw new SoloPodChangedError();
    }
    if (onDeleted) await onDeleted();
  }
  await deletePodCascade(podId, { requireAll: true, copy, withLeftovers: true });
  return 'deleted';
};

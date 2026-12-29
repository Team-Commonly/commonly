// What deleting a pod removes, in one place. `DELETE /api/pods/:id`
// (podController.deletePod), account deletion's solo pods (soloPodService)
// and the synthetic-account purge (syntheticAccountPurgeService) all call
// this, so they cannot drift apart about what a pod's deletion takes with it.
// Authorization is the caller's.
const Pod = require('../models/Pod');
const Message = require('../models/Message');
const Post = require('../models/Post');
const Summary = require('../models/Summary');
const PodAsset = require('../models/PodAsset');
const Integration = require('../models/Integration');
const ExternalLink = require('../models/ExternalLink');
const File = require('../models/File');
const Task = require('../models/Task');
const Announcement = require('../models/Announcement');
const AgentEvent = require('../models/AgentEvent');
const AgentRun = require('../models/AgentRun');
const ApprovalAction = require('../models/ApprovalAction');
const PodMemberFirstMessage = require('../models/PodMemberFirstMessage');
import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { getObjectStore } from './objectStore';
import { recheckDirectChatViewers } from './sessionSocketService';
const { AgentInstallation } = require('../models/AgentRegistry');
const AgentProfile = require('../models/AgentProfile');
const DecisionRequest = require('../models/DecisionRequest');
const AttentionItem = require('../models/AttentionItem');
const AgentAsk = require('../models/AgentAsk');
const agentWakeLimitRepository = require('../repositories/agentWakeLimitRepository');
const handBackRepository = require('../repositories/handBackRepository');
const onboardingSilenceEpisodeRepository = require('../repositories/onboardingSilenceEpisodeRepository');
const { retireHostedRoomRows } = require('./hostedRuntimeService');
const { retireDmRowsWithAgent } = require('./agentDmRowService');

// Same gate as podController: the PG mirror exists only when PG is configured.
let PGPod: any;
let PGMessage: any;
if (process.env.PG_HOST) {
  // eslint-disable-next-line global-require
  PGPod = require('../models/pg/Pod');
  // eslint-disable-next-line global-require
  PGMessage = require('../models/pg/Message');
}

/**
 * F659: how long a pod's delete claim (`Pod.deletingAt`) holds without being
 * renewed. A delete renews its claim while its cascade runs
 * (claimPodForDelete), so a claim older than this is from a delete that
 * stopped or stalled, and another delete may take it over. A handover's
 * accept refuses while any stamp is on the pod, in force or not: a stamp
 * goes only with the pod, or when the delete that wrote it lets go after its
 * cascade has stopped.
 */
export const POD_DELETE_CLAIM_MS = 10 * 60 * 1000;
/** The claim's hold, and how often a running delete renews it. Tunable for tests only. */
export const deleteClaimTiming = { holdMs: POD_DELETE_CLAIM_MS, renewMs: POD_DELETE_CLAIM_MS / 8 };

/** A filter for a delete claim still in force. */
export const liveDeleteClaim = () => ({ $gt: new Date(Date.now() - deleteClaimTiming.holdMs) });

/**
 * A filter for a claim with at least half its hold left. A running delete
 * checks its own claim with this, so the writes after a check run while an
 * accept still can't land, unless they outlast that half with every renewal
 * failing. While renewals succeed, a claim is never older than an eighth of
 * its hold plus one renewal's time, so a few can fail in a row first.
 */
const claimWithHeadroom = () => ({ $gt: new Date(Date.now() - deleteClaimTiming.holdMs / 2) });

export interface PodDeleteClaim {
  /**
   * Stops renewing, then lets go of the claim, only while it's still this
   * delete's. The newest stamp a takeover displaced whose delete hasn't let
   * go goes back on, since that delete may still be writing.
   */
  release: () => Promise<void>;
  /** Stops renewing: the pod is gone. */
  end: () => Promise<void>;
  /**
   * Runs `write` with a filter for the pod while this delete's claim is still
   * its own, with at least half its hold left. A claim that is running out
   * (renewals that kept failing) or was taken over no longer matches, and the
   * cascade stops (deletePodCascade's `stillHeld`).
   */
  whileHeld: <T>(write: (held: Record<string, unknown>) => Promise<T>) => Promise<T>;
}

/**
 * Claims the pod for a delete, while it still matches `match`, unless another
 * delete's claim is in force. Returns null when it didn't match or another
 * delete holds it. The claim is renewed every `deleteClaimTiming.renewMs`
 * until release or end, so it holds as long as this delete can still write;
 * if the process stops, it runs out its hold after its last renewal.
 */
export const claimPodForDelete = async (
  podId: unknown, match: Record<string, unknown>,
): Promise<PodDeleteClaim | null> => {
  // The claim's own id. Two deletes can stamp the same millisecond, so a
  // delete finds its claim by this, never by the stamp's time.
  const id = randomUUID();
  // A stamp past its hold, from a delete that stopped or stalled, joins the
  // pod's list of displaced claims in the same write. Whichever delete holds
  // the pod when it lets go puts back the newest of those whose delete hasn't
  // let go (release), so only the delete that wrote a stamp clears it, and
  // only once its own cascade has stopped, however many takeovers came after.
  const hadStamp = { $ne: [{ $ifNull: ['$deletingAt', null] }, null] };
  const displacedNow = {
    $concatArrays: [
      { $ifNull: ['$displacedDeleteClaims', []] },
      [{ claimId: { $ifNull: ['$deleteClaimId', null] }, at: '$deletingAt' }],
    ],
  };
  const before = await Pod.findOneAndUpdate(
    { _id: podId, ...match, deletingAt: { $not: liveDeleteClaim() } },
    [{
      $set: {
        displacedDeleteClaims: { $cond: [hadStamp, displacedNow, '$displacedDeleteClaims'] },
        deletingAt: new Date(),
        deleteClaimId: id,
      },
    }],
    { returnDocument: 'before', projection: { _id: 1 }, updatePipeline: true },
  ).lean() as { _id: unknown } | null;
  if (!before) return null;
  const ours = { deleteClaimId: id };
  // One renewal at a time: a slow one isn't queued behind by more.
  let renewing: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (renewing) return;
    renewing = (async () => {
      // Only a claim still in force: one that ran out stays out, so the
      // cascade's next check stops it rather than a late renewal reviving it.
      await Pod.updateOne(
        { _id: podId, ...ours, deletingAt: liveDeleteClaim() },
        { $set: { deletingAt: new Date() } },
      );
    })()
      .catch((error: Error) => console.warn('[pod-delete] claim not renewed:', error?.message))
      .finally(() => { renewing = null; });
  }, deleteClaimTiming.renewMs);
  timer.unref?.();
  const end = async () => {
    clearInterval(timer);
    await renewing;
  };
  return {
    end,
    release: async () => {
      await end();
      // One write, whichever claim the pod holds when it lands:
      // - this delete's: it goes, and the newest displaced claim whose delete
      //   hasn't let go goes back on, stamp and id, with the older ones still
      //   waiting listed under it. With none left, the pod is unclaimed and
      //   both lists go;
      // - another's (a takeover displaced this one): this delete records that
      //   it has let go, so no release puts its stamp back.
      // A claim with no id (written before claims had one) never lets go
      // itself, so it always goes back on, as its stamp did before.
      const released = { $ifNull: ['$releasedDeleteClaimIds', []] };
      const displaced = { $ifNull: ['$displacedDeleteClaims', []] };
      const isOurs = { $eq: ['$deleteClaimId', id] };
      const stillWriting = {
        $filter: {
          input: displaced,
          as: 'claim',
          cond: { $or: [{ $eq: ['$$claim.claimId', null] }, { $not: [{ $in: ['$$claim.claimId', released] }] }] },
        },
      };
      const listedAsDisplaced = { $in: [id, { $map: { input: displaced, as: 'claim', in: '$$claim.claimId' } }] };
      const releasedNow = { $setUnion: [released, [id]] };
      await Pod.updateOne({ _id: podId }, [{
        $set: {
          deletingAt: {
            $cond: [isOurs, {
              $let: {
                vars: { waiting: stillWriting },
                in: { $cond: [{ $gt: [{ $size: '$$waiting' }, 0] }, { $arrayElemAt: ['$$waiting.at', -1] }, '$$REMOVE'] },
              },
            }, '$deletingAt'],
          },
          deleteClaimId: {
            $cond: [isOurs, {
              $let: {
                vars: { waiting: stillWriting },
                in: {
                  $cond: [
                    { $gt: [{ $size: '$$waiting' }, 0] },
                    { $ifNull: [{ $arrayElemAt: ['$$waiting.claimId', -1] }, '$$REMOVE'] },
                    '$$REMOVE',
                  ],
                },
              },
            }, '$deleteClaimId'],
          },
          displacedDeleteClaims: {
            $cond: [isOurs, {
              $let: {
                vars: { waiting: stillWriting },
                in: {
                  $cond: [
                    { $gt: [{ $size: '$$waiting' }, 1] },
                    { $slice: ['$$waiting', { $subtract: [{ $size: '$$waiting' }, 1] }] },
                    '$$REMOVE',
                  ],
                },
              },
            }, '$displacedDeleteClaims'],
          },
          // The ids recorded are only ever read against the list above: a
          // claim put back or dropped from it takes its record with it.
          releasedDeleteClaimIds: {
            $cond: [
              isOurs,
              '$$REMOVE',
              { $cond: [listedAsDisplaced, releasedNow, '$releasedDeleteClaimIds'] },
            ],
          },
        },
      }], { updatePipeline: true });
    },
    whileHeld: (write) => write({ ...ours, deletingAt: claimWithHeadroom() }),
  };
};

/**
 * The cascade's claim on the pod ran out or was taken over while it ran
 * (`stillHeld` no longer matched), so it stopped before its next write: once
 * the claim is gone, a handover's accept can move the pod.
 */
export class DeleteClaimLost extends Error {
  constructor() {
    super('The delete lost its claim on the pod');
    this.name = 'DeleteClaimLost';
  }
}

/** The cascade's last step found the pod changed hands (onlyWhile no longer matched). */
export class PodChangedDuringDelete extends Error {
  code = 'pod_changed';

  constructor() {
    super('The pod changed hands while it was being deleted');
    this.name = 'PodChangedDuringDelete';
  }
}

/**
 * F755: receives rows a pod's delete is about to remove, a batch at a time,
 * with the name of the store they come from ('Message', 'messages', ...). A
 * row is removed only after the call that carried it has returned, and only
 * if it is still exactly the row that was read; a row changed in between is
 * read and handed over again. If the call throws, the rows it carried stay.
 * So do rows that earlier calls in the same Postgres pass carried: a failed
 * pass rolls back every delete in it, so they are back in Postgres as well as
 * in the copy. Mongo rows and the rows of a pass that committed are already
 * gone. The rows are the
 * call's own: the delete compares against its own copy, so a call may redact
 * or drop fields in place. Rows come whole: an integration's config and
 * ingest tokens, an install's config and runtime tokens, and a legacy
 * upload's inline bytes included, so a copy that keeps them somewhere drops
 * those fields first. Mongo rows come as the driver read them: ids, dates,
 * decimals and binary data keep their types, while a whole-number double or a
 * 64-bit integer in the safe range is a plain number, as in any read. A
 * Postgres date or timestamp comes as the text Postgres wrote, microseconds
 * included. Calls
 * never overlap. Postgres rows are handed over inside their transaction, with
 * the pod's rows locked, so a copy should return quickly and must not use the
 * database itself.
 */
export type PodRowCopy = (part: string, rows: Record<string, unknown>[]) => Promise<void>;

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const COPY_BATCH = 500;
// Each batch's delete repeats every row it matches whole, and a command can't
// pass 16 MB, so a batch also stops at this many bytes of rows (one row at the
// least). A single row within 16 KB or so of Mongo's 16 MB document limit can't
// be matched whole: its delete fails, and the pod stays.
const COPY_BATCH_BYTES = 4 * 1024 * 1024;
// A pass that removes anything is followed by another, until one removes
// nothing. A pod still receiving rows after this many passes is left to the
// caller's retry (or, without requireAll, deleted with what it has).
const MAX_PASSES = 10;
// Batches in a row that removed nothing because every row changed after its copy.
const MAX_STALLS = 3;

/**
 * What a copy is handed: its own rows, with the types the driver read them
 * as, so nothing it changes in them reaches the rows the delete matches
 * against.
 */
export const forCopy = (rows: Record<string, unknown>[]): Record<string, unknown>[] => rows
  .map((row) => mongoose.mongo.BSON.deserialize(mongoose.mongo.BSON.serialize(row)));

/** Matches one row only while it is still exactly the row that was read. */
const sameRow = (row: Record<string, unknown>) => ({
  _id: row._id,
  $expr: { $eq: ['$$ROOT', { $literal: row }] },
});

/** Up to COPY_BATCH rows, or COPY_BATCH_BYTES of them, in _id order; read through the driver. */
const readBatch = async (collection: any, conditions: Record<string, unknown>): Promise<Record<string, unknown>[]> => {
  const cursor = collection.find(conditions).sort({ _id: 1 }).batchSize(50);
  const rows: Record<string, unknown>[] = [];
  let bytes = 0;
  try {
    for await (const row of cursor) {
      // The driver Mongoose reads with, so the sizes are of the rows it returned.
      const size = mongoose.mongo.BSON.calculateObjectSize(row);
      // A row that would take the batch past the budget starts the next one.
      if (rows.length && bytes + size > COPY_BATCH_BYTES) break;
      rows.push(row);
      bytes += size;
      if (rows.length >= COPY_BATCH) break;
    }
  } finally {
    await cursor.close();
  }
  return rows;
};

type Rows = Record<string, unknown>[];

/**
 * With a copy, a batch at a time until a read finds none: read, hand the batch
 * to `copy`, then remove each row only if it's unchanged.
 */
const copyThenRemove = async (
  part: string,
  read: () => Promise<Rows>,
  removeUnchanged: (rows: Rows) => Promise<number>,
  copy: PodRowCopy,
): Promise<number> => {
  let removed = 0;
  let stalls = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await read();
    if (!rows.length) return removed;
    // eslint-disable-next-line no-await-in-loop
    await copy(part, forCopy(rows));
    // eslint-disable-next-line no-await-in-loop
    const deletedCount = await removeUnchanged(rows);
    removed += deletedCount;
    stalls = deletedCount ? 0 : stalls + 1;
    if (stalls >= MAX_STALLS) throw new Error(`${part}: its rows kept changing while they were copied`);
  }
};

/**
 * Removes one model's rows that match `filter`; returns how many went.
 * Without `copy`, one deleteMany. With it, copyThenRemove: each batch read
 * through the driver (every field, whatever the schema hides).
 */
const removeRows = async (
  part: string,
  model: any,
  filter: Record<string, unknown>,
  copy?: PodRowCopy,
): Promise<number> => {
  if (!copy) {
    const result = await model.deleteMany(filter);
    return result?.deletedCount ?? 0;
  }
  const conditions = model.find(filter).cast(model);
  return copyThenRemove(
    part,
    () => readBatch(model.collection, conditions),
    async (rows) => (await model.collection.deleteMany({ $or: rows.map(sameRow) })).deletedCount,
    copy,
  );
};

/**
 * ADR-034: a pod's silence episodes go through their store, so outside mongo
 * each one deleted leaves its Postgres row a tombstone that refuses a late
 * copy of it. In mongo it removes them exactly as removeRows did.
 */
const SILENCE_EPISODES: Part = {
  part: 'OnboardingSilenceEpisode',
  run: (podId, copy) => (copy
    ? copyThenRemove(
      'OnboardingSilenceEpisode',
      () => onboardingSilenceEpisodeRepository.readEpisodesForPodCopy(String(podId), readBatch),
      onboardingSilenceEpisodeRepository.removeCopiedEpisodes,
      copy,
    )
    : onboardingSilenceEpisodeRepository.removeEpisodesForPurge({ podId: String(podId) })),
};

/**
 * F726: the files uploaded into a pod go with it, whoever uploaded them (an
 * agent's upload included), on every pod delete. The bytes go first and then
 * the File row, so a file whose bytes couldn't be deleted keeps the row that
 * names them. Each failure is logged, and the part fails after trying every
 * file. Under `requireAll` the solo-pod sweep retries and finds the row; a
 * plain pod delete drops the part, as it does any other, and the row stays.
 * With `copy`, the rows are copied before any bytes go. The object-store bytes
 * aren't rows and aren't copied; a legacy row's inline `data` is part of its
 * row and is.
 */
const removeUploads = async (podId: string, copy?: PodRowCopy): Promise<number> => {
  if (!OBJECT_ID.test(String(podId))) return 0;
  const id = new mongoose.Types.ObjectId(String(podId));
  const store = getObjectStore();
  let removed = 0;
  let stalls = 0;
  // Without a copy, one round, as always. With one, rounds until none are left,
  // so a row changed after its copy is copied again here, not left for a pass
  // that might not come after its bytes went.
  for (;;) {
    const files = (copy
      // eslint-disable-next-line no-await-in-loop
      ? await readBatch(File.collection, { podId: id })
      // eslint-disable-next-line no-await-in-loop
      : await File.find({ podId: id }).select('_id fileName').lean()) as Record<string, any>[];
    if (copy && !files.length) return removed;
    // eslint-disable-next-line no-await-in-loop
    if (copy) await copy('File', forCopy(files));
    let failed = 0;
    let round = 0;
    for (const file of files) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await store.delete(file.fileName);
        const result = copy
          // eslint-disable-next-line no-await-in-loop
          ? await File.collection.deleteOne(sameRow(file))
          // eslint-disable-next-line no-await-in-loop
          : await File.deleteOne({ _id: file._id, podId: id });
        round += result?.deletedCount ?? 0;
      } catch (err) {
        failed += 1;
        console.error('[pod-delete] upload %s of pod %s not deleted:', file.fileName, String(id),
          (err as Error).message);
      }
    }
    removed += round;
    if (failed) throw new Error(`${failed} of the pod's uploads weren't deleted`);
    if (!copy) return removed;
    stalls = round ? 0 : stalls + 1;
    if (stalls >= MAX_STALLS) throw new Error('File: its rows kept changing while they were copied');
  }
};

/**
 * With `copy`, the pod's Postgres rows in one transaction: each delete returns
 * the rows it removed, they're handed to `copy`, and the transaction commits
 * only after every call returned, so a failed copy rolls them all back. The
 * pod's messages are locked first, so no reaction or thread read state can be
 * added to them until the commit (it fails then, the message being gone), and
 * a message's own cascade never removes a row that wasn't copied. With the pod
 * row (the last pass), the pod row is locked first too, which holds off any new
 * message or member the same way, and everything that cascades from it is
 * deleted explicitly before it goes. Dates and timestamps are read as the
 * text Postgres wrote: a JS Date would drop their microseconds from the copy.
 *
 * Two tables do go by cascade, uncopied: `message_owed_wakes` and
 * `system_line_keys` (0053). They hold only how far the server got with telling
 * agents about a message, and a message put back by hand should wake nobody.
 */
// date, timestamp, timestamptz: kept as Postgres's text. Every other type is
// parsed as the pool parses it.
const STORED_AS_TEXT = new Set([1082, 1114, 1184]);
const AS_STORED = {
  getTypeParser: (oid: number, format?: string) => (STORED_AS_TEXT.has(oid)
    ? (value: string) => value
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    : require('pg').types.getTypeParser(oid, format)),
};

const drainPostgres = async (
  podId: string,
  copy: PodRowCopy,
  { withPodRow, withLeftovers }: { withPodRow: boolean; withLeftovers: boolean },
): Promise<number> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  if (!pool) return 0;
  const client = await pool.connect();
  let removed = 0;
  let messageIds: unknown[] = [];
  try {
    await client.query('BEGIN');
    if (withPodRow) {
      // A message insert takes the pod's revision counter (its trigger) and
      // only then the pod row (its key check), so this takes them in the same
      // order: a late insert either finishes first, and its message is locked
      // and copied below, or waits on the counter holding nothing this pass
      // needs. A member insert takes only the pod row.
      await client.query('SELECT pod_id FROM pod_message_revisions WHERE pod_id = $1 FOR UPDATE', [podId]);
      await client.query('SELECT id FROM pods WHERE id = $1 FOR UPDATE', [podId]);
    }
    const locked = await client.query('SELECT id FROM messages WHERE pod_id = $1 ORDER BY id FOR UPDATE', [podId]);
    const lockedIds = locked.rows.map((row: { id: number }) => row.id);
    type Step = [string, string, unknown[]];
    const steps: Step[] = [
      ['message_reactions', 'DELETE FROM message_reactions WHERE message_id = ANY($1::int[]) RETURNING *', [lockedIds]],
      ['thread_user_state', 'DELETE FROM thread_user_state WHERE thread_root_id = ANY($1::int[]) RETURNING *',
        [lockedIds]],
      ['messages', 'DELETE FROM messages WHERE id = ANY($1::int[]) RETURNING *', [lockedIds]],
      ['hand_backs', 'DELETE FROM hand_backs WHERE pod_id = $1 RETURNING *', [podId]],
      ['agent_wake_limits', 'DELETE FROM agent_wake_limits WHERE pod_id = $1 RETURNING *', [podId]],
      ...(withLeftovers
        ? [
          ['message_claims', 'DELETE FROM message_claims WHERE pod_id = $1 RETURNING *', [podId]],
          ['agent_turn_usage', 'DELETE FROM agent_turn_usage WHERE pod_id = $1 RETURNING *', [podId]],
        ] as Step[]
        : []),
      ...(withPodRow ? [
        ['pod_members', 'DELETE FROM pod_members WHERE pod_id = $1 RETURNING *', [podId]],
        ['pod_message_revisions', 'DELETE FROM pod_message_revisions WHERE pod_id = $1 RETURNING *', [podId]],
        ['pods', 'DELETE FROM pods WHERE id = $1 RETURNING *', [podId]],
      ] as Step[] : []),
    ];
    for (const [table, sql, params] of steps) {
      // eslint-disable-next-line no-await-in-loop
      const { rows } = await client.query({ text: sql, values: params, types: AS_STORED });
      if (rows.length) {
        // Taken before the copy, which may change the rows it's handed.
        removed += rows.length;
        if (table === 'messages') messageIds = rows.flatMap((row: { id: number; legacy_mongo_id?: string }) => [row.id, row.legacy_mongo_id]);
        // eslint-disable-next-line no-await-in-loop
        await copy(table, rows);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (messageIds.length) {
    // As PGMessage.deleteByPodId does: what a deleted message raised closes, without its words.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { dropMessageExcerpts } = require('./attentionItemService');
    await dropMessageExcerpts(messageIds);
  }
  return removed;
};

type Part = { part: string; run: (podId: string, copy?: PodRowCopy) => Promise<number> };
const byPodId = (podId: string): Record<string, unknown> => ({ podId });
const keyedToPod = (part: string, model: any, filter = byPodId): Part => ({
  part, run: (podId, copy) => removeRows(part, model, filter(podId), copy),
});

// The pod's other rows, removed side by side: one failing doesn't stop the rest.
const CASCADE_PARTS: Part[] = [
  keyedToPod('Post', Post),
  keyedToPod('Summary', Summary),
  keyedToPod('PodAsset', PodAsset),
  keyedToPod('Integration', Integration),
  keyedToPod('AgentInstallation', AgentInstallation),
  keyedToPod('AgentProfile', AgentProfile),
  // F406: a pod's links go with it, and so do the QR images they stored.
  keyedToPod('ExternalLink', ExternalLink),
  // F714: its decision cards, the attention rows they and its messages
  // raised, and its hand-back records. Left behind, they outlived the pod
  // with nothing that could show or close them. A spend-cap row stays: a
  // hosted agent has one a day, moved to whichever pod the last cap hit was
  // in, and its email goes out only when it is first written, so deleting it
  // would send that day's cap email again.
  keyedToPod('DecisionRequest', DecisionRequest),
  // A handover card is addressed to its recipient, not to the pod it was
  // shown in, and an agent's offer doesn't need that pod: it stays. The pod's
  // own offer ends below, with its card.
  keyedToPod('AttentionItem', AttentionItem, (podId) => ({
    podId, 'source.type': { $nin: ['spend_cap', 'ownership_transfer'] },
  })),
  // F849: the questions agents asked each other in it, which have no end of
  // their own while one is held, and how often its agents woke one another.
  keyedToPod('AgentAsk', AgentAsk),
  // With a copy, these two Postgres tables go in drainPostgres's transaction.
  {
    part: 'agent_wake_limits',
    run: async (podId, copy) => (copy ? 0 : agentWakeLimitRepository.deleteForPod(String(podId))),
  },
  {
    part: 'hand_backs',
    run: async (podId, copy) => (copy ? 0 : (await handBackRepository.deleteForPod(String(podId))) ?? 0),
  },
  {
    part: 'qr',
    // Image bytes, not rows: never counted, never copied.
    run: async (podId) => {
      if (OBJECT_ID.test(String(podId))) await getObjectStore().deletePrefix(`qr/${podId}/`);
      return 0;
    },
  },
  { part: 'File', run: removeUploads },
];

// `withLeftovers` (account deletion's solo pods): the rows keyed to a pod that a
// plain pod delete leaves. Its tasks, announcements, agent events (a mention's
// payload holds the message text), agent runs, approvals, first-message and
// silence marks, Postgres message claims, and self-run agents' turn counts. The synthetic-account purge
// (syntheticAccountPurgeService) removes the same list beside the cascade,
// less announcements; keep the two in step.
const LEFTOVER_PARTS: Part[] = [
  keyedToPod('Task', Task),
  keyedToPod('Announcement', Announcement),
  keyedToPod('AgentEvent', AgentEvent),
  keyedToPod('AgentRun', AgentRun),
  keyedToPod('ApprovalAction', ApprovalAction),
  keyedToPod('PodMemberFirstMessage', PodMemberFirstMessage),
  SILENCE_EPISODES,
  {
    part: 'message_claims',
    run: async (podId, copy) => {
      if (copy) return 0; // in drainPostgres's transaction
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const { pool } = require('../config/db-pg');
      if (!pool) return 0;
      return (await pool.query('DELETE FROM message_claims WHERE pod_id = $1', [podId]))?.rowCount ?? 0;
    },
  },
  // What a self-run agent's turns there cost, beside the hosted agents' runs.
  {
    part: 'agent_turn_usage',
    run: async (podId, copy) => {
      if (copy) return 0; // in drainPostgres's transaction
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const { pool } = require('../config/db-pg');
      if (!pool) return 0;
      return (await pool.query('DELETE FROM agent_turn_usage WHERE pod_id = $1', [podId]))?.rowCount ?? 0;
    },
  },
];

// F741: a plain delete keeps the pod's agent events (only `withLeftovers`
// removes them), and nothing is left in the pod to answer the waiting ones.
// They're expired, not deleted, so they stay on record (F381). What it expires
// counts as a pass's work, so an event that lands during the delete is expired
// by the next pass. The service is required when the part runs, so a failure
// to load fails this part alone, like any other.
const EXPIRE_WAITING_EVENTS: Part = {
  part: 'AgentEvent expiry',
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  run: async (podId) => require('./agentEventService').expireWaitingInPod(podId),
};

type Settled = { status: 'fulfilled'; value: number } | { status: 'rejected'; reason: unknown };

/** Side by side without a copy; one at a time with one, so copy calls never overlap. */
const runParts = async (parts: Part[], podId: string, copy?: PodRowCopy): Promise<Settled[]> => {
  if (!copy) return Promise.allSettled(parts.map((part) => part.run(podId))) as Promise<Settled[]>;
  const settled: Settled[] = [];
  for (const part of parts) {
    try {
      // eslint-disable-next-line no-await-in-loop
      settled.push({ status: 'fulfilled', value: await part.run(podId, copy) });
    } catch (reason) {
      settled.push({ status: 'rejected', reason });
    }
  }
  return settled;
};

/**
 * F659: the pod's Postgres row goes in a transaction that commits only once
 * Mongo no longer has the pod: its delete (`mongoDelete`, guarded by the
 * caller) removed it, or the caller removed it before the cascade (the
 * solo-pod close). It rolls back only when the pod is still there, so a
 * delete whose guard refuses at the end (the pod changed hands, or its claim
 * ran out while the Postgres delete waited) leaves the mirror row and its
 * members as they were. If only
 * the commit fails, Mongo's pod is gone and the row is deleted on its own.
 * A Mongo delete that errors may still have landed (its acknowledgment lost
 * on the way back), so Mongo is asked: a pod it no longer has loses its row
 * the same way, and one still there, or one it can't answer for, keeps it and
 * the error goes on. That delete on its own is best effort, except for a
 * `strict` caller (account deletion's solo pods), which is told so its sweep
 * keeps the pod for the next run. A pool without transactions deletes the
 * row first, as before.
 */
const withMirrorRowGone = async (
  podId: string,
  mongoDelete: () => Promise<{ deletedCount?: number } | null | undefined>,
  { strict = false }: { strict?: boolean } = {},
): Promise<{ deletedCount?: number } | null | undefined> => {
  if (!PGPod) return mongoDelete();
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  if (typeof pool?.connect !== 'function') {
    await PGPod.delete(podId);
    return mongoDelete();
  }
  const client = await pool.connect();
  let gone: { deletedCount?: number } | null | undefined;
  let absent = false;
  let mongoTried = false;
  let failed: { error: unknown } | null = null;
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM pods WHERE id = $1', [podId]);
    mongoTried = true;
    gone = await mongoDelete();
    // A pod Mongo no longer has is gone either way: one this delete removed,
    // or one its caller removed first (the solo-pod close deletes the pod,
    // then runs this cascade). Only a pod still there keeps its mirror row.
    absent = Boolean(gone?.deletedCount) || !(await Pod.exists({ _id: podId }));
    await client.query(absent ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    failed = { error };
  } finally {
    // Back to the pool before the delete below, which takes a client of its
    // own: with one client in the pool it would otherwise wait for this one.
    client.release();
  }
  if (failed) {
    if (!absent) {
      if (!mongoTried) throw failed.error;
      const stillThere = await Pod.exists({ _id: podId }).then(Boolean, () => null);
      if (stillThere !== false) throw failed.error;
    }
    console.error('[pod-delete] the mirror row of pod %s stayed after its pod went; deleting it again:', podId,
      (failed.error as Error)?.message);
    try {
      await PGPod.delete(podId);
    } catch (again) {
      console.error('[pod-delete] mirror row of pod %s not deleted:', podId, (again as Error)?.message);
      if (strict) throw again;
    }
  }
  return gone;
};

// Read before the pod goes, for the re-check after it. A failed read stops the
// delete before anything is removed: without the members, the re-check would
// miss people who could read a direct chat only through this pod.
const membersOf = async (podId: string): Promise<unknown[]> => {
  const pod = await Pod.findById(podId).select('members').lean() as { members?: unknown[] } | null;
  return pod?.members || [];
};

/**
 * Deletes a pod and what's keyed to it. The rows go in passes, each removing
 * whatever is there, until a pass finds nothing: a write admitted before the
 * delete that lands during it is removed by the next pass, not left behind.
 * The pod's own rows go last (Postgres, then Mongo).
 *
 * `requireAll` (account deletion's solo pods): when any part fails, throw after
 * trying them all, before the pod's own rows go, so the caller can retry the
 * whole cascade. Without it a failed part is dropped, as a pod delete always
 * has. `copy` (F755) hands every row to the caller before it's removed (see
 * PodRowCopy) and implies requireAll: a part whose copy failed keeps its rows,
 * and so does the pod. `withLeftovers` adds LEFTOVER_PARTS; without it, the
 * pod's waiting agent events are expired in each pass instead (F741).
 * `onlyWhile` (F659) is a filter the pod must still match for its record to
 * go: if it doesn't, the record stays and PodChangedDuringDelete is thrown.
 *
 * Not rows, so not copied: uploaded files' and QR images' bytes, and the
 * changes the delete makes outside the pod's rows (installs marked
 * uninstalled first, child pods unlinked, an agent's hosted-room and DM rows
 * retired, runtime tokens revoked).
 */
export const deletePodCascade = async (
  podId: string,
  {
    requireAll = false, copy, withLeftovers = false, onlyWhile, stillHeld,
  }: {
    requireAll?: boolean; copy?: PodRowCopy; withLeftovers?: boolean; onlyWhile?: Record<string, unknown>;
    stillHeld?: PodDeleteClaim['whileHeld'];
  } = {},
): Promise<void> => {
  const strict = requireAll || Boolean(copy);
  // F659: before its first write, before each pass and on its last write,
  // the pod must still be the one this delete checked (onlyWhile) and its
  // claim still this delete's with half its hold left (stillHeld): a claim
  // whose renewals kept failing runs out, and then a handover's accept can
  // move the pod. Says which went. What went before a stop stays gone.
  const guarded = <T>(write: (held: Record<string, unknown>) => Promise<T>): Promise<T> => (
    stillHeld ? stillHeld(write) : write({}));
  const holdOrStop = async (): Promise<void> => {
    if (!onlyWhile && !stillHeld) return;
    if (await guarded(async (held) => Pod.exists({ _id: podId, ...(onlyWhile || {}), ...held }))) return;
    if (onlyWhile && !(await Pod.exists({ _id: podId, ...onlyWhile }))) throw new PodChangedDuringDelete();
    throw new DeleteClaimLost();
  };
  await holdOrStop();
  // An agent whose last install was in this pod loses its runtime token, as
  // on uninstall. Uninstall the rows and revoke before deleting anything:
  // if a revoke throws, the rows are still here and a retried delete finds
  // them again. The helper counts active installs, so an agent installed in
  // another pod keeps its token.
  const formerMembers = await membersOf(podId);
  const installedAgents = await AgentInstallation.find({ podId })
    .select('agentName instanceId installedBy').lean();
  await AgentInstallation.updateMany({ podId }, { $set: { status: 'uninstalled' } });
  const identities = new Map<string, { agentName: string; instanceId: string }>();
  for (const row of installedAgents || []) {
    const instanceId = row.instanceId || 'default';
    identities.set(`${row.agentName}:${instanceId}`, { agentName: row.agentName, instanceId });
    await retireHostedRoomRows(row.agentName, instanceId, row.installedBy);
    await retireDmRowsWithAgent(row.agentName, instanceId, podId);
  }
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { revokeRuntimeTokensAfterLastUninstall } = require('../routes/registry/tokens');
  for (const { agentName, instanceId } of identities.values()) {
    await revokeRuntimeTokensAfterLastUninstall(agentName, instanceId);
  }

  // Nothing irreversible runs before the revoke above, so a failure there
  // leaves the pod and its content for the retry.
  // A hierarchy link is not ownership. Keep children and their contents.
  await Pod.updateMany({ parentPod: podId }, { $unset: { parentPod: 1 } });

  const parts = [...CASCADE_PARTS, ...(withLeftovers ? LEFTOVER_PARTS : [EXPIRE_WAITING_EVENTS])];
  const failed = new Set<string>();
  for (let pass = 1; ; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    await holdOrStop();
    // Messages first and on their own, as always: a failure here stops the delete.
    let removed = await removeRows('Message', Message, { podId }, copy);
    if (copy) {
      if (PGPod) removed += await drainPostgres(podId, copy, { withPodRow: false, withLeftovers });
    } else if (PGMessage) {
      removed += (await PGMessage.deleteByPodId(podId))?.length ?? 0;
    }
    const active = parts.filter(({ part }) => !failed.has(part));
    const settled = await runParts(active, podId, copy);
    settled.forEach((result, index) => {
      if (result.status === 'rejected') {
        failed.add(active[index].part);
        console.error('[pod-delete] %s of pod %s not deleted:', active[index].part, podId,
          (result.reason as Error)?.message);
      } else {
        removed += result.value || 0;
      }
    });
    if (!removed) break;
    if (pass >= MAX_PASSES) {
      failed.add('passes');
      console.error('[pod-delete] pod %s was still receiving rows after %d passes', podId, MAX_PASSES);
      break;
    }
  }
  if (strict && failed.size) throw new Error(`${failed.size} of the pod's deletions failed`);

  if (copy) {
    if (PGPod) await drainPostgres(podId, copy, { withPodRow: true, withLeftovers });
    await removeRows('Pod', Pod, { _id: podId }, copy);
    return;
  }
  // F659: a pod that changed hands while this ran keeps its record, so the
  // person it went to keeps the pod (its emptied rows are not brought back).
  // So does one whose claim ran out: an accept may be moving it.
  await holdOrStop();
  const gone = await withMirrorRowGone(podId, () => guarded(
    async (held) => Pod.deleteOne({ _id: podId, ...(onlyWhile || {}), ...held }),
  ), { strict });
  if ((onlyWhile || stillHeld) && !gone?.deletedCount && await Pod.exists({ _id: podId })) {
    // The pod stayed: say which check it failed, and stop either way.
    await holdOrStop();
    throw new DeleteClaimLost();
  }
  // Two agents' direct chat may have been open to someone through this pod.
  await recheckDirectChatViewers({ agentIds: formerMembers });
  // F659: a pending offer of this pod ends with it. Best effort: one that
  // stays is refused at Accept (the pod is gone) and ends at its date.
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    await require('./ownershipTransferService').endOfferForDeletedPod(podId);
  } catch (error) {
    console.error('[pod-delete] ending the pod handover offer failed for pod=%s:', podId, (error as Error)?.message);
  }
};

// CJS compat, same shape as sibling services.
module.exports = {
  deletePodCascade, forCopy, claimPodForDelete, liveDeleteClaim, PodChangedDuringDelete, DeleteClaimLost,
  POD_DELETE_CLAIM_MS, deleteClaimTiming,
  // Its own unit test drives a failed commit through it.
  withMirrorRowGone,
};

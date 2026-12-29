import { Types } from 'mongoose';
import OnboardingSilenceEpisode from '../models/OnboardingSilenceEpisode';
import { createDualStore, pgTableAdapter, storeMode, type DualStore } from './dualStore';

export type { IAgentEventSnapshot } from '../models/OnboardingSilenceEpisode';

const NAME = 'OnboardingSilenceEpisode';

// The pool is resolved per query: in mongo mode (the default) nothing here
// touches Postgres, and an instance without PG_HOST never needs it.
const lazyPool = {
  query: (sql: string, params?: unknown[]) => {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { pool } = require('../config/db-pg');
    if (!pool) throw new Error('onboarding_silence_episodes: PostgreSQL is not configured (PG_HOST)');
    return pool.query(sql, params);
  },
};

const hex = (value: unknown): string | null => (value == null ? null : String(value));
const date = (value: unknown): Date => new Date(value as string);

let store: DualStore | undefined;

/**
 * ADR-034 step 2 for the "typed and got no reply" episode, selected by
 * STORE_MODE_ONBOARDING_SILENCE_EPISODE. Table:
 * config/migrations/0047_onboarding_silence_episodes.sql. Built on first use
 * outside mongo, so mongo mode loads nothing new.
 *
 * A tombstone store (`deletes: 'tombstone'`), because the synthetic-account
 * purge deletes a purged account's episodes by pod and by user. Each delete
 * leaves its row as a tombstone at the delete's version with every payload
 * column NULL, so a late copy of a purged episode (a dual write, repair or
 * backfill) is refused by it.
 *
 * No `releaseKeys`. The only unique key is the partial `{ userId, podId }`
 * WHERE status is open. A purge that fails part-way leaves marked documents
 * that still hold that key in Mongo until repair, but nothing re-inserts under
 * it: the purged account never types again, and its pods are deleted. In
 * Postgres a tombstone's status is NULL, so it never holds the key.
 *
 * Every episode's `_id` is minted by Mongo on `create`, which never names one.
 *
 * `toRow` only reads fields and maps a missing one to null, so it does not
 * throw after a Mongo write has committed.
 */
export function onboardingSilenceEpisodeStore(): DualStore {
  store ??= createDualStore({
    name: NAME,
    model: OnboardingSilenceEpisode,
    pg: pgTableAdapter({
      pool: lazyPool,
      table: 'onboarding_silence_episodes',
      idColumn: 'id',
      columns: [
        'user_id', 'username', 'pod_id', 'pod_name', 'first_message_id', 'first_typed_at',
        'account_age_minutes', 'message_count', 'last_absorbed_at', 'last_absorbed_message_id',
        'status', 'outcome', 'detected_at', 'alert_sent_at', 'collapsed_into_rollup', 'event_snapshot',
        'resolved_at', 'resolution_lag_seconds', 'created_at', 'updated_at',
      ],
      jsonColumns: ['event_snapshot'],
      tombstones: true,
    }),
    deletes: 'tombstone',
    filterColumns: {
      userId: 'user_id', podId: 'pod_id', status: 'status', firstTypedAt: 'first_typed_at',
      resolvedAt: 'resolved_at', detectedAt: 'detected_at',
    },
    toRow: (doc) => ({
      id: String(doc._id),
      user_id: hex(doc.userId),
      username: doc.username ?? null,
      pod_id: doc.podId ?? null,
      pod_name: doc.podName ?? null,
      first_message_id: doc.firstMessageId ?? null,
      first_typed_at: doc.firstTypedAt ?? null,
      account_age_minutes: doc.accountAgeMinutes ?? null,
      message_count: doc.messageCount ?? null,
      last_absorbed_at: doc.lastAbsorbedAt ?? null,
      last_absorbed_message_id: doc.lastAbsorbedMessageId ?? null,
      status: doc.status ?? null,
      outcome: doc.outcome ?? null,
      detected_at: doc.detectedAt ?? null,
      alert_sent_at: doc.alertSentAt ?? null,
      collapsed_into_rollup: doc.collapsedIntoRollup ?? null,
      event_snapshot: doc.eventSnapshot ?? null,
      resolved_at: doc.resolvedAt ?? null,
      resolution_lag_seconds: doc.resolutionLagSeconds ?? null,
      created_at: doc.createdAt ?? null,
      updated_at: doc.updatedAt ?? null,
    }),
    // The plain shape a lean Mongo read returns: an unset optional field is absent.
    fromRow: (row) => {
      const optional = (key: string, value: unknown, map: (v: unknown) => unknown = (v) => v) => (
        value == null ? {} : { [key]: map(value) });
      return {
        _id: new Types.ObjectId(String(row.id)),
        ...optional('userId', row.user_id, (v) => new Types.ObjectId(String(v))),
        ...optional('username', row.username),
        ...optional('podId', row.pod_id),
        ...optional('podName', row.pod_name),
        ...optional('firstMessageId', row.first_message_id),
        ...optional('firstTypedAt', row.first_typed_at, date),
        ...optional('accountAgeMinutes', row.account_age_minutes),
        ...optional('messageCount', row.message_count),
        ...optional('lastAbsorbedAt', row.last_absorbed_at, date),
        ...optional('lastAbsorbedMessageId', row.last_absorbed_message_id),
        ...optional('status', row.status),
        ...optional('outcome', row.outcome),
        ...optional('detectedAt', row.detected_at, date),
        ...optional('alertSentAt', row.alert_sent_at, date),
        ...optional('collapsedIntoRollup', row.collapsed_into_rollup),
        ...optional('eventSnapshot', row.event_snapshot),
        ...optional('resolvedAt', row.resolved_at, date),
        ...optional('resolutionLagSeconds', row.resolution_lag_seconds),
        ...optional('createdAt', row.created_at, date),
        ...optional('updatedAt', row.updated_at, date),
      };
    },
  });
  return store;
}

const notYetInPg = (method: string) => new Error(`dual-store: ${NAME} ${method} is not supported in pg mode`
  + ' until step 4 (docs/runbooks/adr-034-model-move.md)');

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/*
 * Every read here decides what is processed or what someone is told: whether
 * a message opens an episode or is absorbed, which episodes the resolution
 * sweep closes, whether a pass collapses into one rollup alert, and the admin
 * report. So each reads Mongo in mongo, dual and pg-read (the helper's
 * findPageMongo or countMongo, which leave a marked document out), and pg-read
 * moves no read to Postgres. In mongo each function makes its pre-step-2
 * Mongoose call on the model directly, because the helper's mongo paths differ
 * (they add `.lean()`, an `_id` sort or a findOneAndUpdate), with one change:
 * every filter leaves out a document a dual delete left marked
 * (`pgDeleted: true`), as the helper's do. After a rollback to mongo the reads,
 * counts and filtered writes treat such a document as absent, and it stays for
 * repair once the store is back in dual (docs/runbooks/adr-034-model-move.md).
 * The open is a `create`, which takes no filter: a marked episode that was
 * still open keeps the partial open key, so a new open for its pair fails as
 * already open until repair finishes the delete. Before any dual delete no
 * document has the field, so the calls match what they did. pg refuses every
 * call until step 4, before any write.
 */

/** A mongo-mode filter that leaves out a document a dual delete left marked. */
const unmarked = <T extends Doc>(filter: T): T & { pgDeleted: { $ne: true } } => ({
  ...filter, pgDeleted: { $ne: true },
});

/**
 * The episode-store mode the synthetic-account purge needs, checked before its
 * first write: pg refuses the purge's count and delete until step 4, and a
 * refusal part-way through would leave an account's other rows deleted and its
 * episodes not.
 */
export function refuseEpisodePurgeInPg(): void {
  if (storeMode(NAME) === 'pg') throw notYetInPg('removeEpisodesForPurge');
}

/**
 * True when a RESOLVED episode for this (user, pod) already judged a message
 * typed at `typedAt`. mongo makes the pre-step-2 `exists(filter)`.
 */
export async function isCoveredByResolvedEpisode(
  { userId, podId, typedAt }: { userId: string; podId: string; typedAt: Date },
): Promise<boolean> {
  const filter = {
    userId,
    podId,
    status: 'resolved' as const,
    firstTypedAt: { $lte: typedAt },
    resolvedAt: { $gte: typedAt },
  };
  const mode = storeMode(NAME);
  if (mode === 'mongo') return Boolean(await OnboardingSilenceEpisode.exists(unmarked(filter)));
  if (mode === 'pg') throw notYetInPg('isCoveredByResolvedEpisode');
  return (await onboardingSilenceEpisodeStore().findPageMongo(filter, { limit: 1, fields: [] })).length > 0;
}

/** The open episode for this (user, pod), or null. mongo makes the pre-step-2 `findOne(filter)`. */
export async function findOpenEpisode({ userId, podId }: { userId: string; podId: string }): Promise<Doc | null> {
  const filter = { userId, podId, status: 'open' as const };
  const mode = storeMode(NAME);
  if (mode === 'mongo') return OnboardingSilenceEpisode.findOne(unmarked(filter));
  if (mode === 'pg') throw notYetInPg('findOpenEpisode');
  const [found] = await onboardingSilenceEpisodeStore().findPageMongo(filter, { limit: 1 });
  return found ?? null;
}

/**
 * Absorbs one more silent message into an open episode, idempotently: the
 * monotone `lastAbsorbedAt` watermark is in the filter, so a replay of the
 * same message matches nothing. True when the episode changed.
 *
 * mongo makes the pre-step-2 `updateOne(filter, { $inc, $set })`. dual and
 * pg-read make the helper's findOneAndUpdateWhere with the same filter, `$inc`
 * and `$set`, decided on Mongo in one write that also takes the version and
 * the marker; a match always changes the document (`$inc`), so a match is a
 * change, as `modifiedCount > 0` was.
 */
export async function absorbIntoOpenEpisode(
  { episodeId, messageId, typedAt }: { episodeId: unknown; messageId: string; typedAt: Date },
): Promise<boolean> {
  const filter = {
    _id: episodeId as MongoId,
    status: 'open' as const,
    firstMessageId: { $ne: messageId },
    $or: [
      { lastAbsorbedAt: { $exists: false } },
      { lastAbsorbedAt: null },
      { lastAbsorbedAt: { $lt: typedAt } },
    ],
  };
  const update = {
    $inc: { messageCount: 1 },
    $set: { lastAbsorbedMessageId: messageId, lastAbsorbedAt: typedAt },
  };
  const mode = storeMode(NAME);
  if (mode === 'mongo') return (await OnboardingSilenceEpisode.updateOne(unmarked(filter), update)).modifiedCount > 0;
  if (mode === 'pg') throw notYetInPg('absorbIntoOpenEpisode');
  return (await onboardingSilenceEpisodeStore().findOneAndUpdateWhere(filter, update, {
    returnDocument: 'after',
  })) !== null;
}

/**
 * Opens an episode. A second open episode for the same (user, pod) throws the
 * partial unique index's duplicate key (11000), which the caller treats as
 * "already open". mongo makes the pre-step-2 `create(fields)`. dual and
 * pg-read make the helper's `create`, whose 11000 comes from Mongo before any
 * copy; a copy that fails after the insert never fails the open (the marker
 * stays for repair).
 */
export async function openEpisode(fields: Doc): Promise<Doc> {
  const mode = storeMode(NAME);
  if (mode === 'mongo') return OnboardingSilenceEpisode.create(fields);
  if (mode === 'pg') throw notYetInPg('openEpisode');
  return onboardingSilenceEpisodeStore().create(fields);
}

/**
 * The open episodes the resolution sweep checks, at most 200, typed since
 * `since`. mongo makes the pre-step-2 `find(filter).limit(200).lean()`. dual
 * and pg-read read Mongo through findPageMongo, which orders by `_id`, so when
 * more than 200 are open the sweep takes the oldest-created 200 rather than
 * Mongo's natural order.
 */
export async function listOpenEpisodesForResolution(since: Date): Promise<Doc[]> {
  const filter = { status: 'open' as const, firstTypedAt: { $gte: since } };
  const mode = storeMode(NAME);
  if (mode === 'mongo') return OnboardingSilenceEpisode.find(unmarked(filter)).limit(200).lean();
  if (mode === 'pg') throw notYetInPg('listOpenEpisodesForResolution');
  return onboardingSilenceEpisodeStore().findPageMongo(filter, { limit: 200 });
}

/**
 * Closes an open episode with its outcome. mongo makes the pre-step-2
 * `updateOne({ _id, status: 'open' }, { $set })`; dual and pg-read make the
 * helper's setWhere on the same filter, so an episode already closed is left
 * as it is.
 */
export async function resolveEpisode(
  episodeId: unknown,
  { outcome, resolvedAt, resolutionLagSeconds }:
  { outcome: 'answered' | 'human-rescued'; resolvedAt: Date; resolutionLagSeconds: number },
): Promise<void> {
  const filter = { _id: episodeId as MongoId, status: 'open' as const };
  const fields = {
    status: 'resolved', outcome, resolvedAt, resolutionLagSeconds,
  };
  const mode = storeMode(NAME);
  if (mode === 'mongo') {
    await OnboardingSilenceEpisode.updateOne(unmarked(filter), { $set: fields });
    return;
  }
  if (mode === 'pg') throw notYetInPg('resolveEpisode');
  await onboardingSilenceEpisodeStore().setWhere(filter, fields);
}

/**
 * Episodes detected since `since`, the alert's rolling-hour pressure. mongo
 * makes the pre-step-2 `countDocuments({ detectedAt: { $gte } })`; dual and
 * pg-read make the helper's countMongo.
 */
export async function countEpisodesDetectedSince(since: Date): Promise<number> {
  const filter = { detectedAt: { $gte: since } };
  const mode = storeMode(NAME);
  if (mode === 'mongo') return OnboardingSilenceEpisode.countDocuments(unmarked(filter));
  if (mode === 'pg') throw notYetInPg('countEpisodesDetectedSince');
  return onboardingSilenceEpisodeStore().countMongo(filter);
}

/**
 * Marks a pass's episodes as collapsed into one rollup alert, stamping
 * `alertSentAt` when the rollup was delivered. mongo makes the pre-step-2
 * `updateMany({ _id: { $in } }, { $set: { collapsedIntoRollup: true,
 * alertSentAt } })`, where an undefined `alertSentAt` is dropped by Mongoose
 * and leaves the field as it was. dual and pg-read make the helper's
 * updateManyWhere, one versioned write and copy per episode, which sets
 * `alertSentAt` only when it is given, to the same effect.
 */
export async function markEpisodesCollapsedIntoRollup(episodeIds: string[], alertSentAt?: Date): Promise<void> {
  const filter = { _id: { $in: episodeIds } };
  const mode = storeMode(NAME);
  if (mode === 'mongo') {
    await OnboardingSilenceEpisode.updateMany(unmarked(filter), { $set: { collapsedIntoRollup: true, alertSentAt } });
    return;
  }
  if (mode === 'pg') throw notYetInPg('markEpisodesCollapsedIntoRollup');
  await onboardingSilenceEpisodeStore().updateManyWhere(filter, [{
    $set: {
      collapsedIntoRollup: { $literal: true },
      ...(alertSentAt ? { alertSentAt: { $literal: alertSentAt } } : {}),
    },
  }]);
}

/**
 * Stamps the individual alert's delivery. mongo makes the pre-step-2
 * `updateOne({ _id }, { $set: { alertSentAt } })`; dual and pg-read make the
 * helper's setWhere.
 */
export async function markEpisodeAlertSent(episodeId: string, at: Date): Promise<void> {
  const mode = storeMode(NAME);
  if (mode === 'mongo') {
    await OnboardingSilenceEpisode.updateOne(unmarked({ _id: episodeId }), { $set: { alertSentAt: at } });
    return;
  }
  if (mode === 'pg') throw notYetInPg('markEpisodeAlertSent');
  await onboardingSilenceEpisodeStore().setWhere({ _id: episodeId }, { alertSentAt: at });
}

/**
 * The admin report's episodes detected since `since`, newest first, at most
 * 500. mongo makes the pre-step-2 `find(filter).sort({ detectedAt: -1 })
 * .limit(500).lean()`; dual and pg-read read Mongo through findPageMongo, which
 * breaks a tie in `detectedAt` by `_id`.
 */
export async function listEpisodesDetectedSince(since: Date): Promise<Doc[]> {
  const filter = { detectedAt: { $gte: since } };
  const mode = storeMode(NAME);
  if (mode === 'mongo') {
    return OnboardingSilenceEpisode.find(unmarked(filter)).sort({ detectedAt: -1 }).limit(500).lean();
  }
  if (mode === 'pg') throw notYetInPg('listEpisodesDetectedSince');
  return onboardingSilenceEpisodeStore().findPageMongo(filter, { sort: { detectedAt: -1 }, limit: 500 });
}

type PurgeFilter = { podId: string } | { userId: unknown } | { detectedAt: { $lt: Date; $gte?: Date } };
/** An id as callers pass it to Mongo: an ObjectId or its string. */
type MongoId = Types.ObjectId | string;
/** A purge filter as Mongo takes it: callers pass a userId as an ObjectId or its string. */
type MongoPurgeFilter = { podId: string } | { userId: MongoId } | { detectedAt: { $lt: Date; $gte?: Date } };

/**
 * The synthetic-account purge's dry-run count. mongo makes the pre-step-2
 * `countDocuments(filter)`; dual and pg-read make the helper's countMongo,
 * which leaves out a document an earlier purge left marked (repair finishes
 * it), as the delete does.
 */
export async function countEpisodesForPurge(filter: PurgeFilter): Promise<number> {
  const mode = storeMode(NAME);
  if (mode === 'mongo') return OnboardingSilenceEpisode.countDocuments(unmarked(filter as MongoPurgeFilter));
  if (mode === 'pg') throw notYetInPg('countEpisodesForPurge');
  return onboardingSilenceEpisodeStore().countMongo(filter);
}

/**
 * Deletes episodes by pod, by user or by age, returning how many it deleted:
 * the synthetic-account purge, personRecordRetention (F850), and a pod's delete that takes its leftovers
 * (podDeletionService, for account deletion's solo pods) without a copy.
 * mongo makes the pre-step-2 `deleteMany(filter)`. dual and pg-read make the
 * helper's removeManyWhere: each matching episode is marked, its row
 * tombstoned at the delete's version, then deleted, one at a time; a crash
 * part-way leaves marked documents that repair finishes.
 */
export async function removeEpisodesForPurge(filter: PurgeFilter): Promise<number> {
  const mode = storeMode(NAME);
  if (mode === 'mongo') {
    return (await OnboardingSilenceEpisode.deleteMany(unmarked(filter as MongoPurgeFilter))).deletedCount;
  }
  if (mode === 'pg') throw notYetInPg('removeEpisodesForPurge');
  return onboardingSilenceEpisodeStore().removeManyWhere(filter);
}

/**
 * A pod's delete with a copy (podDeletionService, for the solo-pod backfill's
 * backup): the next batch of the pod's episodes, read as stored. `read` is
 * podDeletionService's batch reader, handed the collection and the
 * conditions; it only reads. It reads with the conditions every other
 * model's rows get there, the pre-step-2 read, and in every mode leaves out an
 * episode an earlier dual delete left marked, as removeManyWhere does: it
 * already reads as deleted, and repair finishes it.
 */
export async function readEpisodesForPodCopy(
  podId: string,
  read: (collection: unknown, conditions: Doc) => Promise<Doc[]>,
): Promise<Doc[]> {
  const mode = storeMode(NAME);
  if (mode === 'pg') throw notYetInPg('readEpisodesForPodCopy');
  const conditions = OnboardingSilenceEpisode.find({ podId }).cast(OnboardingSilenceEpisode) as Doc;
  return read(OnboardingSilenceEpisode.collection, { $and: [conditions, { pgDeleted: { $ne: true } }] });
}

/**
 * Removes the episodes readEpisodesForPodCopy returned and the copy took,
 * each only while it is still as read, and returns how many went. mongo makes
 * the pre-step-2 removal every model's rows get there: one deleteMany
 * matching each document exactly as read. dual and pg-read remove each
 * through the store, matching it as read (`asRead`) at the version it was read
 * at, so its row is left a tombstone. An episode written since stays, for the
 * next read to copy again: one written through the store has a newer version,
 * and one written by a replica still in mongo (which takes no version during a
 * rolling switch) has a field that no longer matches.
 */
export async function removeCopiedEpisodes(rows: Doc[]): Promise<number> {
  const mode = storeMode(NAME);
  if (mode === 'pg') throw notYetInPg('removeCopiedEpisodes');
  if (!rows.length) return 0;
  if (mode === 'mongo') {
    const sameRow = (row: Doc) => ({ _id: row._id, $expr: { $eq: ['$$ROOT', { $literal: row }] } });
    return (await OnboardingSilenceEpisode.collection.deleteMany({ $or: rows.map(sameRow) })).deletedCount;
  }
  let removed = 0;
  for (const row of rows) {
    // Every write through the store bumps pgVersion, so the same version is
    // the same episode. One written before the store took over has none.
    const atVersion = typeof row.pgVersion === 'number' ? row.pgVersion : { $exists: false };
    // The store's mark is one conditional write on this filter, so the check
    // and the delete are one step: a change after it misses nothing.
    // eslint-disable-next-line no-await-in-loop -- one versioned delete at a time
    if (await onboardingSilenceEpisodeStore().removeWhere({ ...asRead(row), pgVersion: atVersion })) removed += 1;
  }
  return removed;
}

const SCALAR_TYPES = new Set(['String', 'Number', 'Date', 'Boolean', 'ObjectId']);

/**
 * A filter that matches an episode only as a copy read it: its `_id`, and
 * every top-level scalar path the schema has equal to the row's value, or
 * absent where the row had none. Every write after an open changes one of them
 * (the count, the watermark, the status, an alert stamp; Mongoose's
 * `updatedAt` too), so a write since the read makes it miss, whether or not it
 * took a version. The event snapshot is one embedded path, left out: it is
 * written only at the open, and the store's filters refuse a nested-document
 * value. The `pg*` markers are the store's own: the version is matched by the
 * caller, and a pending marker clears when a copy lands, which changes nothing
 * about the episode.
 */
const asRead = (row: Doc): Doc => {
  const filter: Doc = { _id: row._id };
  OnboardingSilenceEpisode.schema.eachPath((path, type) => {
    if (path === '_id' || path === '__v' || /^pg[A-Z]/.test(path) || !SCALAR_TYPES.has(type.instance)) return;
    const value = path.split('.').reduce((at: Doc | undefined, key) => (at == null ? undefined : at[key]), row);
    filter[path] = value === undefined ? { $exists: false } : value;
  });
  return filter;
};

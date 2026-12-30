import { Types } from 'mongoose';
import GithubGigDelivery, { type GithubDeliveryWork } from '../models/GithubGigDelivery';
import { createDualStore, pgTableAdapter, storeMode, type DualStore } from './dualStore';

export type { GithubDeliveryWork };

const NAME = 'GithubGigDelivery';

// The pool is resolved per query: in mongo mode (the default) nothing here
// touches Postgres, and an instance without PG_HOST never needs it.
const lazyPool = {
  query: (sql: string, params?: unknown[]) => {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { pool } = require('../config/db-pg');
    if (!pool) throw new Error('github_gig_deliveries: PostgreSQL is not configured (PG_HOST)');
    return pool.query(sql, params);
  },
};

let store: DualStore | undefined;

/**
 * ADR-034 step 2 for the GitHub webhook replay receipt, selected by
 * STORE_MODE_GITHUB_GIG_DELIVERY. Table:
 * config/migrations/0045_github_gig_deliveries.sql. Built on first use outside
 * mongo, so mongo mode loads nothing new.
 *
 * A tombstone store (`deletes: 'tombstone'`), because a receipt whose event
 * kept failing is released, so a redelivery can claim again. The
 * release leaves the row as a tombstone at the delete's version with every
 * payload column NULL, so a late copy of the released receipt (a dual write,
 * repair or backfill) is refused by it, and the dead row holds neither key.
 * `releaseKeys` frees both keys in Mongo in the release's mark step: if the
 * tombstone write fails, the marked document waits for repair, and without the
 * release a redelivery would meet its keys, get 11000 and be answered 204
 * without ever being processed. `deliveryId`'s index is plain, so it takes the
 * sentinel; `bodyHash`'s is partial on `$type: 'string'`, so it is unset.
 *
 * Every receipt's `_id` is minted by Mongo on its own create, which the store
 * enforces outside mongo, so no id is ever reused under its own tombstone.
 *
 * `work`, what the event still asks for, stays in Mongo: it is gone in seconds,
 * and it is no part of the receipt.
 *
 * `toRow` only reads fields and maps a missing one to null, so it does not
 * throw after the claim's Mongo insert has committed.
 */
export function githubGigDeliveryStore(): DualStore {
  store ??= createDualStore({
    name: NAME,
    model: GithubGigDelivery,
    pg: pgTableAdapter({
      pool: lazyPool,
      table: 'github_gig_deliveries',
      idColumn: 'id',
      columns: ['delivery_id', 'body_hash', 'created_at'],
      tombstones: true,
    }),
    deletes: 'tombstone',
    releaseKeys: { deliveryId: 'sentinel', bodyHash: 'unset' },
    toRow: (doc) => ({
      id: String(doc._id),
      delivery_id: doc.deliveryId ?? null,
      body_hash: doc.bodyHash ?? null,
      created_at: doc.createdAt ?? null,
    }),
    // The plain shape a lean Mongo read returns: no bodyHash on a receipt that predates it.
    fromRow: (row) => ({
      _id: new Types.ObjectId(String(row.id)),
      deliveryId: row.delivery_id,
      ...(row.body_hash == null ? {} : { bodyHash: row.body_hash }),
      ...(row.created_at == null ? {} : { createdAt: new Date(row.created_at as string) }),
    }),
  });
  return store;
}

const isDuplicateKey = (error: unknown): boolean => (error as { code?: number })?.code === 11000;

const notYetInPg = (method: string) => new Error(`dual-store: ${NAME} ${method} is not supported in pg mode`
  + ' until step 4 (docs/runbooks/adr-034-model-move.md)');

/**
 * Takes the replay receipt for one bound delivery: true when this call took
 * it, false when the delivery id or the signed body was already claimed (a
 * redelivery, or a replay under a new id, which must not be processed again).
 * Any other error propagates. `work` is saved in the same write.
 *
 * The lock is Mongo's two unique indexes (deliveryId, and bodyHash where it is
 * a string) in every mode that runs today. mongo makes the pre-step-2
 * `create`. dual and pg-read insert through the helper's `create`, whose
 * duplicate key (11000) comes from Mongo before any copy, so a duplicate never
 * reaches Postgres; a copy that fails after the insert never fails the claim
 * (the marker stays for `repair`). There is no read: the insert itself decides.
 * pg refuses until step 4, before any write; the route answers 503 and GitHub
 * can redeliver once the mode is back.
 */
export async function claimGithubGigDelivery(
  deliveryId: string, bodyHash: string, work: GithubDeliveryWork,
): Promise<boolean> {
  const mode = storeMode(NAME);
  if (mode === 'pg') throw notYetInPg('claimGithubGigDelivery');
  try {
    if (mode === 'mongo') await GithubGigDelivery.create({ deliveryId, bodyHash, work });
    else await githubGigDeliveryStore().create({ deliveryId, bodyHash, work });
    return true;
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}

/**
 * The merge's tasks are finished, though the event isn't. Nothing is written to a
 * receipt whose event is done: that would give it work again.
 */
export async function noteGithubGigTasksDone(deliveryId: string): Promise<void> {
  await GithubGigDelivery.updateOne(
    { deliveryId, 'work.startedAt': { $exists: true } }, { $set: { 'work.tasksDone': true } },
  );
}

/** The event is done. Its receipt stays. */
export async function finishGithubGigDelivery(deliveryId: string): Promise<void> {
  await GithubGigDelivery.updateOne({ deliveryId }, { $unset: { work: 1 } });
}

/**
 * Takes the event that has waited longest since its last run began, if that was
 * before `startedBefore`. A run that begins now is written in the same step, so
 * no two callers take the same one. A released receipt waiting for its tombstone
 * is nobody's work.
 */
export async function takeUnfinishedGithubGigDelivery(
  startedBefore: Date, now: Date,
): Promise<{ deliveryId: string; work: GithubDeliveryWork } | null> {
  return GithubGigDelivery.findOneAndUpdate(
    { 'work.startedAt': { $lt: startedBefore }, pgDeleted: { $ne: true } } as Record<string, unknown>,
    { $set: { 'work.startedAt': now }, $inc: { 'work.tries': 1 } },
    { sort: { 'work.startedAt': 1 }, returnDocument: 'after' },
  ).select('deliveryId work').lean() as Promise<{ deliveryId: string; work: GithubDeliveryWork } | null>;
}

/**
 * Releases the receipt of a delivery that kept failing, so a redelivery
 * can claim again. mongo makes the pre-step-2 `deleteOne({ deliveryId })`.
 * dual and pg-read make the helper's `removeWhere({ deliveryId })`: mark the
 * document deleted (freeing both keys in Mongo), write the row's tombstone,
 * then delete the document. If the tombstone write fails, the marked document
 * waits for the repair job, which writes the tombstone and deletes it; a
 * redelivery meanwhile claims in Mongo at once, and its copy waits behind the
 * old row's key until that repair. pg refuses until step 4.
 */
export async function releaseGithubGigDelivery(deliveryId: string): Promise<void> {
  const mode = storeMode(NAME);
  if (mode === 'pg') throw notYetInPg('releaseGithubGigDelivery');
  if (mode === 'mongo') {
    await GithubGigDelivery.deleteOne({ deliveryId });
    return;
  }
  await githubGigDeliveryStore().removeWhere({ deliveryId });
}

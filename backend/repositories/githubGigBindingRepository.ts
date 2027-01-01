import { Types } from 'mongoose';
import GithubGigBinding from '../models/GithubGigBinding';
import { createDualStore, pgTableAdapter, readAllMongo, storeMode, type DualStore } from './dualStore';

const NAME = 'GithubGigBinding';

// The pool is resolved per query: in mongo mode (the default) nothing here
// touches Postgres, and an instance without PG_HOST never needs it.
const lazyPool = {
  query: (sql: string, params?: unknown[]) => {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { pool } = require('../config/db-pg');
    if (!pool) throw new Error('github_gig_bindings: PostgreSQL is not configured (PG_HOST)');
    return pool.query(sql, params);
  },
};

const hex = (value: unknown): string | null => (value == null ? null : String(value));

let store: DualStore | undefined;

/**
 * ADR-034 step 2 for the GitHub App activity binding (one App installation and
 * repository posting into one pod), selected by STORE_MODE_GITHUB_GIG_BINDING.
 * Table: config/migrations/0046_github_gig_bindings.sql. Built on first use
 * outside mongo, so mongo mode loads nothing new.
 *
 * A tombstone store (`deletes: 'tombstone'`), because an admin unbinds a
 * repository and may bind it again later under the same
 * `(installationId, owner, repo)` key. The unbind leaves the row as a
 * tombstone at the delete's version with every payload column NULL, so a late
 * copy of the old binding (a dual write, repair or backfill) is refused by it,
 * and the dead row holds no part of the key. `releaseKeys` rewrites `repo` to
 * the sentinel in the unbind's mark step: the compound unique index is plain,
 * so changing one of its fields frees the key. If the tombstone write fails,
 * the marked document waits for repair, and without the release a re-bind
 * would meet its key and throw 11000.
 *
 * Every binding's `_id` is minted by Mongo on the upsert's insert; the filter
 * never names `_id`, which the store refuses outside mongo, so no id is ever
 * reused under its own tombstone.
 *
 * `toRow` only reads fields and maps a missing one to null, so it does not
 * throw after a Mongo write has committed.
 */
export function githubGigBindingStore(): DualStore {
  store ??= createDualStore({
    name: NAME,
    model: GithubGigBinding,
    pg: pgTableAdapter({
      pool: lazyPool,
      table: 'github_gig_bindings',
      idColumn: 'id',
      columns: ['installation_id', 'owner', 'repo', 'pod_id', 'created_by', 'created_at', 'updated_at'],
      tombstones: true,
    }),
    deletes: 'tombstone',
    releaseKeys: { repo: 'sentinel' },
    filterColumns: { installationId: 'installation_id', owner: 'owner', repo: 'repo' },
    toRow: (doc) => ({
      id: String(doc._id),
      installation_id: doc.installationId ?? null,
      owner: doc.owner ?? null,
      repo: doc.repo ?? null,
      pod_id: hex(doc.podId),
      created_by: hex(doc.createdBy),
      created_at: doc.createdAt ?? null,
      updated_at: doc.updatedAt ?? null,
    }),
    // The plain shape a lean Mongo read returns.
    fromRow: (row) => ({
      _id: new Types.ObjectId(String(row.id)),
      installationId: row.installation_id,
      owner: row.owner,
      repo: row.repo,
      ...(row.pod_id == null ? {} : { podId: new Types.ObjectId(String(row.pod_id)) }),
      ...(row.created_by == null ? {} : { createdBy: new Types.ObjectId(String(row.created_by)) }),
      ...(row.created_at == null ? {} : { createdAt: new Date(row.created_at as string) }),
      ...(row.updated_at == null ? {} : { updatedAt: new Date(row.updated_at as string) }),
    }),
  });
  return store;
}

export type GithubGigBindingKey = { installationId: string; owner: string; repo: string };

const keyFilter = ({ installationId, owner, repo }: GithubGigBindingKey) => ({ installationId, owner, repo });

/**
 * Binds one App installation's repository to a pod, or moves an existing
 * binding to a new pod: an upsert by the unique `(installationId, owner,
 * repo)` key that sets `podId`, and `createdBy` only on the insert. Returns
 * the binding as it is now.
 *
 * mongo makes the pre-step-2 `findOneAndUpdate(key, update, { returnDocument: 'after',
 * upsert: true })` exactly, and returns its (hydrated) document. The helper's
 * mongo path is not used because it adds `.lean()` and `setDefaultsOnInsert`.
 * dual and pg-read make the helper's `findOneAndUpdateWhere` with `upsert`,
 * decided on Mongo: an existing binding changes in one pipeline update that
 * takes the version and the marker, and an absent one (or one whose earlier
 * unbind left a marked document behind) is inserted with a new `_id` at
 * version 1. The filter never names `_id`. pg refuses until step 4 (the
 * helper does), before any write.
 */
export async function upsertGithubGigBinding(
  key: GithubGigBindingKey, podId: Types.ObjectId, createdBy: Types.ObjectId,
): Promise<unknown> {
  const update = { $set: { podId }, $setOnInsert: { createdBy } };
  if (storeMode(NAME) === 'mongo') {
    return GithubGigBinding.findOneAndUpdate(keyFilter(key), update, { returnDocument: 'after', upsert: true });
  }
  return githubGigBindingStore().findOneAndUpdateWhere(keyFilter(key), update, {
    returnDocument: 'after', upsert: true,
  });
}

/**
 * Unbinds one repository. mongo makes the pre-step-2 `deleteOne(key)`
 * exactly (the helper's mongo path would add `pgDeleted: { $ne: true }`).
 * dual and pg-read make the helper's `removeWhere(key)`: mark the document
 * deleted (rewriting `repo` to the sentinel, which frees the key), write the
 * row's tombstone, then delete the document. If the tombstone write fails, the
 * marked document waits for the repair job; a re-bind meanwhile inserts in
 * Mongo at once, and its copy waits behind the old row's key until that
 * repair. pg refuses until step 4 (the helper does).
 */
export async function removeGithubGigBinding(key: GithubGigBindingKey): Promise<void> {
  if (storeMode(NAME) === 'mongo') {
    await GithubGigBinding.deleteOne(keyFilter(key));
    return;
  }
  await githubGigBindingStore().removeWhere(keyFilter(key));
}

type FoundBinding = GithubGigBindingKey & { podId?: unknown; createdBy?: unknown };

/**
 * Every binding on these App installations, and every one this person made. pg
 * has no column filter for the maker, and refuses the unbind until step 4.
 */
export async function findGithubGigBindingsOf(
  { installationIds, createdBy }: { installationIds: string[]; createdBy?: string },
): Promise<FoundBinding[]> {
  const either = [
    ...(installationIds.length ? [{ installationId: { $in: installationIds } }] : []),
    ...(createdBy ? [{ createdBy }] : []),
  ];
  if (!either.length) return [];
  const mode = storeMode(NAME);
  if (mode === 'mongo') return GithubGigBinding.find({ $or: either }).lean() as unknown as Promise<FoundBinding[]>;
  if (mode === 'pg') {
    return installationIds.length
      ? githubGigBindingStore().findWhere({ installationId: { $in: installationIds } }) as unknown as Promise<FoundBinding[]> : [];
  }
  return readAllMongo(githubGigBindingStore(), { $or: either }) as unknown as Promise<FoundBinding[]>;
}

/**
 * The bound pod's binding for one webhook delivery, as `{ _id, podId }` or
 * null. mongo makes the pre-step-2 `findOne(key).select('podId').lean()`.
 *
 * It reads Mongo in mongo, dual and pg-read, and Postgres only in pg. The
 * answer decides whether a delivery is processed and into which pod. pg-read's
 * flag check is a per-process cache, so another process's bind, re-bind or
 * unbind whose copy is in flight or awaiting repair can be invisible to it for
 * a few seconds. A Postgres read lagging a bind would answer "unbound", and
 * the route acknowledges that delivery with 204 and no receipt, so GitHub
 * never retries it; one lagging an unbind or a re-bind would post GitHub
 * activity into a pod that no longer has, or never had, that repository bound.
 * dual and pg-read therefore read Mongo through `findPageMongo` (limit 1),
 * which leaves a marked document out, as every helper read does.
 */
type BoundPod = { _id: unknown; podId?: unknown };

export async function findGithubGigBinding(key: GithubGigBindingKey): Promise<BoundPod | null> {
  const mode = storeMode(NAME);
  if (mode === 'mongo') {
    return GithubGigBinding.findOne(keyFilter(key)).select('podId').lean() as unknown as Promise<BoundPod | null>;
  }
  if (mode === 'pg') {
    return githubGigBindingStore().findOneWhere(keyFilter(key), { fields: ['podId'] }) as Promise<BoundPod | null>;
  }
  const [found] = await githubGigBindingStore().findPageMongo(keyFilter(key), { limit: 1, fields: ['podId'] });
  return (found ?? null) as BoundPod | null;
}

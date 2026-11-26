/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * ADR-034 step 2 for GithubGigBinding on real PostgreSQL: migration 0046, its
 * unique (installation_id, owner, repo) index, CHECK and tombstone columns, and
 * a dual and pg-read bind, re-bind, unbind and re-bind under the same key
 * through the real pgTableAdapter SQL. An unbind leaves a tombstone whose NULL
 * key columns let the re-bind's new row take the same key at once; when the
 * tombstone write fails, the re-bind's copy meets the old row's key (23505)
 * and repair finishes both, with verify clean after. pg mode's read runs the
 * adapter's filtered SELECT.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const mockDb = { pool: null };
jest.mock('../../config/db-pg', () => ({
  pool: { query: (...args) => mockDb.pool.query(...args) },
}));

const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const GithubGigBinding = require('../../models/GithubGigBinding');
const {
  githubGigBindingStore, upsertGithubGigBinding, removeGithubGigBinding, findGithubGigBinding,
} = require('../../repositories/githubGigBindingRepository');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../config/migrations/0046_github_gig_bindings.sql'), 'utf8',
);
const ENV = 'STORE_MODE_GITHUB_GIG_BINDING';
const { ObjectId } = mongoose.Types;
// Obviously fake installation and repository coordinates.
const KEY = { installationId: '1000001', owner: 'example-org', repo: 'example-repo' };
const liveRow = (id, podId, version) => ({
  id, installation_id: KEY.installationId, owner: KEY.owner, repo: KEY.repo, pod_id: podId,
  pg_version: version, pg_deleted: false, stamped: false,
});
const tombstoneRow = (id, version) => ({
  id, installation_id: null, owner: null, repo: null, pod_id: null,
  pg_version: version, pg_deleted: true, stamped: true,
});

real('GithubGigBinding on real PostgreSQL (ADR-034 step 2)', () => {
  let database;

  beforeAll(async () => {
    await setupMongoDb();
    await GithubGigBinding.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await database.pool.query(MIGRATION);
    await GithubGigBinding.deleteMany({});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // Clears the store's 5-second flag cache on an empty collection.
    process.env[ENV] = 'dual';
    await githubGigBindingStore().repair();
    delete process.env[ENV];
  });
  afterEach(async () => {
    delete process.env[ENV];
    jest.restoreAllMocks();
    if (database) await database.close();
  });

  const rows = async () => (await database.pool.query(
    `SELECT id, installation_id, owner, repo, pod_id, pg_version, pg_deleted, deleted_at IS NOT NULL AS stamped
       FROM github_gig_bindings ORDER BY pg_deleted DESC, id`,
  )).rows;
  const raw = () => GithubGigBinding.findOne(KEY).lean();

  it('0046 reruns as a no-op; the key is unique, a live row needs it, tombstones hold none', async () => {
    await database.pool.query(MIGRATION);
    const { rows: indexes } = await database.pool.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema()
        AND tablename = 'github_gig_bindings' ORDER BY indexname`,
    );
    expect(indexes.map((r) => r.indexname)).toEqual([
      'github_gig_bindings_deleted', 'github_gig_bindings_key', 'github_gig_bindings_pkey',
    ]);
    expect(indexes[0].indexdef).toMatch(/INDEX .* \(deleted_at\) WHERE pg_deleted/);
    expect(indexes[1].indexdef).toMatch(/UNIQUE INDEX .* \(installation_id, owner, repo\)$/);
    const insert = (id, installationId, owner, repo) => database.pool.query(
      'INSERT INTO github_gig_bindings (id, installation_id, owner, repo, pg_version) VALUES ($1, $2, $3, $4, 1)',
      [id, installationId, owner, repo],
    );
    await insert('a', KEY.installationId, KEY.owner, KEY.repo);
    await expect(insert('b', KEY.installationId, KEY.owner, KEY.repo)).rejects.toMatchObject({ code: '23505' });
    // Another repository of the same installation, and the same repository of another one.
    await insert('c', KEY.installationId, KEY.owner, 'other-repo');
    await insert('d', '1000002', KEY.owner, KEY.repo);
    // A live row needs every key column; a tombstone has none, and any number of them coexist.
    await expect(insert('e', KEY.installationId, KEY.owner, null)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('f', null, KEY.owner, KEY.repo)).rejects.toMatchObject({ code: '23514' });
    await database.pool.query(
      `INSERT INTO github_gig_bindings (id, pg_version, pg_deleted, deleted_at)
        VALUES ($1, 2, true, now()), ($2, 2, true, now())`,
      ['g', 'h'],
    );
  });

  it.each(['dual', 'pg-read'])('%s: bind, re-bind, unbind, re-bind under the same key; verify agrees', async (mode) => {
    process.env[ENV] = mode;
    const firstPod = new ObjectId();
    const secondPod = new ObjectId();
    const admin = new ObjectId();
    // Racing first binds make one binding.
    await Promise.all([firstPod, firstPod, firstPod].map((podId) => upsertGithubGigBinding(KEY, podId, admin)));
    expect(await GithubGigBinding.countDocuments({})).toBe(1);
    // The race's losers apply their change onto the winner, each at its own version.
    const first = await raw();
    expect(first.pgVersion).toBe(3);
    await upsertGithubGigBinding(KEY, secondPod, admin);
    expect(await rows()).toEqual([liveRow(String(first._id), String(secondPod), 4)]);

    await removeGithubGigBinding(KEY);
    expect(await rows()).toEqual([tombstoneRow(String(first._id), 5)]);

    await upsertGithubGigBinding(KEY, firstPod, admin);
    const second = await raw();
    expect(String(second._id)).not.toBe(String(first._id));
    expect(second.pgPending).toBeUndefined();
    expect(await rows()).toEqual([
      tombstoneRow(String(first._id), 5), liveRow(String(second._id), String(firstPod), 1),
    ]);
    expect(String((await findGithubGigBinding(KEY)).podId)).toBe(String(firstPod));
    const verified = await githubGigBindingStore().verify();
    expect(verified).toMatchObject({
      mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
    });
    expect(verified.checksumPg).toBe(verified.checksumMongo);
  });

  it('dual: tombstone write fails, re-bind inserts (its copy meets 23505), repair, verify clean', async () => {
    process.env[ENV] = 'dual';
    const podId = new ObjectId();
    await upsertGithubGigBinding(KEY, podId, new ObjectId());
    const first = await raw();
    const query = database.pool.query.bind(database.pool);
    let failedOnce = false;
    jest.spyOn(database.pool, 'query').mockImplementation((sql, params) => {
      if (!failedOnce && /pg_deleted, deleted_at\)\s+VALUES/.test(sql)) {
        failedOnce = true;
        return Promise.reject(new Error('tombstone write failed'));
      }
      return query(sql, params);
    });
    await removeGithubGigBinding(KEY);
    expect(failedOnce).toBe(true);

    await upsertGithubGigBinding(KEY, podId, new ObjectId());
    const second = await raw();
    expect(second.pgPending).toBe(1);
    expect(await rows()).toEqual([liveRow(String(first._id), String(podId), 1)]);

    const store = githubGigBindingStore();
    const passes = [await store.repair()];
    if (passes[0].failed) passes.push(await store.repair());
    expect(passes.reduce((sum, p) => sum + p.deleted, 0)).toBe(1);
    expect(passes.reduce((sum, p) => sum + p.copied, 0)).toBe(1);
    expect(passes[passes.length - 1].failed).toBe(0);
    expect(await rows()).toEqual([tombstoneRow(String(first._id), 2), liveRow(String(second._id), String(podId), 1)]);
    expect(await store.verify()).toMatchObject({
      mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
    });
  });

  it('pg: the read is the adapter\'s filtered SELECT, live rows only', async () => {
    process.env[ENV] = 'dual';
    const podId = new ObjectId();
    await upsertGithubGigBinding(KEY, podId, new ObjectId());
    const doc = await raw();
    await upsertGithubGigBinding({ ...KEY, repo: 'gone-repo' }, new ObjectId(), new ObjectId());
    await removeGithubGigBinding({ ...KEY, repo: 'gone-repo' });
    process.env[ENV] = 'pg';
    expect(await findGithubGigBinding(KEY)).toEqual({ _id: doc._id, podId });
    expect(await findGithubGigBinding({ ...KEY, repo: 'gone-repo' })).toBeNull();
  });
});

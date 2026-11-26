/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * ADR-034 step 2 for OnboardingSilenceEpisode on real PostgreSQL: migration
 * 0047, its partial unique (user_id, pod_id) WHERE status = 'open' index, its
 * CHECKs and tombstone columns, and a dual and pg-read episode life (open,
 * absorb, alert, resolve, re-arm) and purge through the real pgTableAdapter
 * SQL. The purge leaves one tombstone per episode; a tombstone write that
 * fails mid-purge leaves a marked document repair finishes; a resolve whose
 * copy fails leaves the stale open row holding the key, so the re-armed
 * episode's copy meets 23505 until repair, with verify clean after.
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
const OnboardingSilenceEpisode = require('../../models/OnboardingSilenceEpisode');
const repo = require('../../repositories/onboardingSilenceEpisodeRepository');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../config/migrations/0047_onboarding_silence_episodes.sql'), 'utf8',
);
const ENV = 'STORE_MODE_ONBOARDING_SILENCE_EPISODE';
const { ObjectId } = mongoose.Types;
const MINUTE = 60 * 1000;
const NOW = new Date('2026-08-15T12:00:00Z');
const TYPED_AT = new Date(NOW.getTime() - 30 * MINUTE);
const fields = (over = {}) => ({
  userId: String(new ObjectId()),
  username: 'newcomer',
  podId: String(new ObjectId()),
  podName: 'My Workspace',
  firstMessageId: '101',
  firstTypedAt: TYPED_AT,
  accountAgeMinutes: 12,
  messageCount: 1,
  status: 'open',
  detectedAt: NOW,
  eventSnapshot: {
    total: 1, byStatus: { delivered: 1 }, targets: ['scout/default'], noneEnqueued: false, runsStarted: 0,
  },
  ...over,
});

real('OnboardingSilenceEpisode on real PostgreSQL (ADR-034 step 2)', () => {
  let database;

  beforeAll(async () => {
    await setupMongoDb();
    await OnboardingSilenceEpisode.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await database.pool.query(MIGRATION);
    await OnboardingSilenceEpisode.deleteMany({});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // Clears the store's 5-second flag cache on an empty collection.
    process.env[ENV] = 'dual';
    await repo.onboardingSilenceEpisodeStore().repair();
    delete process.env[ENV];
  });
  afterEach(async () => {
    delete process.env[ENV];
    jest.restoreAllMocks();
    if (database) await database.close();
  });

  const rows = async () => (await database.pool.query(
    `SELECT id, user_id, pod_id, status, outcome, message_count, event_snapshot, pg_version, pg_deleted,
            deleted_at IS NOT NULL AS stamped
       FROM onboarding_silence_episodes ORDER BY id`,
  )).rows;
  const row = async (id) => (await rows()).find((r) => r.id === String(id));
  const tombstone = (id, version) => ({
    id: String(id), user_id: null, pod_id: null, status: null, outcome: null, message_count: null,
    event_snapshot: null, pg_version: version, pg_deleted: true, stamped: true,
  });
  const raw = (id) => OnboardingSilenceEpisode.findById(id).lean();

  it('0047 reruns as a no-op; one open episode per pair, the CHECKs hold, tombstones hold no key', async () => {
    await database.pool.query(MIGRATION);
    const { rows: indexes } = await database.pool.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema()
        AND tablename = 'onboarding_silence_episodes' ORDER BY indexname`,
    );
    expect(indexes.map((r) => r.indexname)).toEqual([
      'onboarding_silence_episodes_deleted', 'onboarding_silence_episodes_open', 'onboarding_silence_episodes_pkey',
    ]);
    expect(indexes[0].indexdef).toMatch(/INDEX .* \(deleted_at\) WHERE pg_deleted/);
    expect(indexes[1].indexdef).toMatch(/UNIQUE INDEX .* \(user_id, pod_id\) WHERE \(status = 'open'::text\)/);
    const insert = (id, over = {}) => {
      const values = {
        user_id: 'u1', pod_id: 'p1', first_message_id: '1', first_typed_at: TYPED_AT, account_age_minutes: 3,
        detected_at: NOW, status: 'open', outcome: null, ...over,
      };
      const columns = Object.keys(values);
      return database.pool.query(
        `INSERT INTO onboarding_silence_episodes (id, ${columns.join(', ')}, pg_version)
          VALUES ($1, ${columns.map((_, i) => `$${i + 2}`).join(', ')}, 1)`,
        [id, ...Object.values(values)],
      );
    };
    await insert('a');
    await expect(insert('b')).rejects.toMatchObject({ code: '23505' });
    // A resolved episode for the pair, and an open one for another pod or user, coexist.
    await insert('c', { status: 'resolved', outcome: 'answered' });
    await insert('d', { pod_id: 'p2' });
    await insert('e', { user_id: 'u2' });
    // A live row needs its required fields, and the enums hold.
    await expect(insert('f', { user_id: null, pod_id: 'p3' })).rejects.toMatchObject({ code: '23514' });
    await expect(insert('g', { first_typed_at: null, pod_id: 'p4' })).rejects.toMatchObject({ code: '23514' });
    await expect(insert('h', { status: 'closed', pod_id: 'p5' })).rejects.toMatchObject({ code: '23514' });
    await expect(insert('i', { outcome: 'ignored', pod_id: 'p6' })).rejects.toMatchObject({ code: '23514' });
    await database.pool.query(
      `INSERT INTO onboarding_silence_episodes (id, pg_version, pg_deleted, deleted_at)
        VALUES ($1, 2, true, now()), ($2, 2, true, now())`,
      ['j', 'k'],
    );
  });

  it.each(['dual', 'pg-read'])('%s: open, absorb, alert, resolve, re-arm, then purge; verify agrees', async (mode) => {
    process.env[ENV] = mode;
    const store = repo.onboardingSilenceEpisodeStore();
    const f = fields();
    const created = await repo.openEpisode(f);
    // Racing opens of the same pair lose on Mongo's index before any copy.
    const racers = await Promise.allSettled([1, 2, 3].map(() => repo.openEpisode(fields({ userId: f.userId, podId: f.podId }))));
    expect(racers.every((r) => r.status === 'rejected' && r.reason.code === 11000)).toBe(true);
    expect(await row(created._id)).toMatchObject({
      user_id: f.userId, pod_id: f.podId, status: 'open', message_count: 1, event_snapshot: f.eventSnapshot,
      pg_version: 1, pg_deleted: false,
    });

    const later = new Date(TYPED_AT.getTime() + MINUTE);
    expect(await repo.absorbIntoOpenEpisode({ episodeId: created._id, messageId: '102', typedAt: later })).toBe(true);
    expect(await repo.absorbIntoOpenEpisode({ episodeId: created._id, messageId: '102', typedAt: later })).toBe(false);
    await repo.markEpisodeAlertSent(String(created._id), NOW);
    await repo.resolveEpisode(created._id, { outcome: 'answered', resolvedAt: NOW, resolutionLagSeconds: 45 });
    expect(await row(created._id)).toMatchObject({
      status: 'resolved', outcome: 'answered', message_count: 2, pg_version: 4,
    });
    const again = await repo.openEpisode(fields({ userId: f.userId, podId: f.podId, firstMessageId: '200' }));
    const other = await repo.openEpisode(fields());
    await repo.markEpisodesCollapsedIntoRollup([String(again._id), String(other._id)], NOW);
    expect(await row(again._id)).toMatchObject({ status: 'open', pg_version: 2 });
    let verified = await store.verify();
    expect(verified).toMatchObject({
      mongo: 3, pg: 3, missing: 0, differs: 0, extra: 0, tombstones: 0,
    });
    expect(verified.checksumPg).toBe(verified.checksumMongo);

    expect(await repo.countEpisodesForPurge({ podId: f.podId })).toBe(2);
    expect(await repo.removeEpisodesForPurge({ podId: f.podId })).toBe(2);
    expect(await row(created._id)).toEqual(tombstone(created._id, 5));
    expect(await row(again._id)).toEqual(tombstone(again._id, 3));
    // A late copy of a purged episode (the adapter's version-guarded upsert) is refused by its tombstone.
    const { pgTableAdapter } = require('../../repositories/dualStore'); // eslint-disable-line global-require
    const adapter = pgTableAdapter({
      pool: database.pool,
      table: 'onboarding_silence_episodes',
      idColumn: 'id',
      columns: ['user_id', 'pod_id', 'first_message_id', 'first_typed_at', 'account_age_minutes', 'detected_at', 'status'],
      tombstones: true,
    });
    expect(await adapter.upsert({
      id: String(created._id),
      user_id: f.userId,
      pod_id: f.podId,
      first_message_id: '101',
      first_typed_at: TYPED_AT,
      account_age_minutes: 12,
      detected_at: NOW,
      status: 'open',
    }, 4)).toBe(false);
    expect(await row(created._id)).toEqual(tombstone(created._id, 5));
    verified = await store.verify();
    expect(verified).toMatchObject({
      mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 2,
    });
    expect(verified.checksumPg).toBe(verified.checksumMongo);
  });

  it('dual: a tombstone write fails mid-purge; that episode stays marked until repair', async () => {
    process.env[ENV] = 'dual';
    const userId = new ObjectId();
    const episodes = [];
    for (const m of ['1', '2', '3']) {
      // eslint-disable-next-line no-await-in-loop -- _id order is creation order
      episodes.push(await repo.openEpisode(fields({ userId: String(userId), firstMessageId: m })));
    }
    const query = database.pool.query.bind(database.pool);
    let tombstoneWrites = 0;
    jest.spyOn(database.pool, 'query').mockImplementation((sql, params) => {
      if (/pg_deleted, deleted_at\)\s+VALUES/.test(sql)) {
        tombstoneWrites += 1;
        if (tombstoneWrites === 2) return Promise.reject(new Error('tombstone write failed'));
      }
      return query(sql, params);
    });
    expect(await repo.removeEpisodesForPurge({ userId })).toBe(3);
    const [first, second, third] = episodes.map((e) => e._id);
    expect(await raw(second)).toMatchObject({ pgDeleted: true, pgPending: 2 });
    expect(await row(second)).toMatchObject({ pg_deleted: false, status: 'open' });
    expect(await row(first)).toEqual(tombstone(first, 2));
    expect(await row(third)).toEqual(tombstone(third, 2));

    const store = repo.onboardingSilenceEpisodeStore();
    expect(await store.repair()).toMatchObject({ deleted: 1, failed: 0 });
    expect(await raw(second)).toBeNull();
    expect(await row(second)).toEqual(tombstone(second, 2));
    expect(await store.verify()).toMatchObject({
      mongo: 0, pg: 0, missing: 0, differs: 0, extra: 0, tombstones: 3,
    });
  });

  it('dual: a resolve copy fails; the re-armed episode\'s copy meets 23505; repair converges', async () => {
    process.env[ENV] = 'dual';
    const f = fields();
    const first = await repo.openEpisode(f);
    const query = database.pool.query.bind(database.pool);
    let failedOnce = false;
    jest.spyOn(database.pool, 'query').mockImplementation((sql, params) => {
      if (!failedOnce && /^INSERT INTO onboarding_silence_episodes/.test(sql.trim())
        && !/pg_deleted, deleted_at\)\s+VALUES/.test(sql)) {
        failedOnce = true;
        return Promise.reject(new Error('copy failed'));
      }
      return query(sql, params);
    });
    await repo.resolveEpisode(first._id, { outcome: 'answered', resolvedAt: NOW, resolutionLagSeconds: 30 });
    expect(failedOnce).toBe(true);
    expect(await row(first._id)).toMatchObject({ status: 'open', pg_version: 1 });
    const second = await repo.openEpisode(fields({ userId: f.userId, podId: f.podId, firstMessageId: '300' }));
    expect(await raw(second._id)).toMatchObject({ pgPending: 1 });
    expect(await row(second._id)).toBeUndefined();

    const store = repo.onboardingSilenceEpisodeStore();
    const passes = [await store.repair()];
    if (passes[0].failed) passes.push(await store.repair());
    expect(passes.reduce((sum, p) => sum + p.copied, 0)).toBe(2);
    expect(passes[passes.length - 1].failed).toBe(0);
    expect(await row(first._id)).toMatchObject({ status: 'resolved', pg_version: 2 });
    expect(await row(second._id)).toMatchObject({ status: 'open', pg_version: 1 });
    expect(await store.verify()).toMatchObject({ mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0 });
  });
});

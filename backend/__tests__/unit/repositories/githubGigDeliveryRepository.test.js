/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
// ADR-034 step 2 for the GitHub webhook replay receipt. The repository's
// Postgres table is the in-memory tombstone adapter here; Mongo is real, so
// claims meet the production unique indexes on deliveryId and (partial) bodyHash.
const mockPg = { current: null, options: null, storeOptions: null };
jest.mock('../../../repositories/dualStore', () => {
  const actual = jest.requireActual('../../../repositories/dualStore');
  const forward = (method) => (...args) => mockPg.current[method](...args);
  return {
    ...actual,
    createDualStore: (options) => {
      mockPg.storeOptions = options;
      return actual.createDualStore(options);
    },
    pgTableAdapter: (options) => {
      mockPg.options = options;
      return {
        tombstones: options.tombstones === true,
        presenceColumns: [],
        ...Object.fromEntries(['upsert', 'remove', 'replace', 'removeAt', 'get', 'getAny', 'scan', 'findWhere']
          .map((m) => [m, forward(m)])),
      };
    },
  };
});
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const GithubGigDelivery = require('../../../models/GithubGigDelivery');
const {
  githubGigDeliveryStore, claimGithubGigDelivery, releaseGithubGigDelivery,
  finishGithubGigDelivery, noteGithubGigTasksDone, takeUnfinishedGithubGigDelivery,
} = require('../../../repositories/githubGigDeliveryRepository');
const { setupMongoDb, closeMongoDb } = require('../../utils/testUtils');
const { fakePg } = require('../../utils/fakePgAdapter');

const ENV = 'STORE_MODE_GITHUB_GIG_DELIVERY';
let counter = 0;
// Obviously fake delivery ids and bodies: no real GitHub delivery.
const fakeDelivery = () => {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
};
const hashOf = (text) => crypto.createHash('sha256').update(text).digest('hex');
const fakeHash = () => hashOf(`body-${fakeDelivery()}`);
const START = new Date('2026-05-04T03:00:00Z');
const minutesOn = (minutes) => new Date(+START + minutes * 60 * 1000);
const fakeWork = (startedAt = START) => ({
  podId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  eventType: 'issues', payload: { action: 'opened' },
  location: { installationId: '123', owner: 'example-org', repo: 'example-repo', number: '7' },
  receivedAt: START, startedAt, tries: 0,
});

describe('github gig delivery repository (ADR-034 step 2, tombstone deletes)', () => {
  beforeAll(async () => {
    await setupMongoDb();
    await GithubGigDelivery.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await GithubGigDelivery.deleteMany({});
    mockPg.current = fakePg({ tombstones: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // The store's 5-second flag cache outlives a test; a repair pass on an
    // empty collection resets it, so each test starts unflagged.
    process.env[ENV] = 'dual';
    await githubGigDeliveryStore().repair();
    delete process.env[ENV];
    mockPg.current.calls.length = 0;
  });
  afterEach(() => {
    delete process.env[ENV];
    jest.restoreAllMocks();
  });

  const raw = (deliveryId) => GithubGigDelivery.findOne({ deliveryId }).lean();
  const upserts = () => mockPg.current.calls.filter((call) => call === 'upsert').length;
  const liveRows = () => [...mockPg.current.rows.values()].filter((entry) => !entry.deleted);
  const tombstones = () => [...mockPg.current.rows.entries()].filter(([, entry]) => entry.deleted);

  it('declares a tombstone store over the table, releasing both unique keys', () => {
    githubGigDeliveryStore();
    expect(mockPg.options).toMatchObject({ table: 'github_gig_deliveries', idColumn: 'id', tombstones: true });
    expect(mockPg.storeOptions.deletes).toBe('tombstone');
    expect(mockPg.storeOptions.releaseKeys).toEqual({ deliveryId: 'sentinel', bodyHash: 'unset' });
    expect(mockPg.storeOptions.allowDeletes).toBeUndefined();
  });

  it('names the columns 0045 creates, with the tombstone columns and both unique indexes', () => {
    githubGigDeliveryStore();
    const sql = fs.readFileSync(
      path.join(__dirname, '../../../config/migrations/0045_github_gig_deliveries.sql'), 'utf8',
    );
    const created = [...sql.matchAll(/^\s+([a-z_]+) (?:TEXT|INTEGER|TIMESTAMPTZ|BOOLEAN)/gm)].map((m) => m[1]);
    expect([mockPg.options.idColumn, ...mockPg.options.columns, 'pg_version', 'pg_deleted', 'deleted_at'].sort())
      .toEqual(created.sort());
    expect(sql).toMatch(/pg_deleted BOOLEAN NOT NULL DEFAULT false/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS \w+\s+ON github_gig_deliveries \(delivery_id\);/);
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS \w+\s+ON github_gig_deliveries \(body_hash\) WHERE body_hash IS NOT NULL;/,
    );
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS \w+\s+ON github_gig_deliveries \(deleted_at\) WHERE pg_deleted;/);
  });

  describe('mongo (the default)', () => {
    it('makes the pre-step-2 create and deleteOne, with no markers and no Postgres call', async () => {
      const createArgs = [];
      const deleteArgs = [];
      const { create, deleteOne } = GithubGigDelivery;
      jest.spyOn(GithubGigDelivery, 'create').mockImplementation(function record(...args) {
        createArgs.push(args.map((arg) => ({ ...arg })));
        return create.apply(this, args);
      });
      jest.spyOn(GithubGigDelivery, 'deleteOne').mockImplementation(function record(...args) {
        deleteArgs.push(args.map((arg) => ({ ...arg })));
        return deleteOne.apply(this, args);
      });
      const findOneAndUpdate = jest.spyOn(GithubGigDelivery, 'findOneAndUpdate');
      const deliveryId = fakeDelivery();
      const bodyHash = fakeHash();
      const work = fakeWork();

      expect(await claimGithubGigDelivery(deliveryId, bodyHash, work)).toBe(true);
      expect(createArgs).toEqual([[{ deliveryId, bodyHash, work }]]);
      const doc = await raw(deliveryId);
      expect(doc).toMatchObject({ deliveryId, bodyHash });
      expect(doc.pgVersion).toBeUndefined();
      expect(doc.pgPending).toBeUndefined();

      // A redelivery (same id) and a replay under a new id (same body) are both duplicates.
      expect(await claimGithubGigDelivery(deliveryId, fakeHash())).toBe(false);
      expect(await claimGithubGigDelivery(fakeDelivery(), bodyHash)).toBe(false);
      expect(await GithubGigDelivery.countDocuments({})).toBe(1);

      await releaseGithubGigDelivery(deliveryId);
      expect(deleteArgs).toEqual([[{ deliveryId }]]);
      expect(findOneAndUpdate).not.toHaveBeenCalled();
      expect(await GithubGigDelivery.countDocuments({})).toBe(0);
      expect(await claimGithubGigDelivery(deliveryId, bodyHash)).toBe(true);
      expect(mockPg.current.calls).toEqual([]);
    });

    it('passes through a claim error that is not a duplicate key', async () => {
      jest.spyOn(GithubGigDelivery, 'create').mockRejectedValueOnce(new Error('mongo down'));
      await expect(claimGithubGigDelivery(fakeDelivery(), fakeHash())).rejects.toThrow('mongo down');
    });
  });

  describe.each(['mongo', 'dual', 'pg-read'])('what an event asks for, in %s', (mode) => {
    beforeEach(() => { process.env[ENV] = mode; });

    it('is kept with the receipt until it is done, and stays out of Postgres', async () => {
      const deliveryId = fakeDelivery();
      await claimGithubGigDelivery(deliveryId, fakeHash(), fakeWork());
      expect((await raw(deliveryId)).work).toEqual(fakeWork());
      await finishGithubGigDelivery(deliveryId);
      expect(await raw(deliveryId)).not.toHaveProperty('work');
      expect(await takeUnfinishedGithubGigDelivery(minutesOn(60), minutesOn(60))).toBeNull();
      // The receipt itself stays.
      expect(await claimGithubGigDelivery(deliveryId, fakeHash(), fakeWork())).toBe(false);
      expect(JSON.stringify([...mockPg.current.rows.values()])).not.toContain('example-repo');
      if (mode !== 'mongo') {
        expect(await githubGigDeliveryStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
      }
    });

    it('says when its tasks are finished, to the next run and not to Postgres', async () => {
      const deliveryId = fakeDelivery();
      await claimGithubGigDelivery(deliveryId, fakeHash(), fakeWork());
      await noteGithubGigTasksDone(deliveryId);
      expect(await takeUnfinishedGithubGigDelivery(minutesOn(1), minutesOn(3)))
        .toMatchObject({ deliveryId, work: { tasksDone: true, tries: 1 } });
      expect(JSON.stringify([...mockPg.current.rows.values()])).not.toContain('tasksDone');
      // A run that another one overtook doesn't give a done event work again.
      await finishGithubGigDelivery(deliveryId);
      await noteGithubGigTasksDone(deliveryId);
      expect(await raw(deliveryId)).not.toHaveProperty('work');
      if (mode !== 'mongo') {
        expect(await githubGigDeliveryStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
      }
    });

    it('is taken by one of many, the longest waiting first, and by none before its time', async () => {
      const newer = fakeDelivery();
      const older = fakeDelivery();
      await claimGithubGigDelivery(newer, fakeHash(), fakeWork(minutesOn(1)));
      await claimGithubGigDelivery(older, fakeHash(), fakeWork());
      const take = (at) => takeUnfinishedGithubGigDelivery(minutesOn(at - 2), minutesOn(at));
      expect(await take(2)).toBeNull();
      expect(await take(3)).toMatchObject({ deliveryId: older, work: { ...fakeWork(), startedAt: minutesOn(3), tries: 1 } });
      const taken = await Promise.all([take(4), take(4), take(4)]);
      expect(taken.filter(Boolean)).toEqual([expect.objectContaining({ deliveryId: newer })]);
      expect(await take(6)).toMatchObject({ deliveryId: older, work: { receivedAt: START, tries: 2 } });
    });
  });

  it("isn't taken from a released receipt that waits for its tombstone", async () => {
    process.env[ENV] = 'dual';
    const deliveryId = fakeDelivery();
    await claimGithubGigDelivery(deliveryId, fakeHash(), fakeWork());
    mockPg.current.failNext('remove');
    await releaseGithubGigDelivery(deliveryId);
    expect(await GithubGigDelivery.countDocuments({ pgDeleted: true })).toBe(1);
    expect(await takeUnfinishedGithubGigDelivery(minutesOn(60), minutesOn(60))).toBeNull();
  });

  describe.each(['dual', 'pg-read'])('%s', (mode) => {
    beforeEach(() => { process.env[ENV] = mode; });

    it('claims, refuses both duplicates, and copies only the claim', async () => {
      const deliveryId = fakeDelivery();
      const bodyHash = fakeHash();
      expect(await claimGithubGigDelivery(deliveryId, bodyHash)).toBe(true);
      const doc = await raw(deliveryId);
      expect(doc).toMatchObject({ deliveryId, bodyHash, pgVersion: 1 });
      expect(doc.pgPending).toBeUndefined();

      expect(await claimGithubGigDelivery(deliveryId, fakeHash())).toBe(false);
      expect(await claimGithubGigDelivery(fakeDelivery(), bodyHash)).toBe(false);
      expect(await GithubGigDelivery.countDocuments({})).toBe(1);
      expect(upserts()).toBe(1);
      expect(mockPg.current.rows.get(String(doc._id))).toEqual({
        row: {
          id: String(doc._id), delivery_id: deliveryId, body_hash: bodyHash, created_at: doc.createdAt,
        },
        version: 1,
      });
      expect(await githubGigDeliveryStore().verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 0,
      });
    });

    it('racing claims of one delivery, or one body under new ids, take the receipt once', async () => {
      const deliveryId = fakeDelivery();
      const sameId = await Promise.all(Array.from({ length: 6 }, () => claimGithubGigDelivery(deliveryId, fakeHash())));
      expect(sameId.filter(Boolean)).toHaveLength(1);
      const bodyHash = fakeHash();
      const sameBody = await Promise.all(Array.from({ length: 6 }, () => claimGithubGigDelivery(
        fakeDelivery(), bodyHash,
      )));
      expect(sameBody.filter(Boolean)).toHaveLength(1);
      expect(await GithubGigDelivery.countDocuments({})).toBe(2);
      expect(mockPg.current.rows.size).toBe(2);
      expect(await githubGigDeliveryStore().verify()).toMatchObject({
        mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0,
      });
    });

    it('a release leaves a tombstone at the delete\'s version, and a redelivery claims a new live row', async () => {
      const deliveryId = fakeDelivery();
      const bodyHash = fakeHash();
      await claimGithubGigDelivery(deliveryId, bodyHash);
      const first = await raw(deliveryId);
      await releaseGithubGigDelivery(deliveryId);
      expect(await GithubGigDelivery.countDocuments({})).toBe(0);
      expect(mockPg.current.rows.get(String(first._id))).toEqual({
        row: { id: String(first._id) }, version: 2, deleted: true,
      });
      expect(liveRows()).toHaveLength(0);

      expect(await claimGithubGigDelivery(deliveryId, bodyHash)).toBe(true);
      const second = await raw(deliveryId);
      expect(String(second._id)).not.toBe(String(first._id));
      expect(mockPg.current.live(String(second._id))).toMatchObject({
        row: { delivery_id: deliveryId, body_hash: bodyHash }, version: 1,
      });
      expect(await githubGigDeliveryStore().verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
      });
    });

    it('a late copy of a released receipt is refused by its tombstone', async () => {
      const deliveryId = fakeDelivery();
      await claimGithubGigDelivery(deliveryId, fakeHash());
      const doc = await raw(deliveryId);
      await releaseGithubGigDelivery(deliveryId);
      // A copy at the claim's version, landing after the release (a held dual copy or a backfill).
      expect(await mockPg.current.upsert({ id: String(doc._id), delivery_id: deliveryId }, 1)).toBe(false);
      expect(mockPg.current.rows.get(String(doc._id))).toMatchObject({ deleted: true, version: 2 });
      expect(await githubGigDeliveryStore().verify()).toMatchObject({ extra: 0, tombstones: 1 });
    });

    it('a release of a delivery that holds no receipt deletes nothing', async () => {
      await releaseGithubGigDelivery(fakeDelivery());
      expect(mockPg.current.calls.filter((call) => call === 'remove')).toEqual([]);
    });

    it('I7: tombstone write fails; receipt marked, keys freed; redelivery claims; repair finishes', async () => {
      const deliveryId = fakeDelivery();
      const bodyHash = fakeHash();
      await claimGithubGigDelivery(deliveryId, bodyHash);
      const first = await raw(deliveryId);
      mockPg.current.failNext('remove');
      await releaseGithubGigDelivery(deliveryId);
      const marked = await GithubGigDelivery.findById(first._id).lean();
      expect(marked).toMatchObject({
        pgDeleted: true, pgPending: 2, deliveryId: `\0deleted:${String(first._id)}`,
      });
      expect(marked).not.toHaveProperty('bodyHash');
      expect(mockPg.current.live(String(first._id))).toBeDefined();

      // No 11000 from the marked document: the redelivery is claimed and processed.
      expect(await claimGithubGigDelivery(deliveryId, bodyHash)).toBe(true);
      const second = await raw(deliveryId);
      expect(String(second._id)).not.toBe(String(first._id));
      // And the same body under yet another id is still refused by the new receipt.
      expect(await claimGithubGigDelivery(fakeDelivery(), bodyHash)).toBe(false);

      expect(await githubGigDeliveryStore().repair()).toMatchObject({ deleted: 1, failed: 0 });
      expect(await GithubGigDelivery.findById(first._id).lean()).toBeNull();
      expect(mockPg.current.rows.get(String(first._id))).toMatchObject({ deleted: true, version: 2 });
      expect(await githubGigDeliveryStore().verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
      });
    });

    it('a failed copy after a claim still claims, marked for repair; a redelivery is a duplicate', async () => {
      const deliveryId = fakeDelivery();
      const bodyHash = fakeHash();
      mockPg.current.failNext('upsert');
      expect(await claimGithubGigDelivery(deliveryId, bodyHash)).toBe(true);
      expect(await raw(deliveryId)).toMatchObject({ pgVersion: 1, pgPending: 1 });
      expect(mockPg.current.rows.size).toBe(0);
      expect(await claimGithubGigDelivery(deliveryId, bodyHash)).toBe(false);

      expect(await githubGigDeliveryStore().repair()).toMatchObject({ copied: 1, failed: 0 });
      expect((await raw(deliveryId)).pgPending).toBeUndefined();
      expect(await githubGigDeliveryStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    });

    it('a Postgres that throws on every call never loses or doubles a claim', async () => {
      const deliveryId = fakeDelivery();
      mockPg.current.failNext('upsert', 100);
      mockPg.current.failNext('get', 100);
      const outcomes = await Promise.all(Array.from({ length: 5 }, () => claimGithubGigDelivery(
        deliveryId, fakeHash(),
      )));
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(await GithubGigDelivery.countDocuments({})).toBe(1);
    });

    it('backfill copies receipts written before dual, a pre-hashing one with a NULL body_hash', async () => {
      const deliveryId = fakeDelivery();
      delete process.env[ENV];
      await claimGithubGigDelivery(deliveryId, fakeHash());
      process.env[ENV] = mode;
      // A receipt from before body hashing, written directly: no bodyHash, no timestamps.
      const old = fakeDelivery();
      await GithubGigDelivery.collection.insertOne({ deliveryId: old });
      const store = githubGigDeliveryStore();
      expect(await store.verify()).toMatchObject({ mongo: 2, pg: 0, missing: 2 });
      expect(await store.backfill({ dryRun: false })).toMatchObject({ scanned: 2, inserted: 2 });
      const oldDoc = await raw(old);
      expect(mockPg.current.rows.get(String(oldDoc._id))).toEqual({
        row: {
          id: String(oldDoc._id), delivery_id: old, body_hash: null, created_at: null,
        },
        version: 0,
      });
      expect(await store.verify()).toMatchObject({
        mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0,
      });
      // A backfilled receipt is still a duplicate, and its release tombstones it.
      expect(await claimGithubGigDelivery(deliveryId, fakeHash())).toBe(false);
      await releaseGithubGigDelivery(old);
      expect(mockPg.current.rows.get(String(oldDoc._id))).toMatchObject({ deleted: true, version: 1 });
      expect(await store.verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, extra: 0, tombstones: 1,
      });
    });

    it('refuses a caller-chosen _id, so no id is reused under its own tombstone', async () => {
      const store = githubGigDeliveryStore();
      await expect(store.create({ _id: '0123456789abcdef01234567', deliveryId: fakeDelivery(), bodyHash: fakeHash() }))
        .rejects.toThrow(/refuses a caller-chosen _id/);
      expect(await GithubGigDelivery.countDocuments({})).toBe(0);
    });
  });

  it('pg: a claim and a release refuse until step 4, before any write', async () => {
    process.env[ENV] = 'pg';
    const deliveryId = fakeDelivery();
    const refused = /not supported in pg mode until step 4/;
    await expect(claimGithubGigDelivery(deliveryId, fakeHash())).rejects.toThrow(refused);
    await expect(releaseGithubGigDelivery(deliveryId)).rejects.toThrow(refused);
    expect(await GithubGigDelivery.countDocuments({})).toBe(0);
    expect(mockPg.current.calls).toEqual([]);
  });
});

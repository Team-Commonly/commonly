/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
// ADR-034 step 2 for the onboarding-silence episode. The repository's Postgres
// table is the in-memory tombstone adapter here, with the table's partial
// unique (user_id, pod_id) WHERE status = 'open' index added on top (a live
// open row that takes another live open row's pair throws 23505, as the real
// index does); Mongo is real, so writes meet the production partial unique
// index.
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
const mongoose = require('mongoose');
const OnboardingSilenceEpisode = require('../../../models/OnboardingSilenceEpisode');
const repo = require('../../../repositories/onboardingSilenceEpisodeRepository');
const { setupMongoDb, closeMongoDb } = require('../../utils/testUtils');
const { fakePg } = require('../../utils/fakePgAdapter');

const { onboardingSilenceEpisodeStore } = repo;
const ENV = 'STORE_MODE_ONBOARDING_SILENCE_EPISODE';
const { ObjectId } = mongoose.Types;
const MINUTE = 60 * 1000;
const NOW = new Date('2026-08-15T12:00:00Z');
const TYPED_AT = new Date(NOW.getTime() - 30 * MINUTE);
const SNAPSHOT = {
  total: 2, byStatus: { pending: 1, acked: 1 }, targets: ['scout/default'], noneEnqueued: false, runsStarted: 0,
};

/** fakePg plus the table's partial unique index: an open row per (user_id, pod_id); tombstones hold none. */
const withOpenKey = (fake) => {
  const { upsert } = fake;
  return Object.assign(fake, {
    upsert: async (row, version) => {
      const clash = row.status === 'open' && [...fake.rows.entries()].some(([id, entry]) => (
        id !== row.id && !entry.deleted && entry.row.status === 'open'
        && entry.row.user_id === row.user_id && entry.row.pod_id === row.pod_id));
      if (clash) {
        fake.calls.push('upsert');
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      return upsert(row, version);
    },
  });
};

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
  eventSnapshot: SNAPSHOT,
  ...over,
});

describe('onboarding silence episode repository (ADR-034 step 2, tombstone deletes)', () => {
  beforeAll(async () => {
    await setupMongoDb();
    await OnboardingSilenceEpisode.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await OnboardingSilenceEpisode.deleteMany({});
    mockPg.current = withOpenKey(fakePg({ tombstones: true }));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // The store's 5-second flag cache outlives a test; a repair pass on an
    // empty collection resets it, so each test starts unflagged.
    process.env[ENV] = 'dual';
    await onboardingSilenceEpisodeStore().repair();
    delete process.env[ENV];
    mockPg.current.calls.length = 0;
  });
  afterEach(() => {
    delete process.env[ENV];
    jest.restoreAllMocks();
  });

  const raw = (id) => OnboardingSilenceEpisode.findById(id).lean();
  // podDeletionService's batch reader, in short: every matching document as stored.
  const readAll = (collection, conditions) => collection.find(conditions).sort({ _id: 1 }).toArray();
  const tombstones = () => [...mockPg.current.rows.entries()].filter(([, entry]) => entry.deleted);
  const live = () => [...mockPg.current.rows.entries()].filter(([, entry]) => !entry.deleted);

  it('declares a tombstone store over the table, with no releaseKeys', () => {
    onboardingSilenceEpisodeStore();
    expect(mockPg.options).toMatchObject({
      table: 'onboarding_silence_episodes', idColumn: 'id', tombstones: true, jsonColumns: ['event_snapshot'],
    });
    expect(mockPg.storeOptions.deletes).toBe('tombstone');
    expect(mockPg.storeOptions.releaseKeys).toBeUndefined();
    // The only unique index is the partial open (userId, podId) one.
    const unique = OnboardingSilenceEpisode.schema.indexes().filter(([, options]) => options.unique);
    expect(unique).toEqual([[{ userId: 1, podId: 1 }, {
      unique: true, partialFilterExpression: { status: 'open' },
    }]]);
  });

  it('names the columns 0047 creates, with the tombstone columns, the open key and the CHECKs', () => {
    onboardingSilenceEpisodeStore();
    const sql = fs.readFileSync(
      path.join(__dirname, '../../../config/migrations/0047_onboarding_silence_episodes.sql'), 'utf8',
    );
    const created = [...sql.matchAll(/^\s+([a-z_]+) (?:TEXT|INTEGER|TIMESTAMPTZ|BOOLEAN|DOUBLE PRECISION|JSONB)/gm)]
      .map((m) => m[1]);
    expect([mockPg.options.idColumn, ...mockPg.options.columns, 'pg_version', 'pg_deleted', 'deleted_at'].sort())
      .toEqual(created.sort());
    expect(sql).toMatch(/pg_deleted BOOLEAN NOT NULL DEFAULT false/);
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS \w+\s+ON onboarding_silence_episodes \(user_id, pod_id\)\s+WHERE status = 'open';/,
    );
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS \w+\s+ON onboarding_silence_episodes \(deleted_at\) WHERE pg_deleted;/,
    );
    expect(sql).toMatch(/CHECK \(status IN \('open', 'resolved'\)\)/);
    expect(sql).toMatch(/CHECK \(outcome IN \('answered', 'human-rescued'\)\)/);
  });

  describe('mongo (the default)', () => {
    it('makes the pre-step-2 Mongoose calls, leaving out a marked document, and no Postgres call', async () => {
      const calls = [];
      const chains = [];
      // Only the repository's own calls: Mongoose's exists() calls findOne() inside.
      let inside = false;
      const record = (method) => {
        const original = OnboardingSilenceEpisode[method];
        jest.spyOn(OnboardingSilenceEpisode, method).mockImplementation(function spy(...args) {
          if (inside) return original.apply(this, args);
          calls.push([method, ...args.map((arg) => JSON.parse(JSON.stringify(arg ?? null)))]);
          inside = true;
          try {
            return original.apply(this, args);
          } finally {
            inside = false;
          }
        });
      };
      ['exists', 'findOne', 'updateOne', 'create', 'find', 'countDocuments', 'updateMany', 'deleteMany']
        .forEach(record);
      ['sort', 'limit', 'lean'].forEach((method) => {
        const original = mongoose.Query.prototype[method];
        jest.spyOn(mongoose.Query.prototype, method).mockImplementation(function spy(...args) {
          chains.push([method, ...args]);
          return original.apply(this, args);
        });
      });

      const f = fields();
      const { userId, podId } = f;
      expect(await repo.isCoveredByResolvedEpisode({ userId, podId, typedAt: TYPED_AT })).toBe(false);
      const created = await repo.openEpisode(f);
      // The hydrated document Mongoose's own create returns, as before.
      expect(created).toBeInstanceOf(OnboardingSilenceEpisode);
      const open = await repo.findOpenEpisode({ userId, podId });
      expect(open).toBeInstanceOf(OnboardingSilenceEpisode);
      const later = new Date(TYPED_AT.getTime() + MINUTE);
      expect(await repo.absorbIntoOpenEpisode({ episodeId: open._id, messageId: '102', typedAt: later })).toBe(true);
      expect(await repo.absorbIntoOpenEpisode({ episodeId: open._id, messageId: '102', typedAt: later })).toBe(false);
      const since = new Date(NOW.getTime() - 60 * MINUTE);
      expect(await repo.countEpisodesDetectedSince(since)).toBe(1);
      await repo.markEpisodesCollapsedIntoRollup([String(created._id)], undefined);
      await repo.markEpisodeAlertSent(String(created._id), NOW);
      expect(await repo.listOpenEpisodesForResolution(since)).toHaveLength(1);
      await repo.resolveEpisode(created._id, { outcome: 'answered', resolvedAt: NOW, resolutionLagSeconds: 60 });
      expect(await repo.listEpisodesDetectedSince(since)).toHaveLength(1);
      expect(await repo.countEpisodesForPurge({ podId })).toBe(1);
      expect(await repo.removeEpisodesForPurge({ podId })).toBe(1);

      const id = String(created._id);
      // Each filter as before, plus the marker a dual delete leaves (none has it yet).
      const unmarked = { pgDeleted: { $ne: true } };
      expect(calls).toEqual([
        ['exists', {
          userId, podId, status: 'resolved', firstTypedAt: { $lte: TYPED_AT.toISOString() },
          resolvedAt: { $gte: TYPED_AT.toISOString() }, ...unmarked,
        }],
        ['create', JSON.parse(JSON.stringify(f))],
        ['findOne', { userId, podId, status: 'open', ...unmarked }],
        ...[1, 2].map(() => ['updateOne', {
          _id: id,
          status: 'open',
          firstMessageId: { $ne: '102' },
          $or: [
            { lastAbsorbedAt: { $exists: false } },
            { lastAbsorbedAt: null },
            { lastAbsorbedAt: { $lt: later.toISOString() } },
          ],
          ...unmarked,
        }, { $inc: { messageCount: 1 }, $set: { lastAbsorbedMessageId: '102', lastAbsorbedAt: later.toISOString() } }]),
        ['countDocuments', { detectedAt: { $gte: since.toISOString() }, ...unmarked }],
        // JSON drops the undefined alertSentAt; the raw argument keeps the key below.
        ['updateMany', { _id: { $in: [id] }, ...unmarked }, { $set: { collapsedIntoRollup: true } }],
        ['updateOne', { _id: id, ...unmarked }, { $set: { alertSentAt: NOW.toISOString() } }],
        ['find', { status: 'open', firstTypedAt: { $gte: since.toISOString() }, ...unmarked }],
        ['updateOne', { _id: id, status: 'open', ...unmarked }, {
          $set: {
            status: 'resolved', outcome: 'answered', resolvedAt: NOW.toISOString(), resolutionLagSeconds: 60,
          },
        }],
        ['find', { detectedAt: { $gte: since.toISOString() }, ...unmarked }],
        ['countDocuments', { podId, ...unmarked }],
        ['deleteMany', { podId, ...unmarked }],
      ]);
      const [, rollupUpdate] = OnboardingSilenceEpisode.updateMany.mock.calls[0];
      expect(Object.keys(rollupUpdate.$set)).toEqual(['collapsedIntoRollup', 'alertSentAt']);
      expect(rollupUpdate.$set.alertSentAt).toBeUndefined();
      // The two finds' chains: .limit(200).lean() and .sort({ detectedAt: -1 }).limit(500).lean().
      // exists() adds its own sort(null), which clears any default sort; the finds' sorts are the ones checked.
      expect(chains.filter(([method, by]) => method === 'sort' && by !== null))
        .toEqual([['sort', { detectedAt: -1 }]]);
      expect(chains.filter(([method]) => method === 'limit')).toEqual([['limit', 200], ['limit', 500]]);
      expect(await OnboardingSilenceEpisode.countDocuments({})).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });

    it('writes no marker, and an undefined alertSentAt leaves the field unset', async () => {
      const created = await repo.openEpisode(fields());
      await repo.markEpisodesCollapsedIntoRollup([String(created._id)], undefined);
      const doc = await raw(created._id);
      expect(doc.collapsedIntoRollup).toBe(true);
      expect(doc).not.toHaveProperty('alertSentAt');
      expect(doc.pgVersion).toBeUndefined();
      expect(doc.pgPending).toBeUndefined();
      expect(mockPg.current.calls).toEqual([]);
    });

    it("a pod's delete with a copy reads and removes as it does every model's rows, with no Postgres call", async () => {
      const podId = String(new ObjectId());
      const [kept, changed] = await Promise.all(['1', '2'].map((m) => repo.openEpisode(fields({
        podId, firstMessageId: m,
      }))));
      const other = await repo.openEpisode(fields());
      let conditions;
      const rows = await repo.readEpisodesForPodCopy(podId, (collection, where) => {
        conditions = where;
        return readAll(collection, where);
      });
      expect(conditions).toEqual({ $and: [{ podId }, { pgDeleted: { $ne: true } }] });
      expect(rows.map((row) => String(row._id)).sort()).toEqual([String(kept._id), String(changed._id)].sort());
      // Changed after the read: it stays, as any model's row does.
      await OnboardingSilenceEpisode.updateOne({ _id: changed._id }, { $set: { messageCount: 2 } });
      expect(await repo.removeCopiedEpisodes(rows)).toBe(1);
      expect(await raw(kept._id)).toBeNull();
      expect(await raw(changed._id)).toMatchObject({ messageCount: 2 });
      expect(await raw(other._id)).not.toBeNull();
      expect(await repo.removeCopiedEpisodes([])).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });

    it('after a rollback to mongo, an episode a dual delete left marked is absent to every call, and stays for repair',
      async () => {
        const f = fields();
        const { userId, podId } = f;
        // A dual delete whose tombstone write failed: the document keeps its marker.
        const { insertedId } = await OnboardingSilenceEpisode.collection.insertOne({
          ...f, userId: new ObjectId(userId), status: 'resolved', resolvedAt: NOW, alertSentAt: null,
          pgVersion: 3, pgPending: 3, pgDeleted: true,
        });
        const id = String(insertedId);
        const since = new Date(NOW.getTime() - 60 * MINUTE);
        expect(await repo.isCoveredByResolvedEpisode({ userId, podId, typedAt: TYPED_AT })).toBe(false);
        expect(await repo.countEpisodesDetectedSince(since)).toBe(0);
        expect(await repo.listEpisodesDetectedSince(since)).toEqual([]);
        expect(await repo.countEpisodesForPurge({ podId })).toBe(0);
        await repo.markEpisodeAlertSent(id, NOW);
        await repo.markEpisodesCollapsedIntoRollup([id], NOW);
        expect(await repo.removeEpisodesForPurge({ podId })).toBe(0);
        expect(await repo.readEpisodesForPodCopy(podId, readAll)).toEqual([]);
        // Untouched, so repair finishes it once the store is back in dual.
        expect(await raw(insertedId)).toMatchObject({ pgDeleted: true, pgVersion: 3, alertSentAt: null });
        expect(await raw(insertedId)).not.toHaveProperty('collapsedIntoRollup');
        expect(mockPg.current.calls).toEqual([]);
      });
  });

  describe.each(['dual', 'pg-read'])('%s', (mode) => {
    beforeEach(() => { process.env[ENV] = mode; });

    it('open, absorb, alert, resolve: each write copied at its version, reads stay on Mongo', async () => {
      const store = onboardingSilenceEpisodeStore();
      const f = fields();
      const { userId, podId } = f;
      const created = await repo.openEpisode(f);
      expect(created).not.toHaveProperty('pgVersion');
      const id = String(created._id);
      const doc = await raw(id);
      expect(doc).toMatchObject({ pgVersion: 1 });
      expect(doc.pgPending).toBeUndefined();
      expect(mockPg.current.rows.get(id)).toEqual({
        row: {
          id,
          user_id: userId,
          username: 'newcomer',
          pod_id: podId,
          pod_name: 'My Workspace',
          first_message_id: '101',
          first_typed_at: TYPED_AT,
          account_age_minutes: 12,
          message_count: 1,
          last_absorbed_at: null,
          last_absorbed_message_id: null,
          status: 'open',
          outcome: null,
          detected_at: NOW,
          alert_sent_at: null,
          collapsed_into_rollup: false,
          event_snapshot: SNAPSHOT,
          resolved_at: null,
          resolution_lag_seconds: null,
          created_at: doc.createdAt,
          updated_at: doc.updatedAt,
        },
        version: 1,
      });

      // A second open for the pair meets Mongo's partial unique index before any copy.
      mockPg.current.calls.length = 0;
      await expect(repo.openEpisode(fields({ userId, podId }))).rejects.toMatchObject({ code: 11000 });
      expect(mockPg.current.calls).toEqual([]);

      const open = await repo.findOpenEpisode({ userId, podId });
      expect(String(open._id)).toBe(id);
      expect(open).not.toHaveProperty('pgVersion');
      const later = new Date(TYPED_AT.getTime() + MINUTE);
      expect(await repo.absorbIntoOpenEpisode({ episodeId: open._id, messageId: '102', typedAt: later })).toBe(true);
      // A replay of the same message matches nothing, and takes no version.
      expect(await repo.absorbIntoOpenEpisode({ episodeId: open._id, messageId: '102', typedAt: later })).toBe(false);
      // The first message itself is never absorbed.
      expect(await repo.absorbIntoOpenEpisode({
        episodeId: open._id, messageId: '101', typedAt: new Date(later.getTime() + MINUTE),
      })).toBe(false);
      expect(mockPg.current.live(id)).toMatchObject({
        row: { message_count: 2, last_absorbed_message_id: '102', last_absorbed_at: later }, version: 2,
      });

      const since = new Date(NOW.getTime() - 60 * MINUTE);
      expect(await repo.countEpisodesDetectedSince(since)).toBe(1);
      await repo.markEpisodesCollapsedIntoRollup([id], undefined);
      expect(await raw(id)).toMatchObject({ collapsedIntoRollup: true, pgVersion: 3 });
      expect((await raw(id)).alertSentAt).toBeUndefined();
      await repo.markEpisodesCollapsedIntoRollup([id], NOW);
      await repo.markEpisodeAlertSent(id, NOW);
      expect(mockPg.current.live(id)).toMatchObject({
        row: { collapsed_into_rollup: true, alert_sent_at: NOW }, version: 5,
      });

      expect((await repo.listOpenEpisodesForResolution(since)).map((e) => String(e._id))).toEqual([id]);
      expect(await repo.isCoveredByResolvedEpisode({ userId, podId, typedAt: TYPED_AT })).toBe(false);
      await repo.resolveEpisode(open._id, { outcome: 'human-rescued', resolvedAt: NOW, resolutionLagSeconds: 90 });
      // Resolving again matches nothing (the filter is status open).
      await repo.resolveEpisode(open._id, { outcome: 'answered', resolvedAt: NOW, resolutionLagSeconds: 1 });
      expect(mockPg.current.live(id)).toMatchObject({
        row: {
          status: 'resolved', outcome: 'human-rescued', resolved_at: NOW, resolution_lag_seconds: 90,
        },
        version: 6,
      });
      expect(await repo.isCoveredByResolvedEpisode({ userId, podId, typedAt: TYPED_AT })).toBe(true);
      expect(await repo.listOpenEpisodesForResolution(since)).toEqual([]);
      const listed = await repo.listEpisodesDetectedSince(since);
      expect(listed.map((e) => String(e._id))).toEqual([id]);
      expect(listed[0]).not.toHaveProperty('pgVersion');
      expect(await store.verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 0,
      });

      // The pair re-arms: a new open episode inserts beside the resolved one.
      const again = await repo.openEpisode(fields({ userId, podId, firstMessageId: '200' }));
      expect(mockPg.current.live(String(again._id))).toMatchObject({ row: { status: 'open' }, version: 1 });
      expect(await store.verify()).toMatchObject({ mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0 });
    });

    it('every read stays on Mongo: none reads Postgres, even when a row disagrees', async () => {
      const f = fields();
      const created = await repo.openEpisode(f);
      const id = String(created._id);
      // A Postgres row lagging Mongo: still open in Mongo, resolved here.
      Object.assign(mockPg.current.rows.get(id).row, { status: 'resolved', resolved_at: NOW });
      mockPg.current.calls.length = 0;
      const since = new Date(NOW.getTime() - 60 * MINUTE);
      expect(String((await repo.findOpenEpisode(f))._id)).toBe(id);
      expect(await repo.isCoveredByResolvedEpisode({ ...f, typedAt: TYPED_AT })).toBe(false);
      expect(await repo.listOpenEpisodesForResolution(since)).toHaveLength(1);
      expect(await repo.listEpisodesDetectedSince(since)).toHaveLength(1);
      expect(await repo.countEpisodesDetectedSince(since)).toBe(1);
      expect(await repo.countEpisodesForPurge({ podId: f.podId })).toBe(1);
      expect(mockPg.current.calls).toEqual([]);
    });

    it('the purge deletes many by pod and by user, one tombstone each, other episodes untouched', async () => {
      const store = onboardingSilenceEpisodeStore();
      const userId = new ObjectId();
      const podA = String(new ObjectId());
      const kept = await repo.openEpisode(fields());
      const inPod = await Promise.all(['1', '2'].map((m) => repo.openEpisode(fields({
        podId: podA, firstMessageId: m,
      }))));
      const byUser = await Promise.all(['3', '4'].map((m) => repo.openEpisode(fields({
        userId: String(userId), firstMessageId: m,
      }))));
      expect(await repo.countEpisodesForPurge({ podId: podA })).toBe(2);
      expect(await repo.removeEpisodesForPurge({ podId: podA })).toBe(2);
      expect(await repo.countEpisodesForPurge({ userId })).toBe(2);
      expect(await repo.removeEpisodesForPurge({ userId })).toBe(2);
      expect(await repo.removeEpisodesForPurge({ userId })).toBe(0);
      expect((await OnboardingSilenceEpisode.find({}).lean()).map((d) => String(d._id))).toEqual([String(kept._id)]);
      [...inPod, ...byUser].forEach((e) => {
        expect(mockPg.current.rows.get(String(e._id))).toEqual({
          row: { id: String(e._id) }, version: 2, deleted: true,
        });
      });
      expect(live().map(([id]) => id)).toEqual([String(kept._id)]);
      expect(await store.verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 4,
      });
    });

    it('a late copy of a purged episode is refused by its tombstone', async () => {
      const f = fields();
      const created = await repo.openEpisode(f);
      const id = String(created._id);
      await repo.removeEpisodesForPurge({ podId: f.podId });
      expect(await mockPg.current.upsert({ id, user_id: f.userId, pod_id: f.podId, status: 'open' }, 1)).toBe(false);
      expect(mockPg.current.rows.get(id)).toMatchObject({ deleted: true, version: 2 });
      expect(await onboardingSilenceEpisodeStore().verify()).toMatchObject({ extra: 0, tombstones: 1 });
    });

    it('a failed tombstone write mid-purge leaves that episode marked; repair finishes it', async () => {
      const store = onboardingSilenceEpisodeStore();
      const podId = String(new ObjectId());
      const episodes = [];
      for (const m of ['1', '2', '3']) {
        // eslint-disable-next-line no-await-in-loop -- _id order is creation order
        episodes.push(await repo.openEpisode(fields({ podId, firstMessageId: m })));
      }
      // The second of the three tombstone writes fails.
      const { remove } = mockPg.current;
      let removes = 0;
      mockPg.current.remove = (...args) => {
        removes += 1;
        if (removes === 2) return Promise.reject(new Error('tombstone write failed'));
        return remove(...args);
      };
      expect(await repo.removeEpisodesForPurge({ podId })).toBe(3);
      mockPg.current.remove = remove;
      const [first, second, third] = episodes.map((e) => String(e._id));
      expect(await raw(first)).toBeNull();
      expect(await raw(third)).toBeNull();
      expect(await raw(second)).toMatchObject({ pgDeleted: true, pgPending: 2 });
      expect(mockPg.current.live(second)).toBeDefined();
      // The marked episode reads as absent everywhere.
      expect(await repo.countEpisodesForPurge({ podId })).toBe(0);
      expect(await repo.listEpisodesDetectedSince(new Date(0))).toEqual([]);

      expect(await store.repair()).toMatchObject({ deleted: 1, failed: 0 });
      expect(await raw(second)).toBeNull();
      expect(tombstones()).toHaveLength(3);
      expect(await store.verify()).toMatchObject({
        mongo: 0, pg: 0, missing: 0, differs: 0, extra: 0, tombstones: 3,
      });
    });

    it('a crash mid-purge leaves a marked episode for repair; the next purge takes the rest', async () => {
      const store = onboardingSilenceEpisodeStore();
      const podId = String(new ObjectId());
      const episodes = [];
      for (const m of ['1', '2', '3']) {
        // eslint-disable-next-line no-await-in-loop
        episodes.push(await repo.openEpisode(fields({ podId, firstMessageId: m })));
      }
      // The process dies after the second episode's tombstone, before its document is deleted.
      const { deleteOne } = OnboardingSilenceEpisode;
      let deletes = 0;
      jest.spyOn(OnboardingSilenceEpisode, 'deleteOne').mockImplementation(function spy(...args) {
        deletes += 1;
        if (deletes === 2) throw new Error('process died');
        return deleteOne.apply(this, args);
      });
      await expect(repo.removeEpisodesForPurge({ podId })).rejects.toThrow('process died');
      OnboardingSilenceEpisode.deleteOne.mockRestore();
      const [first, second, third] = episodes.map((e) => String(e._id));
      expect(await raw(first)).toBeNull();
      expect(await raw(second)).toMatchObject({ pgDeleted: true, pgPending: 2 });
      expect(await raw(third)).toMatchObject({ pgVersion: 1 });
      expect(mockPg.current.rows.get(second)).toMatchObject({ deleted: true, version: 2 });

      expect(await store.repair()).toMatchObject({ deleted: 1, failed: 0 });
      expect(await raw(second)).toBeNull();
      expect(await repo.removeEpisodesForPurge({ podId })).toBe(1);
      expect(tombstones()).toHaveLength(3);
      expect(await store.verify()).toMatchObject({
        mongo: 0, pg: 0, missing: 0, differs: 0, extra: 0, tombstones: 3,
      });
    });

    it('a failed resolve copy holds the open key in Postgres; the re-armed episode waits; repair converges', async () => {
      const store = onboardingSilenceEpisodeStore();
      const f = fields();
      const first = await repo.openEpisode(f);
      mockPg.current.failNext('upsert');
      await repo.resolveEpisode(first._id, { outcome: 'answered', resolvedAt: NOW, resolutionLagSeconds: 30 });
      expect(await raw(first._id)).toMatchObject({ status: 'resolved', pgPending: 2 });
      // The re-armed pair opens in Mongo; its copy meets the stale open row (23505).
      const second = await repo.openEpisode(fields({ userId: f.userId, podId: f.podId, firstMessageId: '300' }));
      expect(await raw(second._id)).toMatchObject({ pgPending: 1 });
      const passes = [await store.repair()];
      if (passes[0].failed) passes.push(await store.repair());
      expect(passes.reduce((sum, p) => sum + p.copied, 0)).toBe(2);
      expect(passes[passes.length - 1].failed).toBe(0);
      expect(await store.verify()).toMatchObject({ mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0 });
    });

    it('a failed copy after an open still opens, marked for repair', async () => {
      mockPg.current.failNext('upsert');
      const created = await repo.openEpisode(fields());
      expect(await raw(created._id)).toMatchObject({ pgVersion: 1, pgPending: 1 });
      expect(mockPg.current.rows.size).toBe(0);
      expect(await onboardingSilenceEpisodeStore().repair()).toMatchObject({ copied: 1, failed: 0 });
      expect((await raw(created._id)).pgPending).toBeUndefined();
      expect(await onboardingSilenceEpisodeStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    });

    it('backfill copies episodes written before dual, and their purge tombstones them', async () => {
      delete process.env[ENV];
      const f = fields();
      const created = await repo.openEpisode(f);
      process.env[ENV] = mode;
      const store = onboardingSilenceEpisodeStore();
      expect(await store.verify()).toMatchObject({ mongo: 1, pg: 0, missing: 1 });
      expect(await store.backfill({ dryRun: false })).toMatchObject({ scanned: 1, inserted: 1 });
      expect(mockPg.current.rows.get(String(created._id))).toMatchObject({ version: 0 });
      expect(await store.verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
      expect(await repo.removeEpisodesForPurge({ userId: new ObjectId(f.userId) })).toBe(1);
      expect(mockPg.current.rows.get(String(created._id))).toMatchObject({ deleted: true, version: 1 });
      expect(await store.verify()).toMatchObject({
        mongo: 0, pg: 0, missing: 0, extra: 0, tombstones: 1,
      });
    });

    it('refuses a caller-chosen _id, so no id is reused under its own tombstone', async () => {
      await expect(repo.openEpisode(fields({ _id: new ObjectId() }))).rejects.toThrow(/refuses a caller-chosen _id/);
      expect(await OnboardingSilenceEpisode.countDocuments({})).toBe(0);
    });

    it("a pod's delete with a copy tombstones each episode it read; one written since stays for the next read",
      async () => {
        const store = onboardingSilenceEpisodeStore();
        const podId = String(new ObjectId());
        const kept = await repo.openEpisode(fields());
        const [first, second] = await Promise.all(['1', '2'].map((m) => repo.openEpisode(fields({
          podId, firstMessageId: m,
        }))));
        const rows = await repo.readEpisodesForPodCopy(podId, readAll);
        expect(rows.map((row) => String(row._id)).sort()).toEqual([String(first._id), String(second._id)].sort());
        // Written after the read, through the store: a newer version.
        await repo.markEpisodeAlertSent(String(second._id), NOW);
        expect(await repo.removeCopiedEpisodes(rows)).toBe(1);
        expect(await raw(first._id)).toBeNull();
        expect(mockPg.current.rows.get(String(first._id))).toEqual({
          row: { id: String(first._id) }, version: 2, deleted: true,
        });
        const again = await repo.readEpisodesForPodCopy(podId, readAll);
        expect(again.map((row) => String(row._id))).toEqual([String(second._id)]);
        expect(again[0].alertSentAt).toEqual(NOW);
        expect(await repo.removeCopiedEpisodes(again)).toBe(1);
        expect(mockPg.current.rows.get(String(second._id))).toMatchObject({ version: 3, deleted: true });
        expect(await repo.readEpisodesForPodCopy(podId, readAll)).toEqual([]);
        expect(live().map(([id]) => id)).toEqual([String(kept._id)]);
        expect(await store.verify()).toMatchObject({
          mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 2,
        });
      });

    it("a pod's delete with a copy refuses an episode a replica still in mongo wrote after the read", async () => {
      const podId = String(new ObjectId());
      const [same, stamped] = await Promise.all(['1', '2'].map((m) => repo.openEpisode(fields({
        podId, firstMessageId: m,
      }))));
      const rows = await repo.readEpisodesForPodCopy(podId, readAll);
      expect(rows).toHaveLength(2);
      // During a rolling switch a mongo-mode write takes no version, so the
      // version alone would still match: only the alert stamp differs.
      process.env[ENV] = 'mongo';
      await repo.markEpisodeAlertSent(String(stamped._id), NOW);
      process.env[ENV] = mode;
      const after = await raw(stamped._id);
      expect(after.pgVersion).toBe(rows.find((row) => String(row._id) === String(stamped._id)).pgVersion);
      expect(await repo.removeCopiedEpisodes(rows)).toBe(1);
      expect(await raw(same._id)).toBeNull();
      expect(mockPg.current.rows.get(String(same._id))).toMatchObject({ version: 2, deleted: true });
      // The stamp was never copied, so the episode stays, live in both stores.
      expect(await raw(stamped._id)).toMatchObject({ alertSentAt: NOW });
      expect(mockPg.current.rows.get(String(stamped._id))).toMatchObject({ version: 1 });
      expect(mockPg.current.rows.get(String(stamped._id)).deleted).toBeFalsy();
      const again = await repo.readEpisodesForPodCopy(podId, readAll);
      expect(again.map((row) => String(row._id))).toEqual([String(stamped._id)]);
      expect(again[0].alertSentAt).toEqual(NOW);
      expect(await repo.removeCopiedEpisodes(again)).toBe(1);
      expect(await raw(stamped._id)).toBeNull();
    });

    it("a pod's delete with a copy leaves out an episode an earlier delete left marked, for repair", async () => {
      const podId = String(new ObjectId());
      const episode = await repo.openEpisode(fields({ podId }));
      const { remove } = mockPg.current;
      mockPg.current.remove = () => Promise.reject(new Error('tombstone write failed'));
      expect(await repo.removeEpisodesForPurge({ podId })).toBe(1);
      mockPg.current.remove = remove;
      expect(await raw(episode._id)).toMatchObject({ pgDeleted: true });
      expect(await repo.readEpisodesForPodCopy(podId, readAll)).toEqual([]);
    });

    it("a pod's delete with a copy takes an episode written before the store took over at its first version",
      async () => {
        delete process.env[ENV];
        const f = fields();
        const created = await repo.openEpisode(f);
        process.env[ENV] = mode;
        const rows = await repo.readEpisodesForPodCopy(f.podId, readAll);
        expect(rows).toHaveLength(1);
        expect(rows[0]).not.toHaveProperty('pgVersion');
        expect(await repo.removeCopiedEpisodes(rows)).toBe(1);
        expect(await raw(created._id)).toBeNull();
        expect(mockPg.current.rows.get(String(created._id))).toMatchObject({ version: 1, deleted: true });
      });
  });

  describe('pg', () => {
    beforeEach(() => { process.env[ENV] = 'pg'; });

    it('every call refuses until step 4, before any write', async () => {
      const refused = /not supported in pg mode until step 4/;
      const f = fields();
      const since = new Date(0);
      await expect(repo.openEpisode(f)).rejects.toThrow(refused);
      await expect(repo.isCoveredByResolvedEpisode({ ...f, typedAt: TYPED_AT })).rejects.toThrow(refused);
      await expect(repo.findOpenEpisode(f)).rejects.toThrow(refused);
      await expect(repo.absorbIntoOpenEpisode({ episodeId: new ObjectId(), messageId: '1', typedAt: NOW }))
        .rejects.toThrow(refused);
      await expect(repo.listOpenEpisodesForResolution(since)).rejects.toThrow(refused);
      await expect(repo.resolveEpisode(new ObjectId(), {
        outcome: 'answered', resolvedAt: NOW, resolutionLagSeconds: 1,
      }))
        .rejects.toThrow(refused);
      await expect(repo.countEpisodesDetectedSince(since)).rejects.toThrow(refused);
      await expect(repo.markEpisodesCollapsedIntoRollup([String(new ObjectId())], NOW)).rejects.toThrow(refused);
      await expect(repo.markEpisodeAlertSent(String(new ObjectId()), NOW)).rejects.toThrow(refused);
      await expect(repo.listEpisodesDetectedSince(since)).rejects.toThrow(refused);
      await expect(repo.countEpisodesForPurge({ podId: f.podId })).rejects.toThrow(refused);
      await expect(repo.removeEpisodesForPurge({ podId: f.podId })).rejects.toThrow(refused);
      await expect(repo.readEpisodesForPodCopy(f.podId, readAll)).rejects.toThrow(refused);
      await expect(repo.removeCopiedEpisodes([{ _id: new ObjectId(), pgVersion: 1 }])).rejects.toThrow(refused);
      expect(await OnboardingSilenceEpisode.countDocuments({})).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });
  });
});

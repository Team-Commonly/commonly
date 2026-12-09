/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
// ADR-034: a pod's delete that takes its leftovers (account deletion's solo
// pods) removes the pod's onboarding-silence episodes through their store, so
// outside mongo each leaves its Postgres row a tombstone, with or without the
// solo-pod backfill's copy. A real mongod; the episodes' Postgres table is the
// in-memory tombstone adapter, as in the repository's own unit test.
const mockPg = { current: null };
jest.mock('../../repositories/dualStore', () => {
  const actual = jest.requireActual('../../repositories/dualStore');
  const forward = (method) => (...args) => mockPg.current[method](...args);
  return {
    ...actual,
    pgTableAdapter: (options) => ({
      tombstones: options.tombstones === true,
      presenceColumns: [],
      ...Object.fromEntries(['upsert', 'remove', 'replace', 'removeAt', 'get', 'getAny', 'scan', 'findWhere']
        .map((m) => [m, forward(m)])),
    }),
  };
});
jest.mock('../../config/db-pg', () => ({ pool: null }));
jest.mock('../../services/starterTaskService', () => ({ completeConnectAgentStarterTask: jest.fn() }));

const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { fakePg } = require('../utils/fakePgAdapter');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

const Pod = require('../../models/Pod');
const OnboardingSilenceEpisode = require('../../models/OnboardingSilenceEpisode');
const repo = require('../../repositories/onboardingSilenceEpisodeRepository');
const { deletePodCascade } = require('../../services/podDeletionService');

const ENV = 'STORE_MODE_ONBOARDING_SILENCE_EPISODE';
const personId = new mongoose.Types.ObjectId();
const makePod = () => Pod.create({ name: 'Solo', type: 'chat', createdBy: personId, members: [personId] });
const episodeIn = (pod, firstMessageId = '1') => repo.openEpisode({
  userId: String(personId),
  username: 'newcomer',
  podId: String(pod._id),
  podName: 'Solo',
  firstMessageId,
  firstTypedAt: new Date('2026-08-15T11:30:00Z'),
  accountAgeMinutes: 12,
  messageCount: 1,
  status: firstMessageId === '1' ? 'open' : 'resolved',
  detectedAt: new Date('2026-08-15T12:00:00Z'),
});

// What the backfill's backup would hold: every batch handed over, in order.
const recorder = (during = {}) => {
  const calls = [];
  const copy = async (part, rows) => {
    calls.push({ part, rows: rows.map((row) => JSON.parse(JSON.stringify(row))) });
    const run = during[part];
    if (run) {
      delete during[part];
      await run(rows);
    }
  };
  const copied = (part) => calls.filter((call) => call.part === part).flatMap((call) => call.rows)
    .map((row) => row._id);
  return { copy, calls, copied };
};

describe("a pod's delete removes its silence episodes through their store (ADR-034)", () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    mockPg.current = fakePg({ tombstones: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // The store's flag cache outlives a test; a repair pass on an empty
    // collection resets it.
    process.env[ENV] = 'dual';
    await repo.onboardingSilenceEpisodeStore().repair();
    delete process.env[ENV];
    mockPg.current.calls.length = 0;
  });
  afterEach(async () => {
    delete process.env[ENV];
    jest.restoreAllMocks();
    await clearMongoDb();
  });

  const row = (episode) => mockPg.current.rows.get(String(episode._id));

  describe.each(['dual', 'pg-read'])('%s', (mode) => {
    beforeEach(() => { process.env[ENV] = mode; });

    test('without a copy, each episode in the pod leaves a tombstone; another pod keeps its own', async () => {
      const [pod, other] = await Promise.all([makePod(), makePod()]);
      const gone = await Promise.all([episodeIn(pod, '1'), episodeIn(pod, '2')]);
      const kept = await episodeIn(other);
      await deletePodCascade(String(pod._id), { requireAll: true, withLeftovers: true });
      expect(await OnboardingSilenceEpisode.countDocuments({ podId: String(pod._id) })).toBe(0);
      gone.forEach((episode) => expect(row(episode)).toMatchObject({ version: 2, deleted: true }));
      expect(row(kept)).toMatchObject({ version: 1 });
      expect(row(kept).deleted).toBeUndefined();
      expect(await repo.onboardingSilenceEpisodeStore().verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 2,
      });
    });

    test('with a copy, each episode is copied, then tombstoned; one written after its copy is copied again',
      async () => {
        const pod = await makePod();
        const episode = await episodeIn(pod);
        const { copy, calls, copied } = recorder({
          OnboardingSilenceEpisode: () => repo.markEpisodeAlertSent(String(episode._id), new Date()),
        });
        await deletePodCascade(String(pod._id), { copy, withLeftovers: true });
        expect(copied('OnboardingSilenceEpisode')).toEqual([String(episode._id), String(episode._id)]);
        const [before, after] = calls.filter((call) => call.part === 'OnboardingSilenceEpisode');
        expect(before.rows[0]).not.toHaveProperty('alertSentAt');
        expect(after.rows[0]).toHaveProperty('alertSentAt');
        expect(await OnboardingSilenceEpisode.countDocuments({})).toBe(0);
        expect(row(episode)).toMatchObject({ version: 3, deleted: true });
        expect(await repo.onboardingSilenceEpisodeStore().verify()).toMatchObject({ extra: 0, tombstones: 1 });
      });

    test('a copy that fails keeps the episode and its live row', async () => {
      const pod = await makePod();
      const episode = await episodeIn(pod);
      const copy = async (part) => {
        if (part === 'OnboardingSilenceEpisode') throw new Error('backup is full');
      };
      await expect(deletePodCascade(String(pod._id), { copy, withLeftovers: true })).rejects.toThrow();
      expect(await OnboardingSilenceEpisode.countDocuments({})).toBe(1);
      expect(row(episode)).toMatchObject({ version: 1 });
      expect(row(episode).deleted).toBeUndefined();
    });
  });

  describe('mongo (the default)', () => {
    test('with and without a copy, the episodes go as before, and nothing reaches Postgres', async () => {
      const [pod, copiedPod] = await Promise.all([makePod(), makePod()]);
      await episodeIn(pod);
      const episode = await episodeIn(copiedPod);
      await deletePodCascade(String(pod._id), { requireAll: true, withLeftovers: true });
      const { copy, copied } = recorder();
      await deletePodCascade(String(copiedPod._id), { copy, withLeftovers: true });
      expect(copied('OnboardingSilenceEpisode')).toEqual([String(episode._id)]);
      expect(await OnboardingSilenceEpisode.countDocuments({})).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });
  });
});

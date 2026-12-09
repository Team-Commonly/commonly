/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * The onboarding-silence episode through the real services, against a real
 * mongod: the alert pass (onboardingAlertService.runOnce over
 * onboardingSilenceService.scan) opens an episode for a newcomer nobody
 * answered and stamps the alert, absorbs their next silent message (a replay
 * absorbs nothing), resolves it once an agent answers; a burst collapses into
 * one rollup; the admin report (GET /api/admin/analytics/silence) reads the
 * episodes; and the synthetic-account purge deletes an account's episodes by
 * pod and by user. Every count pinned.
 *
 * The chat messages the scan judges are fixtures behind the mocked
 * config/db-pg pool; every other statement goes to Postgres. The pod cascade
 * is stubbed to delete only the pod document, because what it removes is not
 * this model's.
 *
 * ADR-034 step 2: this file runs as it is in every store mode. By default it
 * runs in mongo. In dual or pg-read (STORE_MODE_ONBOARDING_SILENCE_EPISODE) it
 * needs a throwaway Postgres (its PG_* settings; the test creates the 0047
 * table if it is missing) and INTEGRATION_TEST=true with MONGO_URI (a
 * replica-set mongod): without INTEGRATION_TEST the test setup removes
 * PG_HOST. Then the same assertions hold, each test checks the Postgres rows
 * (a purge leaves tombstones), and Postgres matches Mongo (verify) at its end.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');

const mockDb = { messages: [], real: null };
const MOCK_MESSAGE_SQL = /\bFROM messages\b/;
jest.mock('../../config/db-pg', () => ({
  pool: {
    query: async (sql, params) => {
      if (MOCK_MESSAGE_SQL.test(sql)) return { rows: mockDb.select(sql, params) };
      if (!mockDb.real) throw new Error('this test has no Postgres in mongo mode');
      return mockDb.real.query(sql, params);
    },
  },
}));
jest.mock('../../middleware/auth', () => (req, _res, next) => { req.user = { id: 'admin' }; next(); });
jest.mock('../../middleware/adminAuth', () => (_req, _res, next) => next());
const mockSendEmail = jest.fn();
jest.mock('../../services/emailService', () => ({ sendEmail: (...args) => mockSendEmail(...args) }));
jest.mock('../../services/podDeletionService', () => ({
  deletePodCascade: async (podId) => {
    // eslint-disable-next-line global-require
    await require('../../models/Pod').deleteOne({ _id: podId });
  },
}));

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const Model = require('../../models/OnboardingSilenceEpisode');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { onboardingSilenceEpisodeStore } = require('../../repositories/onboardingSilenceEpisodeRepository');
const { runOnce } = require('../../services/onboardingAlertService');
const { purgeSyntheticAccounts } = require('../../services/syntheticAccountPurgeService');

const ENV = 'STORE_MODE_ONBOARDING_SILENCE_EPISODE';
const MODE = process.env[ENV] || 'mongo';
const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../config/migrations/0047_onboarding_silence_episodes.sql'), 'utf8',
);
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NOW = new Date('2026-08-15T12:00:00Z');
const at = (minutesBeforeNow) => new Date(NOW.getTime() - minutesBeforeNow * MINUTE);
const id = () => new mongoose.Types.ObjectId();

// The three message reads the scan and its resolution sweep make, over the fixtures.
mockDb.select = (sql, params) => {
  const visible = mockDb.messages.filter((m) => sql.includes("message_type = 'text'")
    || m.message_type !== 'system');
  let rows;
  if (sql.includes('user_id = ANY($1)')) {
    const [users, from, to] = params;
    rows = visible.filter((m) => users.includes(m.user_id) && m.message_type === 'text'
      && m.created_at >= from && m.created_at <= to);
  } else if (sql.includes('pod_id = ANY($1)')) {
    const [pods, from] = params;
    rows = visible.filter((m) => pods.includes(m.pod_id) && m.created_at >= from);
  } else if (sql.includes('pod_id = $1')) {
    const [pod, after, notUser] = params;
    rows = visible.filter((m) => m.pod_id === pod && m.created_at > new Date(after) && m.user_id !== notUser)
      .slice(0, 25);
  } else {
    return [];
  }
  return rows.sort((a, b) => a.created_at - b.created_at);
};
let nextMessageId = 100;
const say = (userId, podId, createdAt, messageType = 'text') => {
  nextMessageId += 1;
  mockDb.messages.push({
    id: nextMessageId, pod_id: String(podId), user_id: String(userId), created_at: createdAt, message_type: messageType,
  });
  return String(nextMessageId);
};

const pgRows = async () => (await mockDb.real.query(
  `SELECT id, user_id, pod_id, first_message_id, message_count, status, outcome, alert_sent_at,
          collapsed_into_rollup, pg_version, pg_deleted, deleted_at IS NOT NULL AS stamped
     FROM onboarding_silence_episodes ORDER BY id`,
)).rows;

const app = express();
app.use(express.json());
app.use('/api/admin/analytics', require('../../routes/admin/analytics'));

describe(`onboarding silence episode flow (${MODE})`, () => {
  let bot;

  beforeAll(async () => {
    await setupMongoDb();
    await Model.init();
    if (MODE !== 'mongo') {
      // eslint-disable-next-line global-require
      const { Pool } = require('pg');
      mockDb.real = new Pool({
        host: process.env.PG_HOST,
        port: Number(process.env.PG_PORT),
        database: process.env.PG_DATABASE,
        user: process.env.PG_USER,
        password: process.env.PG_PASSWORD,
        ssl: false,
      });
      await mockDb.real.query(MIGRATION);
    }
  });
  afterAll(async () => {
    if (mockDb.real) await mockDb.real.end();
    await closeMongoDb();
  });
  beforeEach(async () => {
    await Promise.all([Model, User, Pod, AgentInstallation].map((M) => M.deleteMany({})));
    mockDb.messages = [];
    mockSendEmail.mockReset().mockResolvedValue(undefined);
    process.env.ONBOARDING_ALERT_EMAIL = 'alerts@fixture.dev';
    bot = {
      _id: id(), username: 'scout-fixture', email: 'scout@agents.fixture', isBot: true, createdAt: at(30 * (DAY / MINUTE)),
    };
    await User.collection.insertOne(bot);
    if (MODE !== 'mongo') {
      await mockDb.real.query('TRUNCATE onboarding_silence_episodes');
      // Clears the store's 5-second flag cache on an empty collection.
      await onboardingSilenceEpisodeStore().repair();
    }
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    delete process.env.ONBOARDING_ALERT_EMAIL;
    if (MODE !== 'mongo') {
      expect(await onboardingSilenceEpisodeStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    }
  });

  // The report's window is measured from the clock, so the clock reads `when`.
  const adminReport = async (when) => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(when.getTime());
    try {
      return await request(app).get('/api/admin/analytics/silence?days=1');
    } finally {
      clock.mockRestore();
    }
  };

  /** A newcomer, signed up an hour before NOW, and a pod with an active agent installation. */
  const newcomerInPod = async (n = 1) => {
    const user = {
      _id: id(), username: `newcomer-${n}`, email: `newcomer-${n}@people.fixture`, isBot: false, createdAt: at(60 + n),
    };
    await User.collection.insertOne(user);
    const pod = { _id: id(), name: `Workspace ${n}`, createdBy: user._id, members: [user._id, bot._id] };
    await Pod.collection.insertOne(pod);
    await AgentInstallation.collection.insertOne({
      agentName: 'scout', instanceId: 'default', podId: pod._id, status: 'active', installedBy: user._id,
    });
    return { user, pod };
  };

  it('open with an alert, absorb, a replay absorbs nothing, resolve on an answer, then the admin report', async () => {
    const { user, pod } = await newcomerInPod();
    const firstId = say(user._id, pod._id, at(40));

    const first = await runOnce({ now: NOW });
    expect(first).toMatchObject({ delivered: 1, rollup: false, updated: 0 });
    expect(first.opened).toHaveLength(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const [episode] = await Model.find({}).lean();
    expect(episode).toMatchObject({
      podId: String(pod._id), firstMessageId: firstId, messageCount: 1, status: 'open', collapsedIntoRollup: false,
    });
    expect(String(episode.userId)).toBe(String(user._id));
    expect(episode.alertSentAt).toEqual(NOW);
    expect(episode.eventSnapshot).toMatchObject({ total: 0, noneEnqueued: true });
    if (MODE !== 'mongo') {
      expect(await pgRows()).toEqual([expect.objectContaining({
        id: String(episode._id), status: 'open', message_count: 1, alert_sent_at: NOW, pg_version: 2, pg_deleted: false,
      })]);
    }

    const secondId = say(user._id, pod._id, at(25));
    const later = new Date(NOW.getTime() + 5 * MINUTE);
    const second = await runOnce({ now: later });
    expect(second).toMatchObject({ updated: 1, opened: [] });
    const replay = await runOnce({ now: later });
    expect(replay).toMatchObject({ updated: 0, opened: [] });
    expect(await Model.findById(episode._id).lean()).toMatchObject({
      messageCount: 2, lastAbsorbedMessageId: secondId,
    });
    if (MODE !== 'mongo') {
      expect(await pgRows()).toEqual([expect.objectContaining({ message_count: 2, pg_version: 3 })]);
    }

    say(bot._id, pod._id, at(10));
    const resolvedAt = new Date(NOW.getTime() + 10 * MINUTE);
    const third = await runOnce({ now: resolvedAt });
    expect(third.resolved).toEqual([{ episodeId: String(episode._id), outcome: 'answered', lagSeconds: 30 * 60 }]);
    expect(await Model.findById(episode._id).lean()).toMatchObject({
      status: 'resolved', outcome: 'answered', resolvedAt, resolutionLagSeconds: 1800,
    });
    // The resolved episode covers the messages it judged: no new episode opens.
    expect((await runOnce({ now: resolvedAt })).opened).toEqual([]);
    expect(await Model.countDocuments({})).toBe(1);
    if (MODE !== 'mongo') {
      expect(await pgRows()).toEqual([expect.objectContaining({
        status: 'resolved', outcome: 'answered', pg_version: 4,
      })]);
    }

    const report = await adminReport(resolvedAt);
    expect(report.status).toBe(200);
    expect(report.body.episodes).toEqual([expect.objectContaining({
      id: String(episode._id), podId: String(pod._id), messageCount: 2, status: 'resolved', outcome: 'answered',
      alerted: true, collapsedIntoRollup: false,
    })]);
  });

  it('a burst collapses into one rollup alert, stamping every episode', async () => {
    const people = [];
    for (let n = 1; n <= 6; n += 1) {
      // eslint-disable-next-line no-await-in-loop -- fixtures in order
      people.push(await newcomerInPod(n));
    }
    people.forEach(({ user, pod }) => say(user._id, pod._id, at(40)));
    const result = await runOnce({ now: NOW });
    expect(result).toMatchObject({ rollup: true, delivered: 1 });
    expect(result.opened).toHaveLength(6);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const docs = await Model.find({}).lean();
    expect(docs).toHaveLength(6);
    docs.forEach((doc) => expect(doc).toMatchObject({ collapsedIntoRollup: true, alertSentAt: NOW }));
    if (MODE !== 'mongo') {
      const rows = await pgRows();
      expect(rows).toHaveLength(6);
      rows.forEach((row) => expect(row).toMatchObject({
        collapsed_into_rollup: true, alert_sent_at: NOW, pg_version: 2,
      }));
    }
    const report = await adminReport(NOW);
    expect(report.body.episodes).toHaveLength(6);
  });

  it('an undelivered rollup leaves alertSentAt unset', async () => {
    mockSendEmail.mockRejectedValue(new Error('smtp down'));
    for (let n = 1; n <= 6; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { user, pod } = await newcomerInPod(n);
      say(user._id, pod._id, at(40));
    }
    expect(await runOnce({ now: NOW })).toMatchObject({ rollup: true, delivered: 0 });
    const docs = await Model.find({}).lean();
    expect(docs).toHaveLength(6);
    docs.forEach((doc) => {
      expect(doc.collapsedIntoRollup).toBe(true);
      expect(doc).not.toHaveProperty('alertSentAt');
    });
  });

  it('in pg the synthetic-account purge refuses before it deletes anything', async () => {
    const username = 'eng-smoke-journey-1015124710';
    const human = {
      _id: id(), username, email: `${username}@ops.commonly.invalid`, isBot: false,
      createdAt: new Date(Date.now() - 2 * DAY),
    };
    await User.collection.insertOne(human);
    const pod = { _id: id(), name: 'My Workspace', createdBy: human._id, members: [human._id] };
    await Pod.collection.insertOne(pod);
    // eslint-disable-next-line global-require
    const Task = require('../../models/Task');
    await Task.collection.insertOne({ podId: pod._id, title: 'kept', createdAt: new Date() });
    const fakePool = { query: async () => ({ rows: [{ n: 0 }], rowCount: 0 }) };
    const before = process.env[ENV];
    process.env[ENV] = 'pg';
    try {
      await expect(purgeSyntheticAccounts({ apply: true, pool: fakePool })).rejects.toThrow(/not supported in pg mode/);
      await expect(purgeSyntheticAccounts({ apply: false, pool: fakePool })).rejects.toThrow(/not supported in pg mode/);
    } finally {
      if (before === undefined) delete process.env[ENV]; else process.env[ENV] = before;
    }
    expect(await Task.countDocuments({ podId: pod._id })).toBe(1);
    expect(await Pod.countDocuments({ _id: pod._id })).toBe(1);
    expect(await User.countDocuments({ _id: human._id })).toBe(1);
  });

  it('the synthetic-account purge counts, then deletes the episodes by pod and by user', async () => {
    const username = 'eng-smoke-journey-1015124709';
    const human = {
      _id: id(),
      username,
      email: `${username}@ops.commonly.invalid`,
      isBot: false,
      createdAt: new Date(Date.now() - 2 * DAY),
    };
    await User.collection.insertOne(human);
    const pod = { _id: id(), name: 'My Workspace', createdBy: human._id, members: [human._id] };
    await Pod.collection.insertOne(pod);
    const otherPod = String(id());
    const base = {
      firstTypedAt: at(40), accountAgeMinutes: 5, detectedAt: NOW, eventSnapshot: { total: 0, noneEnqueued: true },
    };
    // The scan never opens one for an internal account, so the episodes are opened directly.
    // eslint-disable-next-line global-require
    const { openEpisode } = require('../../repositories/onboardingSilenceEpisodeRepository');
    const podId = String(pod._id);
    const inPod = await openEpisode({ ...base, userId: String(human._id), podId, firstMessageId: '1' });
    const inPodOther = await openEpisode({ ...base, userId: String(id()), podId, firstMessageId: '2' });
    const byUser = await openEpisode({ ...base, userId: String(human._id), podId: otherPod, firstMessageId: '3' });
    const { user: stranger, pod: strangerPod } = await newcomerInPod(9);
    const kept = await openEpisode({
      ...base, userId: String(stranger._id), podId: String(strangerPod._id), firstMessageId: '4',
    });
    const fakePool = { query: async () => ({ rows: [{ n: 0 }], rowCount: 0 }) };

    // The dry run counts by pod (2) and by user (2) without deleting, so the
    // episode that matches both is counted twice, as before.
    const dry = await purgeSyntheticAccounts({ apply: false, pool: fakePool });
    expect(dry.counts.onboardingsilenceepisodes).toBe(4);
    expect(await Model.countDocuments({})).toBe(4);

    const applied = await purgeSyntheticAccounts({ apply: true, pool: fakePool });
    expect(applied.accounts).toHaveLength(1);
    expect(applied.accounts[0].refused).toBeUndefined();
    expect(applied.counts.onboardingsilenceepisodes).toBe(3);
    expect((await Model.find({}).lean()).map((doc) => String(doc._id))).toEqual([String(kept._id)]);
    if (MODE !== 'mongo') {
      const rows = await pgRows();
      const tombstone = (doc) => expect.objectContaining({
        id: String(doc._id), user_id: null, pod_id: null, status: null, pg_version: 2, pg_deleted: true, stamped: true,
      });
      expect(rows).toEqual(expect.arrayContaining([
        tombstone(inPod), tombstone(inPodOther), tombstone(byUser),
        expect.objectContaining({ id: String(kept._id), status: 'open', pg_version: 1, pg_deleted: false }),
      ]));
      expect(rows).toHaveLength(4);
      expect(await onboardingSilenceEpisodeStore().verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 3,
      });
    }
  });
});

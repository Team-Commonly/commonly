/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * The GitHub gig webhook (routes/webhooks/github.ts) against a real mongod:
 * a signed delivery to a bound pod is processed once, a redelivery with the
 * same delivery id and a replay of the same signed body under a new id are
 * acknowledged without processing, and a failed processing is tried again from
 * the receipt. One that keeps failing releases it, so a redelivery is
 * processed. Every status pinned. What a server stop leaves behind is in
 * githubDeliveryCrash.test.js.
 *
 * The release is a tombstone delete outside mongo: Postgres keeps the released
 * receipt's row at the delete's version with its keys NULL, so the
 * redelivery's new row takes the same delivery_id and body_hash with no
 * unique violation. When the tombstone write itself fails, the marked Mongo
 * document has its keys freed (releaseKeys), so the redelivery is still
 * claimed and processed, and repair finishes the delete.
 *
 * ADR-034 step 2: this file runs as it is in every store mode. By default it
 * runs in mongo. In dual or pg-read (STORE_MODE_GITHUB_GIG_DELIVERY) it needs
 * a throwaway Postgres whose default schema has run 0045 (the realPg suite
 * drops its own copy of the table, so apply it after), its PG_* settings, and
 * INTEGRATION_TEST=true with MONGO_URI (a replica-set mongod): without
 * INTEGRATION_TEST the test setup removes PG_HOST. Then the same assertions
 * hold and each test also checks Postgres matches Mongo (verify) at its end.
 * pg mode is pinned at the end: the claim refuses before any write.
 */
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const POD_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const mockHandle = jest.fn();
jest.mock('../../services/githubGigService', () => ({
  githubLocation: jest.requireActual('../../services/githubGigService').githubLocation,
  boundPodForGithubEvent: jest.fn().mockResolvedValue('aaaaaaaaaaaaaaaaaaaaaaaa'),
  sayMergeNotRecorded: async () => {},
}));
jest.mock('../../services/installable/eventHandlers', () => ({
  eventHandlers: { 'github.gig': (...args) => mockHandle(...args) },
}));

const ENV = 'STORE_MODE_GITHUB_GIG_DELIVERY';
const MODE = process.env[ENV] || 'mongo';
const SECRET = 'test-webhook-secret';
const Model = require('../../models/GithubGigDelivery');
const { githubGigDeliveryStore } = require('../../repositories/githubGigDeliveryRepository');
const { sweepGithubDeliveries } = require('../../services/githubDeliveryService');
const { boundPodForGithubEvent } = require('../../services/githubGigService');
const route = require('../../routes/webhooks/github');

const app = express();
app.use('/api/webhooks/github', route.githubGigRawBody);
app.use('/api/webhooks/github', route.githubGigRawError);
app.use('/api/webhooks/github', route);

const pgPool = () => require('../../config/db-pg').pool; // eslint-disable-line global-require
const pgRows = async () => (await pgPool().query(
  'SELECT id, delivery_id, body_hash FROM github_gig_deliveries WHERE NOT pg_deleted ORDER BY delivery_id',
)).rows;
const pgAll = async () => (await pgPool().query(
  'SELECT id, delivery_id, body_hash, pg_version, pg_deleted, deleted_at IS NOT NULL AS stamped'
    + ' FROM github_gig_deliveries ORDER BY pg_deleted DESC, id',
)).rows;
// A copy refused by a unique index is logged as a pg-write-failed mismatch.
const copyFailures = () => console.warn.mock.calls.filter((args) => args.join(' ').includes('pg-write-failed'));
const hashOf = (body) => crypto.createHash('sha256').update(body).digest('hex');

// The row shapes the rows() read returns: a live copy, and a tombstone at the delete's version.
const liveRow = (id, deliveryId, bodyHash) => ({
  id, delivery_id: deliveryId, body_hash: bodyHash, pg_version: 1, pg_deleted: false, stamped: false,
});
const tombstoneRow = (id) => ({
  id, delivery_id: null, body_hash: null, pg_version: 2, pg_deleted: true, stamped: true,
});
let counter = 0;
// Obviously fake delivery ids, repository and pull request: no real GitHub delivery.
const deliveryId = () => {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
};
const body = (number) => JSON.stringify({
  action: 'opened',
  installation: { id: 123 },
  repository: { owner: { login: 'example-org' }, name: 'example-repo' },
  pull_request: { number, title: 'Example change' },
});
const deliver = (raw, id) => request(app).post('/api/webhooks/github')
  .set('Content-Type', 'application/json')
  .set('X-Hub-Signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`)
  .set('X-GitHub-Event', 'pull_request')
  .set('X-GitHub-Delivery', id)
  .send(raw);
// The time so many minutes on, as a clock.
const later = (minutes) => () => new Date(Date.now() + minutes * 60 * 1000);
// The first run of a delivery fails, so the sweep owes it.
const failFirst = async (raw, id) => {
  mockHandle.mockRejectedValueOnce(new Error('handler failed'));
  expect((await deliver(raw, id)).status).toBe(202);
  mockHandle.mockClear();
};
// So does every later run, until the sweep gives up instead of running it again.
const failForGood = async (raw, id) => {
  await failFirst(raw, id);
  await Model.updateOne({ deliveryId: id }, { $set: { 'work.tries': 500 } });
  await sweepGithubDeliveries(later(3));
  expect(mockHandle).not.toHaveBeenCalled();
};

describe(`github gig webhook receipts (${MODE})`, () => {
  beforeAll(async () => {
    await setupMongoDb();
    await Model.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await Model.deleteMany({});
    if (MODE !== 'mongo') {
      await pgPool().query('TRUNCATE github_gig_deliveries');
      // Clears the store's 5-second flag cache on an empty collection.
      await githubGigDeliveryStore().repair();
    }
    mockHandle.mockReset().mockResolvedValue(undefined);
    process.env.GITHUB_GIG_WEBHOOK_SECRET = SECRET;
    process.env.GITHUB_GIG_ENABLED = 'true';
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    delete process.env.GITHUB_GIG_WEBHOOK_SECRET;
    delete process.env.GITHUB_GIG_ENABLED;
    jest.restoreAllMocks();
    if (MODE !== 'mongo') {
      expect(await githubGigDeliveryStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    }
  });

  it('a first delivery is processed once and keeps its receipt', async () => {
    const raw = body(1);
    const id = deliveryId();
    const res = await deliver(raw, id);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(mockHandle).toHaveBeenCalledTimes(1);
    expect(mockHandle.mock.calls[0][0]).toMatchObject({ eventType: 'pull_request', podId: POD_ID });
    const docs = await Model.find({}).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ deliveryId: id, bodyHash: hashOf(raw) });
    expect(docs[0]).not.toHaveProperty('work');
    if (MODE !== 'mongo') {
      expect(docs[0]).toMatchObject({ pgVersion: 1 });
      expect(await pgRows()).toEqual([{ id: String(docs[0]._id), delivery_id: id, body_hash: hashOf(raw) }]);
    }
  });

  it('a redelivery with the same delivery id is acknowledged and not processed again', async () => {
    const id = deliveryId();
    expect((await deliver(body(2), id)).status).toBe(204);
    // A different body under the same id: the delivery id alone refuses it.
    const again = await deliver(body(3), id);
    expect(again.status).toBe(204);
    expect(again.text).toBe('');
    expect(mockHandle).toHaveBeenCalledTimes(1);
    expect(await Model.countDocuments({})).toBe(1);
    if (MODE !== 'mongo') expect(await pgRows()).toHaveLength(1);
  });

  it('a replay of the same signed body under a new delivery id is acknowledged and not processed again', async () => {
    const raw = body(4);
    expect((await deliver(raw, deliveryId())).status).toBe(204);
    const replay = await deliver(raw, deliveryId());
    expect(replay.status).toBe(204);
    expect(mockHandle).toHaveBeenCalledTimes(1);
    expect(await Model.countDocuments({})).toBe(1);
    if (MODE !== 'mongo') expect(await pgRows()).toHaveLength(1);
  });

  it('racing deliveries of one id are processed once', async () => {
    const raw = body(5);
    const id = deliveryId();
    const responses = await Promise.all(Array.from({ length: 5 }, () => deliver(raw, id)));
    expect(responses.map((res) => res.status)).toEqual([204, 204, 204, 204, 204]);
    expect(mockHandle).toHaveBeenCalledTimes(1);
    expect(await Model.countDocuments({})).toBe(1);
    if (MODE !== 'mongo') expect(await pgRows()).toHaveLength(1);
  });

  it('a failed processing is acknowledged, and done from the receipt without a redelivery', async () => {
    const raw = body(9);
    const id = deliveryId();
    mockHandle.mockRejectedValueOnce(new Error('handler failed'));
    const failed = await deliver(raw, id);
    expect(failed.status).toBe(202);
    expect(failed.text).toBe('');
    const [first] = mockHandle.mock.calls[0];
    // It is ours now, so a resend adds nothing.
    expect((await deliver(raw, id)).status).toBe(204);
    expect(mockHandle).toHaveBeenCalledTimes(1);

    await sweepGithubDeliveries(later(3));
    expect(mockHandle).toHaveBeenCalledTimes(2);
    // The same event, as it was when it came.
    expect(mockHandle.mock.calls[1][0]).toEqual(first);
    expect(await Model.find({}).lean()).toEqual([expect.not.objectContaining({ work: expect.anything() })]);
    await sweepGithubDeliveries(later(6));
    expect(mockHandle).toHaveBeenCalledTimes(2);
    if (MODE !== 'mongo') expect(await pgRows()).toEqual([expect.objectContaining({ delivery_id: id, body_hash: hashOf(raw) })]);
  });

  it('one that keeps failing releases the receipt in every store, and a redelivery is processed', async () => {
    const raw = body(6);
    const id = deliveryId();
    await failForGood(raw, id);
    expect(await Model.countDocuments({})).toBe(0);
    let releasedId;
    if (MODE !== 'mongo') {
      expect(await pgRows()).toEqual([]);
      // The released receipt's row stays as a tombstone at the delete's version, keys NULL.
      const all = await pgAll();
      expect(all).toEqual([tombstoneRow(expect.any(String))]);
      releasedId = all[0].id;
      expect(await githubGigDeliveryStore().verify()).toMatchObject({
        mongo: 0, pg: 0, missing: 0, differs: 0, extra: 0, tombstones: 1,
      });
    }

    const retry = await deliver(raw, id);
    expect(retry.status).toBe(204);
    expect(mockHandle).toHaveBeenCalledTimes(1);
    const docs = await Model.find({}).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ deliveryId: id, bodyHash: hashOf(raw) });
    if (MODE !== 'mongo') {
      // The new receipt copied at once, under the same keys: no unique violation, no marker left.
      expect(docs[0].pgPending).toBeUndefined();
      expect(copyFailures()).toEqual([]);
      expect(await pgAll()).toEqual([tombstoneRow(releasedId), liveRow(String(docs[0]._id), id, hashOf(raw))]);
    }
  });

  it('one that never comes back is given up too, without being run again', async () => {
    const id = deliveryId();
    await failFirst(body(10), id);
    await Model.updateOne({ deliveryId: id }, { $set: { 'work.tries': 499 } });
    // The last try hangs, so its sweep never ends either.
    await new Promise((resolve) => {
      mockHandle.mockImplementationOnce(() => { resolve(); return new Promise(() => {}); });
      sweepGithubDeliveries(later(3));
    });
    expect(await Model.findOne({ deliveryId: id }).lean()).toMatchObject({ work: { tries: 500 } });
    await sweepGithubDeliveries(later(6));
    expect(mockHandle).toHaveBeenCalledTimes(1);
    expect(await Model.countDocuments({})).toBe(0);
    expect(console.error.mock.calls).toEqual([[
      '[github-gig] gave up on a delivery', { deliveryId: id, eventType: 'pull_request', podId: POD_ID },
    ]]);
  });

  it('a failed pod lookup is that event\'s failed try, and the others are still done', async () => {
    await failFirst(body(11), deliveryId());
    await failFirst(body(12), deliveryId());
    boundPodForGithubEvent.mockRejectedValueOnce(new Error('lookup failed'));
    await sweepGithubDeliveries(later(3));
    expect(mockHandle).toHaveBeenCalledTimes(1);
    const owed = await Model.find({ work: { $exists: true } }).lean();
    expect(owed.map(({ work }) => work.tries)).toEqual([1]);
    await sweepGithubDeliveries(later(6));
    expect(mockHandle).toHaveBeenCalledTimes(2);
    expect(await Model.countDocuments({ work: { $exists: true } })).toBe(0);
  });

  it('an event taken late in a slow sweep is not taken by the next sweep beside it', async () => {
    const ids = [deliveryId(), deliveryId()];
    await failFirst(body(13), ids[0]);
    await failFirst(body(14), ids[1]);
    let minutes = 3;
    const clock = () => later(minutes)();
    const ran = [];
    mockHandle.mockImplementation(async (event) => {
      ran.push(event.deliveryId);
      // The first event takes three minutes; the next sweep starts during the second.
      if (ran.length === 1) minutes = 6;
      if (ran.length === 2) await sweepGithubDeliveries(clock);
    });
    await sweepGithubDeliveries(clock);
    expect(ran.sort()).toEqual(ids);
    expect(await Model.countDocuments({ work: { $exists: true } })).toBe(0);
  });

  it('a sweep ends though its events fail so slowly that they are due again', async () => {
    await failFirst(body(15), deliveryId());
    mockHandle.mockRejectedValue(new Error('store away'));
    let minutes = 0;
    await sweepGithubDeliveries(() => {
      minutes += 3;
      return later(minutes)();
    });
    expect(mockHandle).toHaveBeenCalledTimes(50);
    expect(await Model.countDocuments({ 'work.tries': 50 })).toBe(1);
  });

  const outsideMongo = MODE === 'mongo' ? it.skip : it;
  outsideMongo('a failed tombstone write still lets the redelivery be processed; repair finishes it', async () => {
    const raw = body(8);
    const id = deliveryId();
    const pool = pgPool();
    const query = pool.query.bind(pool);
    let failedOnce = false;
    jest.spyOn(pool, 'query').mockImplementation((sql, params) => {
      if (!failedOnce && /pg_deleted, deleted_at\)\s+VALUES/.test(sql)) {
        failedOnce = true;
        return Promise.reject(new Error('tombstone write failed'));
      }
      return query(sql, params);
    });
    await failForGood(raw, id);
    expect(failedOnce).toBe(true);
    // The receipt is marked, with both keys freed in Mongo; its row is still live in Postgres.
    const [marked] = await Model.find({}).lean();
    expect(marked).toMatchObject({ pgDeleted: true, pgPending: 2 });
    expect(marked.deliveryId).not.toBe(id);
    expect(marked).not.toHaveProperty('bodyHash');
    expect(await pgRows()).toEqual([{ id: String(marked._id), delivery_id: id, body_hash: hashOf(raw) }]);

    // The marked receipt still names its work, but nobody does it: it was released.
    await sweepGithubDeliveries(later(9));
    expect(mockHandle).not.toHaveBeenCalled();
    // The failed tombstone write is itself a pg-write-failed mismatch; count only the redelivery's.
    expect(copyFailures()).toHaveLength(1);
    console.warn.mockClear();
    // The redelivery gets no 11000 from the marked receipt: it is claimed and processed.
    const retry = await deliver(raw, id);
    expect(retry.status).toBe(204);
    expect(mockHandle).toHaveBeenCalledTimes(1);
    const fresh = await Model.findOne({ deliveryId: id }).lean();
    expect(String(fresh._id)).not.toBe(String(marked._id));
    // Its copy meets the old row's keys (23505), so it waits flagged for repair.
    expect(fresh.pgPending).toBe(1);
    expect(copyFailures()).toHaveLength(1);

    // Repair walks in _id order: the old receipt's tombstone first, then the new copy.
    expect(await githubGigDeliveryStore().repair()).toMatchObject({ deleted: 1, copied: 1, failed: 0 });
    expect(await Model.findById(marked._id).lean()).toBeNull();
    expect((await Model.findById(fresh._id).lean()).pgPending).toBeUndefined();
    expect(await pgAll()).toEqual([tombstoneRow(String(marked._id)), liveRow(String(fresh._id), id, hashOf(raw))]);
    expect(await githubGigDeliveryStore().verify()).toMatchObject({
      mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
    });
  });

  it('pg: the claim refuses with 503 before any write or processing', async () => {
    process.env[ENV] = 'pg';
    try {
      const res = await deliver(body(7), deliveryId());
      expect(res.status).toBe(503);
      expect(mockHandle).not.toHaveBeenCalled();
      expect(await Model.countDocuments({})).toBe(0);
    } finally {
      if (MODE === 'mongo') delete process.env[ENV];
      else process.env[ENV] = MODE;
    }
  });
});

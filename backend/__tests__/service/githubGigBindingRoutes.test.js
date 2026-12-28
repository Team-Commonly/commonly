/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * The GitHub App activity binding through the real routes/integrations.ts
 * endpoints and the real githubGigService read, against a real mongod: an
 * admin binds a repository to a pod, re-binds it to another pod (the same
 * binding, changed), unbinds it, and binds it again under the same key (a new
 * binding). After each step the webhook's lookup answers the bound pod, or
 * null. Every status pinned.
 *
 * The unbind is a tombstone delete outside mongo: Postgres keeps the old row
 * at the delete's version with its key columns NULL, so the re-bind's new row
 * takes the same (installation_id, owner, repo) with no unique violation.
 * When the tombstone write itself fails, the marked Mongo document has its
 * repo rewritten to the sentinel (releaseKeys), so the re-bind still inserts
 * with no 11000, and repair finishes the delete.
 *
 * ADR-034 step 2: this file runs as it is in every store mode. By default it
 * runs in mongo. In dual or pg-read (STORE_MODE_GITHUB_GIG_BINDING) it needs a
 * throwaway Postgres whose default schema has run 0046, its PG_* settings, and
 * INTEGRATION_TEST=true with MONGO_URI (a replica-set mongod): without
 * INTEGRATION_TEST the test setup removes PG_HOST. Then the same assertions
 * hold, each test checks the Postgres rows, and Postgres matches Mongo
 * (verify) at its end. pg mode is pinned at the end: bind and unbind refuse
 * before any write.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const ADMIN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
jest.mock('../../middleware/auth', () => (req, _res, next) => {
  req.user = { id: 'bbbbbbbbbbbbbbbbbbbbbbbb' };
  next();
});
jest.mock('../../middleware/adminAuth', () => (req, res, next) => (
  req.get('x-admin') === 'yes' ? next() : res.status(403).end()
));

const ENV = 'STORE_MODE_GITHUB_GIG_BINDING';
const MODE = process.env[ENV] || 'mongo';
const Model = require('../../models/GithubGigBinding');
const Pod = require('../../models/Pod');
const Integration = require('../../models/Integration');
const { githubGigBindingStore } = require('../../repositories/githubGigBindingRepository');
const { boundPodForGithubEvent } = require('../../services/githubGigService');

const app = express();
app.use(express.json());
app.use('/api/integrations', require('../../routes/integrations'));

const pgPool = () => require('../../config/db-pg').pool; // eslint-disable-line global-require
const pgAll = async () => (await pgPool().query(
  `SELECT id, installation_id, owner, repo, pod_id, created_by, pg_version, pg_deleted,
          deleted_at IS NOT NULL AS stamped
     FROM github_gig_bindings ORDER BY pg_deleted DESC, id`,
)).rows;
// A copy refused by a unique index is logged as a pg-write-failed mismatch.
const copyFailures = () => console.warn.mock.calls.filter((args) => args.join(' ').includes('pg-write-failed'));

// Obviously fake installation and repository coordinates.
const INSTALLATION = '1000001';
const OWNER = 'example-org';
const REPO = 'example-repo';
const LOCATION = {
  installationId: INSTALLATION, owner: 'Example-Org', repo: 'Example-Repo', number: '1',
};
const liveRow = (id, podId, version) => ({
  id,
  installation_id: INSTALLATION,
  owner: OWNER,
  repo: REPO,
  pod_id: podId,
  created_by: ADMIN_ID,
  pg_version: version,
  pg_deleted: false,
  stamped: false,
});
const tombstoneRow = (id, version) => ({
  id,
  installation_id: null,
  owner: null,
  repo: null,
  pod_id: null,
  created_by: null,
  pg_version: version,
  pg_deleted: true,
  stamped: true,
});

describe(`github gig binding routes (${MODE})`, () => {
  let gigPath;
  let firstPod;
  let secondPod;

  beforeAll(async () => {
    await setupMongoDb();
    await Model.init();
    const admin = new mongoose.Types.ObjectId(ADMIN_ID);
    firstPod = String((await Pod.create({ name: 'Build', createdBy: admin, members: [admin] }))._id);
    secondPod = String((await Pod.create({ name: 'Release', createdBy: admin, members: [admin] }))._id);
    const integration = await Integration.create({
      installationId: INSTALLATION,
      type: 'github-app',
      scope: 'user',
      status: 'connected',
      config: { installationId: INSTALLATION, owner: 'Example-Org', repo: 'Example-Repo' },
      createdBy: admin,
      isActive: true,
    });
    gigPath = `/api/integrations/github-app/${integration._id}/gig-pod`;
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await Model.deleteMany({});
    if (MODE !== 'mongo') {
      await pgPool().query('TRUNCATE github_gig_bindings');
      // Clears the store's 5-second flag cache on an empty collection.
      await githubGigBindingStore().repair();
    }
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (MODE !== 'mongo') {
      expect(await githubGigBindingStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    }
  });

  const bind = (podId) => request(app).put(gigPath).set('x-admin', 'yes').send({ podId });
  const unbind = () => request(app).delete(gigPath).set('x-admin', 'yes');

  it('bind, re-bind with a new pod, unbind, and re-bind under the same key', async () => {
    const bound = await bind(firstPod);
    expect(bound.status).toBe(200);
    expect(bound.body.binding).toMatchObject({
      installationId: INSTALLATION, owner: OWNER, repo: REPO, podId: firstPod, createdBy: ADMIN_ID,
    });
    expect(bound.body.binding).not.toHaveProperty('pgVersion');
    expect(bound.body.binding).not.toHaveProperty('pgPending');
    const [first] = await Model.find({}).lean();
    expect(String(first._id)).toBe(bound.body.binding._id);
    expect(await boundPodForGithubEvent(LOCATION)).toBe(firstPod);
    if (MODE !== 'mongo') {
      expect(first).toMatchObject({ pgVersion: 1 });
      expect(await pgAll()).toEqual([liveRow(String(first._id), firstPod, 1)]);
    }

    const rebound = await bind(secondPod);
    expect(rebound.status).toBe(200);
    expect(rebound.body.binding).toMatchObject({ _id: String(first._id), podId: secondPod, createdBy: ADMIN_ID });
    expect(await Model.countDocuments({})).toBe(1);
    expect(await boundPodForGithubEvent(LOCATION)).toBe(secondPod);
    if (MODE !== 'mongo') {
      expect(await pgAll()).toEqual([liveRow(String(first._id), secondPod, 2)]);
    }

    const unbound = await unbind();
    expect(unbound.status).toBe(204);
    expect(await Model.countDocuments({})).toBe(0);
    expect(await boundPodForGithubEvent(LOCATION)).toBeNull();
    if (MODE !== 'mongo') {
      expect(await pgAll()).toEqual([tombstoneRow(String(first._id), 3)]);
      expect(await githubGigBindingStore().verify()).toMatchObject({
        mongo: 0, pg: 0, missing: 0, differs: 0, extra: 0, tombstones: 1,
      });
    }

    const again = await bind(firstPod);
    expect(again.status).toBe(200);
    const docs = await Model.find({}).lean();
    expect(docs).toHaveLength(1);
    expect(String(docs[0]._id)).not.toBe(String(first._id));
    expect(again.body.binding._id).toBe(String(docs[0]._id));
    expect(await boundPodForGithubEvent(LOCATION)).toBe(firstPod);
    if (MODE !== 'mongo') {
      // The new binding copied at once under the same key: no 23505, no marker left.
      expect(docs[0].pgPending).toBeUndefined();
      expect(copyFailures()).toEqual([]);
      expect(await pgAll()).toEqual([tombstoneRow(String(first._id), 3), liveRow(String(docs[0]._id), firstPod, 1)]);
      expect(await githubGigBindingStore().verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
      });
    }
  });

  it('an unbind of a repository that is not bound answers 204 and writes nothing', async () => {
    expect((await unbind()).status).toBe(204);
    expect(await Model.countDocuments({})).toBe(0);
    if (MODE !== 'mongo') expect(await pgAll()).toEqual([]);
  });

  const outsideMongo = MODE === 'mongo' ? it.skip : it;
  outsideMongo('a failed tombstone write still lets the re-bind insert; repair converges', async () => {
    expect((await bind(firstPod)).status).toBe(200);
    const [first] = await Model.find({}).lean();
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
    expect((await unbind()).status).toBe(204);
    expect(failedOnce).toBe(true);
    // The binding is marked, with repo rewritten to free the key; its row is still live.
    const [marked] = await Model.find({}).lean();
    expect(marked).toMatchObject({ pgDeleted: true, pgPending: 2 });
    expect(marked.repo).not.toBe(REPO);
    expect(await pgAll()).toEqual([liveRow(String(first._id), firstPod, 1)]);
    expect(await boundPodForGithubEvent(LOCATION)).toBeNull();

    // The failed tombstone write is itself a pg-write-failed mismatch; count only the re-bind's.
    expect(copyFailures()).toHaveLength(1);
    console.warn.mockClear();
    // No 11000 from the marked binding: the re-bind inserts a new one.
    const again = await bind(secondPod);
    expect(again.status).toBe(200);
    const fresh = await Model.findOne({ repo: REPO }).lean();
    expect(String(fresh._id)).not.toBe(String(marked._id));
    expect(await boundPodForGithubEvent(LOCATION)).toBe(secondPod);
    // Its copy meets the old row's live key (23505), so it waits flagged for repair.
    expect(fresh.pgPending).toBe(1);
    expect(copyFailures()).toHaveLength(1);

    // Repair converges within two passes.
    const store = githubGigBindingStore();
    const passes = [await store.repair()];
    if (passes[0].failed) passes.push(await store.repair());
    expect(passes.reduce((sum, p) => sum + p.deleted, 0)).toBe(1);
    expect(passes.reduce((sum, p) => sum + p.copied, 0)).toBe(1);
    expect(passes[passes.length - 1].failed).toBe(0);
    expect(await Model.findById(marked._id).lean()).toBeNull();
    expect((await Model.findById(fresh._id).lean()).pgPending).toBeUndefined();
    expect(await pgAll()).toEqual([tombstoneRow(String(marked._id), 2), liveRow(String(fresh._id), secondPod, 1)]);
    expect(await store.verify()).toMatchObject({
      mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
    });
  });

  it('pg: bind and unbind refuse with 500 before any write', async () => {
    process.env[ENV] = 'pg';
    try {
      expect((await bind(firstPod)).status).toBe(500);
      expect((await unbind()).status).toBe(500);
      expect(await Model.countDocuments({})).toBe(0);
    } finally {
      if (MODE === 'mongo') delete process.env[ENV];
      else process.env[ENV] = MODE;
    }
  });
});

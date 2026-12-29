/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
// ADR-034 step 2 for the GitHub App activity binding. The repository's
// Postgres table is the in-memory tombstone adapter here, with the table's
// unique (installation_id, owner, repo) index added on top (a live row that
// takes another live row's key throws 23505, as the real index does); Mongo is
// real, so writes meet the production compound unique index.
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
const GithubGigBinding = require('../../../models/GithubGigBinding');
const {
  githubGigBindingStore, upsertGithubGigBinding, removeGithubGigBinding, findGithubGigBinding,
  findGithubGigBindingsOf,
} = require('../../../repositories/githubGigBindingRepository');
const { setupMongoDb, closeMongoDb } = require('../../utils/testUtils');
const { fakePg } = require('../../utils/fakePgAdapter');

const ENV = 'STORE_MODE_GITHUB_GIG_BINDING';
const { ObjectId } = mongoose.Types;
// Obviously fake installation and repository coordinates.
const KEY = { installationId: '1000001', owner: 'example-org', repo: 'example-repo' };
const KEY_COLUMNS = ['installation_id', 'owner', 'repo'];

/** fakePg plus the table's plain unique index on the key: tombstones (NULL keys) never clash. */
const withUniqueKey = (fake) => {
  const { upsert } = fake;
  return Object.assign(fake, {
    upsert: async (row, version) => {
      const clash = KEY_COLUMNS.every((c) => row[c] != null) && [...fake.rows.entries()].some(([id, entry]) => (
        id !== row.id && !entry.deleted && KEY_COLUMNS.every((c) => entry.row[c] === row[c])));
      if (clash) {
        fake.calls.push('upsert');
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      return upsert(row, version);
    },
  });
};

describe('github gig binding repository (ADR-034 step 2, tombstone deletes)', () => {
  beforeAll(async () => {
    await setupMongoDb();
    await GithubGigBinding.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await GithubGigBinding.deleteMany({});
    mockPg.current = withUniqueKey(fakePg({ tombstones: true }));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // The store's 5-second flag cache outlives a test; a repair pass on an
    // empty collection resets it, so each test starts unflagged.
    process.env[ENV] = 'dual';
    await githubGigBindingStore().repair();
    delete process.env[ENV];
    mockPg.current.calls.length = 0;
  });
  afterEach(() => {
    delete process.env[ENV];
    jest.restoreAllMocks();
  });

  const raw = (key = KEY) => GithubGigBinding.findOne(key).lean();
  const tombstones = () => [...mockPg.current.rows.entries()].filter(([, entry]) => entry.deleted);
  const copyFailures = () => console.warn.mock.calls.filter((args) => args.join(' ').includes('pg-write-failed'));

  it('declares a tombstone store over the table, releasing repo with the sentinel', () => {
    githubGigBindingStore();
    expect(mockPg.options).toMatchObject({ table: 'github_gig_bindings', idColumn: 'id', tombstones: true });
    expect(mockPg.storeOptions.deletes).toBe('tombstone');
    expect(mockPg.storeOptions.releaseKeys).toEqual({ repo: 'sentinel' });
    expect(mockPg.storeOptions.filterColumns).toEqual({
      installationId: 'installation_id', owner: 'owner', repo: 'repo',
    });
    // The compound unique index is plain (no partial filter), so the sentinel frees it.
    const unique = GithubGigBinding.schema.indexes().filter(([, options]) => options.unique);
    expect(unique).toEqual([[{ installationId: 1, owner: 1, repo: 1 }, { unique: true }]]);
  });

  it.each(['mongo', 'dual', 'pg-read'])('%s: finds every binding of a person or an installation, past one read', async (mode) => {
    process.env[ENV] = mode;
    const createdBy = new ObjectId();
    const binding = (repo, extra = {}) => ({ ...KEY, repo, podId: new ObjectId(), createdBy, ...extra });
    await GithubGigBinding.insertMany([
      ...Array.from({ length: 1001 }, (_, index) => binding(`repo-${index}`)),
      binding('by-another', { createdBy: new ObjectId() }),
      binding('elsewhere', { createdBy: new ObjectId(), installationId: '1000002' }),
    ]);
    const repos = async (of) => (await findGithubGigBindingsOf(of)).map((row) => row.repo);
    const theirs = await repos({ installationIds: [], createdBy: String(createdBy) });
    expect(new Set(theirs).size).toBe(1001);
    expect(theirs).not.toContain('by-another');
    const both = await repos({ installationIds: ['1000002'], createdBy: String(createdBy) });
    expect(both).toHaveLength(1002);
    expect(both).toContain('elsewhere');
  });

  it('names the columns 0046 creates, with the tombstone columns, the unique key and the CHECK', () => {
    githubGigBindingStore();
    const sql = fs.readFileSync(
      path.join(__dirname, '../../../config/migrations/0046_github_gig_bindings.sql'), 'utf8',
    );
    const created = [...sql.matchAll(/^\s+([a-z_]+) (?:TEXT|INTEGER|TIMESTAMPTZ|BOOLEAN)/gm)].map((m) => m[1]);
    expect([mockPg.options.idColumn, ...mockPg.options.columns, 'pg_version', 'pg_deleted', 'deleted_at'].sort())
      .toEqual(created.sort());
    expect(sql).toMatch(/pg_deleted BOOLEAN NOT NULL DEFAULT false/);
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS \w+\s+ON github_gig_bindings \(installation_id, owner, repo\);/,
    );
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS \w+\s+ON github_gig_bindings \(deleted_at\) WHERE pg_deleted;/);
    expect(sql).toMatch(
      /CHECK \(\s+pg_deleted OR \(installation_id IS NOT NULL AND owner IS NOT NULL AND repo IS NOT NULL\)/,
    );
  });

  describe('mongo (the default)', () => {
    it('makes the pre-step-2 findOneAndUpdate, deleteOne and findOne calls exactly, and no Postgres call', async () => {
      const calls = [];
      const record = (method) => {
        const original = GithubGigBinding[method];
        jest.spyOn(GithubGigBinding, method).mockImplementation(function spy(...args) {
          calls.push([method, ...args.map((arg) => JSON.parse(JSON.stringify(arg)))]);
          return original.apply(this, args);
        });
      };
      ['findOneAndUpdate', 'deleteOne', 'findOne'].forEach(record);
      const podId = new ObjectId();
      const admin = new ObjectId();

      const bound = await upsertGithubGigBinding(KEY, podId, admin);
      // The hydrated document Mongoose's own findOneAndUpdate returns, as before.
      expect(bound).toBeInstanceOf(GithubGigBinding);
      expect(String(bound.podId)).toBe(String(podId));
      // The read's chain, .select('podId').lean(). Model.findOne(filter) itself
      // calls select(undefined) for its absent projection, so that one is dropped.
      const selects = [];
      const leans = [];
      const { select, lean } = mongoose.Query.prototype;
      const selectSpy = jest.spyOn(mongoose.Query.prototype, 'select').mockImplementation(function spy(...args) {
        selects.push(args);
        return select.apply(this, args);
      });
      const leanSpy = jest.spyOn(mongoose.Query.prototype, 'lean').mockImplementation(function spy(...args) {
        leans.push(args);
        return lean.apply(this, args);
      });
      const query = findGithubGigBinding(KEY);
      selectSpy.mockRestore();
      leanSpy.mockRestore();
      const found = await query;
      expect(Object.keys(found).sort()).toEqual(['_id', 'podId']);
      expect(String(found.podId)).toBe(String(podId));
      expect(selects.filter(([projection]) => projection !== undefined)).toEqual([['podId']]);
      expect(leans).toEqual([[]]);
      await removeGithubGigBinding(KEY);

      expect(calls).toEqual([
        ['findOneAndUpdate', KEY,
          { $set: { podId: String(podId) }, $setOnInsert: { createdBy: String(admin) } },
          { returnDocument: 'after', upsert: true }],
        ['findOne', KEY],
        ['deleteOne', KEY],
      ]);
      // The update's ObjectIds are passed as ObjectIds, not strings.
      expect(GithubGigBinding.findOneAndUpdate.mock.calls[0][1].$set.podId).toBeInstanceOf(ObjectId);
      expect(await GithubGigBinding.countDocuments({})).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });

    it('writes no marker, and a re-bind after an unbind inserts again', async () => {
      await upsertGithubGigBinding(KEY, new ObjectId(), new ObjectId());
      const doc = await raw();
      expect(doc.pgVersion).toBeUndefined();
      expect(doc.pgPending).toBeUndefined();
      await removeGithubGigBinding(KEY);
      await upsertGithubGigBinding(KEY, new ObjectId(), new ObjectId());
      expect(String((await raw())._id)).not.toBe(String(doc._id));
      expect(mockPg.current.calls).toEqual([]);
    });
  });

  describe.each(['dual', 'pg-read'])('%s', (mode) => {
    beforeEach(() => { process.env[ENV] = mode; });

    it('bind, re-bind, unbind, re-bind under the same key: a tombstone and a new live row, no 23505', async () => {
      const store = githubGigBindingStore();
      const firstPod = new ObjectId();
      const admin = new ObjectId();
      const bound = await upsertGithubGigBinding(KEY, firstPod, admin);
      const first = await raw();
      expect(first).toMatchObject({ ...KEY, pgVersion: 1 });
      expect(first.pgPending).toBeUndefined();
      expect(String(bound._id)).toBe(String(first._id));
      expect(String(bound.podId)).toBe(String(firstPod));
      expect(bound).not.toHaveProperty('pgVersion');
      expect(mockPg.current.rows.get(String(first._id))).toEqual({
        row: {
          id: String(first._id),
          installation_id: KEY.installationId,
          owner: KEY.owner,
          repo: KEY.repo,
          pod_id: String(firstPod),
          created_by: String(admin),
          created_at: first.createdAt,
          updated_at: first.updatedAt,
        },
        version: 1,
      });

      // Re-bind with a changed pod: same document, a new version, createdBy kept.
      const secondPod = new ObjectId();
      await upsertGithubGigBinding(KEY, secondPod, new ObjectId());
      const rebound = await raw();
      expect(String(rebound._id)).toBe(String(first._id));
      expect(rebound).toMatchObject({ pgVersion: 2 });
      expect(String(rebound.createdBy)).toBe(String(admin));
      expect(mockPg.current.live(String(first._id))).toMatchObject({
        row: { pod_id: String(secondPod), created_by: String(admin) }, version: 2,
      });
      expect(String((await findGithubGigBinding(KEY)).podId)).toBe(String(secondPod));
      expect(await store.verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 0,
      });

      await removeGithubGigBinding(KEY);
      expect(await GithubGigBinding.countDocuments({})).toBe(0);
      expect(mockPg.current.rows.get(String(first._id))).toEqual({
        row: { id: String(first._id) }, version: 3, deleted: true,
      });
      expect(await findGithubGigBinding(KEY)).toBeNull();

      const thirdPod = new ObjectId();
      await upsertGithubGigBinding(KEY, thirdPod, admin);
      const again = await raw();
      expect(String(again._id)).not.toBe(String(first._id));
      expect(again.pgPending).toBeUndefined();
      expect(copyFailures()).toEqual([]);
      expect(mockPg.current.live(String(again._id))).toMatchObject({
        row: { ...{ installation_id: KEY.installationId, owner: KEY.owner, repo: KEY.repo }, pod_id: String(thirdPod) },
        version: 1,
      });
      expect(tombstones()).toHaveLength(1);
      expect(String((await findGithubGigBinding(KEY)).podId)).toBe(String(thirdPod));
      expect(await store.verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
      });
    });

    it('the read stays on Mongo: it never reads Postgres, even when the row disagrees', async () => {
      const podId = new ObjectId();
      await upsertGithubGigBinding(KEY, podId, new ObjectId());
      const doc = await raw();
      // A Postgres row lagging a re-bind: another pod.
      mockPg.current.rows.get(String(doc._id)).row.pod_id = String(new ObjectId());
      mockPg.current.calls.length = 0;
      const found = await findGithubGigBinding(KEY);
      expect(found).toEqual({ _id: doc._id, podId });
      expect(mockPg.current.calls).toEqual([]);
      expect(await findGithubGigBinding({ ...KEY, repo: 'unbound-repo' })).toBeNull();
    });

    it('racing binds of one key make one binding and one row', async () => {
      const pods = Array.from({ length: 6 }, () => new ObjectId());
      await Promise.all(pods.map((podId) => upsertGithubGigBinding(KEY, podId, new ObjectId())));
      expect(await GithubGigBinding.countDocuments({})).toBe(1);
      expect([...mockPg.current.rows.values()].filter((entry) => !entry.deleted)).toHaveLength(1);
      expect(await githubGigBindingStore().verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0,
      });
    });

    it('a late copy of an unbound binding is refused by its tombstone', async () => {
      await upsertGithubGigBinding(KEY, new ObjectId(), new ObjectId());
      const doc = await raw();
      await removeGithubGigBinding(KEY);
      const late = {
        id: String(doc._id), installation_id: KEY.installationId, owner: KEY.owner, repo: KEY.repo,
      };
      expect(await mockPg.current.upsert(late, 1)).toBe(false);
      expect(mockPg.current.rows.get(String(doc._id))).toMatchObject({ deleted: true, version: 2 });
      expect(await githubGigBindingStore().verify()).toMatchObject({ extra: 0, tombstones: 1 });
    });

    it('an unbind of a repository that is not bound deletes nothing', async () => {
      await removeGithubGigBinding(KEY);
      expect(mockPg.current.calls.filter((call) => call === 'remove')).toEqual([]);
    });

    it('I7: tombstone write fails; binding marked, key freed; re-bind inserts; repair converges', async () => {
      const store = githubGigBindingStore();
      await upsertGithubGigBinding(KEY, new ObjectId(), new ObjectId());
      const first = await raw();
      mockPg.current.failNext('remove');
      await removeGithubGigBinding(KEY);
      const marked = await GithubGigBinding.findById(first._id).lean();
      expect(marked).toMatchObject({
        pgDeleted: true, pgPending: 2, repo: `\0deleted:${String(first._id)}`,
      });
      expect(mockPg.current.live(String(first._id))).toBeDefined();
      // The marked binding reads as absent.
      expect(await findGithubGigBinding(KEY)).toBeNull();

      // No 11000 from the marked document: the re-bind inserts a new binding.
      const podId = new ObjectId();
      const rebound = await upsertGithubGigBinding(KEY, podId, new ObjectId());
      const second = await raw();
      expect(String(second._id)).not.toBe(String(first._id));
      expect(String(rebound._id)).toBe(String(second._id));
      // Its copy meets the old row's live key (23505), so it waits flagged.
      expect(second.pgPending).toBe(1);
      expect(String((await findGithubGigBinding(KEY)).podId)).toBe(String(podId));

      // Repair converges within two passes (in _id order it takes one).
      const first1 = await store.repair();
      const passes = [first1];
      if (first1.failed) passes.push(await store.repair());
      expect(passes.reduce((sum, p) => sum + p.deleted, 0)).toBe(1);
      expect(passes.reduce((sum, p) => sum + p.copied, 0)).toBe(1);
      expect(passes[passes.length - 1].failed).toBe(0);
      expect(await GithubGigBinding.findById(first._id).lean()).toBeNull();
      expect((await raw()).pgPending).toBeUndefined();
      expect(mockPg.current.rows.get(String(first._id))).toMatchObject({ deleted: true, version: 2 });
      expect(await store.verify()).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
      });
    });

    it('a failed copy after a bind still binds, marked for repair', async () => {
      mockPg.current.failNext('upsert');
      await upsertGithubGigBinding(KEY, new ObjectId(), new ObjectId());
      expect(await raw()).toMatchObject({ pgVersion: 1, pgPending: 1 });
      expect(mockPg.current.rows.size).toBe(0);
      expect(await githubGigBindingStore().repair()).toMatchObject({ copied: 1, failed: 0 });
      expect((await raw()).pgPending).toBeUndefined();
      expect(await githubGigBindingStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    });

    it('backfill copies bindings written before dual, and their unbind tombstones them', async () => {
      delete process.env[ENV];
      await upsertGithubGigBinding(KEY, new ObjectId(), new ObjectId());
      process.env[ENV] = mode;
      const store = githubGigBindingStore();
      expect(await store.verify()).toMatchObject({ mongo: 1, pg: 0, missing: 1 });
      expect(await store.backfill({ dryRun: false })).toMatchObject({ scanned: 1, inserted: 1 });
      const doc = await raw();
      expect(mockPg.current.rows.get(String(doc._id))).toMatchObject({ version: 0 });
      expect(await store.verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
      await removeGithubGigBinding(KEY);
      expect(mockPg.current.rows.get(String(doc._id))).toMatchObject({ deleted: true, version: 1 });
      expect(await store.verify()).toMatchObject({
        mongo: 0, pg: 0, missing: 0, extra: 0, tombstones: 1,
      });
    });

    it('refuses an upsert whose filter names _id, so no id is reused under its own tombstone', async () => {
      await expect(githubGigBindingStore().findOneAndUpdateWhere(
        { _id: new ObjectId(), ...KEY }, { $set: { podId: new ObjectId() } }, { returnDocument: 'after', upsert: true },
      )).rejects.toThrow(/refuses a caller-chosen _id/);
      expect(await GithubGigBinding.countDocuments({})).toBe(0);
    });
  });

  describe('pg', () => {
    beforeEach(() => { process.env[ENV] = 'pg'; });

    it('bind and unbind refuse until step 4, before any write', async () => {
      const refused = /not supported in pg mode until step 4/;
      await expect(upsertGithubGigBinding(KEY, new ObjectId(), new ObjectId())).rejects.toThrow(refused);
      await expect(removeGithubGigBinding(KEY)).rejects.toThrow(refused);
      expect(await GithubGigBinding.countDocuments({})).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });

    it('the read is Postgres, the only store then', async () => {
      const id = String(new ObjectId());
      const podId = String(new ObjectId());
      await mockPg.current.upsert({
        id, installation_id: KEY.installationId, owner: KEY.owner, repo: KEY.repo, pod_id: podId,
      }, 1);
      expect(await findGithubGigBinding(KEY)).toEqual({ _id: new ObjectId(id), podId: new ObjectId(podId) });
      expect(mockPg.current.calls).toContain('findWhere');
      expect(await findGithubGigBinding({ ...KEY, repo: 'unbound-repo' })).toBeNull();
    });
  });
});

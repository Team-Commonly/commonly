/**
 * scripts/clear-old-pod-memory.ts on real Mongo and Postgres: what it counts,
 * what it leaves alone, and when it deletes.
 */
const mongoose = require('mongoose');
jest.mock('../../services/vectorSearchService', () => ({
  ...jest.requireActual('../../services/vectorSearchService'), dropFromIndex: jest.fn(),
}));
const { setupMongoDb, closeMongoDb, setupPgDb, closePgDb } = require('../utils/testUtils');

const Pod = require('../../models/Pod');
const PodAsset = require('../../models/PodAsset');
const PodAssetService = require('../../services/podAssetService');
const { dropFromIndex } = require('../../services/vectorSearchService');

const d = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY);
const id = () => new mongoose.Types.ObjectId();
const titles = async () => (await PodAsset.find({}).lean()).map((row) => row.title).sort();

const recap = (podId, title, days, more = {}) => PodAsset.create({
  podId, type: 'summary', sourceType: 'chat-summary', title, content: 'Ben said hello', metadata: { summaryType: 'chats' }, createdAt: ago(days), ...more,
});
const skill = (podId, title, more = {}) => PodAsset.create({
  podId, type: 'skill', sourceType: 'llm-skill', title, content: '# Steps', createdByType: 'system', metadata: { generator: 'llm', skillName: title }, ...more,
});

d('clearing pod memory the server wrote by itself', () => {
  let pool;
  let run;
  let log;

  const newPod = async (name = 'Launch', description = '') => {
    const pod = await Pod.create({ name, description, type: 'team', createdBy: id() });
    await pool.query('INSERT INTO pods (id, name, type, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING', [String(pod._id), name, 'team', 'ben']);
    return pod._id;
  };
  const say = (podId, days) => pool.query(
    `INSERT INTO messages (pod_id, user_id, content, message_type, created_at) VALUES ($1, 'ben', 'hello', 'text', $2)`,
    [String(podId), ago(days)],
  );

  beforeAll(async () => {
    await setupMongoDb();
    pool = await setupPgDb();
    ({ run } = require('../../scripts/clear-old-pod-memory'));
  });
  afterAll(async () => {
    const { pool: modelPool } = require('../../config/db-pg');
    if (modelPool?.end) await modelPool.end();
    await closePgDb();
    await closeMongoDb();
  });
  beforeEach(async () => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await Promise.all([PodAsset.deleteMany({}), Pod.deleteMany({}), pool.query('DELETE FROM messages')]);
  });
  afterEach(() => {
    log.mockRestore();
    delete process.env.LEAVE_PODS_NAMING;
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
  });

  describe('recaps', () => {
    it('takes a copy only when every message still in its pod is newer', async () => {
      const [busy, quiet] = await Promise.all([newPod(), newPod()]);
      await Promise.all([say(busy, 20), say(busy, 5)]);
      await Promise.all([
        recap(busy, 'before the oldest message', 21),
        recap(busy, 'after the oldest message', 19),
        recap(quiet, 'no message left', 1),
        recap(quiet, 'saved while this runs', -1),
        recap(id(), 'its pod is gone', 90),
      ]);
      expect(await run(['recaps'])).toMatchObject({ rows: 3, pods: 3, leftByName: 0 });
      expect(await titles()).toHaveLength(5);

      process.env.LEAVE_PODS_NAMING = '';
      expect(await run(['recaps', '--delete=3'])).toMatchObject({ rows: 0 });
      expect(await titles()).toEqual(['after the oldest message', 'saved while this runs']);
    });

    it('leaves keep-list pods, recaps of posts, and everything that is not a recap', async () => {
      const [kept, other] = await Promise.all([newPod(), newPod()]);
      process.env.PG_RETENTION_EXEMPT_POD_IDS = String(kept).toUpperCase();
      await Promise.all([
        recap(kept, 'on the keep list', 90),
        recap(other, 'of posts', 90, { metadata: { summaryType: 'posts' } }),
        recap(other, 'of a connected chat', 90, { type: 'integration-summary', sourceType: 'integration-summary' }),
        PodAsset.create({ podId: other, type: 'memory', title: 'a note' }),
        skill(other, 'a skill'),
      ]);
      expect(await run(['recaps'])).toMatchObject({ rows: 0, pods: 0 });
    });
  });

  describe('skills', () => {
    it('takes what a model wrote from chat, on the keep list as well', async () => {
      const kept = await newPod();
      process.env.PG_RETENTION_EXEMPT_POD_IDS = String(kept);
      process.env.LEAVE_PODS_NAMING = '';
      await Promise.all([
        skill(kept, 'written'),
        skill(id(), 'written by the older generator', { metadata: { generator: 'gemini' } }),
        recap(kept, 'a recap', 90),
      ]);
      expect(await run(['skills', '--delete=2'])).toMatchObject({ rows: 0 });
      expect(await titles()).toEqual(['a recap']);
    });

    it.each([
      ['a person imported it', { sourceType: 'imported-skill', createdBy: id(), createdByType: 'user', writers: [id()] }],
      ['it was imported without a name', { sourceType: 'imported-skill' }],
      ['it has no source', { sourceType: null }],
      ['no generator is named', { metadata: {} }],
      ['someone made it', { createdBy: id() }],
      ['an agent made it', { createdByType: 'agent' }],
      ['someone edited it', { writers: [id()] }],
      ['it has a scope', { metadata: { generator: 'llm', scope: 'agent' } }],
      ['it came from a link', { metadata: { generator: 'llm', sourceUrl: 'https://example.com/skill' } }],
    ])('leaves a skill when %s', async (_why, marks) => {
      await skill(await newPod(), 'theirs', marks);
      expect(await run(['skills'])).toMatchObject({ rows: 0, leftByName: 0 });
    });

    // An import over a skill of the same name keeps the row and its id.
    it('leaves a skill that a person imports over while it deletes', async () => {
      const podId = await newPod();
      const [theirs, written] = await Promise.all(['Deploy', 'Release notes'].map((name) => (
        PodAssetService.upsertSkillAsset({ podId, name, markdown: '# Steps', metadata: { generator: 'llm' } })
      )));
      process.env.LEAVE_PODS_NAMING = '';
      dropFromIndex.mockClear();
      const real = PodAsset.deleteMany.bind(PodAsset);
      const deleteMany = jest.spyOn(PodAsset, 'deleteMany').mockImplementationOnce(async (filter) => {
        await PodAssetService.upsertImportedSkillAsset({ podId, name: 'Deploy', markdown: '# Mine', createdBy: id() });
        return real(filter);
      });
      await run(['skills', '--delete=2']);
      deleteMany.mockRestore();
      expect(await PodAsset.find({}).lean()).toMatchObject([{ _id: theirs._id, content: '# Mine', sourceType: 'imported-skill' }]);
      expect(dropFromIndex.mock.calls).toEqual([[[{ podId, assetId: String(written._id) }]]]);
    });
  });

  it("leaves the pods it is told to, by name, by description, or by a deleted pod's own text", async () => {
    process.env.LEAVE_PODS_NAMING = 'blue kite, orchard';
    const [named, described, ours] = await Promise.all([
      newPod('BlueKite  build'), newPod('Build', 'For Blue Kite'), newPod(),
    ]);
    await Promise.all([
      skill(named, 'by name'),
      skill(described, 'by description'),
      skill(id(), 'gone, by title: Orchard'),
      skill(id(), 'gone, by text', { content: 'Open the ORCHARD board' }),
      skill(id(), 'gone, by details', { metadata: { generator: 'llm', summary: 'Blue Kite' } }),
      // Its text says so and its name doesn't: the pod is here, so its name counts.
      skill(ours, 'ours', { content: 'Like Blue Kite' }),
      skill(id(), 'gone'),
    ]);
    expect(await run(['skills'])).toMatchObject({ rows: 2, leftByName: 5 });
    await run(['skills', '--delete=2']);
    expect(await titles()).toEqual([
      'by description', 'by name', 'gone, by details', 'gone, by text', 'gone, by title: Orchard',
    ]);
  });

  it('deletes nothing when the number is off, or when nobody said which pods to leave', async () => {
    const pod = await newPod();
    await Promise.all([skill(pod, 'one'), skill(pod, 'two')]);
    await expect(run(['skills', '--delete=2'])).rejects.toThrow('LEAVE_PODS_NAMING is not set');
    process.env.LEAVE_PODS_NAMING = '';
    await expect(run(['skills', '--delete=1'])).rejects.toThrow('expected about 1, found 2: nothing deleted');
    await expect(run(['skills', '--delete=3'])).rejects.toThrow('nothing deleted');
    expect(await titles()).toEqual(['one', 'two']);
  });

  it.each([[[]], [['everything']], [['skills', '--apply']], [['skills', '--delete=']], [['skills', '--delete=2', 'more']], [['skills', `--delete=${'9'.repeat(309)}`]]])(
    'refuses %j', async (argv) => {
      await expect(run(argv)).rejects.toThrow('unknown argument(s)');
    },
  );

  it('needs Postgres to tell which messages are left', async () => {
    await recap(await newPod(), 'a recap', 90);
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../config/db-pg', () => ({ pool: null }));
      const { oldestMessages } = require('../../scripts/clear-old-pod-memory');
      await expect(oldestMessages()).rejects.toThrow('PostgreSQL is required');
    });
    jest.dontMock('../../config/db-pg');
  });
});

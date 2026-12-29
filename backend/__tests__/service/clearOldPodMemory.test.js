/**
 * scripts/clear-old-pod-memory.ts on real Mongo and Postgres: what it counts,
 * what it leaves alone, and when it deletes.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, setupPgDb, closePgDb } = require('../utils/testUtils');

const DiscordSummaryHistory = require('../../models/DiscordSummaryHistory');
const Integration = require('../../models/Integration');
const Pod = require('../../models/Pod');
const PodAsset = require('../../models/PodAsset');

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

const chat = (podId, title, days, more = {}) => PodAsset.create({
  podId, type: 'integration-summary', sourceType: 'x-summary', title, content: 'Ben said hello', metadata: { source: 'x' }, createdAt: ago(days), ...more,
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
    await Promise.all([
      PodAsset.deleteMany({}), Pod.deleteMany({}), Integration.deleteMany({}), DiscordSummaryHistory.deleteMany({}),
      pool.query('DELETE FROM messages'), pool.query('DELETE FROM discord_summary_histories'),
    ]);
  });
  afterEach(() => {
    log.mockRestore();
    delete process.env.LEAVE_PODS_NAMING;
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
    delete process.env.PG_MESSAGE_RETENTION_DAYS;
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
  });

  describe('chats', () => {
    const discord = (podId) => Integration.create({
      type: 'discord', podId, createdBy: id(), status: 'connected', config: { serverId: '1', channelId: '2', serverName: 'a', channelName: 'b' },
    });
    /** Discord's second record, in both databases as production has it. */
    const record = async (integrationId, content, days) => {
      const timeRange = { start: ago(days + 1), end: ago(days) };
      const doc = await DiscordSummaryHistory.create({
        integrationId, summaryType: 'hourly', content, messageCount: 1, timeRange, createdAt: ago(days),
      });
      await pool.query(
        `INSERT INTO discord_summary_histories (id, integration_id, summary_type, content, message_count, time_range, created_at, pg_version)
         VALUES ($1, $2, 'hourly', $3, 1, $4, $5, 1)`,
        [String(doc._id), String(integrationId), content, JSON.stringify(timeRange), ago(days)],
      );
    };
    const records = async () => {
      const inMongo = (await DiscordSummaryHistory.find({}).lean()).map((row) => row.content).sort();
      const { rows } = await pool.query('SELECT content FROM discord_summary_histories');
      expect(rows.map((row) => row.content).sort()).toEqual(inMongo);
      return inMongo;
    };

    it('takes the ones older than a message may get, on the keep list as well, with both records', async () => {
      const kept = await newPod();
      process.env.PG_RETENTION_EXEMPT_POD_IDS = String(kept);
      process.env.LEAVE_PODS_NAMING = '';
      const integration = await discord(kept);
      await Promise.all([
        chat(kept, 'old', 31), chat(id(), 'its pod is gone', 90), chat(kept, 'recent', 29),
        chat(kept, 'marked, so the nightly clean-up takes it', 31, { metadata: { connectedChat: true } }),
        recap(kept, 'a recap', 90), skill(kept, 'a skill', { createdAt: ago(90) }),
        record(integration._id, 'old record', 31), record(integration._id, 'recent record', 29),
        record(id(), 'its integration is gone', 90),
      ]);
      const found = await run(['chats']);
      expect(found).toMatchObject({ rows: 4, pods: 2, leftByName: 0 });
      expect(found.discord).toHaveLength(2);
      expect(await records()).toHaveLength(3);

      expect(await run(['chats', '--delete=4'])).toMatchObject({ rows: 0, discord: [] });
      expect(await titles()).toEqual(['a recap', 'a skill', 'marked, so the nightly clean-up takes it', 'recent']);
      expect(await records()).toEqual(['recent record']);
    });

    it('goes by the limit this server has', async () => {
      const pod = await newPod();
      await Promise.all([chat(pod, 'of ten days ago', 10), record((await discord(pod))._id, 'of ten days ago', 10)]);
      expect(await run(['chats'])).toMatchObject({ rows: 0 });
      process.env.PG_MESSAGE_RETENTION_DAYS = '7';
      expect(await run(['chats'])).toMatchObject({ rows: 2 });
      process.env.PG_MESSAGE_RETENTION_DAYS = 'never';
      await expect(run(['chats'])).rejects.toThrow('PG_MESSAGE_RETENTION_DAYS is not a number of days');
    });

    it("leaves the records of a pod it is told to, or a deleted pod's by their own text", async () => {
      process.env.LEAVE_PODS_NAMING = 'blue kite';
      const [named, ours] = await Promise.all([newPod('Blue Kite'), newPod()]);
      const [theirs, mine, gone] = await Promise.all([discord(named), discord(ours), discord(id())]);
      await Promise.all([
        record(theirs._id, 'by its pod', 90),
        // Its text says so and its pod doesn't: the pod is here, so its name counts.
        record(mine._id, 'about BlueKite', 90),
        record(gone._id, 'about Blue Kite, its pod gone', 90),
        record(id(), 'about blue  kite, its integration gone', 90),
        record(id(), 'about nothing', 90),
      ]);
      expect(await run(['chats'])).toMatchObject({ rows: 2, leftByName: 3 });
      await run(['chats', '--delete=2']);
      expect(await records()).toEqual(['about Blue Kite, its pod gone', 'about blue  kite, its integration gone', 'by its pod']);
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

  it.each([[[]], [['everything']], [['skills', '--apply']], [['skills', '--delete=']], [['skills', '--delete=2', 'more']]])(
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

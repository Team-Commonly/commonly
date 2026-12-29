/**
 * Pod memory keeps a copy of every chat recap, and agents search it. A copy goes
 * when a message it may quote is deleted or edited. Real Mongo and Postgres: the
 * clean-up's own SQL picks the messages, and the newer ones are counted there.
 */
jest.mock('../../config/socket', () => ({ getIO: () => null }));
jest.mock('../../services/llmService', () => ({
  ...jest.requireActual('../../services/llmService'),
  generateText: jest.fn(),
}));
jest.mock('../../middleware/agentRuntimeAuth', () => (req, _res, next) => {
  req.agentInstallation = global.mockCaller.installation;
  req.agentInstallations = [global.mockCaller.installation];
  req.agentAuthorizedPodIds = [String(global.mockCaller.installation.podId)];
  req.agentUser = global.mockCaller.user;
  next();
});

const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');
const { setupMongoDb, closeMongoDb, setupPgDb, closePgDb } = require('../utils/testUtils');

const PGMessage = require('../../models/pg/Message');
const MongoMessage = require('../../models/Message');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const Pod = require('../../models/Pod');
const PodAsset = require('../../models/PodAsset');
const Summary = require('../../models/Summary');
const User = require('../../models/User');
const { generateText } = require('../../services/llmService');
const chatSummarizerService = require('../../services/chatSummarizerService');
const { dropRecapsCovering } = require('../../services/summaryRetention');
const { forgetStaleRecap } = require('../../services/recapCopies');
const { snapshotPointer } = require('../../services/installIntroCopy');
const { settleInstallIntroOnFirstListen } = require('../../services/installIntroOnListen');

const d = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WORDS = 'Ben said the staging password is hunter2';
const hex = () => String(new mongoose.Types.ObjectId());

// Ten days back, so that nothing here runs into today.
const START = Date.now() - 10 * DAY;
const at = (hours) => new Date(START + hours * HOUR);
const ago = (days) => new Date(Date.now() - days * DAY);
const after = (date, ms) => new Date(date.getTime() + ms);

/** A copy as podAssetService writes it. `before`: saved before it had `read`. */
const copy = (podId, title, {
  end, start, read = null, before = false, saved = end, summaryType = 'chats', ...more
}) => PodAsset.create({
  podId,
  type: 'summary',
  sourceType: 'chat-summary',
  title,
  content: WORDS,
  metadata: {
    summaryType, timeRange: end ? { start: start || after(end, -HOUR), end } : null, ...(before ? {} : { read }),
  },
  createdByType: 'system',
  createdAt: saved,
  ...more,
});
const titles = async (podId) => (await PodAsset.find({ podId }).lean()).map((row) => row.title).sort();

d('copies of a chat recap in pod memory', () => {
  let pool;
  let bot;
  const [ben, outsider] = [hex(), hex()];

  const newPod = async () => {
    const pod = await Pod.create({ name: 'Launch', type: 'team', createdBy: ben, members: [ben] });
    await pool.query('INSERT INTO pods (id, name, type, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING', [String(pod._id), 'Launch', 'team', ben]);
    return String(pod._id);
  };
  const say = async (podId, createdAt, author = ben) => {
    const { rows } = await pool.query(
      `INSERT INTO messages (pod_id, user_id, content, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$4) RETURNING id`,
      [podId, author, WORDS, createdAt],
    );
    return String(rows[0].id);
  };
  /** `count` messages, a second apart. */
  const sayMany = (podId, first, count) => pool.query(
    `INSERT INTO messages (pod_id, user_id, content, created_at, updated_at)
     SELECT $1, $2, 'ok', $3::timestamptz + n * interval '1 second', $3::timestamptz + n * interval '1 second'
       FROM generate_series(0, $4::int - 1) AS n`,
    [podId, ben, first, count],
  );

  beforeAll(async () => {
    await setupMongoDb();
    pool = await setupPgDb();
    await pool.query('INSERT INTO users (_id, username) VALUES ($1,$2), ($3,$4)', [ben, 'ben', outsider, 'olive']);
    bot = await User.create({
      username: 'commonly-bot',
      email: 'commonly-bot@agents.commonly.local',
      password: 'x'.repeat(12),
      isBot: true,
      botMetadata: { agentName: 'commonly-bot', instanceId: 'default' },
    });
  });
  beforeEach(async () => {
    await Promise.all([PodAsset, Summary, AgentEvent, Pod].map((model) => model.deleteMany({})));
    await pool.query('DELETE FROM messages');
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
    const { pool: modelPool } = require('../../config/db-pg');
    if (modelPool?.end) await modelPool.end();
    await closePgDb();
    await closeMongoDb();
  });

  describe('a message changed by hand', () => {
    const [NOTED, NOT_NOTED] = [
      ['read it', 'read on until it', 'read it, saved by a clock that is behind'],
      ['its own hour', 'it was the 50th from the end', 'no window', 'a window from before it', 'saved after it'],
    ];
    const STAYING = [
      'read from after it', 'read until before it', '51st from the end', 'ended before it',
      'a recap of posts', 'a connected chat', 'a note', 'saved before the rule',
    ].sort();
    // The message is posted at hour 10. 49 newer ones follow at 11, one more at 12.
    const setUp = async () => {
      const podId = await newPod();
      const id = await say(podId, at(10));
      await sayMany(podId, at(11), 49);
      await say(podId, at(12));
      const quiet = { saved: at(20), end: at(20) };
      await Promise.all([
        copy(podId, 'read it', { ...quiet, read: { from: at(9), to: at(11) } }),
        copy(podId, 'read on until it', { ...quiet, read: { from: at(1), to: at(10) } }),
        copy(podId, 'read it, saved by a clock that is behind', { saved: at(9.9), end: at(9.9), read: { from: at(9), to: at(10) } }),
        copy(podId, 'read from after it', { ...quiet, read: { from: after(at(10), 1), to: at(12) } }),
        copy(podId, 'read until before it', { end: at(10.2), read: { from: at(9), to: after(at(10), -1) } }),
        copy(podId, 'its own hour', { end: at(10.5) }),
        copy(podId, 'it was the 50th from the end', { end: at(11.9) }),
        copy(podId, '51st from the end', { end: at(12.5) }),
        copy(podId, 'no window', { end: null, saved: at(11.5) }),
        copy(podId, 'a window from before it', { start: at(9), end: at(20) }),
        copy(podId, 'ended before it', { end: at(9.9) }),
        copy(podId, 'saved after it', { end: at(9.9), saved: at(10.1) }),
        copy(podId, 'saved before the rule', { end: at(10.5), before: true }),
        copy(podId, 'a recap of posts', { end: at(10.5), summaryType: 'posts' }),
        copy(podId, 'a connected chat', { end: at(10.5), type: 'integration-summary', sourceType: 'integration-summary' }),
        copy(podId, 'a note', { end: at(10.5), type: 'memory', sourceType: null, metadata: {} }),
      ]);
      const elsewhere = await newPod();
      await copy(elsewhere, 'another pod', { end: at(10.5) });
      return { podId, id, elsewhere };
    };

    it.each([
      ['deleted', (id) => PGMessage.delete(id)],
      ['edited', (id) => PGMessage.update(id, 'never mind')],
    ])('takes the copies that may quote it when it is %s, and no other', async (_how, change) => {
      const { podId, id, elsewhere } = await setUp();
      expect(await titles(podId)).toEqual([...NOTED, ...NOT_NOTED, ...STAYING].sort());

      await change(id);

      expect(await titles(podId)).toEqual(STAYING);
      expect(await titles(elsewhere)).toEqual(['another pod']);
    });

    it('takes a copy that ended within the hour, however many came after the message', async () => {
      const podId = await newPod();
      const id = await say(podId, at(10));
      await sayMany(podId, at(10.1), 60);
      await copy(podId, 'within the hour', { end: at(10.9) });
      await copy(podId, 'later', { end: at(11.5) });
      await PGMessage.delete(id);
      expect(await titles(podId)).toEqual(['later']);
    });

    it('takes every later copy that does not know what it read when the messages cannot be counted', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const { podId, id } = await setUp();
      const { pool: modelPool } = require('../../config/db-pg');
      const real = modelPool.query.bind(modelPool);
      jest.spyOn(modelPool, 'query').mockImplementation((sql, ...rest) => (
        /UNION ALL/.test(sql) ? Promise.reject(new Error('no connection')) : real(sql, ...rest)
      ));
      await PGMessage.delete(id);
      expect(await titles(podId)).toEqual(STAYING.filter((title) => title !== '51st from the end'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not counted'), podId, 'no connection');
    });

    it('is deleted even when the copies cannot be read', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const podId = await newPod();
      const id = await say(podId, at(10));
      await copy(podId, 'its own hour', { end: at(10.5) });
      jest.spyOn(PodAsset, 'find').mockImplementationOnce(() => { throw new Error('memory down'); });
      expect(String((await PGMessage.delete(id)).id)).toBe(id);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not dropped'), 'recap copy', podId, 'memory down');
    });
  });

  describe('the daily clean-up', () => {
    it('takes the copies with the messages, and leaves those of what stays', async () => {
      const podId = await newPod();
      await say(podId, ago(31));
      await sayMany(podId, ago(20), 50);
      await copy(podId, 'old', { end: after(ago(31), 10 * MINUTE) });
      await copy(podId, 'recent', { end: ago(19) });
      // Its messages go tonight as well, but it was here before the rule.
      await copy(podId, 'saved before the rule', { end: after(ago(31), 10 * MINUTE), before: true });
      expect((await PGMessage.deleteOlderThan(30)).deleted).toBe(1);
      expect(await titles(podId)).toEqual(['recent', 'saved before the rule']);
    });

    // Its team's messages stay for good and an outside person's go, so what was
    // lost lies between years of messages that weren't.
    it('takes only the copies around an outside person\'s messages in a pod on the keep list', async () => {
      const podId = await newPod();
      await say(podId, ago(400), outsider);
      await sayMany(podId, ago(399), 5);
      await sayMany(podId, ago(300), 60);
      await say(podId, ago(200), outsider);
      await sayMany(podId, ago(150), 50);
      await Promise.all([
        copy(podId, 'before them', { end: ago(401) }),
        copy(podId, 'the first one', { end: after(ago(400), MINUTE) }),
        copy(podId, 'five newer', { end: ago(398) }),
        copy(podId, 'between the two', { end: ago(299) }),
        copy(podId, 'the second one', { end: ago(199) }),
        copy(podId, 'fifty newer', { end: ago(149) }),
      ]);
      process.env.PG_RETENTION_EXEMPT_POD_IDS = podId;

      expect((await PGMessage.deleteOlderThan(30, [outsider])).deleted).toBe(2);
      expect(await titles(podId)).toEqual(['before them', 'between the two', 'fifty newer']);
    });
  });

  describe('the recap bot', () => {
    let app;
    let podId;
    const as = (agentName, user = bot) => {
      global.mockCaller = {
        installation: { agentName, instanceId: 'default', podId, status: 'active' }, user,
      };
    };
    const wake = (more = {}) => AgentEvent.create({
      agentName: 'commonly-bot', instanceId: 'default', podId, type: 'summary.request', payload: { source: 'pod' }, ...more,
    });
    const read = (query = 'limit=30') => request(app).get(`/api/agents/runtime/pods/${podId}/messages?${query}`);
    const save = async (more = {}) => {
      const res = await request(app).post(`/api/agents/runtime/pods/${podId}/summaries`)
        .send({ summary: WORDS, source: 'commonly-bot', ...more });
      expect(res.status).toBe(200);
      return res.body.summary;
    };
    const finish = (event) => AgentEvent.updateOne({ _id: event._id }, { $set: { status: 'acked' } });
    const stored = async () => [await Summary.countDocuments({ podId }), await PodAsset.countDocuments({ podId })];

    beforeAll(() => {
      app = express();
      app.use(express.json());
      // eslint-disable-next-line global-require
      app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    });
    beforeEach(async () => {
      podId = await newPod();
      as('commonly-bot');
    });
    afterAll(() => { delete global.mockCaller; });

    it('has what it read noted on its copy, which goes with one of those messages and with no other', async () => {
      const older = await say(podId, at(1));
      const [first, last] = [await say(podId, at(2)), await say(podId, at(3))];
      await wake();
      expect((await read('limit=2')).body.messages.map((m) => String(m.id))).toEqual([first, last]);
      expect(await save()).toBeTruthy();
      const [row] = await PodAsset.find({ podId }).lean();
      expect(row.metadata.read).toEqual({ from: at(2), to: at(3) });

      await PGMessage.delete(older);
      expect(await PodAsset.countDocuments({ podId })).toBe(1);
      await PGMessage.delete(first);
      expect(await PodAsset.countDocuments({ podId })).toBe(0);
    });

    it('has what it read with an account token noted as well', async () => {
      const id = await say(podId, at(1));
      const account = await User.findById(bot._id);
      const token = account.generateApiToken();
      account.apiTokenScopes = ['agent:messages:read'];
      await account.save();
      await AgentInstallation.create({
        agentName: 'commonly-bot', instanceId: 'default', podId, version: '1.0.0', installedBy: ben, status: 'active',
      });
      await wake();
      await request(app).get(`/api/agents/runtime/bot/pods/${podId}/messages`)
        .set('Authorization', `Bearer ${token}`).expect(200);
      await PGMessage.delete(id);
      expect(await save()).toBeNull();
      expect(await stored()).toEqual([0, 0]);
    });

    it('has two reads counted as one', async () => {
      await say(podId, at(1));
      await say(podId, at(2));
      await say(podId, at(3));
      await wake();
      await read('limit=1').expect(200);
      await read(`limit=1&before=${at(2).toISOString()}`).expect(200);
      await save();
      const [row] = await PodAsset.find({ podId }).lean();
      expect(row.metadata.read).toEqual({ from: at(1), to: at(3) });
    });

    it('gets no messages when what it read cannot be noted', async () => {
      await say(podId, at(1));
      await wake();
      jest.spyOn(console, 'error').mockImplementation(() => {});
      jest.spyOn(AgentEvent, 'updateMany').mockRejectedValueOnce(new Error('events down'));
      await read().expect(500);
    });

    it.each([
      ['another agent', async () => { as('nova'); await wake({ agentName: 'nova' }); await read().expect(200); }],
      ['a read with no request open', async () => { await read().expect(200); }],
      ['a read of a run that is over', async () => {
        const event = await wake();
        await read().expect(200);
        await finish(event);
      }],
    ])('notes nothing on the copy for %s', async (_what, before) => {
      await say(podId, at(1));
      await before();
      expect(await save()).toBeTruthy();
      const [row] = await PodAsset.find({ podId }).lean();
      expect(row.metadata.read).toBeNull();
    });

    it.each([
      ['deleted', (id) => PGMessage.delete(id)],
      ['edited', (id) => PGMessage.update(id, 'never mind')],
    ])('saves nothing when a message it read was %s while it wrote', async (_how, change) => {
      const id = await say(podId, at(1));
      await say(podId, at(2));
      await wake();
      await read().expect(200);
      await change(id);
      expect(await save()).toBeNull();
      expect(await stored()).toEqual([0, 0]);
    });

    it('keeps the recap of a run that began after the message was deleted', async () => {
      const id = await say(podId, at(1));
      await say(podId, at(2));
      const hourly = await wake();
      await read().expect(200);
      expect(await save()).toBeTruthy();
      await finish(hourly);
      await PGMessage.delete(id);
      expect(await stored()).toEqual([0, 0]);

      await wake();
      await read().expect(200);
      expect(await save()).toBeTruthy();
      expect(await stored()).toEqual([1, 1]);
    });

    // A pod can have two requests open, handled by two processes of the bot.
    it('still checks a run when a second one started later and ended first', async () => {
      const id = await say(podId, at(1));
      await wake();
      const second = await wake();
      await read().expect(200);
      expect(await save()).toBeTruthy();
      await finish(second);
      await PGMessage.delete(id);
      expect(await save()).toBeNull();
      expect(await stored()).toEqual([0, 0]);
    });

    // The request timed out and another process took it, or it was given up.
    it.each(['acked', 'failed', 'expired'])('saves nothing for a request that is %s by the time it wrote', async (status) => {
      const id = await say(podId, at(1));
      const event = await wake({ status: 'delivered' });
      await read().expect(200);
      await AgentEvent.updateOne({ _id: event._id }, { $set: { status } });
      await PGMessage.delete(id);
      expect(await save({ eventId: String(event._id) })).toBeNull();
      expect(await stored()).toEqual([0, 0]);
    });

    it.each([
      ['another agent', async () => ({ agentName: 'nova' })],
      ['another pod', async () => ({ podId: await newPod() })],
    ])('is not stopped by a finished request of %s', async (_whose, theirs) => {
      await say(podId, at(1));
      const event = await wake({ status: 'acked', ...await theirs() });
      expect(await save({ eventId: String(event._id) })).toBeTruthy();
      expect(await stored()).toEqual([1, 1]);
    });

    it('answers with the recap already saved for that request while it is still there', async () => {
      await say(podId, at(1));
      const event = await wake({ status: 'delivered' });
      await read().expect(200);
      const first = await save({ eventId: String(event._id) });
      await finish(event);
      expect((await save({ eventId: String(event._id) })).id).toBe(first.id);
      expect(await stored()).toEqual([1, 1]);
    });

    it('checks a run however long it took', async () => {
      const id = await say(podId, at(1));
      const event = await wake({ status: 'delivered' });
      await read().expect(200);
      await AgentEvent.updateOne({ _id: event._id }, { $set: { 'recapRead.at': new Date(Date.now() - 2 * HOUR), status: 'pending' } });
      await PGMessage.delete(id);
      expect(await save()).toBeNull();
    });

    it('checks messages that came from the old store by their old id', async () => {
      const id = await say(podId, at(1));
      const old = hex();
      await pool.query('UPDATE messages SET legacy_mongo_id = $1 WHERE id = $2', [old, id]);
      await say(podId, at(2));
      await wake();
      expect((await read()).body.messages.map((m) => String(m.id))).toContain(old);
      expect(await save()).toBeTruthy();
      expect(await stored()).toEqual([1, 1]);
    });

    it('saves nothing when it cannot tell whether the messages are still there', async () => {
      await say(podId, at(1));
      await wake();
      await read().expect(200);
      const { pool: modelPool } = require('../../config/db-pg');
      const real = modelPool.query.bind(modelPool);
      jest.spyOn(modelPool, 'query').mockImplementation((sql, ...rest) => (
        /SELECT id, legacy_mongo_id FROM messages/.test(sql) ? Promise.reject(new Error('down')) : real(sql, ...rest)
      ));
      expect(await save()).toBeNull();
      expect(await stored()).toEqual([0, 0]);
    });

    it('stores no second copy of the recap a mention gave it to post', async () => {
      const event = await wake({ payload: { source: 'chat', summary: { content: WORDS } } });
      expect(await save({ eventId: String(event._id) })).toBeNull();
      expect(await stored()).toEqual([0, 0]);
    });

    it('still stores what a connected chat gave it, without the pod messages it read', async () => {
      await say(podId, at(1));
      const event = await wake({ payload: { source: 'discord', summary: { content: WORDS } } });
      await read().expect(200);
      expect(await save({ eventId: String(event._id) })).toBeTruthy();
      const [row] = await PodAsset.find({ podId }).lean();
      expect(row.metadata.read).toBeNull();
    });
  });

  describe('a recap the server writes itself', () => {
    const minutesAgo = (minutes) => new Date(Date.now() - minutes * MINUTE);

    it('has the messages it was written from noted on its copy', async () => {
      const podId = await newPod();
      const [first, last] = [minutesAgo(40), minutesAgo(20)];
      await say(podId, first);
      const id = await say(podId, last);
      generateText.mockResolvedValue(WORDS);
      expect(await chatSummarizerService.summarizePodMessages(podId)).toBeTruthy();
      const [row] = await PodAsset.find({ podId }).lean();
      expect(row.metadata.read).toEqual({ from: first, to: last });
      await PGMessage.delete(id);
      expect(await PodAsset.countDocuments({ podId })).toBe(0);
    });

    it('is not kept when one of them is deleted while the model writes', async () => {
      const podId = await newPod();
      const id = await say(podId, minutesAgo(40));
      await say(podId, minutesAgo(20));
      generateText.mockImplementation(async () => { await PGMessage.delete(id); return WORDS; });
      expect(await chatSummarizerService.summarizePodMessages(podId)).toBeNull();
      expect(await Summary.countDocuments({ podId })).toBe(0);
      expect(await PodAsset.countDocuments({ podId })).toBe(0);
    });

    it('says nobody wrote, and that copy quotes no one, so it stays', async () => {
      const podId = await newPod();
      expect(await chatSummarizerService.summarizePodMessages(podId)).toBeTruthy();
      await PGMessage.delete(await say(podId, minutesAgo(30)));
      expect(await titles(podId)).toEqual(['Quiet Hour']);
    });
  });

  // A server set up without Postgres keeps its chat in Mongo.
  describe('without Postgres', () => {
    const host = process.env.PG_HOST;
    beforeEach(async () => {
      delete process.env.PG_HOST;
      await MongoMessage.deleteMany({});
    });
    afterAll(() => { process.env.PG_HOST = host; });

    const insert = async (podId, times) => {
      const { insertedIds } = await MongoMessage.collection.insertMany(times.map((createdAt) => ({
        podId: new mongoose.Types.ObjectId(podId), userId: new mongoose.Types.ObjectId(ben), content: WORDS, createdAt, updatedAt: after(createdAt, 40),
      })));
      return Object.values(insertedIds).map(String);
    };
    const newer = (count) => Array.from({ length: count }, (_, n) => after(at(11), n * 1000));

    it('counts the newer messages there', async () => {
      const podId = hex();
      const [id] = await insert(podId, [at(10), ...newer(49), at(12)]);
      await copy(podId, 'it was the 50th from the end', { end: at(11.9) });
      await copy(podId, '51st from the end', { end: at(12.5) });
      await MongoMessage.deleteOne({ _id: id });
      await dropRecapsCovering(podId, at(10));
      expect(await titles(podId)).toEqual(['51st from the end']);
    });

    // The first check-in of an agent rewrites its own intro, as any edit would.
    it.each([
      ['long ago', () => at(1)],
      ['a moment before', () => after(new Date(), -100)],
    ])('a recap being saved goes when an intro it read was rewritten, posted %s', async (_when, postedAt) => {
      const [podId, agent, posted] = [hex(), hex(), postedAt()];
      const never = "As I post this, nothing is running me yet, so mentioning me won't reach anyone.";
      const { insertedId } = await MongoMessage.collection.insertOne(new MongoMessage({
        podId,
        userId: agent,
        content: `Hi all — I'm Rivet. ${never} ${snapshotPointer('rivet')}`,
        authorKind: 'kernel',
        payload: { kind: 'install-intro' },
        createdAt: posted,
      }).toObject());
      const read = { from: posted, to: posted, ids: [String(insertedId)], at: after(posted, 50) };
      const recap = () => Summary.create({
        type: 'chats', podId, title: 't', content: WORDS, timeRange: { start: at(1), end: at(2) },
      });
      expect(await forgetStaleRecap(podId, await recap(), read)).toBe(false);
      expect(await settleInstallIntroOnFirstListen({ agentUserId: agent, podIds: [podId] })).toBe(1);
      expect(await forgetStaleRecap(podId, await recap(), read)).toBe(true);
    });

    it.each([
      ['stays when nothing changed', async () => {}, false],
      ['goes when one was deleted', (id) => MongoMessage.collection.deleteOne({ _id: new mongoose.Types.ObjectId(id) }), true],
      ['goes when one was edited', (id) => MongoMessage.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(id) }, { $set: { updatedAt: at(3) } },
      ), true],
    ])('a recap being saved %s', async (_what, change, forgotten) => {
      const podId = hex();
      const ids = await insert(podId, [at(1), at(1.5)]);
      const summary = await Summary.create({
        type: 'chats', podId, title: 't', content: WORDS, timeRange: { start: at(1), end: at(2) },
      });
      const mine = { end: at(2), sourceRef: { summaryId: summary._id } };
      await copy(podId, 'this one', mine);
      await copy(podId, 'an earlier one', { end: at(2), sourceRef: { summaryId: new mongoose.Types.ObjectId() } });
      await change(ids[0]);

      expect(await forgetStaleRecap(podId, summary, { from: at(1), to: at(1.5), ids, at: at(2) })).toBe(forgotten);
      expect(await Summary.countDocuments({ podId })).toBe(forgotten ? 0 : 1);
      expect(await titles(podId)).toEqual(forgotten ? ['an earlier one'] : ['an earlier one', 'this one']);
    });
  });
});

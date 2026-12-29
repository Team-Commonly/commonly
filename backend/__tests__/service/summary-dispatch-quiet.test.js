// F819: the hourly summary bot is woken only for a pod that has a message it
// hasn't summarised. Real Mongo (the message store when PG_HOST is unset),
// real Summary and AgentInstallation rows; only the event queue is stubbed.
jest.mock('../../services/agentEventService', () => ({
  enqueue: jest.fn().mockResolvedValue({ _id: 'evt' }),
}));
jest.mock('../../utils/safeErrorLog', () => ({
  ...jest.requireActual('../../utils/safeErrorLog'),
  logOutboundFailure: jest.fn(),
}));

const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');

jest.mock('../../middleware/auth', () => (req, _res, next) => {
  req.userId = 'caller';
  next();
});
jest.mock('../../middleware/agentRuntimeAuth', () => (req, _res, next) => {
  req.agentInstallation = global.mockRuntimeInstallation;
  req.agentInstallations = [global.mockRuntimeInstallation];
  req.agentAuthorizedPodIds = [String(global.mockRuntimeInstallation.podId)];
  next();
});

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Summary = require('../../models/Summary');
const Message = require('../../models/Message');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const AgentMessageService = require('../../services/agentMessageService');
const PodAssetService = require('../../services/podAssetService');
const { logOutboundFailure } = require('../../utils/safeErrorLog');
const scheduler = require('../../services/schedulerService');
const SummarizerService = require('../../services/summarizerService').constructor;

const SchedulerService = scheduler.constructor;
const HOUR = 60 * 60 * 1000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);

let bot;
let person;

const install = (podId = new mongoose.Types.ObjectId()) => AgentInstallation.create({
  agentName: 'commonly-bot', podId, instanceId: 'default', version: '1.0.0', status: 'active', installedBy: person._id,
});
const say = (podId, at, extra = {}) => Message.create({
  podId, userId: person._id, content: 'hello', createdAt: at, ...extra,
});
const summarise = (podId, end, extra = {}) => Summary.create({
  type: 'chats',
  podId,
  title: 't',
  content: 'c',
  timeRange: { start: new Date(end.getTime() - HOUR), end },
  metadata: { source: 'pod' },
  createdAt: end,
  ...extra,
});
const sentPods = () => AgentEventService.enqueue.mock.calls.map((c) => String(c[0].podId)).sort();
const logged = () => console.log.mock.calls.map((c) => c.join(' '));

describe('F819 hourly pod summary dispatch', () => {
  const pgHost = process.env.PG_HOST;

  beforeAll(async () => {
    delete process.env.PG_HOST;
    process.env.SUMMARIZER_FANOUT_BATCH_PAUSE_MS = '0';
    await setupMongoDb();
  });
  afterAll(async () => {
    if (pgHost !== undefined) process.env.PG_HOST = pgHost;
    delete process.env.SUMMARIZER_FANOUT_BATCH_PAUSE_MS;
    await closeMongoDb();
  });
  beforeEach(async () => {
    await clearMongoDb();
    AgentEventService.enqueue.mockClear();
    logOutboundFailure.mockClear();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(PodAssetService, 'createChatSummaryAsset').mockResolvedValue(null);
    bot = await User.create({
      username: 'commonly-bot', email: 'commonly-bot@agents.commonly.local', password: 'x'.repeat(12), isBot: true, botMetadata: { agentName: 'commonly-bot', instanceId: 'default' },
    });
    person = await User.create({ username: 'sam', email: 'sam@test.com', password: 'x'.repeat(12) });
  });

  it('sends nothing for a pod with only messages the last summary covered', async () => {
    const { podId } = await install();
    await say(podId, ago(5));
    await summarise(podId, ago(4));

    await expect(SchedulerService.dispatchPodSummaryRequests()).resolves.toEqual({ enqueued: 0 });
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    expect(logged()).toContain('Pod summary dispatch: 0 sent, 1 skipped with no new message, 0 skipped on a failed check');
  });

  it('sends exactly one for one new message, and none for the quiet pod beside it', async () => {
    const quiet = await install();
    const busy = await install();
    await summarise(quiet.podId, ago(4));
    await summarise(busy.podId, ago(4));
    await say(busy.podId, ago(1));

    await expect(SchedulerService.dispatchPodSummaryRequests()).resolves.toEqual({ enqueued: 1 });
    expect(sentPods()).toEqual([String(busy.podId)]);
    expect(logged()).toContain('Pod summary dispatch: 1 sent, 1 skipped with no new message, 0 skipped on a failed check');
  });

  it("does not count the bot's own messages or system messages", async () => {
    const { podId } = await install();
    await summarise(podId, ago(4));
    await say(podId, ago(1), { userId: bot._id });
    await say(podId, ago(1), { messageType: 'system' });

    await SchedulerService.dispatchPodSummaryRequests();
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
  });

  it('counts another agent as new', async () => {
    const { podId } = await install();
    await summarise(podId, ago(4));
    await say(podId, ago(1), { userId: new mongoose.Types.ObjectId() });

    await SchedulerService.dispatchPodSummaryRequests();
    expect(sentPods()).toEqual([String(podId)]);
  });

  it('counts a message written while the summary was being written', async () => {
    const { podId } = await install();
    // Covered up to two hours ago; the row itself was saved an hour ago.
    await summarise(podId, ago(2), { createdAt: ago(1) });
    await say(podId, ago(1.5));

    await SchedulerService.dispatchPodSummaryRequests();
    expect(sentPods()).toEqual([String(podId)]);
  });

  it('gives a pod with messages and no summary one, and a pod with no messages none', async () => {
    const withMessages = await install();
    await install();
    await say(withMessages.podId, ago(500));

    await SchedulerService.dispatchPodSummaryRequests();
    expect(sentPods()).toEqual([String(withMessages.podId)]);
  });

  it('asks the store past the covered millisecond, so the newest read message is not new again', async () => {
    const { podId } = await install();
    const end = ago(2);
    await summarise(podId, end);
    const read = jest.spyOn(AgentMessageService, 'authorIdsSince').mockResolvedValue([]);

    await SchedulerService.dispatchPodSummaryRequests();
    expect(read.mock.calls[0][1].getTime()).toBe(end.getTime() + 1);
  });

  describe('the clean-ups', () => {
    const titles = async (query = {}) => (await Summary.find(query).lean()).map((row) => row.title).sort();

    it('keeps a quiet pod its last recap, deletes the older ones, and it stays quiet', async () => {
      const { podId } = await install();
      await say(podId, ago(40));
      await summarise(podId, ago(60), { title: 'older' });
      await summarise(podId, ago(39), { title: 'last' });

      await SummarizerService.garbageCollectForDigest();
      expect(await titles()).toEqual(['last']);
      await SchedulerService.dispatchPodSummaryRequests();
      expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    });

    it('cleans the other summary types as before', async () => {
      const podId = new mongoose.Types.ObjectId();
      await summarise(podId, ago(30), { title: 'recap' });
      await summarise(podId, ago(30), { title: 'posts', type: 'posts' });
      await summarise(undefined, ago(30), { title: 'podless chats' });
      await summarise(undefined, ago(30), { title: 'digest', type: 'daily-digest' });

      await SummarizerService.garbageCollectForDigest();
      expect(await titles()).toEqual(['digest', 'recap']);
    });

    it('keeps the recap past the 30 day clean-up too', async () => {
      const podId = new mongoose.Types.ObjectId();
      await summarise(podId, ago(900), { title: 'older' });
      await summarise(podId, ago(800), { title: 'last' });
      await summarise(undefined, ago(800), { title: 'old digest', type: 'daily-digest' });

      await SummarizerService.cleanOldSummaries(30);
      expect(await titles()).toEqual(['last']);
    });

    it('removes a digest at 29 days, since it can quote a message a day older than itself', async () => {
      const [podId, day] = [new mongoose.Types.ObjectId(), 24];
      await summarise(podId, ago(29.5 * day), { title: 'recap at 29.5' });
      await summarise(podId, ago(1), { title: 'last recap' });
      await summarise(undefined, ago(29.5 * day), { title: 'digest at 29.5', type: 'daily-digest' });
      await summarise(undefined, ago(28.5 * day), { title: 'digest at 28.5', type: 'daily-digest' });

      await SummarizerService.cleanOldSummaries(30);
      expect(await titles()).toEqual(['digest at 28.5', 'last recap', 'recap at 29.5']);
    });

    it('keeps the recap the check reads, under a newer one another agent posted', async () => {
      const { podId } = await install();
      await say(podId, ago(50));
      await summarise(podId, ago(60), { title: 'older' });
      await summarise(podId, ago(40), { title: 'bot' });
      await summarise(podId, ago(30), { title: 'agent', metadata: { source: 'agent' } });

      await SummarizerService.garbageCollectForDigest();
      await SummarizerService.cleanOldSummaries(1);
      expect(await titles()).toEqual(['agent', 'bot']);
      await SchedulerService.dispatchPodSummaryRequests();
      expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    });

    it('does not let an empty hour replace the recap or mark messages read', async () => {
      const { podId } = await install();
      await summarise(podId, ago(60), { title: 'recap' });
      await say(podId, ago(50));
      await summarise(podId, ago(30), { title: 'Quiet Hour', metadata: { totalItems: 0 } });

      await SummarizerService.garbageCollectForDigest();
      expect(await titles()).toEqual(['recap']);
      await SchedulerService.dispatchPodSummaryRequests();
      expect(sentPods()).toEqual([String(podId)]);
    });
  });

  it("ignores another agent's posted summary when deciding what the bot has covered", async () => {
    const { podId } = await install();
    await summarise(podId, ago(4));
    await say(podId, ago(2));
    await summarise(podId, ago(1), { metadata: { source: 'agent' } });

    await SchedulerService.dispatchPodSummaryRequests();
    expect(sentPods()).toEqual([String(podId)]);
  });

  it('skips and logs a pod whose check fails, and still serves the next one', async () => {
    const broken = await install();
    const fine = await install();
    await say(broken.podId, ago(1));
    await say(fine.podId, ago(1));
    const real = AgentMessageService.authorIdsSince.bind(AgentMessageService);
    jest.spyOn(AgentMessageService, 'authorIdsSince').mockImplementation((podId, since) => (
      String(podId) === String(broken.podId) ? Promise.reject(new Error('store down')) : real(podId, since)
    ));

    await expect(SchedulerService.dispatchPodSummaryRequests()).resolves.toEqual({ enqueued: 1 });
    expect(sentPods()).toEqual([String(fine.podId)]);
    expect(logOutboundFailure).toHaveBeenCalledTimes(1);
    expect(logOutboundFailure.mock.calls[0][0]).toContain(String(broken.podId));
    expect(logged()).toContain('Pod summary dispatch: 1 sent, 0 skipped with no new message, 1 skipped on a failed check');
  });

  it('a summary asked for by hand is sent for a quiet pod', async () => {
    const { podId } = await install();
    await summarise(podId, ago(1));

    await SchedulerService.dispatchPodSummaryRequests({ trigger: 'manual-refresh' });
    expect(sentPods()).toEqual([String(podId)]);
  });

  it('the pod refresh route runs for a quiet pod', async () => {
    const row = await install();
    await summarise(row.podId, ago(1));
    const Pod = require('../../models/Pod');
    await Pod.create({
      _id: row.podId, name: 'quiet', type: 'chat', createdBy: person._id, members: [person._id],
    });
    AgentEventService.enqueue.mockImplementationOnce(async () => {
      await summarise(row.podId, new Date(), { metadata: { source: 'pod', eventId: 'evt-hand' } });
      return { _id: 'evt-hand' };
    });
    const app = express();
    app.use(express.json());
    // eslint-disable-next-line global-require
    app.use('/api/summaries', require('../../routes/summaries'));
    jest.spyOn(require('../../services/dmService'), 'canViewPod').mockResolvedValue(true);

    const res = await request(app).post(`/api/summaries/pod/${row.podId}/refresh`).send({}).expect(200);
    expect(res.body.queued).toBe(false);
    expect(sentPods()).toEqual([String(row.podId)]);
  });

  it('the debug trigger is by hand too', async () => {
    const run = jest.spyOn(SchedulerService, 'runSummarizer').mockResolvedValue({});
    await SchedulerService.triggerSummarizer();
    expect(run).toHaveBeenCalledWith({ trigger: 'manual-trigger' });
  });

  describe('a deleted message', () => {
    const { deleteMessage } = require('../../controllers/messageController');
    const remove = async (message) => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await deleteMessage({ params: { id: String(message._id) }, userId: String(person._id) }, res);
      expect(res.json).toHaveBeenCalledWith({ msg: 'Message deleted', message: null, files: [] });
    };
    beforeEach(() => { jest.spyOn(console, 'info').mockImplementation(() => {}); });

    it('takes the recap that read it, and the next run asks for one from what is left', async () => {
      const { podId } = await install();
      await say(podId, ago(5));
      const secret = await say(podId, ago(3), { content: 'take this back' });
      await summarise(podId, ago(2), { content: 'they said: take this back' });

      await remove(secret);
      expect(await Summary.countDocuments({ podId })).toBe(0);
      await SchedulerService.dispatchPodSummaryRequests();
      expect(sentPods()).toEqual([String(podId)]);
      expect((await Message.find({ podId }).lean()).map((m) => m.content)).toEqual(['hello']);
    });

    it('leaves a recap that had not read it', async () => {
      const { podId } = await install();
      await say(podId, ago(5));
      await summarise(podId, ago(4));
      const later = await say(podId, ago(1));

      await remove(later);
      expect(await Summary.countDocuments({ podId })).toBe(1);
    });

    it('asks for nothing once no message is left', async () => {
      const { podId } = await install();
      const only = await say(podId, ago(3));
      await summarise(podId, ago(2));

      await remove(only);
      await SchedulerService.dispatchPodSummaryRequests();
      await SchedulerService.dispatchPodSummaryRequests();
      expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    });

    it('takes the recap that read an intro the first listen rewrites', async () => {
      const { podId } = await install();
      const agentId = new mongoose.Types.ObjectId();
      const { snapshotPointer } = require('../../services/installIntroCopy');
      await say(podId, ago(3), {
        userId: agentId,
        authorKind: 'kernel',
        payload: { kind: 'install-intro' },
        content: "Hi all — I'm Rivet. As I post this, nothing is running me yet, so mentioning me won't "
          + 'reach anyone. Whoever installed me can start me with `npx x agent run rivet` on the machine '
          + `where I should live — then @rivet will get through. ${snapshotPointer('rivet')}`,
      });
      await summarise(podId, ago(2), { content: 'Rivet says nothing is running it' });
      const { settleInstallIntroOnFirstListen } = require('../../services/installIntroOnListen');

      await expect(settleInstallIntroOnFirstListen({ agentUserId: agentId, podIds: [podId] })).resolves.toBe(1);
      expect(await Summary.countDocuments({ podId })).toBe(0);
    });

    it('keeps, after a retention delete, only a recap that started later', async () => {
      const { podId } = await install();
      const { dropRecapsCovering } = require('../../services/summaryRetention');
      const window = (title, startHours, endHours) => summarise(podId, ago(endHours), {
        title, timeRange: { start: ago(startHours), end: ago(endHours) },
      });
      await window('read the expired', 800, 2);
      await window('started later', 20, 2);
      await summarise(podId, ago(2), { title: 'default hour' });

      await dropRecapsCovering(podId, [ago(900), ago(720)]);
      expect((await Summary.find({ podId }).lean()).map((row) => row.title)).toEqual(['started later']);
      // A delete or edit still goes by the end alone.
      await dropRecapsCovering(podId, ago(720));
      expect(await Summary.countDocuments({ podId })).toBe(0);
    });

    it('is still deleted when the recap cannot be', async () => {
      const { podId } = await install();
      const message = await say(podId, ago(3));
      jest.spyOn(Summary, 'deleteMany').mockRejectedValueOnce(new Error('down'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await remove(message);
      expect(await Message.countDocuments({ podId })).toBe(0);
      expect(warn.mock.calls[0].join(' ')).toContain(String(podId));
    });
  });

  it('reads the covered mark from the timeRange the bot persists', async () => {
    const row = await install();
    global.mockRuntimeInstallation = row.toObject();
    const app = express();
    app.use(express.json());
    // eslint-disable-next-line global-require
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    await request(app).post(`/api/agents/runtime/pods/${row.podId}/summaries`)
      .send({ summary: 's', source: 'pod', timeRange: { start: ago(9), end: ago(2) } })
      .expect(200);

    await say(row.podId, ago(3));
    await SchedulerService.dispatchPodSummaryRequests();
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    await say(row.podId, ago(1));
    await SchedulerService.dispatchPodSummaryRequests();
    expect(sentPods()).toEqual([String(row.podId)]);
  });
});

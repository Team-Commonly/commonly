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

  it('stays quiet after the daily garbage collection deletes the summary', async () => {
    const row = await install();
    await say(row.podId, ago(40));
    await AgentInstallation.updateOne({ _id: row._id }, { $set: { summaryCoveredThrough: ago(39) } });

    await SchedulerService.dispatchPodSummaryRequests();
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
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

  describe('what the bot persists', () => {
    const post = (row, body) => {
      global.mockRuntimeInstallation = row.toObject();
      const app = express();
      app.use(express.json());
      // eslint-disable-next-line global-require
      app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
      return request(app).post(`/api/agents/runtime/pods/${row.podId}/summaries`).send(body);
    };
    const stored = async (row) => (await AgentInstallation.findById(row._id).lean()).summaryCoveredThrough;

    it('records how far the summary read, and never moves it back', async () => {
      const row = await install();
      const newest = ago(2);
      const body = (end) => ({
        summary: 's', source: 'pod', timeRange: { start: ago(9), end },
      });
      await post(row, body(newest)).expect(200);
      expect((await stored(row)).getTime()).toBe(newest.getTime());
      await post(row, body(ago(6))).expect(200);
      expect((await stored(row)).getTime()).toBe(newest.getTime());
    });

    it('records nothing for an integration summary', async () => {
      const row = await install();
      await post(row, { summary: 's', source: 'discord' }).expect(200);
      expect(await stored(row)).toBeUndefined();
    });
  });
});

/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * GitHub sends a merge once. The receipt used to be saved before the task was
 * finished, so a server that stopped in between left the task open for good: the
 * same event sent again was dropped as a repeat. The receipt now keeps what is
 * left to do, and a job does it.
 *
 * A stop is a step that never returns, so nothing after it runs. Real Mongo, a
 * signed event through the real route, the real handler, board and card.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'github-delivery-crash-test-secret';

jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));

const crypto = require('crypto');
const http = require('http');
const express = require('express');
const request = require('supertest');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const Message = require('../../models/Message');
const AgentEvent = require('../../models/AgentEvent');
const GithubGigBinding = require('../../models/GithubGigBinding');
const GithubGigDelivery = require('../../models/GithubGigDelivery');
const { AgentInstallation } = require('../../models/AgentRegistry');
const ActivityService = require('../../services/activityService');
const AgentMessageService = require('../../services/agentMessageService');
const taskEvents = require('../../services/taskEventService');
const outcomeNotice = require('../../services/taskOutcomeNoticeService');
const { sendDueWakes } = require('../../services/taskOwedWakes');
const { sweepGithubDeliveries } = require('../../services/githubDeliveryService');
const route = require('../../routes/webhooks/github');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

jest.setTimeout(120000);
const SECRET = 'test-webhook-secret';
const PR = 'https://github.com/example-org/example-repo/pull/7';
const MERGE = JSON.stringify({
  action: 'closed',
  installation: { id: 123 },
  repository: { owner: { login: 'example-org' }, name: 'example-repo' },
  pull_request: { number: 7, title: 'Example change', merged: true },
});
const later = (minutes) => new Date(Date.now() + minutes * 60 * 1000);

describe('a merge that GitHub sends once', () => {
  let server;
  let owner;
  let pod;
  let sent;

  beforeAll(async () => {
    await setupMongoDb();
    await Promise.all([Task.init(), AgentEvent.init(), GithubGigDelivery.init()]);
    const app = express();
    app.use('/api/webhooks/github', route.githubGigRawBody);
    app.use('/api/webhooks/github', route);
    server = http.createServer(app);
    await new Promise((resolve) => { server.listen(0, resolve); });
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
    await closeMongoDb();
  });

  beforeEach(async () => {
    process.env.GITHUB_GIG_WEBHOOK_SECRET = SECRET;
    process.env.GITHUB_GIG_ENABLED = 'true';
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await clearMongoDb();
    sent = crypto.randomUUID();
    owner = await User.create({
      username: 'crash-owner', email: 'crash-owner@test.com', password: 'Password123!', verified: true,
    });
    const rivet = await User.create({
      username: 'rivet', email: 'rivet@agents.commonly.local', password: 'Password123!', verified: true, isBot: true,
      botType: 'agent', botMetadata: { agentName: 'rivet', instanceId: 'default', displayName: 'rivet' },
    });
    pod = await Pod.create({ name: 'Merges', type: 'team', createdBy: owner._id, members: [owner._id, rivet._id] });
    await AgentInstallation.create({
      agentName: 'rivet', instanceId: 'default', podId: pod._id, version: '1.0.0', installedBy: owner._id,
      config: { runtime: { runtimeType: 'wrapper' } },
    });
    await GithubGigBinding.create({
      installationId: '123', owner: 'example-org', repo: 'example-repo', podId: pod._id, createdBy: owner._id,
    });
    await Task.create([
      {
        podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'Order the keys', status: 'pending', prUrl: PR,
        createdByUserId: String(owner._id),
      },
      {
        podId: pod._id, taskNum: 2, taskId: 'TASK-002', title: 'Send the keys', status: 'pending', dep: 'TASK-001',
        assignee: 'rivet',
      },
    ]);
  });
  afterEach(() => {
    delete process.env.GITHUB_GIG_WEBHOOK_SECRET;
    delete process.env.GITHUB_GIG_ENABLED;
    jest.restoreAllMocks();
  });

  const deliver = () => request(server).post('/api/webhooks/github')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(MERGE).digest('hex')}`)
    .set('X-GitHub-Event', 'pull_request')
    .set('X-GitHub-Delivery', sent)
    .send(MERGE);
  const first = () => Task.findOne({ podId: pod._id, taskId: 'TASK-001' }).lean();
  const receipts = () => GithubGigDelivery.find({}).lean();

  // The server gets the event and stops at the first call of this step.
  const stopAt = async (target, method, isTheStep = () => true) => {
    const real = target[method].bind(target);
    let spy;
    const stopped = new Promise((resolve) => {
      spy = jest.spyOn(target, method).mockImplementation((...args) => {
        if (!isTheStep(...args)) return real(...args);
        resolve('stopped');
        return new Promise(() => {});
      });
    });
    const answer = deliver();
    const answered = answer.then((res) => `answered ${res.status}`, () => 'cut off');
    expect(await Promise.race([stopped, answered])).toBe('stopped');
    answer.abort();
    spy.mockRestore();
  };
  // The server runs again: both jobs that finish what is left, as they are 3 minutes on.
  const startAgain = async (at = later(3)) => {
    await sweepGithubDeliveries(() => at);
    await sendDueWakes(at);
  };
  // What is there after a merge, counted, so that anything done twice shows.
  const state = async () => {
    const task = await first();
    return {
      status: task.status,
      merges: task.updates.filter(({ text }) => text.includes('linked pull request merged')).length,
      agentWakes: await AgentEvent.countDocuments({ agentName: 'rivet', 'payload.boardWake': true }),
      creatorTold: (await ActivityService.getRecap(owner._id, {})).createdTasks.length,
      cards: await Message.countDocuments({ podId: pod._id, 'payload.kind': 'gig-card' }),
      receipts: (await receipts()).map(({ work }) => (work ? 'unfinished' : 'finished')),
    };
  };
  const ONCE = {
    status: 'done', merges: 1, agentWakes: 1, creatorTold: 1, cards: 1, receipts: ['finished'],
  };

  test('is done at once when nothing goes wrong, and once when GitHub is asked to send it again', async () => {
    expect((await deliver()).status).toBe(204);
    expect(await state()).toEqual(ONCE);
    expect((await deliver()).status).toBe(204);
    await startAgain();
    expect(await state()).toEqual(ONCE);
  });

  describe.each([
    ['finishing the task', () => stopAt(Task, 'findOneAndUpdate', (_filter, update) => update.$set?.status === 'done')],
    ['waking the agent whose task waited', () => stopAt(taskEvents, 'notifyPodAgents')],
    ["telling the task's creator", () => stopAt(outcomeNotice, 'tellTaskCreator')],
    ['noting that the tasks are finished', () => stopAt(GithubGigDelivery, 'updateOne', (_filter, update) => Boolean(update.$set))],
    ['posting the card', () => stopAt(AgentMessageService, '_postToTarget')],
    ['noting that the event is done', () => stopAt(GithubGigDelivery, 'updateOne', (_filter, update) => Boolean(update.$unset))],
  ])('with a server that stops before %s', (_step, stop) => {
    test('is done after the restart, everything once, without being sent again', async () => {
      await stop();
      expect((await receipts())[0].work).toBeDefined();
      await startAgain();
      expect(await state()).toEqual(ONCE);
      await startAgain(later(9));
      expect((await deliver()).status).toBe(204);
      expect(await state()).toEqual(ONCE);
    });
  });

  test('waits until the first run must be over', async () => {
    await stopAt(AgentMessageService, '_postToTarget');
    await sweepGithubDeliveries(() => later(1));
    expect(await state()).toMatchObject({ cards: 0, receipts: ['unfinished'] });
  });

  test('is done once by two servers that start at the same moment', async () => {
    await stopAt(Task, 'findOneAndUpdate', (_filter, update) => update.$set?.status === 'done');
    await Promise.all([startAgain(), startAgain()]);
    await startAgain(later(9));
    expect(await state()).toEqual(ONCE);
  });

  test('posts one card when the first run stalls before it, and goes on beside the next', async () => {
    const real = AgentMessageService._postToTarget.bind(AgentMessageService);
    let goOn;
    let answer;
    await new Promise((stalled) => {
      jest.spyOn(AgentMessageService, '_postToTarget').mockImplementationOnce(async (post) => {
        await new Promise((resolve) => { goOn = resolve; stalled(); });
        return real(post);
      });
      answer = deliver().then((res) => res.status);
    });
    await startAgain();
    expect(await state()).toEqual(ONCE);
    goOn();
    expect(await answer).toBe(204);
    expect(await state()).toEqual(ONCE);
  });

  test("doesn't close what an agent finished before the merge and somebody opened again, or a new task", async () => {
    const task = { podId: pod._id, taskId: 'TASK-001' };
    await Task.updateOne(task, { $set: { status: 'done', completedAt: new Date() } });
    await stopAt(AgentMessageService, '_postToTarget');
    await Task.updateOne(task, { $set: { status: 'pending', completedAt: null } });
    await Task.create({
      podId: pod._id, taskNum: 3, taskId: 'TASK-003', title: 'Follow up', status: 'pending', prUrl: PR,
    });
    await startAgain();
    expect(await state()).toMatchObject({ status: 'pending', merges: 0, cards: 1, receipts: ['finished'] });
    expect(await Task.findOne({ podId: pod._id, taskId: 'TASK-003' }).lean()).toMatchObject({ status: 'pending' });
  });

  test.each([
    ['after', () => stopAt(AgentMessageService, '_postToTarget')],
    ['before', () => stopAt(GithubGigDelivery, 'updateOne', (_filter, update) => Boolean(update.$set))],
  ])("doesn't close a task again that somebody opened again, when the server stopped %s noting its tasks", async (_name, stop) => {
    await stop();
    await Task.updateOne({ podId: pod._id, taskId: 'TASK-001' }, { $set: { status: 'pending', completedAt: null } });
    await startAgain();
    expect(await state()).toMatchObject({ status: 'pending', merges: 1, cards: 1, receipts: ['finished'] });
  });

  test.each([
    ['no longer reports to a pod', () => GithubGigBinding.deleteMany({})],
    ['reports to another pod now', () => GithubGigBinding.updateMany({}, { $set: { podId: '000000000000000000000001' } })],
  ])('is left alone when the repository %s', async (_name, rebind) => {
    await stopAt(Task, 'findOneAndUpdate', (_filter, update) => update.$set?.status === 'done');
    await rebind();
    await startAgain();
    expect(await state()).toMatchObject({ status: 'pending', cards: 0, receipts: ['finished'] });
  });

  test('waits while GitHub activity is switched off', async () => {
    await stopAt(AgentMessageService, '_postToTarget');
    process.env.GITHUB_GIG_ENABLED = 'false';
    await startAgain();
    expect((await receipts())[0].work).toMatchObject({ tries: 0 });
    process.env.GITHUB_GIG_ENABLED = 'true';
    await startAgain();
    expect(await state()).toEqual(ONCE);
  });

  test('stays owed while it fails, whatever happens to the others', async () => {
    await stopAt(AgentMessageService, '_postToTarget');
    // Another one, older, that fails for a reason of its own.
    const elsewhere = '000000000000000000000001';
    await GithubGigBinding.create({
      installationId: '123', owner: 'example-org', repo: 'other', podId: elsewhere, createdBy: owner._id,
    });
    const [{ work }] = await receipts();
    await GithubGigDelivery.create({
      deliveryId: crypto.randomUUID(), bodyHash: 'other',
      work: { ...work, podId: elsewhere, location: { ...work.location, repo: 'other' }, startedAt: new Date(0) },
    });
    const real = AgentMessageService._postToTarget.bind(AgentMessageService);
    jest.spyOn(AgentMessageService, '_postToTarget').mockImplementation(async (post) => {
      if (post.podId === elsewhere) throw new Error('no such pod');
      return real(post);
    });
    await startAgain();
    expect(await state()).toEqual({ ...ONCE, receipts: ['finished', 'unfinished'] });
  });
});

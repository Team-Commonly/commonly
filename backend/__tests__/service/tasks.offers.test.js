/**
 * F846 — an offer of unclaimed work reaches an agent, or the work is offered again.
 *
 * The kernel sweep offers a pod's unclaimed tasks once, and marks each as offered.
 * A board change that joined the unread offer rewrote its text without the list,
 * and an offer that was never read left its tasks marked, so nobody heard of them
 * until somebody changed them.
 *
 * Real Mongo, the real routes, the real sweep and the real board fan-out.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-offers-test-secret';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});
jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));
jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const KernelWorkSweepService = require('../../services/kernelWorkSweepService');
const { sendDueWakes } = require('../../services/taskOwedWakes');
const { hash } = require('../../utils/secret');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

jest.setTimeout(180000);
const HOUR = 60 * 60 * 1000;
const NAMES = ['rivet', 'marlow'];

describe('an offer of unclaimed work (F846)', () => {
  let app;
  let owner;
  let pod;

  beforeAll(async () => {
    await setupMongoDb();
    await Promise.all([Task.init(), AgentEvent.init()]);
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', require('../../routes/tasksApi'));
  });

  const install = (agentName) => AgentInstallation.create({
    agentName,
    instanceId: 'default',
    podId: pod._id,
    version: '1.0.0',
    installedBy: owner._id,
    config: {
      runtime: { runtimeType: 'wrapper' },
      boardWake: { enabled: true },
      workDiscovery: { enabled: true, role: 'implementer' },
    },
  });

  beforeEach(async () => {
    await clearMongoDb();
    owner = await User.create({
      username: 'offer-owner', email: 'offer-owner@test.com', password: 'Password123!', verified: true,
    });
    const agents = await User.create(NAMES.map((name) => ({
      username: name,
      email: `${name}@agents.commonly.local`,
      password: 'Password123!',
      verified: true,
      isBot: true,
      botType: 'agent',
      botMetadata: { agentName: name, instanceId: 'default', displayName: name },
      agentRuntimeTokens: [{ tokenHash: hash(`cm_agent_offer_${name}`), label: name, createdAt: new Date() }],
    })));
    pod = await Pod.create({
      name: 'Offers', type: 'team', createdBy: owner._id, members: [owner._id, ...agents.map((agent) => agent._id)],
    });
    await install('rivet');
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await clearMongoDb();
    await closeMongoDb();
  });

  const patch = (num, fields) => request(app).patch(`/api/v1/tasks/${pod._id}/TASK-00${num}`)
    .set('Authorization', `Bearer ${generateTestToken(owner._id)}`).send(fields).expect(200);
  const note = (num, text) => request(app).post(`/api/v1/tasks/${pod._id}/TASK-00${num}/updates`)
    .set('Authorization', `Bearer ${generateTestToken(owner._id)}`).send({ text }).expect(200);
  const task = (num, fields = {}) => Task.create({
    podId: pod._id, taskNum: num, taskId: `TASK-00${num}`, title: `job ${num}`, status: 'pending', ...fields,
  });
  const waitFor = async (check) => {
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const found = await check();
      if (found) return found;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
    throw new Error('timed out');
  };
  const told = () => waitFor(async () => !await Task.exists({ 'owedWakes.0': { $exists: true } }));
  let start;
  beforeEach(() => { start = Date.now(); });
  const sweep = async (hours = 0) => (await KernelWorkSweepService.wakeForFoundWork(new Date(start + hours * HOUR))).woken;
  const seat = (agentName) => ({ agentName, instanceId: 'default' });
  // What the agent gets when it asks for its events, all of it in one wake.
  const read = async (agentName = 'rivet') => {
    const events = await AgentEventService.list({ ...seat(agentName), limit: 10 });
    expect(events).toHaveLength(1);
    return events[0];
  };
  const readText = async () => (await read()).payload.content;
  const offered = (content) => content.split('\n').filter((line) => line.startsWith('- TASK-') && line.includes('] job '))
    .map((line) => line.slice(2, 10));

  // Blocked, so its agent has room for other work.
  const ownRow = () => task(1, { title: 'mine', assignee: 'rivet', status: 'blocked' });

  describe('a wake that hasn\'t been read', () => {
    test('keeps the offer when the board moves again', async () => {
      await ownRow();
      await task(2);
      await note(1, 'use the new parser');
      await told();
      expect(await sweep()).toBe(1);
      await note(1, 'and the old tests');
      await told();
      const content = await readText();
      expect(content).toContain('[The board moved in this pod — 2 changes since your last wake, most recent: TASK-001 updated.]');
      expect(content).toContain('[The kernel found unclaimed work in this pod — 1 pending, unassigned:]');
      expect(offered(content)).toEqual(['TASK-002']);
    });

    test('keeps an offer that came first, less what somebody has since', async () => {
      await task(2);
      await task(3);
      expect(await sweep()).toBe(1);
      await patch(2, { assignee: 'rivet' });
      await told();
      const content = await readText();
      expect(content).toContain('TASK-002 — [P2] job 2 [pending]');
      expect(content).toContain('— 1 pending, unassigned:]');
      expect(content.slice(content.indexOf('[The kernel found'))).not.toContain('TASK-002');
      expect(content).toContain('- TASK-003 — [P2] job 3');
    });

    test('says nothing of an offer whose only task was given to its agent', async () => {
      await task(2);
      expect(await sweep()).toBe(1);
      await patch(2, { assignee: 'rivet' });
      await told();
      expect(await readText()).not.toContain('The kernel found unclaimed work');
    });

    test('keeps the first offer when more work turns up', async () => {
      await task(2);
      expect(await sweep()).toBe(1);
      await task(3, { priority: 'P0' });
      expect(await sweep(2)).toBe(1);
      const content = await readText();
      expect(content).toContain('— 2 pending, unassigned:]');
      expect(offered(content)).toEqual(['TASK-003', 'TASK-002']);
    });

    test('still says how the board moved when an offer joins it', async () => {
      await ownRow();
      await task(2);
      await note(1, 'use the new parser');
      await told();
      expect(await sweep()).toBe(1);
      const content = await readText();
      expect(content).toContain('[The board moved in this pod — TASK-001 was updated: mine.]');
      expect(offered(content)).toEqual(['TASK-002']);
      expect(content.match(/Board pod: /g)).toHaveLength(1);
    });

    test('keeps an offer that joins while a board change is being added', async () => {
      await ownRow();
      await task(2);
      await note(1, 'use the new parser');
      await told();
      const write = AgentEvent.updateOne.bind(AgentEvent);
      let between = false;
      jest.spyOn(AgentEvent, 'updateOne').mockImplementation(async (...args) => {
        if (!between && args[1]?.$set?.['payload.boardChanges']) {
          between = true;
          expect(await sweep()).toBe(1);
        }
        return write(...args);
      });
      await note(1, 'and the old tests');
      await told();
      expect(between).toBe(true);
      const content = await readText();
      expect(content).toContain('2 changes since');
      expect(offered(content)).toEqual(['TASK-002']);
    });
  });

  describe('an offer that nobody read', () => {
    const lose = {
      'its agent never came for': (event) => AgentEvent.updateOne({ _id: event._id }, { $set: { status: 'expired' } }),
      'its agent failed on': async (event) => {
        await read(event.agentName);
        await AgentEventService.recordFailure(event._id, event.agentName, 'default', 'the run failed');
      },
    };
    const unread = (agentName = 'rivet') => AgentEvent.findOne({ agentName, status: 'pending', deliveryMode: 'wake' }).lean();

    test.each(Object.entries(lose))('that %s is made again', async (_how, end) => {
      await task(2);
      expect(await sweep()).toBe(1);
      expect(await sweep(2)).toBe(0);
      await end(await unread());
      expect(await sweep(4)).toBe(1);
      expect(offered(await readText())).toEqual(['TASK-002']);
      expect(await sweep(6)).toBe(0);
    });

    test('is made again when it had joined another wake', async () => {
      await ownRow();
      await task(2);
      await note(1, 'use the new parser');
      await told();
      expect(await sweep()).toBe(1);
      await lose['its agent failed on'](await unread());
      expect(await sweep(2)).toBe(1);
    });

    test('is not made again when another agent got it', async () => {
      await install('marlow');
      await task(2);
      expect(await sweep()).toBe(2);
      const { _id, payload } = await read('marlow');
      await AgentEventService.acknowledge(_id, 'marlow', 'default', { outcome: 'no_action' }, payload.deliveryId);
      await lose['its agent never came for'](await unread());
      expect(await sweep(2)).toBe(0);
    });

    // Both wakes reach their week in the same clean-up: one was read, the other expires.
    test('is not made again a week after another agent got it', async () => {
      await install('marlow');
      await task(2);
      expect(await sweep()).toBe(2);
      const { _id, payload } = await read('marlow');
      await AgentEventService.acknowledge(_id, 'marlow', 'default', { outcome: 'no_action' }, payload.deliveryId);
      await AgentEvent.collection.updateMany({}, { $set: { createdAt: new Date(start - 8 * 24 * HOUR) } });
      await AgentEventService.garbageCollect();
      expect((await AgentEvent.findOne({ agentName: 'rivet' }).lean()).status).toBe('expired');
      expect(await sweep(2)).toBe(0);
      // Nothing looks for the read one any more.
      await AgentEventService.garbageCollect();
      expect(await AgentEvent.countDocuments({ agentName: 'marlow' })).toBe(0);
    });

    // The event is all that says an offer has to go back.
    test('is still made again when a clean-up can\'t read what is looked up', async () => {
      await task(2);
      expect(await sweep()).toBe(1);
      const running = await read();
      await AgentEventService.recordFailure(running._id, 'rivet', 'default', 'the run failed');
      await AgentEvent.collection.updateMany({}, {
        $set: { createdAt: new Date(start - 8 * 24 * HOUR), updatedAt: new Date(start - 7 * 24 * HOUR) },
      });
      const down = jest.spyOn(AgentEventService, 'stillLookedUp').mockRejectedValueOnce(new Error('the read failed'));
      await AgentEventService.garbageCollect();
      expect(down).toHaveBeenCalled();
      expect(await sweep(2)).toBe(1);
    });

    test('is not made again when an agent fails on it a week after another got it', async () => {
      await install('marlow');
      await task(2);
      expect(await sweep()).toBe(2);
      const { _id, payload } = await read('marlow');
      await AgentEventService.acknowledge(_id, 'marlow', 'default', { outcome: 'no_action' }, payload.deliveryId);
      await AgentEvent.collection.updateMany(
        { agentName: 'marlow' }, { $set: { createdAt: new Date(start - 8 * 24 * HOUR) } },
      );
      const running = await read();
      await AgentEventService.garbageCollect();
      await AgentEventService.recordFailure(running._id, 'rivet', 'default', 'the run failed');
      expect(await sweep(2)).toBe(0);
    });

    test('is made again once the last agent that had it loses it too', async () => {
      await install('marlow');
      await task(2);
      expect(await sweep()).toBe(2);
      await lose['its agent never came for'](await unread());
      expect(await sweep(2)).toBe(0);
      await lose['its agent never came for'](await unread('marlow'));
      expect(await sweep(4)).toBe(2);
    });

    test('leaves out a task that somebody took in the meantime', async () => {
      await task(2);
      await task(3);
      expect(await sweep()).toBe(1);
      await patch(2, { assignee: 'someone-away' });
      await told();
      await lose['its agent never came for'](await unread());
      expect(await sweep(2)).toBe(1);
      expect(offered(await readText())).toEqual(['TASK-003']);
    });

    test('is made again when it was lost before its tasks were marked', async () => {
      await task(2);
      const enqueue = AgentEventService.enqueue.bind(AgentEventService);
      jest.spyOn(AgentEventService, 'enqueue').mockImplementationOnce(async (event) => {
        const made = await enqueue(event);
        await lose['its agent failed on'](await unread());
        // The sweep of another server.
        expect(await sweep()).toBe(0);
        return made;
      });
      expect(await sweep()).toBe(1);
      expect(await sweep(2)).toBe(1);
    });

    test('is made again after a time in which no agent could be offered work', async () => {
      const looking = (enabled) => AgentInstallation.updateOne({ agentName: 'rivet' }, { $set: { 'config.workDiscovery.enabled': enabled } });
      await task(2);
      expect(await sweep()).toBe(1);
      await lose['its agent failed on'](await unread());
      await looking(false);
      expect(await sweep(2)).toBe(0);
      // Failed wakes are deleted after a week.
      await AgentEvent.deleteMany({});
      await looking(true);
      expect(await sweep(200)).toBe(1);
    });

    test('can be looked up by its index', async () => {
      await task(2);
      await sweep();
      await lose['its agent never came for'](await unread());
      const distinct = jest.spyOn(AgentEvent, 'distinct');
      const find = jest.spyOn(AgentEvent, 'find');
      await sweep(2);
      const filters = [...distinct.mock.calls.map(([, filter]) => filter), ...find.mock.calls.map(([filter]) => filter)]
        .filter((filter) => filter?.offers);
      jest.restoreAllMocks();
      expect(filters).toHaveLength(3);
      for (const filter of filters) {
        // eslint-disable-next-line no-await-in-loop
        const { queryPlanner } = await AgentEvent.find(filter).explain('queryPlanner');
        // Chosen or not: with so few events the planner may take another one.
        expect(JSON.stringify(queryPlanner)).toContain('"indexName":"offers_carried"');
      }
    });

    test('is made again three times a day at most, so an agent that always fails isn\'t started every hour', async () => {
      await task(2);
      let made = 0;
      for (let hour = 0; hour < 24; hour += 1) {
        // eslint-disable-next-line no-await-in-loop
        made += await sweep(hour);
        // eslint-disable-next-line no-await-in-loop
        const event = await unread();
        // eslint-disable-next-line no-await-in-loop
        if (event) await lose['its agent failed on'](event);
      }
      expect(made).toBe(4);
      expect(await sweep(26)).toBe(1);
    });

    test('doesn\'t count towards those three when somebody has its tasks', async () => {
      for (const num of [2, 3, 4]) {
        // eslint-disable-next-line no-await-in-loop
        await task(num);
        // eslint-disable-next-line no-await-in-loop
        expect(await sweep(num)).toBe(1);
        // eslint-disable-next-line no-await-in-loop
        await patch(num, { assignee: 'someone-away' });
        // eslint-disable-next-line no-await-in-loop
        await told();
        // eslint-disable-next-line no-await-in-loop
        await lose['its agent never came for'](await unread());
      }
      await task(5);
      expect(await sweep(5)).toBe(1);
      await lose['its agent never came for'](await unread());
      expect(await sweep(6)).toBe(1);
      expect(offered(await readText())).toEqual(['TASK-005']);
    });
  });

  // The finish makes the task due again, then the offer that was on its way marks it.
  test('a task whose dependency finishes while it is being offered is offered again', async () => {
    await task(1, { dep: 'TASK-009', assignee: 'someone-away' });
    await task(2, { dep: 'TASK-001' });
    const enqueue = AgentEventService.enqueue.bind(AgentEventService);
    jest.spyOn(AgentEventService, 'enqueue').mockImplementationOnce(async (event) => {
      await Task.updateOne({ podId: pod._id, taskId: 'TASK-001' }, { $set: { dep: null } });
      await patch(1, { status: 'done' });
      await told();
      return enqueue(event);
    });
    expect(await sweep()).toBe(1);
    expect((await Task.findOne({ podId: pod._id, taskId: 'TASK-001' }).lean()).status).toBe('done');
    expect(await sweep(2)).toBe(1);
  });

  test('a finish that is told again later doesn\'t offer the work behind it a second time', async () => {
    await task(1, { assignee: 'rivet' });
    await task(2, { dep: 'TASK-001' });
    const real = AgentEvent.create.bind(AgentEvent);
    let failed = 0;
    jest.spyOn(AgentEvent, 'create').mockImplementation(async (event) => {
      if (!event.owedKeys) return real(event);
      failed += 1;
      throw new Error('event store unavailable');
    });
    await patch(1, { status: 'done' });
    await waitFor(() => failed);
    expect(await sweep()).toBe(1);
    expect(offered(await readText())).toEqual(['TASK-002']);
    jest.restoreAllMocks();
    await sendDueWakes(new Date(Date.now() + 2 * 60 * 1000));
    await told();
    expect(await AgentEvent.countDocuments({ owedKeys: { $type: 'string' } })).toBe(1);
    expect(await sweep(2)).toBe(0);
  });

  test('no answer carries what the offer keeps for itself', async () => {
    await ownRow();
    await task(2);
    await note(1, 'use the new parser');
    await told();
    await sweep();
    const event = await read();
    for (const key of ['offers', 'offer', 'boardText']) expect(event).not.toHaveProperty(key);
    expect(await Task.findOne({ taskId: 'TASK-002' }).lean()).not.toHaveProperty('offerId');
    const board = await request(app).get(`/api/v1/tasks/${pod._id}`).set('Authorization', 'Bearer cm_agent_offer_rivet').expect(200);
    expect(board.body.tasks.map((row) => row.taskId)).toEqual(['TASK-001', 'TASK-002']);
    for (const row of board.body.tasks) expect(row).not.toHaveProperty('offerId');
  });
});

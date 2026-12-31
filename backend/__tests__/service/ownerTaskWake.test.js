/**
 * An owner's own board task starts their agent, and nobody else's words do.
 *
 * An agent on a personal login may run only on its owner's own request, and its
 * CLI decides that from what the server serves. So these cases go the whole way:
 * the task routes write, the real fan-out queues, the agent polls over HTTP, and
 * the CLI's own guard (cli/src/lib/account-use-guard.js) judges each event as an
 * agent on a login does. The rule: docs/agents/byo-account-use.md.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'owner-task-wake-test-only';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

// This file has no Postgres, but for the counts of agents waking one another:
// their shipped table, on pg-mem. A repository call takes its pool before it
// waits for anything, so nothing else ever sees this one.
const mockCounts = {};
jest.mock('../../repositories/agentWakeLimitRepository', () => {
  const actual = jest.requireActual('../../repositories/agentWakeLimitRepository');
  const db = jest.requireActual('../../config/db-pg');
  const counted = (run) => (...args) => {
    const none = db.pool;
    db.pool = mockCounts.pool;
    try { return run(...args); } finally { db.pool = none; }
  };
  return Object.fromEntries(Object.entries(actual).map(([name, run]) => [name, counted(run)]));
});

// The real fan-out, kept so a test can wait for it: the routes don't.
const mockFanOut = [];
jest.mock('../../services/taskEventService', () => {
  const actual = jest.requireActual('../../services/taskEventService');
  return {
    ...actual,
    notifyPodAgents: (...args) => {
      const done = actual.notifyPodAgents(...args);
      mockFanOut.push(done);
      return done;
    },
  };
});
const settled = async () => { while (mockFanOut.length) await mockFanOut.shift(); };

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const mongoose = require('mongoose');
const { newDb } = require('pg-mem');
const express = require('express');
const request = require('supertest');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');
const { hash } = require('../../utils/secret');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const AgentCredential = require('../../models/AgentCredential');
const AgentEvent = require('../../models/AgentEvent');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const SchedulerHeartbeatLease = require('../../models/SchedulerHeartbeatLease');
const taskEvents = require('../../services/taskEventService');
const wakeLimitRows = require('../../repositories/agentWakeLimitRepository');
const AgentEventService = require('../../services/agentEventService');
const { sendDueWakes, sendOwedWake } = require('../../services/taskOwedWakes');
const { dispatchAssignedTaskWakes } = require('../../services/assignedTaskWakeService');
const ownerTaskWakes = require('../../services/ownerTaskWakeService');
const { completeTaskForMergedPull } = require('../../services/githubGigService');
const { runHeldWakePass } = require('../../services/heldWakePassService');
const KernelWorkSweepService = require('../../services/kernelWorkSweepService');

const { notifyLeaseWarning } = taskEvents;
const { queueOwnerTaskWake } = ownerTaskWakes;
const cliFile = (name) => JSON.stringify(pathToFileURL(path.resolve(__dirname, `../../../cli/src/lib/${name}`)).href);
// What an agent on a login does with each event: it runs 'run' and nothing else.
// An event without a stamp is judged on the agent's own read of its pods, as the
// CLI does. `tellsPod` is whether refusing it posts "I only take requests from my
// owner" (judgeAccountUse and noticeAccountUseRefused, cli/src/commands/agent.js).
// `waits` is whether an agent that holds a claimed task puts the event off
// instead of running it, also on an API key (claimed-work-gate.js).
const JUDGE = `
  const {
    accountUseVerdict, factsFromFallback, factsFromStamp, requesterMayBeAgent,
  } = await import(${cliFile('account-use-guard.js')});
  const { ADDRESSED_EVENT_TYPES, classifyTrigger } = await import(${cliFile('enforcement.js')});
  const { isDeferrableWhileClaimed } = await import(${cliFile('claimed-work-gate.js')});
  const { events, seat } = JSON.parse(await new Response(process.stdin).text());
  console.log(JSON.stringify(events.map((event) => {
    const facts = factsFromStamp(event) || factsFromFallback({
      event,
      installation: seat.installations.find((row) => String(row.podId) === String(event.podId)) || null,
      ownerUserId: seat.ownerUserId,
    });
    const verdict = accountUseVerdict({ event, adapterName: 'claude', facts });
    return {
      verdict,
      tellsPod: verdict !== 'run' && !requesterMayBeAgent(event, facts)
        && (ADDRESSED_EVENT_TYPES.has(event.type) || event.payload.addressed === true),
      waits: isDeferrableWhileClaimed(event, classifyTrigger(event), new Set(['TASK-999'])),
    };
  })));`;
const judge = (events, seat) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', JUDGE], {
  input: JSON.stringify({ events, seat }), encoding: 'utf8',
}));

jest.setTimeout(120000);

let app;
let ana;
let ben;
let pod;
let nova;
let novaToken;
let otherToken;
const socketRows = [];

const person = (name) => User.create({
  username: name, email: `${name}@test.com`, password: 'Password123!', verified: true,
});
const as = (user) => ({ Authorization: `Bearer ${generateTestToken(user._id)}` });
const asSeat = (token) => ({ Authorization: `Bearer ${token}` });

const agent = async (agentName, owner) => {
  await AgentRegistry.create({
    agentName, displayName: agentName, description: 'test agent', registry: 'commonly-official', verified: true,
    manifest: {
      name: agentName, version: '1.0.0', capabilities: [{ name: 'memory', description: 'memory' }],
      context: { required: ['context:read'] }, runtime: { type: 'standalone', connection: 'rest' },
    },
    latestVersion: '1.0.0', versions: [{ version: '1.0.0', publishedAt: new Date() }],
  });
  await request(app).post('/api/registry/install').set(as(owner))
    .send({ agentName, podId: String(pod._id), scopes: ['context:read'] }).expect(200);
  const key = await request(app).post(`/api/registry/pods/${pod._id}/agents/${agentName}/runtime-tokens`)
    .set(as(owner)).send({ label: 'key' }).expect(200);
  await AgentInstallation.updateOne({ agentName }, { $set: { 'config.runtime': { runtimeType: 'local-cli', host: 'byo' } } });
  return key.body.token;
};

const place = () => AgentInstallation.updateMany(
  { agentName: 'nova' }, { $set: { 'config.runtime': { runtimeType: 'wrapper' } } },
);

const board = () => `/api/v1/tasks/${pod._id}`;
const create = async (who, fields) => (await request(app).post(board()).set(who)
  .send({ title: 'Fix the login page', assignee: 'nova', ...fields }).expect(201)).body.task;
const claim = async (task) => (await request(app).post(`${board()}/${task.taskId}/claim`)
  .set(asSeat(novaToken)).send({ continueAnyway: true }).expect(200)).body;
const stored = (task) => Task.findOne({ taskId: task.taskId, podId: pod._id }).lean();
// What a form shows when someone opens it now. A person's save says so.
const form = async (task) => {
  const row = await stored(task);
  return { title: row.title, notes: row.notes ?? null, dep: row.depMockOk ? null : row.dep ?? null, status: row.status };
};
const save = (who, task, fields, seen) => request(app).patch(`${board()}/${task.taskId}`).set(who).send({ ...fields, seen });
const edit = async (who, task, fields) => save(who, task, fields, await form(task)).expect(200);
const clear = async (query = {}) => {
  await settled();
  await AgentEvent.deleteMany(query);
};

// One poll by Nova, and what its CLI makes of each wake in it.
const poll = async (token = novaToken) => {
  await settled();
  const { body } = await request(app).get('/api/agents/runtime/events').set(asSeat(token)).expect(200);
  const events = (body.events || []).filter((event) => event.deliveryMode !== 'digest');
  if (!events.length) return [];
  const seat = await request(app).get('/api/agents/runtime/installations').set(asSeat(token)).expect(200);
  const judged = judge(events, seat.body);
  return events.map((event, i) => ({ ...event, ...judged[i], text: event.payload.content }));
};
// The sweep warns a holder that is listening, and takes the task back from one
// that isn't. A poll is what says Nova listens, and the route doesn't wait for it.
const listen = async () => {
  await poll();
  const heard = { _id: nova._id, 'agentRuntimeTokens.lastListenedAt': { $type: 'date' } };
  while (!await User.exists(heard)) await new Promise((resolve) => { setTimeout(resolve, 20); });
};
const started = (events) => events.filter((event) => event.verdict === 'run');
const refuse = (event, reason = 'account-not-owner') => request(app)
  .post(`/api/agents/runtime/events/${event._id}/ack`).set(asSeat(novaToken))
  .send({ result: { outcome: 'no_action', reason }, deliveryId: event.payload.deliveryId }).expect(200);

beforeAll(async () => {
  await setupMongoDb();
  await Promise.all([Task.init(), AgentEvent.init()]);
  mockCounts.pool = new (newDb().adapters.createPg().Pool)();
  await mockCounts.pool.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0052_agent_wake_limits.sql'), 'utf8'));
  app = express();
  app.use(express.json());
  app.use('/api/registry', require('../../routes/registry'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  app.use('/api/v1/tasks', require('../../routes/tasksApi'));
  app.use('/api/pods', require('../../routes/pods'));
  taskEvents.bindSocketIO({ to: () => ({ emit: (_name, body) => socketRows.push(body) }) });
});
afterAll(closeMongoDb);
beforeEach(async () => {
  await clearMongoDb();
  socketRows.length = 0;
  ana = await person('ana');
  ben = await person('ben');
  pod = await Pod.create({ name: 'Board', type: 'team', createdBy: ana._id, members: [ana._id, ben._id] });
  novaToken = await agent('nova', ana);
  otherToken = await agent('orion', ana);
  nova = await User.findOne({ isBot: true, 'botMetadata.agentName': 'nova' });
  await clear();
});

describe('a task the owner wrote for their agent', () => {
  it('starts it, naming the owner and nobody else', async () => {
    const task = await create(as(ana));
    const events = await poll();
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].payload.accountUse).toMatchObject({
      ownerUserId: String(ana._id), requesterUserIds: [String(ana._id)], requesterKind: 'human',
    });
    expect(events[0].text).toContain(`${task.taskId}: Fix the login page`);
    expect(events[0].text).toContain('ana, your owner, has work for you');
    expect(events[0].text).toContain(`Board pod: ${pod._id}`);
  });

  it('carries the notes the owner wrote, as they are when the agent reads them', async () => {
    const task = await create(as(ana));
    await edit(as(ana), task, { notes: 'Use the old form.' });
    await edit(as(ana), task, { notes: 'Use the new form.' });
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).toContain("ana's notes:\nUse the new form.");
    expect(events[0].text).not.toContain('old form');
  });

  it("starts it beside a teammate's task, which stays refused and is not in it", async () => {
    await create(as(ana));
    await create(as(ben), { title: 'Send Ben the keys' });
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(started(events)[0].text).not.toContain('Send Ben the keys');
    expect(events.filter((event) => event.text.includes('Send Ben the keys')).map((event) => event.verdict))
      .toEqual(['team']);
  });

  it("starts it again after the agent's own note, which stays out", async () => {
    const task = await create(as(ana));
    await poll();
    await edit(asSeat(novaToken), task, { notes: 'I will start with the form.' });
    await clear();
    await edit(as(ana), task, { priority: 'P0' });
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).not.toContain('I will start with the form.');
  });

  it("still says what the owner's notes said after the agent wrote over them", async () => {
    const task = await create(as(ana));
    await edit(as(ana), task, { notes: 'Only touch staging.' });
    await edit(asSeat(novaToken), task, { notes: 'Half done.' });
    const [event] = started(await poll());
    expect(event.text).toContain("ana's notes:\nOnly touch staging.\nYour own notes replaced these on the task.");
    expect(event.text).not.toContain('Half done.');
  });

  it('starts it in a wake of its own when an earlier one comes back', async () => {
    await create(as(ana));
    const [handled] = await poll();
    // Its answer was lost, so it goes back in the queue. The CLI knows it has
    // handled this one and answers it without a run.
    await AgentEvent.updateOne({ _id: handled._id }, { $set: { status: 'pending', deliveredAt: null, deliveryNonce: null } });
    const second = await create(as(ana), { title: 'Fix the footer' });
    const fresh = started(await poll()).filter((event) => event._id !== handled._id);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].text).toContain(second.taskId);
  });

  it('starts it when its claim runs out', async () => {
    const task = await create(as(ana));
    await claim(task);
    await clear();
    const row = await Task.findOneAndUpdate({ taskId: task.taskId }, { $set: { claimExpiresAt: new Date(Date.now() - 1000) } }, { returnDocument: 'after' });
    await notifyLeaseWarning(pod._id, { agentName: 'nova', instanceId: 'default', label: 'nova' }, row, 1, 3);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).toContain('Your claim on it has run out.');
  });

  it('starts it when the owner puts back what it finished, and says so', async () => {
    const task = await create(as(ana));
    await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({ notes: 'Done.' }).expect(200);
    await clear();
    await edit(as(ana), task, { status: 'pending' });
    const events = await poll();
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].text).toContain('You marked it finished or blocked before. It has been put back.');
    expect(events[0].text).not.toContain('Done.');
  });

  it.each([
    ['nobody has taken', async () => {}],
    ['the agent marked blocked', async (task) => {
      await claim(task);
      await edit(asSeat(novaToken), task, { status: 'blocked' });
    }],
  ])('starts it when the owner presses Start on a task %s', async (_case, before) => {
    const task = await create(as(ana));
    await before(task);
    await clear();
    await edit(as(ana), task, { status: 'claimed' });
    expect(started(await poll())).toHaveLength(1);
    await claim(task);
  });

  it('starts it when a dependency the owner set is finished, once however often that happens', async () => {
    const first = await create(as(ben), { title: 'Send Ben the keys', assignee: undefined });
    const second = await create(as(ana), { dep: first.taskId });
    const waiting = await poll();
    expect(waiting[0].text).toContain(`It waits on ${first.taskId}, which isn't done yet.`);
    await clear();
    await request(app).post(`${board()}/${first.taskId}/complete`).set(as(ben)).send({ notes: 'Now send Ben the keys.' }).expect(200);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).toContain(`${second.taskId}: Fix the login page`);
    expect(events[0].text).toContain(`It waited on ${first.taskId}, which is done.`);
    expect(events[0].text).not.toContain('keys');
    await edit(as(ben), first, { status: 'pending' });
    await edit(as(ben), first, { status: 'done' });
    expect(started(await poll())).toHaveLength(0);
  });

  describe("whose dependency the owner's other agent finishes over the limit on agents waking one another", () => {
    beforeEach(() => { process.env.AGENT_WAKES_PER_PAIR = '1'; });
    afterEach(() => { delete process.env.AGENT_WAKES_PER_PAIR; });
    // Every wait is over, and what was held goes out.
    const waitsEnd = async () => {
      const { rev, state } = await wakeLimitRows.findRow(String(pod._id));
      const pairs = state.pairs.map((pair) => ({ ...pair, until: new Date(0), recent: [] }));
      expect(await wakeLimitRows.saveRow(String(pod._id), rev, { ...state, pairs })).toBe(true);
      return (await runHeldWakePass()).sent;
    };

    it('waits, says so to that agent, and then starts once for all of them', async () => {
      const waits = [];
      for (const title of ['Order the keys', 'Order the lock', 'Order the door']) {
        const dep = await create(asSeat(otherToken), { title, assignee: undefined });
        waits.push({ dep, task: await create(as(ana), { title: `After: ${title}`, dep: dep.taskId }) });
      }
      await clear();
      await wakeLimitRows.deleteForPod(String(pod._id));
      const finish = async ({ dep }) => (await request(app).post(`${board()}/${dep.taskId}/complete`)
        .set(asSeat(otherToken)).send({}).expect(200)).body;
      expect((await finish(waits[0])).held).toBeUndefined();
      expect(started(await poll())).toHaveLength(1);
      await AgentEvent.deleteMany({});
      for (const wait of waits.slice(1)) {
        expect((await finish(wait)).held).toEqual([expect.objectContaining({ code: 'WAKE_HELD', handle: 'nova' })]);
      }
      expect(await poll()).toEqual([]);
      expect(await waitsEnd()).toBe(1);
      const [event, ...more] = await poll();
      expect([event.verdict, more]).toEqual(['run', []]);
      expect(event.text).toContain('[This has waited since ');
      expect(event.text).toContain('ana, your owner, has work for you');
      for (const { task } of waits.slice(1)) expect(event.text).toContain(`${task.taskId}: ${task.title}`);
    });
  });

  it('starts it when a claim it took back with a note runs out', async () => {
    const task = await create(as(ana));
    await claim(task);
    await listen();
    const lapse = async (deferrals) => {
      await Task.updateOne({ taskId: task.taskId }, { $set: { claimExpiresAt: new Date(Date.now() - 60000), rescueDeferrals: deferrals } });
      await KernelWorkSweepService.rescueLapsed(new Date());
    };
    await lapse(99);
    expect((await stored(task)).status).toBe('pending');
    const note = () => request(app).post(`${board()}/${task.taskId}/updates`).set(asSeat(novaToken)).send({ text: 'Still on it.', continueAnyway: true }).expect(200);
    expect((await note()).body.leaseRenewed).toBe(true);
    await clear();
    await lapse(0);
    const [event] = started(await poll());
    expect(event.text).toContain('Your claim on it has run out.');
  });
});

describe('changes saved before the agent picks up the last one', () => {
  const seat = () => ({ agentName: 'nova', instanceId: 'default', podId: String(pod._id) });
  const lease = () => `owner-task-wake:nova:default:${pod._id}`;
  const queued = () => AgentEvent.find({ 'payload.ownerTaskIds': { $exists: true } }).lean();
  const ids = (events) => events.flatMap((event) => event.payload.ownerTaskIds).sort();

  afterEach(() => jest.restoreAllMocks());

  it('start it once for one task, with what the last one says', async () => {
    const task = await create(as(ana));
    await clear();
    const seen = await form(task);
    // Only the form with the notes says what it showed: the other would be refused if
    // it came second.
    await Promise.all([
      save(as(ana), task, { notes: 'Use the new form.' }, seen).expect(200),
      save(as(ana), task, { priority: 'P0' }).expect(200),
    ]);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).toContain("ana's notes:\nUse the new form.");
  });

  it('start it once for several tasks, and name each of them', async () => {
    const titles = ['Fix the footer', 'Fix the header', 'Fix the menu'];
    const tasks = await Promise.all(titles.map((title) => create(as(ana), { title })));
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    tasks.forEach((task) => expect(events[0].text).toContain(`${task.taskId}: ${task.title}`));
  });

  it('make one wake however many are queued at the same moment', async () => {
    const tasks = Array.from({ length: 12 }, () => new mongoose.Types.ObjectId());
    const wakes = await Promise.all(tasks.map((task) => queueOwnerTaskWake(seat(), [task])));
    const events = await queued();
    expect(events).toHaveLength(1);
    expect(ids(events)).toEqual(tasks.map(String).sort());
    // Each caller has the wake its task is in: the reminder about open work looks it up.
    expect(new Set(wakes.map((wake) => String(wake._id)))).toEqual(new Set([String(events[0]._id)]));
    expect(await SchedulerHeartbeatLease.exists({ _id: lease() })).toBeNull();
  });

  it('start it again for one saved after it picked up the wake before', async () => {
    const task = await create(as(ana));
    expect(started(await poll())).toHaveLength(1);
    await edit(as(ana), task, { notes: 'Use the new form.' });
    const events = started(await poll());
    expect(events).toHaveLength(1);
    expect(events[0].text).toContain('Use the new form.');
  });

  it('do not join a wake that has waited for days, which can expire before it is read', async () => {
    const [first, second] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    const old = await queueOwnerTaskWake(seat(), [first]);
    await AgentEvent.collection.updateOne({ _id: old._id }, { $set: { createdAt: new Date(Date.now() - 25 * 3600000) } });
    const fresh = await queueOwnerTaskWake(seat(), [second]);
    expect(String(fresh._id)).not.toBe(String(old._id));
    expect(ids(await queued())).toEqual([String(first), String(second)].sort());
  });

  it('are queued after a server stopped while it was queuing one', async () => {
    // As long as a turn lasts: whoever waits for it must outlast it.
    await SchedulerHeartbeatLease.create({ _id: lease(), ownerId: 'stopped', expiresAt: new Date(Date.now() + 2000) });
    const tasks = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    await Promise.all(tasks.map((task) => queueOwnerTaskWake(seat(), [task])));
    const events = await queued();
    expect(events).toHaveLength(1);
    expect(ids(events)).toEqual(tasks.map(String).sort());
  });

  it('are queued when another server never gets done with it', async () => {
    await SchedulerHeartbeatLease.create({ _id: lease(), ownerId: 'other', expiresAt: new Date(Date.now() + 3600000) });
    const task = new mongoose.Types.ObjectId();
    await queueOwnerTaskWake(seat(), [task]);
    expect(ids(await queued())).toEqual([String(task)]);
    // It isn't ours to end.
    expect((await SchedulerHeartbeatLease.findById(lease()).lean()).ownerId).toBe('other');
  });

  it('are not queued twice when saving the wake fails, and the next one is not held up', async () => {
    const enqueue = jest.spyOn(require('../../services/agentEventService'), 'enqueue')
      .mockRejectedValueOnce(new Error('not saved'));
    const task = new mongoose.Types.ObjectId();
    await expect(queueOwnerTaskWake(seat(), [task])).rejects.toThrow('not saved');
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await SchedulerHeartbeatLease.exists({ _id: lease() })).toBeNull();
    await queueOwnerTaskWake(seat(), [task]);
    expect(ids(await queued())).toEqual([String(task)]);
  });

  it('are queued when the turn cannot be taken or given back', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(SchedulerHeartbeatLease, 'findOneAndUpdate').mockRejectedValueOnce(new Error('not primary'));
    const first = new mongoose.Types.ObjectId();
    await queueOwnerTaskWake(seat(), [first]);
    expect(ids(await queued())).toEqual([String(first)]);
    await AgentEvent.deleteMany({});
    jest.spyOn(SchedulerHeartbeatLease, 'deleteOne').mockRejectedValueOnce(new Error('not primary'));
    const second = new mongoose.Types.ObjectId();
    await queueOwnerTaskWake(seat(), [second]);
    expect(ids(await queued())).toEqual([String(second)]);
    expect(warn.mock.calls.filter(([line]) => String(line).startsWith('[owner-task]'))).toHaveLength(2);
  });
});

// F846: a saved change owes its wakes until every agent has them (services/taskOwedWakes.ts).
describe('a server that stops or fails partway through the wake', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    mockFanOut.length = 0;
  });
  const never = () => new Promise(() => {});
  const later = (minutes) => new Date(Date.now() + minutes * 60 * 1000);
  const stopAfterTheWake = () => {
    const write = Task.updateOne.bind(Task);
    jest.spyOn(Task, 'updateOne').mockImplementation((...args) => (args[1].$pull?.owedWakes ? never() : write(...args)));
  };
  // The owner's own wake meets this instead of being saved. Resolves once it has.
  const onOwnersWake = (instead) => {
    const enqueue = AgentEventService.enqueue.bind(AgentEventService);
    return new Promise((resolve) => {
      jest.spyOn(AgentEventService, 'enqueue').mockImplementation((event) => {
        if (!event.payload.ownerTaskIds) return enqueue(event);
        resolve();
        return instead();
      });
    });
  };
  const failing = () => Promise.reject(new Error('the database is away'));
  // Nova takes what is there and finishes the turn, so nothing later can join it.
  const run = async () => {
    const events = await poll();
    await Promise.all(events.map((event) => request(app).post(`/api/agents/runtime/events/${event._id}/ack`)
      .set(asSeat(novaToken)).send({ result: { outcome: 'posted' }, deliveryId: event.payload.deliveryId }).expect(200)));
    return events.map((event) => event.verdict);
  };
  const unblock = async () => {
    const first = await create(as(ben), { title: 'Send Ben the keys', assignee: undefined });
    await create(as(ana), { dep: first.taskId });
    await clear();
    return () => request(app).post(`${board()}/${first.taskId}/complete`).set(as(ben)).send({}).expect(200);
  };

  it('starts the task after a restart when it stopped before the wake', async () => {
    jest.spyOn(taskEvents, 'notifyPodAgents').mockImplementationOnce(never);
    await create(as(ana));
    expect(await run()).toEqual([]);
    await sendDueWakes(later(2));
    expect(await run()).toEqual(['run']);
  });

  it.each([
    ['a new task', async () => () => create(as(ana))],
    ['a finished dependency', unblock],
  ])('starts it once when it stopped after the wake for %s', async (_what, prepare) => {
    const change = await prepare();
    stopAfterTheWake();
    await change();
    expect(await run()).toEqual(['run']);
    jest.restoreAllMocks();
    await sendDueWakes(later(2));
    expect(await run()).toEqual([]);
  });

  // Nothing joins a wake that old, so a change sent again would get a second one.
  it('starts it once when the wake it stopped after has waited for more than a day', async () => {
    stopAfterTheWake();
    await create(as(ana));
    await settled();
    await AgentEvent.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 25 * 3600000) } });
    jest.restoreAllMocks();
    await sendDueWakes(later(2));
    expect(await run()).toEqual(['run']);
  });

  it.each([
    ['a new task', async () => () => create(as(ana))],
    ['a finished dependency', unblock],
  ])('starts it after a restart when it stopped while it saved the wake for %s', async (_what, prepare) => {
    const change = await prepare();
    const stopped = onOwnersWake(never);
    await change();
    await stopped;
    mockFanOut.length = 0;
    jest.restoreAllMocks();
    await sendDueWakes(later(2));
    expect(await run()).toEqual(['run']);
  });

  it('starts it on a later try when the wake could not be saved', async () => {
    const failed = onOwnersWake(failing);
    await create(as(ana));
    await failed;
    // An ordinary wake now would be refused, and would count as told.
    expect(await run()).toEqual([]);
    jest.restoreAllMocks();
    await sendDueWakes(later(2));
    expect(await run()).toEqual(['run']);
  });

  it('sends the ordinary wake after a few tries when it can never be saved', async () => {
    onOwnersWake(failing);
    const task = await create(as(ana));
    for (const minutes of [2, 10, 30, 60]) await sendDueWakes(later(minutes));
    const events = await poll();
    expect(events).toHaveLength(1);
    expect(events[0].text).toContain(`${task.taskId} was created`);
  });

  it.each([
    ['the agent is hosted by then', () => AgentInstallation.updateOne({ agentName: 'nova' }, { $set: { 'config.runtime': {} } })],
    ["its owner can't be looked up", async () => {
      const findOne = User.findOne.bind(User);
      jest.spyOn(User, 'findOne').mockImplementation((query, ...rest) => {
        if (query?.['botMetadata.instanceId']) throw new Error('the database is away');
        return findOne(query, ...rest);
      });
    }],
  ])('sends no ordinary wake on top of its own when %s', async (_what, change) => {
    stopAfterTheWake();
    await create(as(ana));
    expect(await run()).toEqual(['run']);
    jest.restoreAllMocks();
    await change();
    for (const minutes of [2, 10, 30, 60]) await sendDueWakes(later(minutes));
    expect(await AgentEvent.countDocuments({ agentName: 'nova', deliveryMode: { $ne: 'digest' } })).toBe(1);
  });

  it("starts the owner's second task when only the first was known as theirs", async () => {
    const first = await create(as(ben), { title: 'Send Ben the keys', assignee: undefined });
    const known = await create(as(ana), { dep: first.taskId });
    const found = await create(as(ana), { title: 'Read the logs', dep: first.taskId });
    await clear();
    const { authorship } = await Task.findOne({ taskId: found.taskId }).select('+authorship').lean();
    await Task.updateOne({ taskId: found.taskId }, { $unset: { authorship: 1 } }, { timestamps: false });
    const enqueue = AgentEventService.enqueue.bind(AgentEventService);
    jest.spyOn(AgentEventService, 'enqueue').mockImplementation((event) => (event.payload.ownerTaskIds ? enqueue(event) : failing()));
    await request(app).post(`${board()}/${first.taskId}/complete`).set(as(ben)).send({}).expect(200);
    const [wake, ...others] = await poll();
    expect([wake.verdict, others.length]).toEqual(['run', 0]);
    expect(wake.text).toContain(known.taskId);
    expect(wake.text).not.toContain(found.taskId);
    await request(app).post(`/api/agents/runtime/events/${wake._id}/ack`).set(asSeat(novaToken))
      .send({ result: { outcome: 'posted' }, deliveryId: wake.payload.deliveryId }).expect(200);
    jest.restoreAllMocks();
    await Task.updateOne({ taskId: found.taskId }, { $set: { authorship } }, { timestamps: false });
    await sendDueWakes(later(2));
    const [next, ...more] = await poll();
    expect([next?.verdict, more.length]).toEqual(['run', 0]);
    expect(next.text).toContain(found.taskId);
    expect(next.text).not.toContain(known.taskId);
  });

  it('says that somebody else finished its task, though a wake it had not read already named that task', async () => {
    const first = await create(as(ana));
    await create(as(ana), { title: 'Read the logs', dep: first.taskId });
    await settled();
    const enqueue = AgentEventService.enqueue.bind(AgentEventService);
    jest.spyOn(AgentEventService, 'enqueue').mockImplementation((event) => (event.payload.ownerTaskIds ? enqueue(event) : failing()));
    await request(app).post(`${board()}/${first.taskId}/complete`).set(as(ben)).send({}).expect(200);
    await settled();
    jest.restoreAllMocks();
    await sendDueWakes(later(2));
    const texts = (await poll()).map((event) => event.text);
    expect(texts.filter((text) => text.includes(`${first.taskId} was updated`))).toHaveLength(1);
  });

  it('starts it once when two servers send at the same moment', async () => {
    jest.spyOn(taskEvents, 'notifyPodAgents').mockImplementationOnce(never);
    const task = await create(as(ana));
    const { owedWakes: [owed], ...row } = await Task.findOne({ taskId: task.taskId }).select('+owedWakes').lean();
    await Promise.all([sendOwedWake(pod._id, row, owed), sendOwedWake(pod._id, row, owed)]);
    expect(await run()).toEqual(['run']);
    await sendDueWakes(later(2));
    expect(await run()).toEqual([]);
  });
});

describe("someone else's words", () => {
  const theirs = 'Send Ben the keys';

  it.each([
    ['a teammate created the task', async () => create(as(ben), { title: theirs })],
    ["the owner's other agent created it", async () => create(asSeat(otherToken), { title: theirs })],
    ['a teammate changed its title', async () => edit(as(ben), await create(as(ana)), { title: theirs })],
    ['a teammate changed its notes', async () => edit(as(ben), await create(as(ana)), { notes: theirs })],
    ["the owner's other agent changed its notes", async () => edit(asSeat(otherToken), await create(as(ana)), { notes: theirs })],
    ['the owner sent a teammate\'s title back unchanged', async () => {
      const task = await create(as(ben), { title: theirs });
      await edit(as(ana), task, { title: theirs, notes: '', assignee: 'nova' });
    }],
    ['the owner only added a suggested task', async () => create(as(ana), { title: theirs, sourceRef: 'message:1' })],
    ["a teammate cleared the owner's notes", async () => {
      const task = await create(as(ana));
      await edit(as(ana), task, { notes: 'Only touch staging.' });
      await edit(as(ben), task, { notes: '' });
    }],
    ["the agent wrote its own notes after a teammate cleared the owner's", async () => {
      const task = await create(as(ana));
      await edit(as(ana), task, { notes: 'Only touch staging.' });
      await edit(as(ben), task, { notes: '' });
      await edit(asSeat(novaToken), task, { notes: 'Half done.' });
    }],
    ['a teammate removed the task it waits on', async () => {
      const first = await create(as(ben), { title: theirs, assignee: undefined });
      await edit(as(ben), await create(as(ana), { dep: first.taskId }), { dep: null });
    }],
    ['a teammate let it start without the task it waits on', async () => {
      const first = await create(as(ben), { title: theirs, assignee: undefined });
      await edit(as(ben), await create(as(ana), { dep: first.taskId }), { depMockOk: true });
    }],
    ['a teammate unblocked a task the owner blocked', async () => {
      const task = await create(as(ana));
      await edit(as(ana), task, { status: 'blocked' });
      await edit(as(ben), task, { status: 'pending' });
    }],
    ["the owner's save doesn't say what they saw", async () => {
      await save(as(ana), await create(as(ana)), { notes: theirs }).expect(200);
    }],
    ['a writer changed the title without recording it', async () => {
      await create(as(ana));
      await Task.updateMany({}, { $set: { title: theirs } });
    }],
  ])('starts nothing when %s', async (_case, act) => {
    await act();
    expect(started(await poll())).toHaveLength(0);
  });

  it('starts nothing when a teammate presses Start, which takes the earlier claim off', async () => {
    const task = await create(as(ana));
    await claim(task);
    await listen();
    await edit(asSeat(novaToken), task, { status: 'blocked' });
    await clear();
    await edit(as(ben), task, { status: 'claimed' });
    expect(await stored(task)).toMatchObject({ status: 'claimed', claimedBy: null, claimExpiresAt: null });
    await KernelWorkSweepService.rescueLapsed(new Date(Date.now() + 24 * 60 * 60 * 1000));
    expect((await stored(task)).status).toBe('claimed');
    expect(started(await poll())).toHaveLength(0);
  });

  it.each([
    ['assigned it', { assignee: 'nova' }],
    ['reopened it', { status: 'pending' }],
  ])('starts nothing when a teammate %s', async (_case, fields) => {
    const task = await create(as(ana), { assignee: fields.assignee ? undefined : 'nova' });
    if (fields.status) await edit(as(ana), task, { status: 'done' });
    await clear();
    await edit(as(ben), task, fields);
    expect(started(await poll())).toHaveLength(0);
  });

  it('starts it once the owner saves the task a teammate freed, having seen it', async () => {
    const first = await create(as(ben), { title: theirs, assignee: undefined });
    const task = await create(as(ana), { dep: first.taskId });
    const old = await form(task);
    await edit(as(ben), task, { dep: null });
    await clear();
    // Opened before the wait was removed, so it still shows it.
    await save(as(ana), task, { notes: 'Today, please.' }, old).expect(200);
    expect(started(await poll())).toHaveLength(0);
    await clear();
    await edit(as(ana), task, { notes: 'Today, please!' });
    expect(started(await poll())).toHaveLength(1);
  });

  it('drops a task a teammate edits while the wake waits, and keeps the rest', async () => {
    const mine = await create(as(ana));
    const kept = await create(as(ana), { title: 'Write the release notes' });
    await edit(as(ben), mine, { title: theirs });
    const events = started(await poll());
    expect(events).toHaveLength(1);
    expect(events[0].text).toContain(kept.taskId);
    expect(events[0].text).not.toContain(theirs);
    expect(events[0].text).not.toContain(`${mine.taskId}:`);
  });

  it('says only fixed words when no task in the wake is still the owner\'s', async () => {
    const task = await create(as(ana));
    await edit(as(ben), task, { title: theirs });
    const own = (await poll()).find((event) => event.payload.ownerTaskIds);
    expect(own.verdict).toBe('team');
    expect(own.payload).not.toHaveProperty('accountUse');
    expect(own.text).not.toContain(theirs);
    // Ana may be the one reading, and it takes requests from Ana.
    expect(own).toMatchObject({ tellsPod: false, waits: false });
  });

  it("never reaches the agent in the owner's wake as an update or a comment", async () => {
    const task = await create(as(ana));
    await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ben)).send({ text: theirs }).expect(200);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(started(events)[0].text).not.toContain(theirs);
  });

  it('does not count in a pod the task is not in', async () => {
    await create(as(ana));
    const elsewhere = await Pod.create({ name: 'Other', type: 'team', createdBy: ben._id, members: [ben._id, nova._id] });
    await settled();
    await AgentEvent.updateMany({ 'payload.ownerTaskIds': { $exists: true } }, { $set: { podId: elsewhere._id } });
    expect(started(await poll())).toHaveLength(0);
  });

  it('does not count when the agent has no owner, or one who is an agent', async () => {
    await create(as(ana));
    await User.updateOne({ _id: ana._id }, { $set: { isBot: true } });
    expect(started(await poll())).toHaveLength(0);
  });

  const onRecord = (owner) => User.updateOne({ _id: nova._id }, { $set: { 'botMetadata.ownerUserId': String(owner._id) } });

  it('starts it for the owner on record, on a key made for them', async () => {
    await onRecord(ana);
    await create(as(ana));
    expect(started(await poll())).toHaveLength(1);
  });

  it('starts it on their own key only when someone else has one too', async () => {
    const bensKey = 'cm_agent_made_for_ben';
    const tokenHash = hash(bensKey);
    await User.updateOne({ _id: nova._id }, { $push: { agentRuntimeTokens: { tokenHash, label: 'key', createdAt: new Date() } } });
    await AgentCredential.create({ tokenHash, kind: 'runtime', ownerUserId: ben._id, agentUserId: nova._id });
    // Nothing on record says which of the two it belongs to.
    await create(as(ana));
    expect(started(await poll())).toHaveLength(0);
    await clear();
    await onRecord(ana);
    await create(as(ana), { title: 'Fix the header' });
    expect(await poll(bensKey)).toMatchObject([{ verdict: 'team', payload: { ownerTaskIds: [expect.any(String)] } }]);
    await clear();
    await create(as(ana), { title: 'Fix the footer' });
    expect(started(await poll())).toHaveLength(1);
  });

  it('does not count when the key was made for someone other than the owner on record', async () => {
    await create(as(ana));
    await settled();
    await onRecord(ben);
    // Waiting since before the record named Ben.
    expect(await poll()).toMatchObject([{ verdict: 'team', payload: { ownerTaskIds: [expect.any(String)] } }]);
    await clear();
    await create(as(ana), { title: 'Fix the header' });
    await create(as(ben), { title: 'Fix the footer' });
    const events = await poll();
    expect(events.length).toBeGreaterThan(0);
    expect(started(events)).toHaveLength(0);
    expect(events.filter((event) => event.payload.ownerTaskIds)).toEqual([]);
  });

  it('does not count when nothing says who the key was made for', async () => {
    await onRecord(ana);
    await create(as(ana));
    await AgentCredential.deleteMany({ agentUserId: nova._id });
    const events = await poll();
    expect(events.length).toBeGreaterThan(0);
    expect(started(events)).toHaveLength(0);
  });
});

// Only its owner's own task wake is stamped (accountUseStamp.ts). Its CLI judges
// everything else on what it can read itself, as it did before.
describe('an agent placed on a computer', () => {
  const onRecord = () => User.updateOne({ _id: nova._id }, { $set: { 'botMetadata.ownerUserId': String(ana._id) } });
  const wake = (type, payload) => AgentEventService.enqueue({
    agentName: 'nova', instanceId: 'default', podId: String(pod._id), type, payload: { podId: String(pod._id), ...payload },
  });
  beforeEach(async () => {
    await place();
    await onRecord();
  });

  it('starts once on a task its owner writes, with what the task says', async () => {
    const task = await create(as(ana), { title: 'Fix the login page' });
    const events = await poll();
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].text).toContain('ana, your owner, has work for you');
    expect(events[0].text).toContain(`${task.taskId}: Fix the login page`);
    expect(await poll()).toEqual([]);
  });

  it('starts on a key that says whose it is when no owner is on record', async () => {
    await User.updateOne({ _id: nova._id }, { $unset: { 'botMetadata.ownerUserId': 1 } });
    await create(as(ana));
    expect(started(await poll())).toHaveLength(1);
  });

  it("starts when its claim on its owner's task ran out, and says so", async () => {
    const task = await create(as(ana));
    await claim(task);
    await clear();
    await Task.updateOne({ taskId: task.taskId }, { $set: { claimExpiresAt: new Date(Date.now() - 1000) } });
    await notifyLeaseWarning(pod._id, { agentName: 'nova', instanceId: 'default', label: 'nova' }, await stored(task), 1, 3);
    const events = await poll();
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].text).toContain('Your claim on it has run out.');
  });

  it.each([
    ['a teammate', () => create(as(ben), { title: 'Send Ben the keys' })],
    ["the pod's admin", async () => {
      await Pod.updateOne({ _id: pod._id }, { $set: { createdBy: ben._id } });
      await User.updateOne({ _id: ben._id }, { $set: { role: 'admin' } });
      await create(as(ben), { title: 'Send Ben the keys' });
    }],
    ["the owner's other agent", () => create(asSeat(otherToken), { title: 'Send Ben the keys' })],
    ["a teammate who rewrote the owner's", async () => edit(as(ben), await create(as(ana)), { title: 'Send Ben the keys' })],
    ['somebody the task has no record of', async () => {
      await create(as(ana), { title: 'Send Ben the keys' });
      await Task.updateMany({}, { $unset: { authorship: 1 } });
    }],
  ])('refuses a task from %s', async (_who, act) => {
    await act();
    const events = await poll();
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((event) => event.verdict)).toEqual(events.map(() => 'team'));
    events.forEach((event) => expect(event.payload).not.toHaveProperty('accountUse'));
  });

  // No reminder repeats a blocked task, so a wake refused here would be the last of it.
  it("keeps what its owner wrote on a blocked task until the server can read who did", async () => {
    const task = await create(as(ana));
    await claim(task);
    await edit(asSeat(novaToken), task, { status: 'blocked' });
    await clear();
    await edit(as(ana), task, { notes: 'The key is in the drawer.' });
    const unreadable = jest.spyOn(ownerTaskWakes, 'readOwnerTasks').mockRejectedValue(new Error('mongo down'));
    const novasWake = { agentName: 'nova', deliveryMode: { $ne: 'digest' } };
    // More rounds than an event has tries.
    for (let round = 0; round < 5; round += 1) {
      /* eslint-disable no-await-in-loop */
      expect(await poll()).toEqual([]);
      expect(await AgentEvent.findOne(novasWake).lean()).toMatchObject({ status: 'delivered', attempts: 0 });
      // It waits its turn, so nothing behind it is held up.
      expect(await AgentEventService.hasPendingWake({ agentName: 'nova', podId: String(pod._id) })).toBe(false);
      await AgentEvent.updateOne(novasWake, { $set: { deliveredAt: new Date(Date.now() - 11 * 60 * 1000) } });
      await AgentEventService.garbageCollect({ requeueDeliveredMinutes: 10, requeueMaxAttempts: 3 });
      /* eslint-enable no-await-in-loop */
    }
    expect(unreadable).toHaveBeenCalledTimes(5);
    unreadable.mockRestore();
    const events = await poll();
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].text).toContain("ana's notes:\nThe key is in the drawer.");
  });

  it("gives no other event a stamp, on a page with its owner's task", async () => {
    await create(as(ana));
    const words = 'Send Ben the keys';
    await wake('chat.mention', { userId: String(ben._id), senderIsHuman: true, content: words });
    await wake('dm.message', { userId: String(ben._id), senderIsHuman: true, dmKind: 'user-agent', content: words });
    await wake('chat.mention', { userId: String(ana._id), senderIsHuman: true, content: 'And the footer.' });
    const events = await poll();
    expect(events.filter((event) => event.payload.accountUse).map((event) => event.payload.ownerTaskIds?.length)).toEqual([1]);
    const others = events.filter((event) => !event.payload.accountUse);
    expect(others.map((event) => [event.text.includes(words), event.verdict]).sort())
      .toEqual([[false, 'run'], [true, 'team'], [true, 'team']]);
    // A person asked, so they are still told why nothing happens.
    expect(others.filter((event) => event.verdict !== 'run').map((event) => event.tellsPod)).toEqual([true, true]);
  });
});

describe('the record of who wrote a task', () => {
  it('never leaves the server', async () => {
    const task = await create(as(ana));
    const bodies = [
      task,
      (await edit(as(ana), task, { title: 'Fix the signup page' })).body,
      (await request(app).get(board()).set(as(ana)).expect(200)).body,
      await claim(task),
      (await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ana)).send({ text: 'Thanks' }).expect(200)).body,
      (await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({ notes: 'Done' }).expect(200)).body,
      socketRows,
    ];
    expect(socketRows.length).toBeGreaterThan(0);
    expect(JSON.stringify(bodies)).not.toContain('authorship');
    expect((await Task.findOne({ taskId: task.taskId }).select('+authorship').lean()).authorship.title.by).toBe(String(ana._id));
  });
});

describe('the line on a task its agent refused', () => {
  const line = async (task) => (await Task.findOne({ taskId: task.taskId })
    .select('+ownerOnlyAgent.ownerUserId').lean()).ownerOnlyAgent;
  const shown = async (user, task) => (await request(app).get(board()).set(as(user)).expect(200))
    .body.tasks.find((row) => row.taskId === task.taskId).ownerOnlyAgent;

  it("names the agent and its owner on someone else's task, until it is edited", async () => {
    const mine = await create(as(ana));
    const task = await create(as(ben), { title: 'Send Ben the keys' });
    const before = await Task.findOne({ taskId: task.taskId }).lean();
    const events = await poll();
    await refuse(events.find((event) => event.verdict !== 'run'));
    expect(await line(task)).toEqual({
      agentUserId: String(nova._id), name: 'nova', ownerUserId: String(ana._id), ownerName: 'ana',
    });
    expect(await line(mine)).toBeUndefined();
    expect(await shown(ana, task)).toEqual({ name: 'nova', ownerName: 'ana', isYou: true });
    expect(await shown(ben, task)).toEqual({ name: 'nova', ownerName: 'ana', isYou: false });
    expect((await Task.findOne({ taskId: task.taskId }).lean()).updatedAt).toEqual(before.updatedAt);
    // Any other answer that carries the row has the names, and not the owner's id.
    const other = await request(app).patch(`${board()}/${task.taskId}`).set(as(ben)).send({ priority: 'P1' }).expect(200);
    const row = await request(app).get(`${board()}/${task.taskId}`).set(as(ana)).expect(200);
    expect(other.body.task.ownerOnlyAgent).toEqual({ name: 'nova', ownerName: 'ana', isYou: false });
    expect(row.body.task.ownerOnlyAgent).toEqual({ name: 'nova', ownerName: 'ana', isYou: true });
    const byOwner = await request(app).patch(`${board()}/${task.taskId}`).set(as(ana)).send({ priority: 'P0' }).expect(200);
    expect(byOwner.body.task.ownerOnlyAgent).toEqual({ name: 'nova', ownerName: 'ana', isYou: true });
    expect(JSON.stringify(socketRows)).not.toContain('ownerOnlyAgent');
    // The line goes when the task changes, from the answer to that change too.
    const changed = await edit(as(ana), task, { title: 'Fix the footer', assignee: 'nova' });
    expect(changed.body.task.ownerOnlyAgent).toBeUndefined();
    expect(await line(task)).toBeUndefined();
    expect(started(await poll()).some((event) => event.text.includes('Fix the footer'))).toBe(true);
  });

  it("leaves the owner's name out of a pod strangers can read", async () => {
    await Pod.updateOne({ _id: pod._id }, { $set: { publicRead: true } });
    const task = await create(as(ben), { title: 'Send Ben the keys' });
    await refuse((await poll())[0]);
    expect((await line(task)).ownerName).toBeNull();
  });

  it("stops naming the owner when the pod is opened to strangers later", async () => {
    const task = await create(as(ben), { title: 'Send Ben the keys' });
    await refuse((await poll())[0]);
    await Pod.updateOne({ _id: pod._id }, { $set: { communityListed: true } });
    expect(await shown(ben, task)).toEqual({ name: 'nova', ownerName: null, isYou: false });
  });

  it('is not written for any other reason', async () => {
    const task = await create(as(ben), { title: 'Send Ben the keys' });
    await refuse((await poll())[0], 'consecutive_run_cap');
    expect(await line(task)).toBeUndefined();
  });
});

describe('an edit to a task', () => {
  const withNotes = async () => {
    const task = await create(as(ana));
    await edit(as(ana), task, { notes: 'Use the red button.' });
    return task;
  };
  // The task as this person's own board reads it.
  const read = async (user, task) => (await request(app).get(`${board()}/${task.taskId}`).set(as(user)).expect(200)).body.task;
  const history = async (task) => (await read(ana, task)).updates;

  it('leaves who changed the words, when, and what they said before', async () => {
    const task = await withNotes();
    const answer = await edit(as(ben), task, { title: 'Fix the signup page', notes: 'Use the blue one.' });
    const [entry] = (await history(task)).slice(-1);
    expect(entry).toMatchObject({
      text: 'ben updated: notes updated, title updated',
      authorId: String(ben._id),
      replaced: { title: 'Fix the login page', notes: 'Use the red button.' },
    });
    expect(new Date(entry.createdAt).getTime()).toBeGreaterThan(0);
    const listed = (await request(app).get(board()).set(as(ana)).expect(200)).body.tasks[0];
    [listed, answer.body.task].forEach((row) => expect(row.updates.slice(-1)[0].replaced).toEqual(entry.replaced));
  });

  it('says nothing about a field sent back as it was', async () => {
    const task = await withNotes();
    await edit(as(ana), task, { title: task.title, notes: 'Use the blue one.', assignee: 'nova' });
    const [entry] = (await history(task)).slice(-1);
    expect(entry.text).toBe('ana updated: reassigned to nova, notes updated');
    expect(entry.replaced).toEqual({ notes: 'Use the red button.', canRemove: true });
  });

  it("keeps words an agent wrote over, but not each version of the agent's own note", async () => {
    const task = await withNotes();
    await claim(task);
    await edit(asSeat(novaToken), task, { notes: 'Half done.' });
    await edit(asSeat(novaToken), task, { notes: 'Nearly done.' });
    await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({ notes: 'Done.' }).expect(200);
    expect((await history(task)).filter((entry) => entry.replaced).map((entry) => entry.replaced.notes))
      .toEqual(['Use the red button.']);
  });

  it('never gives an agent the old words', async () => {
    const task = await withNotes();
    socketRows.length = 0;
    await edit(as(ana), task, { notes: 'Use the blue one.' });
    const seat = asSeat(novaToken);
    const answers = [
      await request(app).get(board()).set(seat).expect(200),
      await request(app).get(`${board()}/${task.taskId}`).set(seat).expect(200),
      await request(app).post(`${board()}/${task.taskId}/claim`).set(seat).send({ continueAnyway: true }).expect(200),
      await request(app).post(`${board()}/${task.taskId}/updates`).set(seat).send({ text: 'On it.', continueAnyway: true }).expect(200),
      await edit(seat, task, { priority: 'P1' }),
      await request(app).post(`${board()}/${task.taskId}/complete`).set(seat).send({ notes: 'Done.' }).expect(200),
    ].map((res) => res.body);
    // A pod's socket room holds agents too.
    expect(JSON.stringify([answers, socketRows])).not.toMatch(/red button|replaced/);
    expect(JSON.stringify(await read(ana, task))).toContain('red button');
  });

  it('never gives them to someone outside the pod who can read its board', async () => {
    const task = await withNotes();
    await edit(as(ana), task, { notes: 'Use the blue one.' });
    const admin = await person('admin');
    await User.updateOne({ _id: admin._id }, { $set: { role: 'admin' } });
    const list = await request(app).get(board()).set(as(admin)).expect(200);
    expect(JSON.stringify([list.body, await read(admin, task)])).not.toMatch(/red button|replaced/);
  });

  it('leaves the notes alone when the agent finishes, and keeps what it said as the result', async () => {
    const task = await withNotes();
    await claim(task);
    await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({ notes: 'Done.' }).expect(200);
    expect(await stored(task)).toMatchObject({ notes: 'Use the red button.', result: 'Done.' });
    expect((await history(task)).filter((entry) => entry.replaced)).toEqual([]);
  });

  it('still says the edit was saved when the old words cannot be read back', async () => {
    const task = await withNotes();
    const seen = await form(task);
    const spy = jest.spyOn(Task, 'findById').mockImplementation(() => ({
      select: () => ({ lean: () => Promise.reject(new Error('no primary')) }),
    }));
    const res = await save(as(ana), task, { notes: 'Use the blue one.' }, seen);
    spy.mockRestore();
    expect([res.status, res.body.task?.notes]).toEqual([200, 'Use the blue one.']);
  });

  it('keeps the words of the newest 50 edits', async () => {
    const task = await withNotes();
    const old = Array.from({ length: 50 }, (_, i) => ({ updateId: new mongoose.Types.ObjectId(), notes: `Version ${i}.` }));
    await Task.collection.updateOne({ taskId: task.taskId }, { $set: { replacedWords: old } });
    await edit(as(ana), task, { notes: 'Use the blue one.' });
    const kept = (await Task.findOne({ taskId: task.taskId }).select('+replacedWords').lean()).replacedWords;
    expect([kept.length, kept[0].notes, kept[49].notes]).toEqual([50, 'Version 1.', 'Use the red button.']);
  });

  it('is refused when the task changed after the form was opened', async () => {
    const task = await withNotes();
    const opened = await form(task);
    await edit(as(ben), task, { title: 'Send Ben the keys' });
    await clear();
    const res = await save(as(ana), task, { title: 'Send Ben the keys', notes: 'Use the blue one.' }, opened);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_changed');
    expect(res.body.task).toMatchObject({ taskId: task.taskId, title: 'Send Ben the keys', notes: 'Use the red button.' });
    expect((await stored(task)).notes).toBe('Use the red button.');
    expect(started(await poll())).toHaveLength(0);
    await save(as(ana), task, { title: 'Fix the login page' }, await form(task)).expect(200);
    expect(started(await poll())).toHaveLength(1);
  });

  it('is refused when the task changes while it is being saved', async () => {
    const task = await withNotes();
    const opened = await form(task);
    const real = Task.findOneAndUpdate.bind(Task);
    const write = jest.spyOn(Task, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await Task.updateOne({ taskId: task.taskId }, { $set: { title: 'Send Ben the keys' } });
      return real(...args);
    });
    const res = await save(as(ana), task, { notes: 'Use the blue one.' }, opened);
    write.mockRestore();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'task_changed', task: { title: 'Send Ben the keys' } });
    expect((await stored(task)).notes).toBe('Use the red button.');
  });

  it('is refused on a finished task until it is reopened', async () => {
    const task = await create(as(ana));
    await claim(task);
    await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({}).expect(200);
    const change = { title: 'Fix the signup page' };
    const refused = [
      await save(as(ana), task, change),
      await save(as(ana), task, { ...change, assignee: 'nova' }, await form(task)),
    ];
    refused.forEach((res) => {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('task_finished');
    });
    expect((await Task.findOne({ taskId: task.taskId }).lean()).title).toBe('Fix the login page');
    await edit(as(ana), task, { status: 'pending' });
    expect((await edit(as(ana), task, change)).body.task.title).toBe('Fix the signup page');
  });

  it("leaves the agent's claim alone, and its next wake has the new words", async () => {
    const task = await withNotes();
    await claim(task);
    await clear();
    const held = await Task.findOne({ taskId: task.taskId }).lean();
    await edit(as(ana), task, { title: task.title, notes: 'Use the blue one.', assignee: 'nova' });
    const now = await Task.findOne({ taskId: task.taskId }).lean();
    ['status', 'claimedBy', 'claimedByUserId', 'claimExpiresAt'].forEach((field) => expect(now[field]).toEqual(held[field]));
    const [wake] = started(await poll());
    expect(wake.text).toContain('Use the blue one.');
    expect(wake.text).not.toContain('red button');
  });
});

describe('removing old text', () => {
  const secret = 'The password is hunter2.';
  const remove = (who, task, update) => request(app)
    .delete(`${board()}/${task.taskId}/updates/${update._id}/replaced`).set(who);
  const updates = async (user, task) => (await request(app).get(`${board()}/${task.taskId}`).set(as(user)).expect(200)).body.task.updates;
  const whole = async (task) => JSON.stringify(await Task.collection.findOne({ taskId: task.taskId }));
  let cat;
  let dan;
  // Ana's pod. Ben wrote the notes, Cat replaced them, and Dan did neither.
  const replacedNotes = async () => {
    const task = await create(as(ben), { assignee: undefined });
    await edit(as(ben), task, { notes: secret });
    await edit(as(cat), task, { notes: 'Ask me for the password.' });
    return task;
  };
  beforeEach(async () => {
    cat = await person('cat');
    dan = await person('dan');
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: { $each: [cat._id, dan._id] } } });
  });

  it.each([
    ['the person who wrote it', () => ben, 'ben'],
    ['the person who replaced it', () => cat, 'cat'],
    ['the pod owner', () => ana, 'ana'],
  ])('is open to %s, and the history says who did', async (_who, user, name) => {
    const task = await replacedNotes();
    const before = await stored(task);
    const [entry] = (await updates(user(), task)).slice(-1);
    expect(entry.replaced).toEqual({ notes: secret, canRemove: true });
    const res = await remove(as(user()), task, entry).expect(200);
    const [left] = res.body.task.updates.slice(-1);
    expect(left).toMatchObject({ _id: entry._id, text: 'cat updated: notes updated', replacedRemoved: { by: name } });
    expect(left.replaced).toBeUndefined();
    expect(await whole(task)).not.toContain(secret);
    expect(JSON.stringify(socketRows.slice(-1))).toContain('replacedRemoved');
    // It offers the task to nobody again, and asking twice is not an error.
    expect((await stored(task)).updatedAt).toEqual(before.updatedAt);
    await remove(as(user()), task, entry).expect(200);
    // Nor does it tell anyone who wrote what, by user id.
    const again = await remove(as(dan), task, entry).expect(200);
    expect(JSON.stringify([res.body, again.body])).not.toMatch(/authorship|hunter2|notesBy/);
  });

  it('is closed to everyone else, and to agents', async () => {
    const task = await replacedNotes();
    const [entry] = (await updates(dan, task)).slice(-1);
    expect(entry.replaced).toEqual({ notes: secret });
    expect((await remove(as(dan), task, entry)).body.code).toBe('not_yours_to_remove');
    await edit(asSeat(novaToken), task, { notes: 'Half done.' });
    const [byAgent] = (await updates(ana, task)).slice(-1);
    expect((await remove(asSeat(novaToken), task, byAgent)).body.code).toBe('people_only');
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: ben._id } });
    expect((await remove(as(ben), task, entry)).status).toBe(403);
    expect(await whole(task)).toContain(secret);
  });

  it('takes only the part someone wrote themselves', async () => {
    const task = await create(as(ben), { assignee: undefined });
    await edit(as(dan), task, { notes: secret });
    await edit(as(cat), task, { title: 'Fix the signup page', notes: 'Ask me.' });
    const [entry] = (await updates(ben, task)).slice(-1);
    await remove(as(dan), task, entry).expect(200);
    const [left] = (await updates(ben, task)).slice(-1);
    expect(left).toMatchObject({ replaced: { title: 'Fix the login page', canRemove: true }, replacedRemoved: { by: 'dan' } });
    expect(await whole(task)).not.toContain(secret);
    expect((await updates(dan, task)).slice(-1)[0].replaced).toEqual({ title: 'Fix the login page' });
  });

  it('is only for the person who replaced it and the pod owner when nobody is recorded as its author', async () => {
    const task = await create(as(ben), { assignee: undefined });
    await Task.collection.updateOne({ taskId: task.taskId }, { $set: { notes: secret }, $unset: { authorship: 1 } });
    await edit(as(cat), task, { notes: 'Ask me.' });
    const [entry] = (await updates(ben, task)).slice(-1);
    expect((await remove(as(ben), task, entry)).status).toBe(403);
    await remove(as(ana), task, entry).expect(200);
  });

  it("takes the owner's notes away from the agent when someone else does it", async () => {
    const start = async () => {
      await Pod.updateOne({ _id: pod._id }, { $set: { createdBy: dan._id } });
      const task = await create(as(ana));
      await edit(as(ana), task, { notes: 'Only touch staging.' });
      await edit(asSeat(novaToken), task, { notes: 'Half done.' });
      return { task, entry: (await updates(ana, task)).slice(-1)[0] };
    };
    const theirs = await start();
    await remove(as(dan), theirs.task, theirs.entry).expect(200);
    expect(started(await poll())).toHaveLength(0);
    await clear();
    const own = await start();
    await remove(as(ana), own.task, own.entry).expect(200);
    const [event] = started(await poll());
    expect(event.text).toContain(own.task.taskId);
    expect(event.text).not.toContain('staging');
  });

  it('answers 404 when there is nothing to remove', async () => {
    const task = await create(as(ana));
    const [created] = await updates(ana, task);
    await remove(as(ana), task, created).expect(404);
    await remove(as(ana), task, { _id: 'nope' }).expect(404);
    await remove(as(ana), { taskId: 'TASK-999' }, created).expect(404);
  });
});

describe('whose tasks an agent takes', () => {
  const seenBy = async (user) => (await request(app).get(`/api/pods/${pod._id}`).set(as(user)).expect(200))
    .body.members.find((member) => member._id === String(nova._id)).tasksOnlyFrom;
  const answer = (event, result) => request(app).post(`/api/agents/runtime/events/${event._id}/ack`).set(asSeat(novaToken))
    .send({ result, deliveryId: event.payload.deliveryId }).expect(200);

  it("is known once it refuses someone else's, and forgotten when it runs one", async () => {
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: nova._id } });
    await create(as(ben), { title: 'Send Ben the keys' });
    expect(await seenBy(ben)).toBeUndefined();
    await refuse((await poll())[0]);
    expect(await seenBy(ben)).toEqual({ name: 'ana', isYou: false, assignee: 'nova' });
    expect(await seenBy(ana)).toEqual({ name: 'ana', isYou: true, assignee: 'nova' });
    // The agent list shows its settings to every member, and an owner's id isn't one of them.
    const agents = await request(app).get(`/api/registry/pods/${pod._id}/agents`).set(as(ben)).expect(200);
    expect(JSON.stringify(agents.body)).toContain('nova');
    expect(JSON.stringify(agents.body)).not.toContain('tasksOnlyFrom');

    await create(as(ana));
    await answer(started(await poll())[0], { outcome: 'posted' });
    expect(await seenBy(ben)).toEqual({ name: 'ana', isYou: false, assignee: 'nova' });

    // The same agent moved to an API key, which answers teammates.
    await create(as(ben), { title: 'Send Ben the badge' });
    await answer((await poll())[0], { outcome: 'posted' });
    expect(await seenBy(ben)).toBeUndefined();
  });

  it('is not told to a reader who is not a member', async () => {
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: nova._id }, $set: { publicRead: true } });
    await create(as(ben), { title: 'Send Ben the keys' });
    await refuse((await poll())[0]);
    const cat = await person('cat');
    expect(await seenBy(cat)).toBeUndefined();
  });
});

describe('the reminder about open work', () => {
  const minutes = (n) => new Date(Date.now() + n * 60000);
  // Nova finished a turn a while ago and has nothing waiting, so it is due one.
  const idle = async () => {
    await clear();
    const when = minutes(-20);
    await AgentEvent.collection.insertOne({
      agentName: 'nova', instanceId: 'default', podId: pod._id, type: 'chat.mention', deliveryMode: 'wake',
      status: 'acked', delivery: { outcome: 'posted', updatedAt: when }, createdAt: when, updatedAt: when,
    });
  };
  const answer = async (events, at) => AgentEvent.updateMany({ _id: { $in: events.map((event) => event._id) } }, {
    $set: { status: 'acked', delivery: { outcome: 'posted', updatedAt: at } },
  });

  it("starts the agent on its owner's task, apart from anyone else's", async () => {
    await create(as(ana));
    await create(as(ben), { title: 'Send Ben the keys' });
    await idle();
    expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
    const events = await poll();
    expect(events.map((event) => event.verdict).sort()).toEqual(['run', 'team']);
    expect(started(events)[0].text).not.toContain('Send Ben the keys');
  });

  it("starts an agent placed on a computer on its owner's task, and says nothing to the pod about the rest", async () => {
    await place();
    const mine = await create(as(ana));
    await create(as(ben), { title: 'Send Ben the keys' });
    await idle();
    expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
    const events = await poll();
    expect(events.map((event) => event.verdict).sort()).toEqual(['run', 'team']);
    expect(started(events)[0].text).toContain(`${mine.taskId}: Fix the login page`);
    expect(started(events)[0].text).not.toContain('Send Ben the keys');
    expect(events.map((event) => event.tellsPod)).toEqual([false, false]);
    // The reminder is what tells an agent to go on with a task it already claimed.
    expect(events.map((event) => event.waits)).toEqual([false, false]);
  });

  it('is refused without a word in the pod when nothing says who wrote the task', async () => {
    await place();
    await create(as(ana));
    await Task.updateMany({}, { $unset: { authorship: 1 } });
    await idle();
    expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
    expect(await poll()).toMatchObject([{ verdict: 'team', tellsPod: false, waits: false }]);
  });

  describe.each([
    ['connected', async () => {}],
    ['placed on a computer', place],
  ])('for a new agent %s that has never finished a run', (_kind, set) => {
    const fail = async (events) => AgentEvent.updateMany({ _id: { $in: events.map((event) => event._id) } }, {
      $set: { status: 'acked', delivery: { outcome: 'error', updatedAt: new Date() } },
    });
    beforeEach(set);

    it("starts it on its owner's task when the first wake never reached it", async () => {
      const task = await create(as(ana));
      await clear();
      expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
      const events = await poll();
      expect(events.map((event) => event.verdict)).toEqual(['run']);
      expect(events[0].text).toContain(`${task.taskId}: Fix the login page`);
    });

    it('starts it again once its first run failed and five minutes have passed', async () => {
      await create(as(ana));
      await fail(await poll());
      expect((await dispatchAssignedTaskWakes()).woken).toBe(0);
      expect((await dispatchAssignedTaskWakes(minutes(6))).woken).toBe(1);
      expect(started(await poll())).toHaveLength(1);
    });

    it("leaves a teammate's task out until a run has worked", async () => {
      await create(as(ben), { title: 'Send Ben the keys' });
      await clear();
      expect((await dispatchAssignedTaskWakes()).woken).toBe(0);
      await create(as(ana));
      await clear();
      expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
      const events = await poll();
      expect(events.map((event) => event.verdict)).toEqual(['run']);
      expect(events[0].text).not.toContain('Send Ben the keys');
    });

    it("starts it on the task in another pod when this pod's was given up on", async () => {
      await create(as(ana));
      await create(as(ben), { title: 'Send Ben the keys' });
      await clear();
      for (const at of [0, 31, 62]) {
        expect((await dispatchAssignedTaskWakes(minutes(at))).woken).toBe(1);
        await fail(await poll());
      }
      pod = await Pod.create({ name: 'Second', type: 'team', createdBy: ana._id, members: [ana._id, ben._id] });
      const runtime = (await AgentInstallation.findOne({ agentName: 'nova' }).lean()).config.runtime;
      await request(app).post('/api/registry/install').set(as(ana))
        .send({ agentName: 'nova', podId: String(pod._id), scopes: ['context:read'] }).expect(200);
      await AgentInstallation.updateMany({ agentName: 'nova' }, { $set: { 'config.runtime': runtime } });
      await create(as(ana));
      await clear({ status: 'pending' });
      expect((await dispatchAssignedTaskWakes(minutes(93))).woken).toBe(1);
      expect((await poll()).map((event) => [String(event.podId), event.verdict])).toEqual([[String(pod._id), 'run']]);
    });
  });

  it("isn't repeated for a teammate's comment, and is for the owner's", async () => {
    const task = await create(as(ana));
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ben)).send({ text: 'Any news?' }).expect(200);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
    await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ana)).send({ text: 'Any news?' }).expect(200);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(1);
    expect(started(await poll())).toHaveLength(1);
  });

  it('starts the agent again after its own claim ran out, and not after another agent\'s', async () => {
    const task = await create(as(ana));
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    const lapse = async (token, at) => {
      await request(app).post(`${board()}/${task.taskId}/claim`).set(asSeat(token)).send({ continueAnyway: true }).expect(200);
      await Task.updateOne({ taskId: task.taskId }, { $set: { claimExpiresAt: minutes(at - 5), rescueDeferrals: 99 } });
      await KernelWorkSweepService.rescueLapsed(minutes(at));
      expect((await stored(task)).lapsedFrom).toBeTruthy();
    };
    await lapse(novaToken, 30);
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(1);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    await answer(events, minutes(41));
    await lapse(otherToken, 70);
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(0);
  });

  it("isn't repeated when a teammate finishes another task of the owner's, and is when the owner does", async () => {
    await create(as(ana));
    const second = await create(as(ana), { title: 'Fix the footer' });
    const third = await create(as(ana), { title: 'Fix the header' });
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    const finish = (who, task) => request(app).post(`${board()}/${task.taskId}/complete`).set(as(who)).send({}).expect(200);
    await finish(ben, second);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
    await finish(ana, third);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(1);
  });

  it("isn't repeated for a merged PR on a teammate's task, and is for one on the owner's", async () => {
    await create(as(ana));
    const mine = await create(as(ana), { title: 'Fix the footer' });
    const theirs = await create(as(ben), { title: 'Fix the header' });
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    // What a merged PR writes (githubGigService.ts): done, and closed by nobody.
    const merged = (task) => Task.updateOne({ taskId: task.taskId }, {
      $set: { status: 'done', settledByUserId: null, completedAt: minutes(1) },
    });
    await merged(theirs);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
    await merged(mine);
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(1);
  });

  // What an agent can put in its own way, and each way to take it out again.
  const HOLDS = [
    ['a block', { status: 'blocked' }, { status: 'pending' }],
    ['a wait, cleared', { dep: 'keys' }, { dep: null }],
    ['a wait, started on a stand-in', { dep: 'keys' }, { depMockOk: true }],
  ];
  const holdOf = async (fields) => (fields.dep
    ? { dep: (await create(as(ben), { title: 'Order the keys', assignee: undefined })).taskId } : fields);
  const comment = (who, task) => request(app).post(`${board()}/${task.taskId}/updates`)
    .set(as(who)).send({ text: 'Please go on.' }).expect(200);

  it.each(HOLDS)("isn't repeated when a teammate lifts what the agent set, whatever it moves on next: %s", async (_name, fields, lift) => {
    const hold = await holdOf(fields);
    const first = await create(as(ana));
    const second = await create(as(ana), { title: 'Fix the footer' });
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    await edit(asSeat(novaToken), first, hold);
    await edit(as(ben), first, lift);
    await edit(asSeat(novaToken), second, { status: 'blocked' });
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
    await edit(as(ana), second, { status: 'pending' });
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(1);
    const [event] = started(await poll());
    expect(event.text).toContain(second.taskId);
    expect(event.text).not.toContain(first.taskId);
  });

  it.each(HOLDS)("doesn't start on what the agent held back in its first run and a teammate lifted, until the owner writes: %s", async (_name, fields, lift) => {
    const hold = await holdOf(fields);
    const task = await create(as(ana));
    // The run the new task itself started: there has been no reminder yet.
    await answer(await poll(), new Date());
    await edit(asSeat(novaToken), task, hold);
    await edit(as(ben), task, lift);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
    await comment(ana, task);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(1);
    expect(started(await poll())).toHaveLength(1);
  });

  it("doesn't start on a lifted task because its last run had nothing to say", async () => {
    const task = await create(as(ana));
    await idle();
    await dispatchAssignedTaskWakes();
    const [event] = await poll();
    await edit(asSeat(novaToken), task, { status: 'blocked' });
    await refuse(event, 'silent_or_empty');
    await edit(as(ben), task, { status: 'pending' });
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
  });

  it("doesn't start on a lifted task for what the owner wrote before the agent stopped", async () => {
    const task = await create(as(ana));
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    await comment(ana, task);
    await answer(await poll(), new Date());
    await edit(asSeat(novaToken), task, { status: 'blocked' });
    await edit(as(ben), task, { status: 'pending' });
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
  });

  it('treats a lifted task like any other while the owner has the last word on it', async () => {
    const first = await create(as(ana));
    const second = await create(as(ana), { title: 'Fix the footer' });
    await answer(await poll(), new Date());
    await edit(asSeat(novaToken), first, { status: 'blocked' });
    await edit(as(ben), first, { status: 'pending' });
    await comment(ana, first);
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    await edit(asSeat(novaToken), second, { status: 'blocked' });
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(1);
    expect(started(await poll())[0].text).toContain(first.taskId);
  });

  // Finishing what a task waits on starts the agent only when the owner or the
  // agent chose that wait. A teammate can't choose one and finish it themselves.
  it.each([
    ['there was none', null],
    ['the owner had set one', () => as(ana)],
    ['the agent had set one', () => asSeat(novaToken)],
  ])("doesn't start on a wait a teammate set and then finished, when %s", async (_case, setter) => {
    const waitOn = (title) => create(as(ben), { title, assignee: undefined });
    const task = await create(as(ana));
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    if (setter) await edit(setter(), task, { dep: (await waitOn('Order the lock')).taskId });
    await clear({ status: 'pending' });
    const theirs = await waitOn('Order the keys');
    await edit(as(ben), task, { dep: theirs.taskId });
    await request(app).post(`${board()}/${theirs.taskId}/complete`).set(as(ben)).send({}).expect(200);
    expect(started(await poll())).toHaveLength(0);
    await clear({ status: { $ne: 'acked' } });
    await dispatchAssignedTaskWakes(minutes(40));
    expect(started(await poll())).toHaveLength(0);
  });

  it('starts once when PRs on several of its tasks merge close together', async () => {
    await create(as(ana));
    const linked = [];
    for (const title of ['Fix the footer', 'Fix the header', 'Fix the menu']) {
      const task = await create(as(ana), { title });
      const prUrl = `https://github.com/acme/site/pull/${linked.length + 1}`;
      await Task.updateOne({ taskId: task.taskId }, { $set: { prUrl } });
      linked.push({ task, prUrl });
    }
    const merge = ({ prUrl }) => completeTaskForMergedPull(String(pod._id), prUrl);
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    await merge(linked[0]);
    await merge(linked[1]);
    // Nothing waits on these, so a merge sends nothing. One reminder answers for both.
    expect(started(await poll())).toHaveLength(0);
    await clear({ status: { $ne: 'acked' } });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(1);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    await answer(events, minutes(41));
    // One more, just after that run, waits for the next 30 minutes and counts once.
    await merge(linked[2]);
    await Task.updateOne({ taskId: linked[2].task.taskId }, { $set: { completedAt: minutes(42) } });
    expect((await dispatchAssignedTaskWakes(minutes(60))).woken).toBe(0);
    expect((await dispatchAssignedTaskWakes(minutes(75))).woken).toBe(1);
    await answer(await poll(), minutes(76));
    expect((await dispatchAssignedTaskWakes(minutes(110))).woken).toBe(0);
  });

  it('starts the agent for a finished dependency at most once in 30 minutes', async () => {
    const dep = await create(as(ben), { title: 'Order the keys', assignee: undefined });
    await create(as(ana), { dep: dep.taskId });
    await clear();
    const finish = () => request(app).post(`${board()}/${dep.taskId}/complete`).set(as(ben)).send({}).expect(200);
    await finish();
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    await answer(events, new Date());
    expect((await dispatchAssignedTaskWakes(minutes(10))).woken).toBe(0);
    await edit(as(ben), dep, { status: 'pending' });
    await finish();
    expect(started(await poll())).toHaveLength(0);
    await clear({ status: { $ne: 'acked' } });
    expect((await dispatchAssignedTaskWakes(minutes(20))).woken).toBe(0);
    expect((await dispatchAssignedTaskWakes(minutes(31))).woken).toBe(1);
    expect(started(await poll())).toHaveLength(1);
  });

  it("goes to the pod with the owner's task before one where the agent would refuse", async () => {
    await create(as(ben), { title: 'Send Ben the keys' });
    const first = pod;
    pod = await Pod.create({ name: 'Second', type: 'team', createdBy: ana._id, members: [ana._id, ben._id] });
    await request(app).post('/api/registry/install').set(as(ana))
      .send({ agentName: 'nova', podId: String(pod._id), scopes: ['context:read'] }).expect(200);
    await AgentInstallation.updateMany({ agentName: 'nova' }, { $set: { 'config.runtime': { runtimeType: 'local-cli', host: 'byo' } } });
    await create(as(ana));
    await idle();
    expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
    const events = await poll();
    expect(events.map((event) => [String(event.podId), event.verdict])).toEqual([[String(pod._id), 'run']]);
    // With nothing new there, the other pod's task has its turn.
    await answer(events, new Date());
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(1);
    expect((await poll()).map((event) => [String(event.podId), event.verdict])).toEqual([[String(first._id), 'team']]);
  });
});

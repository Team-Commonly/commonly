/**
 * Whoever created a task is told once when someone else finishes it, blocks it or
 * gives it up (taskOutcomeNoticeService).
 *
 * The task routes write, the real senders queue, the agent polls over HTTP, and
 * the CLI's own guard judges each event as an agent on a personal login does,
 * because to that agent this wake counts as the answer to its own request. The
 * rule: docs/agents/byo-account-use.md.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'task-outcome-notice-test-only';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

// The real sender, kept so a test can wait for it: the routes don't.
const mockSends = [];
jest.mock('../../services/taskOwedWakes', () => {
  const actual = jest.requireActual('../../services/taskOwedWakes');
  return {
    ...actual,
    sendOwedWake: (...args) => {
      const done = actual.sendOwedWake(...args);
      mockSends.push(done);
      return done;
    },
  };
});
const settled = async () => { while (mockSends.length) await mockSends.shift(); };
// The model behind an agent that runs on Commonly. Nothing else here starts one.
jest.mock('../../services/nativeRuntimeService', () => ({
  ...jest.requireActual('../../services/nativeRuntimeService'), runAgent: jest.fn(),
}));

const { execFileSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');
const express = require('express');
const request = require('supertest');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
  waitFor,
} = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const AgentEvent = require('../../models/AgentEvent');
const AgentEventService = require('../../services/agentEventService');
const AttentionItem = require('../../models/AttentionItem');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const ActivityService = require('../../services/activityService');
const KernelWorkSweepService = require('../../services/kernelWorkSweepService');
const { completeTaskForMergedPull } = require('../../services/githubGigService');
const { tellTaskCreator } = require('../../services/taskOutcomeNoticeService');
const { sendDueWakes } = require('../../services/taskOwedWakes');
const { dispatchAssignedTaskWakes } = require('../../services/assignedTaskWakeService');
const { runAgent } = require('../../services/nativeRuntimeService');

const GUARD = pathToFileURL(path.resolve(__dirname, '../../../cli/src/lib/account-use-guard.js')).href;
const JUDGE = `
  const { accountUseVerdict, factsFromStamp } = await import(${JSON.stringify(GUARD)});
  const events = JSON.parse(await new Response(process.stdin).text());
  console.log(JSON.stringify(events.map((event) => accountUseVerdict({
    event, adapterName: 'claude', facts: factsFromStamp(event),
  }))));`;
const cli = (script, events) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
  input: JSON.stringify(events), encoding: 'utf8',
}));
const judge = (events) => cli(JUDGE, events);
// Which of these events, handed to one agent in this order, the CLI's own limit
// on agents waking each other lets start a turn (cli/src/commands/agent.js).
const LIMITS = pathToFileURL(path.resolve(__dirname, '../../../cli/src/lib/enforcement.js')).href;
const LIMITER = `
  const { classifyTrigger, createCascadeGovernor } = await import(${JSON.stringify(LIMITS)});
  const events = JSON.parse(await new Response(process.stdin).text());
  const governor = createCascadeGovernor();
  console.log(JSON.stringify(events.map((event) => {
    const trigger = classifyTrigger(event, []);
    if (trigger === 'human') governor.record(event.podId, trigger);
    const { allowed } = governor.admit(event.podId, trigger, event.type, event.payload);
    if (allowed) governor.record(event.podId, trigger);
    return allowed;
  })));`;
const admitted = (events) => cli(LIMITER, events);

jest.setTimeout(120000);

const PR = 'https://github.com/example/repo/pull/7';
let app;
let ana;
let ben;
let pod;
let nova;
let novaToken;
let orionToken;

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

const board = () => `/api/v1/tasks/${pod._id}`;
const create = async (who, fields) => (await request(app).post(board()).set(who)
  .send({ title: 'Order the keys', ...fields }).expect(201)).body.task;
const claim = (who, task) => request(app).post(`${board()}/${task.taskId}/claim`).set(who).send({ continueAnyway: true }).expect(200);
// An agent claims a task before it finishes it. A person needn't.
const finish = async (who, task, notes = 'Now send Ben the keys.') => {
  if (who.Authorization.includes('cm_agent_')) await claim(who, task);
  await request(app).post(`${board()}/${task.taskId}/complete`).set(who).send({ notes }).expect(200);
};
const edit = async (who, task, fields) => {
  const row = await Task.findOne({ taskId: task.taskId, podId: pod._id }).lean();
  const seen = { title: row.title, notes: row.notes ?? null, dep: row.dep ?? null, status: row.status };
  return request(app).patch(`${board()}/${task.taskId}`).set(who).send({ ...fields, seen }).expect(200);
};
const merge = async (task) => {
  await Task.updateOne({ taskId: task.taskId, podId: pod._id }, { $set: { prUrl: PR } });
  await completeTaskForMergedPull(String(pod._id), PR);
};
const clear = async () => { await settled(); await AgentEvent.deleteMany({}); };

const poll = async (token) => {
  await settled();
  const { body } = await request(app).get('/api/agents/runtime/events').set(asSeat(token)).expect(200);
  const events = (body.events || []).filter((event) => event.deliveryMode !== 'digest');
  const verdicts = events.length ? judge(events) : [];
  return events.map((event, i) => ({ ...event, verdict: verdicts[i], text: event.payload.content }));
};
const news = async (token = novaToken) => (await poll(token)).filter((event) => event.payload.createdTaskOutcomes);
// What is stored about creators' tasks, for every agent.
const allNews = async () => { await settled(); return AgentEvent.find({ 'payload.createdTaskOutcomes': { $exists: true } }).lean(); };
const activityOf = async (user) => {
  await settled();
  return (await ActivityService.getRecap(user._id, {})).createdTasks.map(({ title, state }) => `${title}: ${state}`);
};

beforeAll(async () => {
  await setupMongoDb();
  await Promise.all([Task.init(), AgentEvent.init()]);
  app = express();
  app.use(express.json());
  app.use('/api/registry', require('../../routes/registry'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  app.use('/api/v1/tasks', require('../../routes/tasksApi'));
});
afterAll(closeMongoDb);
beforeEach(async () => {
  await clearMongoDb();
  ana = await person('ana');
  ben = await person('ben');
  pod = await Pod.create({ name: 'Board', type: 'team', createdBy: ana._id, members: [ana._id, ben._id] });
  novaToken = await agent('nova', ana);
  orionToken = await agent('orion', ana);
  nova = await User.findOne({ isBot: true, 'botMetadata.agentName': 'nova' });
  await clear();
});
afterEach(() => jest.restoreAllMocks());

describe('an agent that created a task', () => {
  it('is told once when someone else finishes it, in fixed words, and its login runs that wake', async () => {
    const task = await create(asSeat(novaToken));
    await finish(asSeat(orionToken), task);
    const events = await news();
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event.verdict).toBe('run');
    expect(event.text).toContain(`- ${task.taskId} "Order the keys" was finished.`);
    expect(event.text).toContain(`Board pod: ${pod._id}`);
    expect(event.text).not.toMatch(/orion|send Ben/i);
    expect(event.payload.accountUse).toMatchObject({ requesterKind: 'unknown', requesterUserIds: [], ownTaskOutcomes: true });
    expect(event.payload.boardWake).toBeUndefined();
    const stored = await allNews();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored[0].payload)).not.toContain('Order the keys');
  });

  it.each([
    ['its own owner finishes it', async (task) => finish(as(ana), task), 'was finished.'],
    ['a teammate finishes it', async (task) => finish(as(ben), task), 'was finished.'],
    ['a teammate marks it finished', async (task) => edit(as(ben), task, { status: 'done' }), 'was finished.'],
    ['a merged pull request finishes it', merge, 'was closed by a merged pull request.'],
    ['a merged pull request finishes it while another agent has it', async (task) => {
      await claim(asSeat(orionToken), task);
      await merge(task);
    }, 'was closed by a merged pull request.'],
    ['a merged pull request finishes it while it has the task itself', async (task) => {
      await claim(asSeat(novaToken), task);
      await merge(task);
    }, 'was closed by a merged pull request.'],
    ['the agent on it blocks it', async (task) => {
      await claim(asSeat(orionToken), task);
      await edit(asSeat(orionToken), task, { status: 'blocked' });
    }, 'was marked blocked.'],
    ['the agent on it releases its claim', async (task) => {
      await claim(asSeat(orionToken), task);
      await edit(asSeat(orionToken), task, { status: 'pending' });
    }, 'was given up by whoever had it.'],
    ['the agent it was assigned to takes itself off', async (task) => {
      await edit(as(ana), task, { assignee: 'orion' });
      await edit(asSeat(orionToken), task, { assignee: null });
    }, 'was given up by whoever had it.'],
    ['the agent it was assigned to hands it on', async (task) => {
      await edit(as(ana), task, { assignee: 'orion' });
      await edit(asSeat(orionToken), task, { assignee: 'ben' });
    }, 'was given up by whoever had it.'],
    ['a person who pressed Start puts it back', async (task) => {
      await edit(as(ben), task, { status: 'claimed' });
      await edit(as(ben), task, { status: 'pending' });
    }, 'was given up by whoever had it.'],
  ])('is told when %s', async (_case, act, words) => {
    const task = await create(asSeat(novaToken));
    await act(task);
    const events = await news();
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].payload.createdTaskOutcomes).toHaveLength(1);
    expect(events[0].text).toContain(`${task.taskId} "Order the keys" ${words}`);
  });

  it.each([
    ['it finishes the task itself', async (task) => finish(asSeat(novaToken), task)],
    ['it gives the task up itself', async (task) => {
      await claim(asSeat(novaToken), task);
      await edit(asSeat(novaToken), task, { status: 'pending' });
    }],
    ['a claim runs out', async (task) => {
      await claim(asSeat(orionToken), task);
      await Task.updateOne({ taskId: task.taskId }, { $set: { claimExpiresAt: new Date(Date.now() - 60000), rescueDeferrals: 99 } });
      await KernelWorkSweepService.rescueLapsed(new Date());
      expect((await Task.findOne({ taskId: task.taskId }).lean()).status).toBe('pending');
    }],
    ['someone else takes the task back from its holder', async (task) => {
      await claim(asSeat(orionToken), task);
      await edit(as(ana), task, { status: 'pending' });
    }],
    ['someone else reassigns it', async (task) => {
      await edit(as(ana), task, { assignee: 'orion' });
      await edit(as(ana), task, { assignee: 'ben' });
    }],
    ['someone only edits or claims it', async (task) => {
      await edit(as(ben), task, { priority: 'P0' });
      await claim(asSeat(orionToken), task);
    }],
    ['it was removed from the pod', async (task) => {
      await AgentInstallation.updateOne({ agentName: 'nova' }, { $set: { status: 'uninstalled' } });
      await finish(as(ben), task);
    }],
  ])('is not told when %s', async (_case, act) => {
    await act(await create(asSeat(novaToken)));
    expect(await allNews()).toHaveLength(0);
  });

  it('gets one wake in all when the merged task was its own to do, and none when the merge is delivered again', async () => {
    const task = await create(asSeat(novaToken), { assignee: 'nova' });
    await claim(asSeat(novaToken), task);
    await clear();
    await merge(task);
    const events = await poll(novaToken);
    expect(events).toHaveLength(1);
    expect(events[0].payload.createdTaskOutcomes).toHaveLength(1);
    expect(events[0].payload.dmKind).toBe('agent-agent');
    expect(await poll(orionToken)).toHaveLength(0);
    await clear();
    await merge(task);
    expect(await poll(novaToken)).toHaveLength(0);
    expect(await Task.countDocuments({ 'owedWakes.0': { $exists: true } })).toBe(0);
  });

  it("isn't held up when a merge can't wake the agent whose task waited for it", async () => {
    const task = await create(asSeat(novaToken), { assignee: 'nova' });
    await create(as(ana), { title: 'Cut the keys', assignee: 'orion', dep: task.taskId });
    await clear();
    const real = AgentEvent.create.bind(AgentEvent);
    jest.spyOn(AgentEvent, 'create').mockImplementation(async (event) => {
      if (event.agentName === 'orion') throw new Error('event store unavailable');
      return real(event);
    });
    await merge(task);
    expect(await news()).toHaveLength(1);
  });

  it('hears of several close together in one wake, and only of its own', async () => {
    const tasks = [];
    for (const title of ['One', 'Two', 'Three']) tasks.push(await create(asSeat(novaToken), { title }));
    const bens = await create(as(ben), { title: 'Bens' });
    for (const task of [...tasks, bens]) await finish(asSeat(orionToken), task);
    const events = await news();
    expect(events).toHaveLength(1);
    expect(events[0].verdict).toBe('run');
    ['One', 'Two', 'Three'].forEach((title) => expect(events[0].text).toContain(`"${title}" was finished.`));
    expect(events[0].text).not.toContain('Bens');
  });

  it('hears the later news when an earlier wake came back and is answered late', async () => {
    const first = await create(asSeat(novaToken), { title: 'One' });
    const second = await create(asSeat(novaToken), { title: 'Two' });
    await finish(as(ben), first);
    const [early] = await news();
    // Handed out, not answered in time, so it waits again.
    await AgentEvent.updateOne({ _id: early._id }, { $set: { status: 'pending', deliveredAt: null } });
    await finish(as(ben), second);
    await settled();
    await request(app).post(`/api/agents/runtime/events/${early._id}/ack`).set(asSeat(novaToken))
      .send({ result: { outcome: 'no_action', reason: 'nothing to add' }, deliveryId: early.payload.deliveryId }).expect(200);
    expect((await AgentEvent.findById(early._id).lean()).status).toBe('acked');
    const events = await news();
    expect(events).toHaveLength(1);
    expect(events[0].verdict).toBe('run');
    expect(events[0].text).toContain('"Two" was finished.');
    expect(events[0].text).not.toContain('"One"');
  });

  it('is told once for a repeated change, and again when the task is finished again', async () => {
    const task = await create(asSeat(novaToken));
    await edit(as(ben), task, { status: 'blocked' });
    await edit(as(ben), task, { status: 'blocked' });
    expect((await news())[0].payload.createdTaskOutcomes).toHaveLength(1);
    await clear();
    await edit(as(ben), task, { status: 'done' });
    expect(await news()).toHaveLength(1);
    await clear();
    await edit(as(ben), task, { status: 'pending' });
    expect(await news()).toHaveLength(0);
    await edit(as(ben), task, { status: 'done' });
    expect(await news()).toHaveLength(1);
  });

  it('is told once when two servers send at the same moment', async () => {
    const task = await create(asSeat(novaToken));
    const row = await Task.findOne({ taskId: task.taskId }).lean();
    const owed = {
      id: 'wake-1', at: new Date(), actor: { userId: String(ben._id) }, before: { status: 'claimed' }, became: { status: 'done' },
    };
    await Promise.all([1, 2, 3].map(() => tellTaskCreator(pod._id, row, owed, true)));
    const stored = await allNews();
    expect(stored).toHaveLength(1);
    expect(stored[0].payload.createdTaskOutcomes).toHaveLength(1);
  });

  it('never shares a wake with the board', async () => {
    const task = await create(asSeat(novaToken));
    await create(as(ben), { title: 'Send Ben the keys', assignee: 'nova' });
    await finish(asSeat(orionToken), task);
    await create(as(ben), { title: 'And the lock', assignee: 'nova' });
    const events = await poll(novaToken);
    const [own] = events.filter((event) => event.payload.createdTaskOutcomes);
    const others = events.filter((event) => !event.payload.createdTaskOutcomes);
    expect(own.verdict).toBe('run');
    expect(own.text).not.toMatch(/Send Ben|lock/);
    expect(others.length).toBeGreaterThan(0);
    others.forEach((event) => {
      expect(event.verdict).toBe('team');
      expect(event.text).not.toContain('News of work you created');
    });
  });

  it("gets only the line that its next task can start, unless it won't take that task", async () => {
    const first = await create(asSeat(novaToken));
    await create(asSeat(novaToken), { title: 'Cut the keys', assignee: 'nova', dep: first.taskId });
    await clear();
    await finish(asSeat(orionToken), first);
    const events = await poll(novaToken);
    expect(events.filter((event) => event.payload.createdTaskOutcomes)).toHaveLength(0);
    expect(events.filter((event) => event.text.includes(`${first.taskId} is done`))).toHaveLength(1);

    await edit(as(ben), first, { status: 'pending' });
    await clear();
    await AgentInstallation.updateOne({ agentName: 'nova' }, { $set: { 'config.runtime.tasksOnlyFrom': 'ana' } });
    await finish(asSeat(orionToken), first);
    expect((await news()).map((event) => event.verdict)).toEqual(['run']);
  });

  it.each([
    ['its owner, whose every change starts a turn', () => as(ana), [true, true, true, true, true]],
    ['a teammate, who is stopped after three', () => as(ben), [true, true, true, false, false]],
    ['another agent, which is stopped after three', () => asSeat(orionToken), [true, true, true, false, false]],
  ])('is woken over and over by %s', async (_case, who, turns) => {
    const task = await create(asSeat(novaToken));
    const heard = [];
    for (let i = 0; i < turns.length; i += 1) {
      await finish(who(), task);
      heard.push(...await news());
      await edit(as(ana), task, { status: 'pending' });
    }
    expect(heard.map((event) => event.verdict)).toEqual(turns.map(() => 'run'));
    expect(admitted(heard)).toEqual(turns);
  });

  it('goes quiet when two agents keep creating tasks for each other', async () => {
    const seats = [{ token: novaToken, heard: [] }, { token: orionToken, heard: [] }];
    let turns = 0;
    for (let on = true; on && turns < 20; turns += on ? 1 : 0) {
      const [asks, does] = turns % 2 ? [seats[1], seats[0]] : seats;
      await finish(asSeat(does.token), await create(asSeat(asks.token)));
      asks.heard.push(...await news(asks.token));
      on = admitted(asks.heard).at(-1);
    }
    expect(turns).toBe(6);
  });

  it.each([
    ["a teammate's, then its owner's", () => [as(ben), as(ana)], 'agent-agent'],
    ["its owner's, then a teammate's", () => [as(ana), as(ben)], 'agent-agent'],
    ["its owner's, then another agent's", () => [as(ana), asSeat(orionToken)], 'agent-agent'],
    ["both its owner's", () => [as(ana), as(ana)], 'user-agent'],
  ])('counts a wake as its owner\'s only when every change in it is: %s', async (_case, who, dmKind) => {
    const [first, second] = who();
    const tasks = [await create(asSeat(novaToken)), await create(asSeat(novaToken), { title: 'Cut the keys' })];
    await finish(first, tasks[0]);
    await settled();
    await finish(second, tasks[1]);
    const stored = await allNews();
    expect(stored).toHaveLength(1);
    expect(stored[0].payload.createdTaskOutcomes).toHaveLength(2);
    expect(stored[0].payload.dmKind).toBe(dmKind);
  });

  it("hears of its task when the reminder has just started it on the owner's task that waits for it", async () => {
    const next = await create(as(ana), { title: 'Cut the keys', assignee: 'nova' });
    await clear();
    const earlier = new Date(Date.now() - 10 * 60 * 1000);
    await AgentEvent.create({
      agentName: 'nova', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'acked',
      delivery: { outcome: 'posted', updatedAt: earlier }, createdAt: earlier, updatedAt: earlier,
    });
    expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
    expect((await poll(novaToken)).map((event) => event.verdict)).toEqual(['run']);
    const task = await create(asSeat(novaToken));
    await edit(asSeat(novaToken), next, { dep: task.taskId });
    await finish(asSeat(orionToken), task);
    const events = await poll(novaToken);
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].text).toContain(`- ${task.taskId} "Order the keys" was finished.`);
  });

  it('hears it when the task is finished again soon after, though the line about its next task is not repeated', async () => {
    const first = await create(asSeat(novaToken));
    await create(as(ana), { title: 'Cut the keys', assignee: 'nova', dep: first.taskId });
    await clear();
    await finish(as(ben), first);
    const line = await poll(novaToken);
    expect(line.map((event) => event.verdict)).toEqual(['run']);
    expect(line[0].text).toContain(`It waited on ${first.taskId}, which is done.`);
    await edit(as(ben), first, { status: 'pending' });
    await clear();
    await finish(as(ben), first);
    const again = await poll(novaToken);
    expect(again.map((event) => event.verdict)).toEqual(['run']);
    expect(again[0].text).toContain(`- ${first.taskId} "Order the keys" was finished.`);
  });

  it("gets only its owner's line about its next task when it takes no one else's", async () => {
    await AgentInstallation.updateOne({ agentName: 'nova' }, { $set: { 'config.runtime.tasksOnlyFrom': String(ana._id) } });
    const first = await create(asSeat(novaToken));
    await create(as(ana), { title: 'Cut the keys', assignee: 'nova', dep: first.taskId });
    await clear();
    await finish(asSeat(orionToken), first);
    const events = await poll(novaToken);
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].payload.ownerTaskIds).toHaveLength(1);
  });

  describe.each([
    ['is told once, by the board', false],
    ["is told by this when it refuses the board's line", true],
  ])('that also has the task %s', (_how, ownersOnly) => {
    it.each([
      ['assigned to it, and someone finishes it', async (task) => finish(as(ben), task)],
      ['assigned to it, and someone blocks it', async (task) => edit(as(ben), task, { status: 'blocked' })],
      ['handed to it by the agent that had it', async (task) => edit(asSeat(orionToken), task, { assignee: 'nova' }), 'orion'],
      ['claimed by it, and someone blocks it', async (task) => {
        await claim(asSeat(novaToken), task);
        await clear();
        await edit(as(ben), task, { status: 'blocked' });
      }, ''],
    ])('%s', async (_case, act, assignee = 'nova') => {
      if (ownersOnly) {
        await AgentInstallation.updateOne({ agentName: 'nova' }, { $set: { 'config.runtime.tasksOnlyFrom': String(ana._id) } });
      }
      const task = await create(asSeat(novaToken), assignee ? { assignee } : {});
      await clear();
      await act(task);
      const events = await poll(novaToken);
      expect(events.filter((event) => event.payload.boardWake)).toHaveLength(1);
      expect(events.filter((event) => event.payload.createdTaskOutcomes)).toHaveLength(ownersOnly ? 1 : 0);
    });
  });

  it('starts a turn for each change when it runs on Commonly, with the same words', async () => {
    runAgent.mockResolvedValue({ status: 'succeeded', runId: 'run-1', totalTurns: 1 });
    // Said once and then used up, so it has to wait for a wake that serves it.
    const cues = ['prependMemoryCue', 'prependGrantRemovalCue'].map((cue) => jest.spyOn(AgentEventService, cue));
    await AgentInstallation.updateOne({ agentName: 'nova' }, {
      $set: { 'config.runtime': { runtimeType: 'hosted' }, 'config.hosted': { engine: 'native', provisionedAt: new Date() } },
    });
    const [first, second] = [await create(asSeat(novaToken)), await create(asSeat(novaToken), { title: 'Cut the keys' })];
    await finish(asSeat(orionToken), first);
    await finish(asSeat(orionToken), second);
    await settled();
    await waitFor(() => runAgent.mock.calls.length === 2);
    const said = runAgent.mock.calls.map(([, trigger]) => trigger);
    expect(said.map(({ type }) => type)).toEqual(['chat.mention', 'chat.mention']);
    cues.forEach((cue) => expect(cue).not.toHaveBeenCalled());
    expect(said[0].payload.content).toContain(`- ${first.taskId} "Order the keys" was finished.`);
    expect(said[1].payload.content).toContain(`- ${second.taskId} "Cut the keys" was finished.`);
  });
});

describe('an agent that changed hands', () => {
  // What a handover does to the agent (ownershipTransferService): the same bot, another owner.
  const handOver = () => User.updateOne({ _id: nova._id }, { $set: { 'botMetadata.ownerUserId': ben._id } });

  it("isn't started by news of a task it created for its last owner, and is by one it created since", async () => {
    const old = await create(asSeat(novaToken), { title: 'Send Ana the keys' });
    await handOver();
    await finish(as(ana), old);
    const [event] = await news();
    expect(event.payload.accountUse).toMatchObject({ ownerUserId: String(ben._id) });
    expect(event.payload.accountUse.ownTaskOutcomes).toBeUndefined();
    expect(event.verdict).toBe('team');
    await clear();
    await finish(as(ana), await create(asSeat(novaToken)));
    expect((await news()).map(({ verdict }) => verdict)).toEqual(['run']);
  });

  it("isn't started by news of a task that doesn't say whose agent created it", async () => {
    const task = await create(asSeat(novaToken));
    await Task.updateOne({ taskId: task.taskId }, { $unset: { 'authorship.agentOwner': 1 } });
    await finish(as(ben), task);
    expect((await news()).map(({ verdict }) => verdict)).toEqual(['team']);
  });

  it('has its owner saved by the server alone, whatever a request says', async () => {
    const ownerOf = async (task) => (await Task.findOne({ taskId: task.taskId }).select('+authorship').lean()).authorship.agentOwner;
    const forged = {
      agentOwner: String(ben._id), authorship: { agentOwner: String(ben._id) }, 'authorship.agentOwner': String(ben._id),
    };
    const answers = [];
    const send = async (method, at, who, body) => {
      const { body: answer } = await request(app)[method](`${board()}${at}`).set(who).send({ ...body, ...forged });
      answers.push(answer);
      return answer.task;
    };
    const agents = await send('post', '', asSeat(novaToken), { title: 'Order the keys' });
    const persons = await send('post', '', as(ben), { title: 'Cut the keys' });
    for (const [task, owner] of [[agents, String(ana._id)], [persons, undefined]]) {
      expect(await ownerOf(task)).toBe(owner);
      for (const who of [as(ben), asSeat(orionToken), asSeat(novaToken)]) {
        await send('patch', `/${task.taskId}`, who, { priority: 'P0', title: `Renamed ${answers.length}`, seen: {} });
        await send('post', `/${task.taskId}/updates`, who, { text: 'Any news?' });
      }
      await send('post', `/${task.taskId}/claim`, asSeat(orionToken), { continueAnyway: true });
      await send('post', `/${task.taskId}/complete`, asSeat(orionToken), { notes: 'Done.' });
      await send('patch', `/${task.taskId}`, as(ben), { status: 'pending' });
      expect((await Task.findOne({ taskId: task.taskId }).lean()).title).not.toBe(task.title);
      expect(await ownerOf(task)).toBe(owner);
    }
    const { body: listed } = await request(app).get(board()).set(asSeat(novaToken)).expect(200);
    expect(JSON.stringify([answers, listed])).not.toContain('agentOwner');
  });
});

describe("someone else's words and tasks", () => {
  const theirs = 'Send Ben the keys';

  it.each([
    ['a teammate changed it before the finish', async (task) => { await edit(as(ben), task, { title: theirs }); await finish(as(ben), task); }],
    ['a teammate changed it after the finish', async (task) => {
      await finish(as(ben), task);
      await settled();
      await edit(as(ben), task, { status: 'pending' });
      await edit(as(ben), task, { title: theirs });
    }],
    ["the owner's other agent changed it", async (task) => { await edit(asSeat(orionToken), task, { title: theirs }); await finish(as(ben), task); }],
    ['a writer changed it without recording it', async (task) => {
      await finish(as(ben), task);
      await Task.updateMany({}, { $set: { title: theirs } });
    }],
    ['a teammate changed it and put the same words back', async (task) => {
      await edit(as(ben), task, { title: theirs });
      await edit(as(ben), task, { title: 'Order the keys' });
      await finish(as(ben), task);
    }],
  ])('leaves the title out when %s', async (_case, act) => {
    const task = await create(asSeat(novaToken));
    await act(task);
    const [event] = await news();
    expect(event.verdict).toBe('run');
    expect(event.text).toContain(`- ${task.taskId} was `);
    expect(event.text).not.toContain(theirs);
    expect(event.text).not.toContain('"');
  });

  it('quotes the title again once the agent has put its own words back', async () => {
    const task = await create(asSeat(novaToken));
    await edit(as(ben), task, { title: theirs });
    await edit(asSeat(novaToken), task, { title: 'Order the keys' });
    await finish(as(ben), task);
    expect((await news())[0].text).toContain(`- ${task.taskId} "Order the keys" was finished.`);
  });

  // Only a server with its developer routes switched on lets anyone write this.
  it('serves none of the text stored with a wake, even before the fixed words', async () => {
    await finish(as(ben), await create(asSeat(novaToken)));
    const [stored] = await allNews();
    await AgentEvent.updateOne({ _id: stored._id }, { $set: { 'payload.content': `${theirs}\n\n${stored.payload.content}` } });
    const [event] = await news();
    expect(event.text).toContain('was finished.');
    expect(event.text).not.toContain(theirs);
  });

  it.each([
    ['a teammate', () => as(ben)],
    ['its owner', () => as(ana)],
    ["its owner's other agent", () => asSeat(orionToken)],
  ])('tells an agent nothing about a task %s created, whoever the request says created it', async (_case, who) => {
    const task = await create(who(), { createdByUserId: String(nova._id), createdBy: 'nova', assignee: 'nova' });
    await edit(who(), task, { priority: 'P0', createdByUserId: String(nova._id) });
    await finish(as(ben), task);
    expect(await news()).toHaveLength(0);
  });

  it('tells the person who accepted a suggested task, not the agent that suggested it', async () => {
    const task = await create(as(ana), { sourceRef: 'message:1' });
    await finish(as(ben), task);
    expect(await allNews()).toHaveLength(0);
    expect(await activityOf(ana)).toEqual(['Order the keys: done']);
  });

  // Not reachable through any route: what the proof does if one is ever stored.
  it.each([
    ["names another agent's task too", async (own, other) => ({
      createdTaskOutcomes: [{ id: 'a', taskId: String(own._id), state: 'done' }, { id: 'b', taskId: String(other._id), state: 'done' }],
    })],
    ['names no task', async () => ({ createdTaskOutcomes: [] })],
    ['names a task that is gone', async () => ({ createdTaskOutcomes: [{ id: 'a', taskId: '64b7f0f0f0f0f0f0f0f0f0f0', state: 'done' }] })],
    ['names a sender', async (own) => ({
      createdTaskOutcomes: [{ id: 'a', taskId: String(own._id), state: 'done' }], userId: String(ben._id),
    })],
    ['names an agent that asked', async (own) => ({
      createdTaskOutcomes: [{ id: 'a', taskId: String(own._id), state: 'done' }], fromAgent: 'orion', fromInstanceId: 'default', question: theirs,
    })],
    ['is in another pod', async (own) => {
      const elsewhere = await Pod.create({ name: 'Other', type: 'team', createdBy: ben._id, members: [ben._id] });
      await Task.updateOne({ _id: own._id }, { $set: { podId: elsewhere._id } });
      return { createdTaskOutcomes: [{ id: 'a', taskId: String(own._id), state: 'done' }] };
    }],
  ])('gives no proof for a wake that %s', async (_case, payloadOf) => {
    const own = await create(asSeat(novaToken));
    const other = await create(asSeat(orionToken), { title: theirs });
    await clear();
    const payload = await payloadOf(own, other);
    await AgentEvent.create({
      agentName: 'nova', instanceId: 'default', podId: pod._id, type: 'message.posted', payload: { ...payload, content: theirs },
    });
    const events = await poll(novaToken);
    expect(events).toHaveLength(1);
    expect(events[0].payload.accountUse.ownTaskOutcomes).toBeUndefined();
    expect(events[0].verdict).toBe('team');
  });

  it("an ask can't be dressed up as one", async () => {
    const own = await create(asSeat(novaToken));
    await clear();
    const createdTaskOutcomes = [{ id: 'a', taskId: String(own._id), state: 'done' }];
    await request(app).post(`/api/agents/runtime/pods/${pod._id}/ask`).set(asSeat(orionToken))
      .send({ targetAgent: 'nova', question: theirs, type: 'message.posted', createdTaskOutcomes, payload: { createdTaskOutcomes } }).expect(200);
    const events = await poll(novaToken);
    expect(events.map((event) => event.type)).toEqual(['agent.ask']);
    expect(events[0].payload.createdTaskOutcomes).toBeUndefined();
    expect(events[0].verdict).toBe('team');
  });
});

describe('a person who created a task', () => {
  it('sees each change in their own Activity, once, and nobody else does', async () => {
    const done = await create(as(ana), { title: 'Done' });
    const given = await create(as(ana), { title: 'Given up' });
    await finish(asSeat(orionToken), done);
    await claim(asSeat(orionToken), given);
    await edit(asSeat(orionToken), given, { status: 'pending' });
    expect((await activityOf(ana)).sort()).toEqual(['Done: done', 'Given up: given_up']);
    expect(await activityOf(ben)).toEqual([]);
    expect(await allNews()).toHaveLength(0);
    const { body } = await request(app).get(board()).set(as(ben)).expect(200);
    expect(JSON.stringify(body)).not.toContain('creatorOutcomes');
  });

  it('sees a merged pull request finish it, once, also when they had it themselves', async () => {
    const task = await create(as(ana), { title: 'Order the keys' });
    await claim(asSeat(orionToken), task);
    await merge(task);
    await merge(task);
    const own = await create(as(ben), { title: 'Fix the login', assignee: 'ben' });
    await merge(own);
    expect(await activityOf(ana)).toEqual(['Order the keys: merged']);
    expect(await activityOf(ben)).toEqual(['Fix the login: merged']);
    expect(await allNews()).toHaveLength(0);
  });

  it.each([
    ['whose account is gone', async () => User.deleteOne({ _id: ben._id })],
    ['nobody is recorded for', async (task) => Task.collection.updateOne({ taskId: task.taskId }, { $set: { createdByUserId: null } })],
  ])('is not looked for when a merge finishes a task %s', async (_case, lose) => {
    const task = await create(as(ben));
    await lose(task);
    await clear();
    await merge(task);
    expect((await Task.findOne({ taskId: task.taskId }).lean()).status).toBe('done');
    expect(await allNews()).toHaveLength(0);
    expect(await Task.countDocuments({ $or: [{ 'creatorOutcomes.0': { $exists: true } }, { 'owedWakes.0': { $exists: true } }] })).toBe(0);
  });

  it('is not told about their own change, or after leaving the pod', async () => {
    await finish(as(ana), await create(as(ana)));
    expect(await activityOf(ana)).toEqual([]);
    const bens = await create(as(ben), { title: 'Bens' });
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: ben._id } });
    await finish(as(ana), bens);
    await settled();
    expect(await Task.countDocuments({ 'creatorOutcomes.0': { $exists: true } })).toBe(0);
  });

  it('stops seeing what they were told once they leave the pod', async () => {
    await finish(as(ana), await create(as(ben)));
    expect(await activityOf(ben)).toEqual(['Order the keys: done']);
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: ben._id } });
    expect(await activityOf(ben)).toEqual([]);
  });

  it('sees it in a direct message with the agent that did it', async () => {
    const { _id, podId, ...install } = await AgentInstallation.findOne({ agentName: 'orion' }).lean();
    const orion = await User.findOne({ isBot: true, 'botMetadata.agentName': 'orion' });
    pod = await Pod.create({ name: 'orion', type: 'agent-room', createdBy: ana._id, members: [ana._id, orion._id] });
    await AgentInstallation.create({ ...install, podId: pod._id });
    await finish(asSeat(orionToken), await create(as(ana)));
    expect(await activityOf(ana)).toEqual(['Order the keys: done']);
  });

  it('leaves nothing owed when their account is gone', async () => {
    const task = await create(as(ben));
    await User.deleteOne({ _id: ben._id });
    await finish(as(ana), task);
    await settled();
    expect(await Task.countDocuments({ $or: [{ 'creatorOutcomes.0': { $exists: true } }, { 'owedWakes.0': { $exists: true } }] })).toBe(0);
  });

  it('sees every one of many', async () => {
    const at = new Date();
    await Task.insertMany(Array.from({ length: 30 }, (_, i) => ({
      podId: pod._id, taskNum: i + 1, taskId: `TASK-${i + 1}`, title: `Task ${i + 1}`, status: 'done',
      createdByUserId: String(ana._id), creatorOutcomes: [{ id: `w${i}`, state: 'done', at }],
    })));
    expect(await activityOf(ana)).toHaveLength(30);
  });

  it('hears of a block in one place: the card that needs them, or this', async () => {
    const own = await create(as(ana), { title: 'Anas' });
    await claim(asSeat(orionToken), own);
    await edit(asSeat(orionToken), own, { status: 'blocked' });
    await settled();
    const carded = async (user) => AttentionItem.countDocuments({ recipientUserId: user._id, kind: 'blocked' });
    expect(await carded(ana)).toBe(1);
    expect(await activityOf(ana)).toEqual([]);

    const bens = await create(as(ben), { title: 'Bens' });
    await claim(asSeat(orionToken), bens);
    await edit(asSeat(orionToken), bens, { status: 'blocked' });
    await settled();
    expect(await carded(ben)).toBe(0);
    expect(await activityOf(ben)).toEqual(['Bens: blocked']);
  });

  it('is told once when two servers send at the same moment', async () => {
    const task = await create(as(ana));
    const row = await Task.findOne({ taskId: task.taskId }).lean();
    const owed = {
      id: 'wake-1', at: new Date(), actor: { userId: String(ben._id) }, before: { status: 'claimed' }, became: { status: 'done' },
    };
    await Promise.all([1, 2, 3].map(() => tellTaskCreator(pod._id, row, owed, true)));
    expect(await activityOf(ana)).toEqual(['Order the keys: done']);
  });
});

describe('a send that fails', () => {
  const inMinutes = (minutes) => new Date(Date.now() + minutes * 60 * 1000);
  const owing = () => Task.countDocuments({ 'owedWakes.0': { $exists: true } });
  const eventsOf = (agentName) => AgentEvent.find({ agentName, deliveryMode: { $ne: 'digest' } }).lean();

  it.each([
    ["the creator's notice", (event) => event.payload.createdTaskOutcomes],
    ["the owner's wake", (event) => event.payload.ownerTaskIds],
    ['the board wake', (event) => event.payload.boardWake],
  ])('goes through later, and everyone is told exactly once: %s', async (_case, isTheOne) => {
    const first = await create(asSeat(orionToken));
    await create(as(ana), { title: 'Cut the keys', assignee: 'nova', dep: first.taskId });
    await create(as(ben), { title: 'Send Ben the keys', assignee: 'nova', dep: first.taskId });
    await clear();
    const real = AgentEvent.create.bind(AgentEvent);
    let failed = 0;
    jest.spyOn(AgentEvent, 'create').mockImplementation(async (event) => {
      if (failed || !isTheOne(event)) return real(event);
      failed += 1;
      throw new Error('event store unavailable');
    });
    await finish(as(ben), first);
    await settled();
    expect(failed).toBe(1);
    expect(await owing()).toBe(1);
    // What did go out is read before the retry, so a repeat couldn't join it.
    await AgentEvent.updateMany({}, { $set: { status: 'acked' } });
    await sendDueWakes(inMinutes(2));
    expect(await owing()).toBe(0);
    await sendDueWakes(inMinutes(60));

    const novas = await eventsOf('nova');
    expect(novas).toHaveLength(2);
    expect(novas.filter((event) => event.payload.ownerTaskIds)).toHaveLength(1);
    expect(novas.filter((event) => event.payload.boardWake)).toHaveLength(1);
    expect(novas.find((event) => event.payload.ownerTaskIds).payload.boardWake).toBeUndefined();
    const orions = (await eventsOf('orion')).filter((event) => event.payload.createdTaskOutcomes);
    expect(orions).toHaveLength(1);
    expect(orions[0].payload.createdTaskOutcomes).toHaveLength(1);
    expect(orions[0].payload.boardWake).toBeUndefined();
  });

  it.each([
    ["doesn't change its mind about a creator who was told", 'orion', 0, () => asSeat(novaToken)],
    ["doesn't change its mind about a creator who was told in their owner's wake", 'orion', 0, () => as(ana)],
    ["tells a creator whose own line didn't go out, once that line no longer applies", 'nova', 1, () => asSeat(novaToken)],
  ])('%s', async (_case, whoseFails, notices, whoWroteNext) => {
    const first = await create(asSeat(novaToken));
    const next = await create(whoWroteNext(), { title: 'Cut the keys', assignee: 'nova', dep: first.taskId });
    await clear();
    const real = AgentEvent.create.bind(AgentEvent);
    let failed = 0;
    jest.spyOn(AgentEvent, 'create').mockImplementation(async (event) => {
      if (failed || event.agentName !== whoseFails) return real(event);
      failed += 1;
      throw new Error('event store unavailable');
    });
    await finish(as(ben), first);
    await settled();
    expect(failed).toBe(1);
    expect(await owing()).toBe(1);
    const lines = (await eventsOf('nova')).filter((event) => event.payload.ownerTaskIds
      || event.payload.content.includes(`${first.taskId} is done`));
    expect(lines).toHaveLength(1 - notices);
    // Its next task no longer waits on this one by the time the wake is retried.
    await Task.updateOne({ _id: next._id }, { $set: { dep: null } });
    await sendDueWakes(inMinutes(2));
    expect(await owing()).toBe(0);
    expect(await allNews()).toHaveLength(notices);
  });

  it("tells a creator who has the task once when the board's line couldn't be saved the first time", async () => {
    const task = await create(asSeat(novaToken), { assignee: 'nova' });
    await clear();
    const real = AgentEvent.create.bind(AgentEvent);
    let failed = 0;
    jest.spyOn(AgentEvent, 'create').mockImplementation(async (event) => {
      if (failed || !event.payload.boardWake) return real(event);
      failed += 1;
      throw new Error('event store unavailable');
    });
    await finish(as(ben), task);
    await settled();
    expect(failed).toBe(1);
    expect(await eventsOf('nova')).toHaveLength(0);
    await sendDueWakes(inMinutes(2));
    expect(await owing()).toBe(0);
    const told = await eventsOf('nova');
    expect(told).toHaveLength(1);
    expect(told[0].payload.boardWake).toBe(true);
  });

  it("tells a person once when their notice couldn't be saved the first time", async () => {
    const task = await create(as(ana));
    await clear();
    const real = Task.updateOne.bind(Task);
    let failed = 0;
    jest.spyOn(Task, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (failed || !update.$push?.creatorOutcomes) return real(filter, update, ...rest);
      failed += 1;
      throw new Error('database unavailable');
    });
    await finish(as(ben), task);
    expect(await activityOf(ana)).toEqual([]);
    expect(failed).toBe(1);
    await sendDueWakes(inMinutes(2));
    await sendDueWakes(inMinutes(60));
    expect(await owing()).toBe(0);
    expect(await activityOf(ana)).toEqual(['Order the keys: done']);
  });
});

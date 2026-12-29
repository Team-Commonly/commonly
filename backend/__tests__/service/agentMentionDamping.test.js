// The limit on how often agents wake one another, on the real paths: mentions,
// messages in a private chat, tasks and private questions all go through the
// one count (ADR-018 D6.6). Over it a wake is held, its sender is told in the
// answer to its own call, and it goes out later as one wake with everything
// else held for that agent.
//
// Real rows throughout: the producers, AgentEventService and Mongo, and the
// shipped table of counts on pg-mem. Only Date is moved. agentWakeLimit.test.ts
// has the arithmetic, and agentWakeLimit.realPg.test.js the two-server writes.
process.env.PG_HOST = '';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const mongoose = require('mongoose');
const { newDb } = require('pg-mem');

jest.mock('../../services/agentMemoryService', () => ({
  buildMemoryDigestBundle: jest.fn(() => ({})),
  appendSystemExchange: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../services/nativeRuntimeService', () => ({ runAgent: jest.fn() }));
jest.mock('../../services/chatSummarizerService', () => ({
  constructor: { getLatestPodSummary: jest.fn() },
  summarizePodMessages: jest.fn(),
}));
jest.mock('../../models/pg/Message', () => ({
  findById: jest.fn(),
  findPreviousTopLevel: jest.fn().mockResolvedValue(null),
  recentContentByAuthor: jest.fn().mockResolvedValue([]),
  findByPodId: jest.fn().mockResolvedValue([]),
  findApprovalCards: jest.fn(),
}));
jest.mock('../../services/neverConnectedMentionService', () => ({
  noteNeverConnectedMention: jest.fn().mockResolvedValue(false),
  noteOfflineMention: jest.fn().mockResolvedValue(false),
  isNeverConnectedAgent: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../services/outboundUrlGuard', () => ({
  ...jest.requireActual('../../services/outboundUrlGuard'),
  postToPublicAddress: jest.fn(),
}));
jest.mock('../../config/db-pg', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../services/systemActionLineService', () => ({
  ...jest.requireActual('../../services/systemActionLineService'),
  emitAgentsWaitingLine: jest.fn(),
  emitRunRequestRefusedLine: jest.fn(),
}));
jest.mock('../../services/welcomeWakeService', () => ({
  maybeFireWelcomeWake: jest.fn().mockResolvedValue({ woke: [] }),
}));

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const AgentEvent = require('../../models/AgentEvent');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const AgentMentionService = require('../../services/agentMentionService');
const ApprovalAction = require('../../models/ApprovalAction');
const PGMessage = require('../../models/pg/Message');
const AgentMessageService = require('../../services/agentMessageService');
const AgentAsk = require('../../models/AgentAsk');
const Message = require('../../models/Message');
const Post = require('../../models/Post');
const Task = require('../../models/Task');
const AgentTaskWakeState = require('../../models/AgentTaskWakeState');
const { askAgent, respondToAsk } = require('../../services/agentAskService');
const { notifyFoundWork, notifyLeaseWarning, notifyPodAgents } = require('../../services/taskEventService');
const { dispatchAssignedTaskWakes } = require('../../services/assignedTaskWakeService');
const wakeLimitRows = require('../../repositories/agentWakeLimitRepository');
const HeldWakes = require('../../services/heldWakeService');
const { runHeldWakePass } = require('../../services/heldWakePassService');
const { emitAgentsWaitingLine, emitRunRequestRefusedLine } = require('../../services/systemActionLineService');
const { pool } = require('../../config/db-pg');
const AgentIdentityService = require('../../services/agentIdentityService');
const { resolveApproval } = require('../../services/approvalActionService');
const podController = require('../../controllers/podController');
const { appendSystemExchange } = require('../../services/agentMemoryService');
const { deliveredTriggerIds } = require('../../services/agentSendFreshness');
const { runAgent } = require('../../services/nativeRuntimeService');
const { postToPublicAddress } = require('../../services/outboundUrlGuard');
// The approval path loads these on first use; load them here, not inside a test's time limit.
require('../../services/dmService');
require('../../services/approvalActionService');

const MINUTE = 60 * 1000;
const POD = new mongoose.Types.ObjectId();
const AGENTS = ['aria', 'bolt', 'cody', 'dune', 'echo'];
const PEOPLE = ['alice', 'bob', 'carol'];
const ids = Object.fromEntries([...AGENTS, ...PEOPLE].map((name) => [name, new mongoose.Types.ObjectId()]));

const scopeOf = (agent, podId = POD) => ({ agentName: agent, instanceId: 'default', podId });
const rowsFor = (agent, filter = {}) => AgentEvent.find({ ...scopeOf(agent), ...filter }).sort({ createdAt: 1 }).lean();
const heldFor = (agent) => rowsFor(agent, { status: 'held' });

// The counts are in Postgres. So are lines, and this file has none of those:
// every other query finds what `elsewhere` says, which is nothing.
const countsTable = new (newDb().adapters.createPg().Pool)();
const answers = (counts, elsewhere = () => []) => async (sql, values) => (
  String(sql).includes('agent_wake_limits') ? counts(sql, values) : { rows: elsewhere(sql) });
const countsWork = (elsewhere) => pool.query.mockImplementation(answers((...query) => countsTable.query(...query), elsewhere));
const countsFail = () => pool.query.mockImplementation(answers(async () => { throw new Error('down'); }));
const countsOf = (podId = POD) => wakeLimitRows.findRow(String(podId));
const setCounts = async (change, podId = POD) => {
  const { rev, state } = await countsOf(podId);
  expect(await wakeLimitRows.saveRow(String(podId), rev, { ...state, ...change(state) })).toBe(true);
};

let nextMessageId = 900;
const texts = new Map();
const post = async (from, content, { podId = POD, userId = ids[from], ...message } = {}) => {
  nextMessageId += 1;
  const id = String(nextMessageId);
  texts.set(id, content);
  const result = await AgentMentionService.enqueueAgentPost({
    podId: String(podId),
    userId: String(userId),
    username: from,
    message: {
      id, content, createdAt: new Date().toISOString(), ...message,
    },
  });
  return { id, result };
};

const claim = (agent, podId = POD) => AgentEventService.listInboxPage({ ...scopeOf(agent, podId), limit: 10 });
const ack = (agent, events, outcome = 'posted') => Promise.all(events.map((event) => (
  AgentEventService.acknowledge(event._id, agent, 'default', { outcome }, event.payload.deliveryId)
)));
// Every turn waiting for this agent, run to the end. Its wakes, without what is only for reading later.
const turns = async (agent, podId = POD) => {
  const all = [];
  for (let { events } = await claim(agent, podId); events.length; { events } = await claim(agent, podId)) {
    all.push(...events);
    await ack(agent, events);
  }
  return all.filter((event) => event.deliveryMode !== 'digest');
};
// Every message a set of wakes carries, on a row of its own or joined to one.
const carried = (events) => events.flatMap(({ payload }) => (
  [payload.messageId, ...(payload.coalesced || []).map((entry) => entry.messageId)])).filter(Boolean);
// One hop: `from` mentions `to`, and `to` runs the turn it was woken for.
const hop = async (from, to) => {
  const { result } = await post(from, `@${to} over to you`);
  await turns(to);
  return result;
};
const pass = (ms) => jest.setSystemTime(Date.now() + ms);
// The minute job, once a wait has ended.
const after = async (ms) => { pass(ms); return (await runHeldWakePass()).sent; };
const mentionTimes = async (from, to, times) => {
  for (let i = 0; i < times; i += 1) await hop(from, to);
};
// Uses up aria's limit with cody, then sends one more, which is held.
const overLimit = async (content = '@cody the release is yours') => {
  await mentionTimes('aria', 'cody', 4);
  return post('aria', content);
};

const asAgent = (agentName) => ({ isAgent: true, agentName, instanceId: 'default' });
const asPerson = { isAgent: false, userId: ids.alice };
// Tells the pod's agents of a task change, and gives back what the one who made it is told.
const announce = async (task, kind, actor, before, options = {}) => {
  const held = [];
  await notifyPodAgents(String(POD), task, kind, actor, before, { held, ...options });
  return { held };
};
let nextTask = 0;
const makeTask = async (actor, fields = {}) => {
  nextTask += 1;
  const task = (await Task.create({
    podId: POD, taskId: `TASK-${nextTask}`, taskNum: nextTask, title: `job ${nextTask}`, status: 'pending',
    source: actor.isAgent ? 'agent' : 'human', createdByUserId: String(actor.isAgent ? ids[actor.agentName] : ids.alice), ...fields,
  })).toObject();
  return { task, answer: await announce(task, 'created', actor) };
};
const changeTask = async (taskId, fields, actor) => {
  const before = await Task.findOne({ podId: POD, taskId }).lean();
  const task = await Task.findOneAndUpdate({ podId: POD, taskId }, { $set: fields }, { new: true, returnDocument: 'after' }).lean();
  return announce(task, 'updated', actor, before);
};
const ask = (from, to, options = {}) => askAgent({
  fromAgent: from, fromInstanceId: 'default', podId: String(POD), targetAgent: to, question: 'is it ready?', ...options,
});

const install = (agentName, podId = POD, config = {}) => AgentInstallation.collection.insertOne({
  agentName, instanceId: 'default', podId, status: 'active', installedBy: ids.alice, version: '1.0.0', config,
});
const setCody = (config) => AgentInstallation.collection.updateOne({ agentName: 'cody', podId: POD }, { $set: config });
const until = async (check) => {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  throw new Error('it never happened');
};
// What someone did, as the server saves it before it tells anyone. Times are
// given, because a default would take the real clock.
const saved = {
  message: (userId, fields = {}) => Message.create({
    podId: POD, userId, content: '@carol lunch?', messageType: 'text', createdAt: new Date(), ...fields,
  }),
  task: (userId, fields = {}, text = 'Completed') => Task.create({
    podId: POD, taskId: 'TASK-901', taskNum: 901, title: 'notes', status: 'done',
    updates: [{
      text, author: 'someone', authorId: String(userId), createdAt: new Date(),
    }],
    ...fields,
  }),
  // What the route writes for one: its first update is all that names the person.
  newTask: (userId) => saved.task(userId, { status: 'pending', assignee: null, createdByUserId: String(userId) }, 'Created by someone'),
  answer: (userId) => ApprovalAction.create({
    podId: POD, agentUserId: ids.dune, agentName: 'dune', ownerUserId: userId, actionType: 'create_pod',
    summary: 'a pod for the notes', params: { name: 'notes' },
    status: 'resolved', decision: 'declined', resolvedBy: userId, resolvedAt: new Date(),
  }),
  comment: (userId) => Post.create({
    podId: POD, userId: ids.dune, content: 'notes', comments: [{ userId, text: 'thanks', createdAt: new Date() }],
  }),
};
// The three ways an agent leaves a pod.
const answer = () => {
  const res = { statusCode: 200, status: (code) => { res.statusCode = code; return res; }, json: () => res };
  return res;
};
const LEAVES = {
  'a person removes it': async (agent) => {
    const res = answer();
    await podController.removeMember({ params: { id: String(POD), memberId: String(ids[agent]) }, userId: String(ids.alice), user: { id: String(ids.alice) } }, res);
    expect(res.statusCode).toBe(200);
  },
  'it leaves by itself': async (agent) => {
    const res = answer();
    await podController.leavePod({ params: { id: String(POD) }, userId: String(ids[agent]), user: { id: String(ids[agent]) } }, res);
    expect(res.statusCode).toBe(200);
  },
  'it is uninstalled here': (agent) => AgentIdentityService.removeAgentFromPod(agent, String(POD)),
};
const leave = async (agent, how = 'a person removes it') => {
  await LEAVES[how](agent);
  expect((await Pod.findById(POD).lean()).members.map(String)).not.toContain(String(ids[agent]));
};

beforeAll(async () => {
  await setupMongoDb();
  await Promise.all([AgentEvent.createIndexes(), Post.createIndexes()]);
  await countsTable.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0052_agent_wake_limits.sql'), 'utf8'));
}, 180000);
afterAll(async () => { await closeMongoDb(); });

beforeEach(async () => {
  emitAgentsWaitingLine.mockReset().mockResolvedValue(undefined);
  emitRunRequestRefusedLine.mockReset().mockResolvedValue(undefined);
  pool.query.mockReset();
  countsWork();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  PGMessage.findById.mockReset().mockImplementation(async (id) => ({ id, content: texts.get(String(id)) || 'text' }));
  PGMessage.findApprovalCards.mockResolvedValue([]);
  await Promise.all([
    AgentEvent.deleteMany({}),
    AgentAsk.deleteMany({}),
    countsTable.query('DELETE FROM agent_wake_limits'),
    Task.deleteMany({}),
    AgentTaskWakeState.deleteMany({}),
    Message.deleteMany({}),
    Post.deleteMany({}),
    User.collection.deleteMany({}),
    Pod.collection.deleteMany({}),
    AgentInstallation.collection.deleteMany({}),
    ApprovalAction.deleteMany({}),
  ]);
  await User.collection.insertMany([...AGENTS, ...PEOPLE].map((name) => ({
    _id: ids[name],
    username: name,
    email: `${name}@example.test`,
    password: 'x',
    isBot: AGENTS.includes(name),
    ...(AGENTS.includes(name) ? { botMetadata: { agentName: name, instanceId: 'default' } } : {}),
  })));
  await Pod.collection.insertOne({
    _id: POD, name: 'busy pod', type: 'chat', createdBy: ids.alice, members: Object.values(ids),
  });
  await Promise.all(AGENTS.map((agent) => install(agent)));
  // Only Date is faked: the database driver keeps its real timers.
  jest.useFakeTimers({
    now: Date.now(),
    doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
      'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the short limits', () => {
  test('of six mentions in five minutes four wake, two are held, and the sender reads so in its own answer', async () => {
    const results = [];
    for (let i = 0; i < 6; i += 1) results.push(await hop('aria', 'cody'));
    expect(results.map((r) => r.enqueued.length)).toEqual([1, 1, 1, 1, 0, 0]);
    expect(results.slice(0, 4).every((r) => !r.held)).toBe(true);
    for (const { held } of results.slice(4)) {
      const [notice] = HeldWakes.heldNotices(held);
      expect(notice).toMatchObject({ code: 'WAKE_HELD', handle: 'cody', limit: 'pair' });
      expect(notice.message).toMatch(/^@cody was not woken: .* This is saved, and @cody gets it after about \d\d:\d\d UTC/);
    }
    // Nobody is woken to be told.
    expect(await rowsFor('aria', { deliveryMode: 'wake' })).toHaveLength(0);
  });

  test('each direction and each pair has its own count', async () => {
    await mentionTimes('aria', 'cody', 5);
    expect((await hop('cody', 'aria')).enqueued).toEqual(['aria']);
    expect((await hop('bolt', 'cody')).enqueued).toEqual(['cody']);
  });

  test('a thread mention is in the same count', async () => {
    for (let i = 0; i < 4; i += 1) {
      await post('aria', '@cody again', i % 2 ? { source: 'thread', thread: { postId: String(new mongoose.Types.ObjectId()) } } : {});
      await turns('cody');
    }
    expect((await hop('aria', 'cody')).held).toHaveLength(1);
  });

  test('a ring of three agents gets twelve wakes, then waits', async () => {
    let woken = 0;
    for (let i = 0; i < 15; i += 1) woken += (await hop(AGENTS[i % 3], AGENTS[(i + 1) % 3])).enqueued.length;
    expect(woken).toBe(12);
    expect((await hop('dune', 'echo')).held).toEqual([expect.objectContaining({ limit: 'pod' })]);
  });

  test('one post naming several agents cannot step over the pod\'s limit', async () => {
    for (const [from, to] of [['aria', 'bolt'], ['bolt', 'aria'], ['cody', 'dune'], ['dune', 'cody'], ['aria', 'cody']]) {
      await mentionTimes(from, to, 2);
    }
    const { result } = await post('echo', '@aria @bolt @cody @dune all of you');
    expect(result.enqueued).toHaveLength(2);
    expect(result.held).toHaveLength(2);
  });

  test('mentions, new tasks, task changes and private questions are one count', async () => {
    await hop('aria', 'cody');
    const { task } = await makeTask(asAgent('aria'), { assignee: 'cody' });
    await turns('cody');
    await changeTask(task.taskId, { title: 'changed' }, asAgent('aria'));
    await turns('cody');
    await ask('aria', 'cody');
    await turns('cody');
    expect(await heldFor('cody')).toHaveLength(0);
    expect((await hop('aria', 'cody')).held).toHaveLength(1);
    expect((await changeTask(task.taskId, { title: 'again' }, asAgent('aria'))).held).toEqual([
      expect.objectContaining({ handle: 'cody', limit: 'pair' }),
    ]);
    expect((await ask('aria', 'cody')).held).toMatchObject({ code: 'WAKE_HELD', handle: 'cody' });
    expect(await heldFor('cody')).toHaveLength(3);
  });

  test('a mention that joins one still waiting starts no turn, so it is not counted', async () => {
    for (let i = 0; i < 8; i += 1) expect((await post('aria', '@cody and this')).result.held).toBeUndefined();
    expect(await turns('cody')).toHaveLength(1);
  });
});

describe('a held wake', () => {
  test('is stored once, wakes nobody, and no poll can claim or settle it', async () => {
    const { id, result } = await overLimit();
    expect(result).toMatchObject({ enqueued: [], woken: [], held: [expect.objectContaining({ handle: 'cody' })] });
    const [row, ...others] = await rowsFor('cody', { 'payload.messageId': id });
    expect(others).toHaveLength(0);
    expect(row).toMatchObject({ type: 'chat.mention', status: 'held', wokenBy: 'aria:default' });
    expect(await AgentEventService.hasPendingWake(scopeOf('cody'))).toBe(false);
    expect((await claim('cody')).events).toEqual([]);
    expect(await AgentEventService.list({ ...scopeOf('cody'), limit: 10 })).toEqual([]);
    expect(await AgentEventService.acknowledge(row._id, 'cody', 'default', { outcome: 'posted' })).toBeNull();
    expect(await heldFor('cody')).toHaveLength(1);
  });

  test('is one row and one notice for two handles of one agent', async () => {
    await setCody({ displayName: 'Release Cody' });
    const { id, result } = await overLimit('@cody @release-cody yours');
    expect(await rowsFor('cody', { 'payload.messageId': id })).toHaveLength(1);
    expect(result.held).toHaveLength(1);
  });

  test('is the owner\'s to approve when the agent asks first, so nothing is held', async () => {
    await mentionTimes('aria', 'cody', 4);
    // Someone else's agent asks: only cody's owner may let it run.
    await AgentInstallation.collection.updateOne({ agentName: 'aria' }, { $set: { installedBy: ids.bob } });
    await setCody({ 'config.askBeforeOthers.enabled': true });
    const { id, result } = await post('aria', '@cody the release is yours');
    expect(result).toMatchObject({ enqueued: [] });
    expect(result.held).toBeUndefined();
    expect(await rowsFor('cody', { 'payload.messageId': id })).toHaveLength(0);
  });

  test('leaves the other agents in the pod the update they always got', async () => {
    const { id } = await overLimit();
    expect(await rowsFor('dune', { 'payload.messageId': id })).toEqual([expect.objectContaining({ deliveryMode: 'digest' })]);
  });

  test('is held, not let through, when the count cannot be read', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    countsFail();
    const { result } = await post('aria', '@cody the release is yours');
    countsWork();
    // No limit was hit that anybody knows of, so its sender isn't told that one was.
    const [notice] = HeldWakes.heldNotices(result.held);
    expect(notice).toMatchObject({ code: 'WAKE_HELD', handle: 'cody', limit: null });
    expect(notice.message).toMatch(/^@cody was not woken: the server couldn't count how often/);
    expect(await after(MINUTE)).toBe(1);
  });

  test('to an agent that hears every message is only for a message that named it', async () => {
    await setCody({ 'config.wakeOnMessage.enabled': true });
    const { id } = await overLimit();
    expect((await rowsFor('cody', { 'payload.messageId': id })).map((row) => row.status)).toEqual(['held']);
    // One that names nobody is an update to read later, and nothing waits for it.
    const { id: talk, result } = await post('aria', 'just talking');
    expect(result.held).toBeUndefined();
    expect(await rowsFor('cody', { 'payload.messageId': talk })).toEqual([expect.objectContaining({ deliveryMode: 'digest', status: 'pending' })]);
  });
});

describe('when the wait is over', () => {
  test('it goes out once, by itself, and the next wait is twice as long', async () => {
    const { id } = await overLimit();
    expect(await after(4 * MINUTE)).toBe(0);
    expect(await after(MINUTE + 1000)).toBe(1);
    expect(carried(await turns('cody'))).toEqual([id]);
    expect(await after(MINUTE)).toBe(0);

    await mentionTimes('aria', 'cody', 3);
    const { result } = await post('aria', '@cody and this');
    expect(new Date(result.held[0].until) - Date.now()).toBe(10 * MINUTE);
  });

  test('everything held for one agent is one wake, whoever sent it, with every message in it', async () => {
    await mentionTimes('aria', 'cody', 4);
    await mentionTimes('bolt', 'cody', 4);
    const sent = [
      (await post('aria', '@cody part one')).id,
      (await post('bolt', '@cody part two')).id,
      (await post('aria', '@cody part three')).id,
    ];
    expect(await after(6 * MINUTE)).toBe(1);
    const events = await turns('cody');
    expect(events).toHaveLength(1);
    expect(carried(events).sort()).toEqual(sent);
    expect(events[0].payload).toMatchObject({ messageId: sent[0], username: 'aria', senderIsHuman: false });
    expect(events[0].payload.content).toMatch(/part one[\s\S]*part two[\s\S]*part three/);
    // One wake: aria and bolt each have three left of their four.
    for (const from of ['aria', 'bolt']) {
      await mentionTimes(from, 'cody', 3);
      expect((await hop(from, 'cody')).held).toHaveLength(1);
    }
  });

  test('thirty held for one agent are one wake too, and count as one', async () => {
    await mentionTimes('aria', 'cody', 4);
    const sent = [];
    for (let i = 0; i < 30; i += 1) sent.push((await post('aria', `@cody part ${i}`)).id);
    expect(await after(6 * MINUTE)).toBe(1);
    const events = await turns('cody');
    expect(events).toHaveLength(1);
    expect(carried(events)).toHaveLength(30);
    expect(new Set(carried(events))).toEqual(new Set(sent));
    expect(events[0].payload.content).toContain('part 29');
    expect(await heldFor('cody')).toHaveLength(0);
    const { pairs } = (await countsOf()).state;
    expect(pairs.find(({ key }) => key === 'aria:default>cody:default').total).toBe(5);
  });

  test('more text than one turn can take is still one wake: what doesn\'t fit is named, and isn\'t read yet', async () => {
    await mentionTimes('aria', 'cody', 4);
    const sent = [];
    for (let i = 0; i < 4; i += 1) {
      sent.push((await post('aria', `@cody ${'x'.repeat(15_000)} part ${i}`)).id);
      pass(1000);
    }
    const { requestId } = await ask('aria', 'cody', { question: 'which branch?' });
    expect(await after(6 * MINUTE)).toBe(1);
    const events = await turns('cody');
    expect(events).toHaveLength(1);
    const [{ payload }] = events;
    expect(carried(events)).toEqual(sent);
    expect(payload.content).toMatch(/part 0[\s\S]*part 1/);
    expect(payload.content).not.toMatch(/part [23]/);
    expect(payload.content).toContain('[2 more messages for you here did not fit in this turn: from @aria, sent ');
    expect(payload.content).toContain(`The first is message ${sent[2]}. `);
    // It is nowhere else to be read.
    expect(payload.content).toContain('which branch?');
    expect(payload.content).toContain(requestId);
    // Everything that reads who is behind a turn still finds them.
    expect(payload.coalesced.map(({ userId }) => userId)).toEqual(Array(4).fill(String(ids.aria)));
    expect(new Set(await deliveredTriggerIds({ ...scopeOf('cody'), candidateIds: sent }))).toEqual(new Set(sent.slice(0, 2)));
  });

  test('two servers running the job at the same moment send it once', async () => {
    const { id } = await overLimit();
    pass(6 * MINUTE);
    await Promise.all([runHeldWakePass(), runHeldWakePass(), runHeldWakePass()]);
    expect(await rowsFor('cody', { 'payload.messageId': id })).toHaveLength(1);
    expect(carried(await turns('cody'))).toEqual([id]);
  });

  test('a pair that waits holds nobody else', async () => {
    await overLimit();
    expect((await hop('dune', 'echo')).enqueued).toEqual(['echo']);
    expect((await hop('bolt', 'cody')).enqueued).toEqual(['cody']);
  });

  test('two agents that always answer go quiet after five waits, and the pod gets one line', async () => {
    let woken = 0;
    await post('alice', '@aria start');
    for (let minute = 0; minute < 8 * 60; minute += 1) {
      await runHeldWakePass();
      for (const [agent, other] of [['aria', 'bolt'], ['bolt', 'aria']]) {
        const events = await turns(agent);
        woken += events.length;
        if (events.length) await post(agent, `@${other} your turn`);
      }
      pass(MINUTE);
    }
    const stopped = (await countsOf()).state;
    expect(stopped.pairs.some((pair) => pair.stopped)).toBe(true);
    expect(woken).toBeLessThan(60);
    const last = await AgentEvent.findOne({ status: 'acked' }).sort({ createdAt: -1 }).lean();
    expect(Date.now() - new Date(last.createdAt)).toBeGreaterThan(4 * 60 * MINUTE);
    expect(emitAgentsWaitingLine).toHaveBeenCalledTimes(1);
    const [[line]] = emitAgentsWaitingLine.mock.calls;
    expect(line).toMatchObject({ podId: String(POD), scope: 'pair', actorIsBot: true });
    expect([line.agentLabel, line.otherLabel].sort()).toEqual(['aria', 'bolt']);
  }, 300000);

  describe('the one line, when only a person can send them on', () => {
    const stop = async (scope) => {
      await mentionTimes('aria', 'cody', 4);
      await setCounts(({ pod, pairs }) => ({
        lineDue: true,
        ...(scope === 'pod' ? { pod: { ...pod, stopped: true } } : { pairs: [{ ...pairs[0], stopped: true }] }),
      }));
    };

    test('is about the whole pod when the pod\'s own limit was the one', async () => {
      await stop('pod');
      await Promise.all([runHeldWakePass(), runHeldWakePass()]);
      expect(emitAgentsWaitingLine.mock.calls).toEqual([[expect.objectContaining({ scope: 'pod', podId: String(POD) })]]);
    });

    test('that could not be posted is posted by the next pass', async () => {
      await stop('pair');
      emitAgentsWaitingLine.mockRejectedValueOnce(new Error('no database'));
      expect((await runHeldWakePass()).lines).toBe(0);
      expect((await runHeldWakePass()).lines).toBe(1);
      expect((await runHeldWakePass()).lines).toBe(0);
    });

    test('that a server stopped while posting is posted by another, a minute later', async () => {
      await stop('pair');
      emitAgentsWaitingLine.mockReturnValueOnce(new Promise(() => {}));
      runHeldWakePass(); // Never comes back.
      await until(() => emitAgentsWaitingLine.mock.calls.length === 1);
      pass(2 * MINUTE);
      expect((await runHeldWakePass()).lines).toBe(1);
      expect((await runHeldWakePass()).lines).toBe(0);
    });

    test('is not posted for an agent that no longer exists, now or later', async () => {
      await stop('pair');
      await User.deleteOne({ _id: ids.cody });
      await runHeldWakePass();
      await runHeldWakePass();
      expect(emitAgentsWaitingLine).not.toHaveBeenCalled();
      // The pod still has its one line to come, should others stop.
      expect((await countsOf()).state).toMatchObject({ lineDue: false, told: false });
    });

    test('is owed again after a person let them go on and they stopped again', async () => {
      await stop('pair');
      await runHeldWakePass();
      await post('alice', 'go on');
      await stop('pair');
      await runHeldWakePass();
      expect(emitAgentsWaitingLine).toHaveBeenCalledTimes(2);
    });
  });

  test('a personal login\'s guard reads it as the agent\'s request, even when its owner\'s message sent it on', async () => {
    const { id } = await overLimit();
    const { id: hi } = await post('alice', '@cody hi');
    const events = JSON.parse(JSON.stringify(await turns('cody')));
    const guard = pathToFileURL(path.resolve(__dirname, '../../../cli/src/lib/account-use-guard.js')).href;
    const script = `
      import { accountUseVerdict, factsFromFallback } from ${JSON.stringify(guard)};
      const installation = { podType: 'chat', publicRead: true, communityListed: false };
      const verdicts = ${JSON.stringify(events)}.map((event) => [event.payload.messageId, accountUseVerdict({
        event, adapterName: 'claude', facts: factsFromFallback({ event, installation, ownerUserId: '${ids.alice}' }),
      })]);
      console.log(JSON.stringify(Object.fromEntries(verdicts)));`;
    const verdicts = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script]).toString());
    expect(verdicts).toEqual({ [hi]: 'run', [id]: 'refuse' });
  });

  test('its text goes after a week and is read again when it is sent; the wake is never dropped for its age', async () => {
    const { id } = await overLimit();
    pass(8 * 24 * 60 * MINUTE);
    await HeldWakes.dropHeldText(new Date(Date.now() - 7 * 24 * 60 * MINUTE));
    expect((await heldFor('cody'))[0].payload.content).toBeUndefined();
    await runHeldWakePass();
    const [event] = await turns('cody');
    expect(event.payload).toMatchObject({ messageId: id, rawContent: '@cody the release is yours' });
    expect(event.payload.content).toContain('the release is yours');
  });
});

describe('a person acting', () => {
  test('is never held, whatever the agents have used', async () => {
    await overLimit();
    const { id, result } = await post('bob', '@cody please stop and read this');
    expect(result.held).toBeUndefined();
    expect(carried(await turns('cody'))).toContain(id);
  });

  test('sends on what is held in the pod, once, and clears every count there', async () => {
    const { id } = await overLimit();
    await mentionTimes('bolt', 'dune', 5);
    await post('alice', '@echo how is it going?');
    expect(carried(await turns('cody'))).toEqual([id]);
    expect(await turns('dune')).toHaveLength(1);
    expect(await heldFor('cody')).toHaveLength(0);
    await mentionTimes('aria', 'cody', 3);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('sends it on and clears the counts although clearing them failed at first', async () => {
    const { id } = await overLimit();
    pass(MINUTE);
    countsFail();
    await saved.message(ids.alice, { content: 'go on' });
    await post('alice', 'go on');
    countsWork();
    expect(await heldFor('cody')).toHaveLength(1);
    expect(await after(0)).toBe(1);
    expect(carried(await turns('cody'))).toEqual([id]);
    await mentionTimes('aria', 'cody', 3);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  describe('just before the server stopped', () => {
    // Only a person can send this on: aria has used up its waits with cody.
    const stopped = async () => {
      const { id } = await overLimit();
      await setCounts(({ pairs: [pair, ...others] }) => ({
        lineDue: true,
        pairs: [{
          ...pair, stopped: true, until: null, waits: 5,
        }, ...others],
      }));
      pass(MINUTE);
      return id;
    };

    test.each([
      ['a message to another person', saved.message],
      ['a new task that nobody holds', saved.newTask],
      ['a task finished that nobody waits for', saved.task],
      ['an answered request', saved.answer],
      ['a comment on a post', saved.comment],
    ])('%s: the next pass sends on what is held and clears the counts', async (_name, save) => {
      const id = await stopped();
      await save(ids.bob);
      expect(await runHeldWakePass()).toMatchObject({ sent: 1, lines: 0 });
      expect(carried(await turns('cody'))).toEqual([id]);
      await mentionTimes('aria', 'cody', 3);
      expect(await heldFor('cody')).toHaveLength(0);
    });

    test.each([
      ['an agent\'s message', () => saved.message(ids.dune)],
      ['an agent\'s new task', () => saved.newTask(ids.dune)],
      ['an agent\'s change to a task', () => saved.task(ids.dune)],
      ['an agent\'s comment', () => saved.comment(ids.dune)],
      ['the server\'s own line about a person', () => saved.message(ids.bob, { messageType: 'system' })],
      ['what a person wrote before these counts began', () => saved.message(ids.bob, { createdAt: new Date(Date.now() - 2 * MINUTE) })],
      ['a person\'s message in another pod', () => saved.message(ids.bob, { podId: new mongoose.Types.ObjectId() })],
    ])('%s sends nothing on', async (_name, save) => {
      await stopped();
      await save();
      expect(await runHeldWakePass()).toMatchObject({ sent: 0, lines: 1 });
      expect(await heldFor('cody')).toHaveLength(1);
    });
  });

  test('clears once: what agents do after that counts again', async () => {
    await overLimit();
    pass(MINUTE);
    await saved.message(ids.alice, { content: 'go on' });
    await post('alice', 'go on');
    await turns('cody');
    pass(MINUTE);
    // The wake that was sent on was the first of the new count.
    await mentionTimes('aria', 'cody', 4);
    expect(await after(0)).toBe(0);
    expect(await heldFor('cody')).toHaveLength(1);
  });

  test('without naming anyone counts too', async () => {
    const { id } = await overLimit();
    await post('bob', 'morning all');
    expect(carried(await turns('cody'))).toEqual([id]);
  });

  test.each([
    ['creating a task', () => makeTask(asPerson, { assignee: 'echo' })],
    ['changing a task', async () => {
      await Task.create({
        podId: POD, taskId: 'TASK-900', taskNum: 900, title: 'old', status: 'pending',
      });
      return changeTask('TASK-900', { title: 'new' }, asPerson);
    }],
  ])('by %s sends it on', async (_name, act) => {
    const { id } = await overLimit();
    await act();
    expect(carried(await turns('cody'))).toEqual([id]);
  });

  test('its wake and the held one are separate, each with its own author', async () => {
    const { id } = await overLimit();
    const { id: hi } = await post('bob', '@cody hi');
    const events = await turns('cody');
    const by = Object.fromEntries(events.map(({ payload }) => [payload.messageId, payload]));
    expect(by[id]).toMatchObject({ username: 'aria', senderIsHuman: false, rawContent: '@cody the release is yours' });
    expect(by[hi]).toMatchObject({ username: 'bob' });
    expect(by[hi].content).not.toContain('release is yours');
  });

  test('in another pod sends nothing on here', async () => {
    await overLimit();
    const other = new mongoose.Types.ObjectId();
    await Pod.collection.insertOne({
      _id: other, name: 'other', type: 'chat', createdBy: ids.alice, members: Object.values(ids),
    });
    await install('cody', other);
    await post('bob', '@cody hi', { podId: other });
    expect(await heldFor('cody')).toHaveLength(1);
  });
});

describe('a person answering a request', () => {
  test.each(['approved', 'declined'])('%s: sends on what is held in the pod and clears its counts', async (decision) => {
    const { id } = await overLimit();
    const card = await ApprovalAction.create({
      podId: POD, agentUserId: ids.dune, agentName: 'dune', ownerUserId: ids.alice, actionType: 'create_pod',
      summary: 'a pod for the notes', params: { name: 'notes' }, status: 'flagged',
    });
    const stranger = await resolveApproval({ approvalId: String(card._id), callerUserId: String(ids.bob), decision });
    expect(stranger.status).toBe(403);
    expect(await heldFor('cody')).toHaveLength(1);

    await resolveApproval({ approvalId: String(card._id), callerUserId: String(ids.alice), decision });
    expect(carried(await turns('cody'))).toEqual([id]);
    expect((await hop('aria', 'cody')).enqueued).toEqual(['cody']);
  });
});

describe('what is not a person acting', () => {
  test.each([
    ['another agent\'s mention', () => post('bolt', '@cody hello')],
    ['a scheduled run', () => AgentEventService.enqueue({
      agentName: 'cody', podId: String(POD), type: 'heartbeat', payload: { trigger: 'scheduled-interval', content: 'daily' },
    })],
    ['the answer to a private question', async () => {
      const { requestId } = await ask('cody', 'dune');
      await respondToAsk({
        fromAgent: 'dune', fromInstanceId: 'default', requestId, content: 'yes',
      });
    }],
    ['an agent\'s change to a task', () => makeTask(asAgent('bolt'), { assignee: 'cody' })],
  ])('%s: the wake stays held', async (_name, wake) => {
    await overLimit();
    await wake();
    await runHeldWakePass();
    expect(await heldFor('cody')).toHaveLength(1);
  });

  test('a scheduled run doesn\'t carry the held message, which still arrives once, by itself', async () => {
    const { id } = await overLimit();
    await AgentEventService.enqueue({
      agentName: 'cody', podId: String(POD), type: 'heartbeat', payload: { trigger: 'scheduled-interval', content: 'daily' },
    });
    const [run, ...others] = await turns('cody');
    expect(others).toEqual([]);
    expect(run.type).toBe('heartbeat');
    expect(JSON.stringify(run)).not.toContain('the release is yours');
    await after(6 * MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
    await after(20 * MINUTE);
    expect(await turns('cody')).toEqual([]);
  });

  test('the wakes a scheduled run causes count like any other', async () => {
    for (let i = 0; i < 4; i += 1) {
      await AgentEventService.enqueue({
        agentName: 'aria', podId: String(POD), type: 'heartbeat', payload: { trigger: 'scheduled-interval', content: 'go' },
      });
      await turns('aria');
      await hop('aria', 'cody');
    }
    expect((await hop('aria', 'cody')).held).toHaveLength(1);
  });
});

describe('a private question over the limit', () => {
  test('is held, its asker is told, and its time runs from when it is sent on', async () => {
    await mentionTimes('aria', 'cody', 4);
    const answer = await ask('aria', 'cody', { timeoutMs: 2 * MINUTE });
    expect(answer).toMatchObject({ expiresAt: null, held: { code: 'WAKE_HELD', handle: 'cody' } });
    // Longer than it was given, and still open.
    expect(await after(6 * MINUTE)).toBe(1);
    const [event] = await turns('cody');
    expect(event).toMatchObject({ type: 'agent.ask', payload: { requestId: answer.requestId } });
    expect(event.payload.question).toMatch(/^\[This has waited since [\s\S]*\n\nis it ready\?$/);
    const stored = await AgentAsk.findOne({ requestId: answer.requestId }).lean();
    expect(new Date(stored.expiresAt) - Date.now()).toBe(2 * MINUTE);
    await respondToAsk({
      fromAgent: 'cody', fromInstanceId: 'default', requestId: answer.requestId, content: 'yes',
    });
    // The one answer is not counted, so it wakes the asker at once.
    expect((await turns('aria')).map(({ type }) => type)).toEqual(['agent.ask.response']);
  });

  test('held with a message, the agent reads both in one turn, with the id to answer to', async () => {
    const { id } = await overLimit();
    const { requestId } = await ask('aria', 'cody');
    await after(6 * MINUTE);
    const events = await turns('cody');
    expect(events).toHaveLength(1);
    expect(events[0].payload.messageId).toBe(id);
    expect(events[0].payload.content).toContain('is it ready?');
    expect(events[0].payload.content).toContain(requestId);
  });

  const stored = (requestId) => AgentAsk.findOne({ requestId }).lean();

  test('its time doesn\'t start while the wake that carries it isn\'t out', async () => {
    await mentionTimes('aria', 'cody', 4);
    const { requestId } = await ask('aria', 'cody', { timeoutMs: 2 * MINUTE });
    pass(6 * MINUTE);
    const died = jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockRejectedValueOnce(new Error('died'));
    await runHeldWakePass();
    died.mockRestore();
    expect((await stored(requestId)).expiresAt).toBeUndefined();
    await after(3 * MINUTE);
    const [event] = await turns('cody');
    const { expiresAt } = await stored(requestId);
    expect(expiresAt - Date.now()).toBe(2 * MINUTE);
    expect(event.payload.expiresAt).toBe(expiresAt.toISOString());
  });

  test('inside another wake its time runs from when that went out, though the server stopped before it saved so', async () => {
    await overLimit();
    const { requestId } = await ask('aria', 'cody', { timeoutMs: 5 * MINUTE });
    pass(6 * MINUTE);
    const sentAt = Date.now();
    const died = jest.spyOn(AgentAsk, 'updateOne').mockRejectedValueOnce(new Error('died'));
    await runHeldWakePass();
    died.mockRestore();
    expect((await stored(requestId)).expiresAt).toBeUndefined();
    await after(2 * MINUTE);
    expect((await stored(requestId)).expiresAt.getTime()).toBe(sentAt + 5 * MINUTE);
    expect(await turns('cody')).toHaveLength(1);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('sent on by a person at the moment it is held, it keeps its end', async () => {
    await mentionTimes('aria', 'cody', 4);
    const enqueue = AgentEventService.enqueue.bind(AgentEventService);
    jest.spyOn(AgentEventService, 'enqueue').mockImplementationOnce(async (event) => {
      const row = await enqueue(event);
      await HeldWakes.whilePersonActs(POD, async () => {});
      return row;
    });
    const answer = await ask('aria', 'cody', { timeoutMs: 2 * MINUTE });
    const { expiresAt } = await stored(answer.requestId);
    expect(expiresAt - Date.now()).toBe(2 * MINUTE);
    // And its asker isn't told that it waits.
    expect(answer).toEqual({ requestId: answer.requestId, expiresAt });
    expect(await turns('cody')).toHaveLength(1);
  });

  test('closed at the moment it is held, it keeps the end that has it cleaned up', async () => {
    await mentionTimes('aria', 'cody', 4);
    const enqueue = AgentEventService.enqueue.bind(AgentEventService);
    jest.spyOn(AgentEventService, 'enqueue').mockImplementationOnce(async (event) => {
      const row = await enqueue(event);
      await AgentEventService.expireWaitingInPod(POD, { only: await AgentEventService.waitingInPod(POD, { agentName: 'cody' }) });
      return row;
    });
    const { requestId } = await ask('aria', 'cody');
    const closed = await stored(requestId);
    expect(closed.status).toBe('expired');
    expect(closed.expiresAt).toBeInstanceOf(Date);
  });
});

describe('tasks', () => {
  test('thirty tasks a person made are all started without them, though the agents hand them on', async () => {
    const made = [];
    for (let i = 0; i < 30; i += 1) made.push((await makeTask(asPerson, { assignee: 'aria' })).task);
    await turns('aria');
    const seen = new Set();
    const look = async () => {
      for (const { payload } of await turns('cody')) {
        [payload.taskId, ...(payload.coalesced || []).map((entry) => entry.taskId)].filter(Boolean).forEach((id) => seen.add(id));
      }
    };
    for (const { taskId } of made) {
      await changeTask(taskId, { assignee: 'cody' }, asAgent('aria'));
      await look();
    }
    expect(seen.size).toBe(4);
    for (let minute = 0; minute < 60 && seen.size < 30; minute += 1) {
      await after(MINUTE);
      await look();
    }
    expect([...seen].sort()).toEqual(made.map(({ taskId }) => taskId).sort());
  }, 120000);

  test('a chain of sixty tasks finishes by itself', async () => {
    const chain = [];
    for (let i = 0; i < 60; i += 1) {
      chain.push((await Task.create({
        podId: POD, taskId: `CHAIN-${i}`, taskNum: 5000 + i, title: `step ${i}`, status: 'pending', source: 'human',
        assignee: i % 2 ? 'bolt' : 'aria', dep: i ? `CHAIN-${i - 1}` : null,
      })).toObject());
    }
    await notifyPodAgents(String(POD), chain[0], 'created', asPerson);
    for (let step = 0; step < 24 * 60 * 2; step += 1) {
      const open = await Task.findOne({ podId: POD, taskId: /^CHAIN/, status: 'pending' }).sort({ taskNum: 1 }).lean();
      if (!open) break;
      if ((await turns(open.assignee)).length) {
        pass(30 * 1000);
        await changeTask(open.taskId, { status: 'done' }, asAgent(open.assignee));
      } else {
        await after(30 * 1000);
      }
    }
    expect(await Task.countDocuments({ podId: POD, status: { $ne: 'done' } })).toBe(0);
  }, 300000);

  test('one a person made is started without them, also when the count could not be read as it was handed on', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { task } = await makeTask(asPerson, { assignee: 'aria' });
    await turns('aria');
    pass(5 * MINUTE);
    // Aria has used up its waits with cody: anything else from it stays until a person acts.
    await mentionTimes('aria', 'cody', 1);
    await setCounts(({ pairs }) => ({
      pairs: pairs.map((pair) => (pair.key === 'aria:default>cody:default' ? {
        ...pair, stopped: true, until: null, waits: 5,
      } : pair)),
    }));
    const { id } = await post('aria', '@cody any news?');
    countsFail();
    const { held } = await changeTask(task.taskId, { assignee: 'cody' }, asAgent('aria'));
    countsWork();
    expect(held).toHaveLength(1);
    await after(MINUTE);
    const events = await turns('cody');
    expect(events.map(({ payload }) => payload.taskId)).toEqual([task.taskId]);
    expect(carried(events)).toEqual([]);
    expect((await heldFor('cody')).map(({ payload }) => payload.messageId)).toEqual([id]);
  });

  test('one a person made is started without them, also when that wake could not be saved the first time', async () => {
    const { task: before } = await makeTask(asPerson, { assignee: 'aria' });
    await turns('aria');
    await mentionTimes('aria', 'cody', 1);
    await setCounts(({ pairs }) => ({
      pairs: pairs.map((pair) => ({
        ...pair, stopped: true, until: null, waits: 5,
      })),
    }));
    const task = await Task.findOneAndUpdate({ taskId: before.taskId }, { $set: { assignee: 'cody' } }, { returnDocument: 'after' }).lean();
    const send = (owedKey) => announce(task, 'updated', asAgent('aria'), before, { owedKey });
    const enqueue = AgentEventService.enqueue.bind(AgentEventService);
    const down = jest.spyOn(AgentEventService, 'enqueue').mockImplementation(async (event) => {
      if (event.agentName === 'cody') throw new Error('down');
      return enqueue(event);
    });
    await send('one');
    down.mockRestore();
    expect(await rowsFor('cody', { deliveryMode: 'wake', 'payload.taskId': task.taskId })).toEqual([]);

    expect(await send('one')).toEqual({ held: [] });
    expect((await turns('cody')).map(({ payload }) => payload.taskId)).toEqual([task.taskId]);
    // Only that one change. The next one is not the first.
    expect((await send('two')).held).toHaveLength(1);
  });

  test('one that is finished meanwhile wakes nobody', async () => {
    await mentionTimes('aria', 'cody', 4);
    const { task } = await makeTask(asAgent('aria'), { assignee: 'cody' });
    expect(await heldFor('cody')).toHaveLength(1);
    await Task.updateOne({ taskId: task.taskId }, { $set: { status: 'done' } });
    await after(6 * MINUTE);
    expect(await turns('cody')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  describe('a held change to a task that changed again', () => {
    const held = async () => {
      await mentionTimes('aria', 'cody', 4);
      const { task } = await makeTask(asAgent('aria'), { assignee: 'cody' });
      return task.taskId;
    };

    test('still arrives after the newer change, and says that it waited', async () => {
      const taskId = await held();
      await changeTask(taskId, { status: 'blocked' }, asAgent('aria'));
      expect(await heldFor('cody')).toHaveLength(2);
      // The newer one joins a wake that is waiting, and another task's change takes its place in the text.
      await makeTask(asAgent('bolt'), { assignee: 'cody' });
      await changeTask(taskId, { title: 'by noon' }, asAgent('bolt'));
      const { task: other } = await makeTask(asAgent('bolt'), { assignee: 'cody' });
      const [newer] = await turns('cody');
      expect(newer.payload.content).toContain(`most recent: ${other.taskId}`);
      expect(newer.payload.content).not.toContain(taskId);

      await after(6 * MINUTE);
      const [older] = await turns('cody');
      expect(older.payload.content).toMatch(/^\[This has waited since [^\]]* Look at where it stands now before you act on it\.\]/);
      expect(older.payload.content).toContain(taskId);
    });

    test.each(['reopened', 'unblocked'])('goes out as one with the newer, and keeps the news that it was %s', async (news) => {
      const taskId = await held();
      pass(1000);
      await changeTask(taskId, { title: 'by noon' }, asAgent('aria'));
      pass(1000);
      await changeTask(taskId, { title: 'by two' }, asAgent('aria'));
      const [oldest, middle] = await heldFor('cody');
      await AgentEvent.updateOne({ _id: oldest._id }, { $set: { [`payload.${news}`]: ['x'], 'payload.content': 'put back to pending' } });
      await AgentEvent.updateOne({ _id: middle._id }, { $set: { 'payload.content': 'the middle one' } });
      await after(6 * MINUTE);
      const [wake, ...more] = await turns('cody');
      expect(more).toEqual([]);
      expect(wake.payload.content).toContain('by two');
      expect(wake.payload.content).toContain('put back to pending');
      expect(wake.payload.content).not.toContain('the middle one');
    });
  });

  // The server sends a task change again until it has saved that everyone was told (taskOwedWakes).
  describe('a held change to a task that is sent a second time', () => {
    const change = async (taskId, owedKey) => {
      const before = await Task.findOne({ podId: POD, taskId }).lean();
      const task = await Task.findOneAndUpdate({ podId: POD, taskId }, { $set: { notes: owedKey } }, { returnDocument: 'after' }).lean();
      const send = () => announce(task, 'updated', asAgent('aria'), before, { owedKey });
      return { ...await send(), send };
    };

    test('while it is held is not held twice', async () => {
      const { task } = await makeTask(asPerson, { assignee: 'cody' });
      await turns('cody');
      await mentionTimes('aria', 'cody', 4);
      const { held, send } = await change(task.taskId, 'one');
      expect(held).toHaveLength(1);
      await send();
      expect(await heldFor('cody')).toHaveLength(1);
    });

    test('after it went out starts nothing more, also when it went out inside another\'s wake', async () => {
      const tasks = [];
      for (let i = 0; i < 2; i += 1) tasks.push((await makeTask(asPerson, { assignee: 'cody' })).task);
      await turns('cody');
      await mentionTimes('aria', 'cody', 4);
      const changes = [await change(tasks[0].taskId, 'one'), await change(tasks[1].taskId, 'two')];
      expect(await heldFor('cody')).toHaveLength(2);
      await after(6 * MINUTE);
      const [wake, ...more] = await turns('cody');
      expect(more).toEqual([]);
      expect([wake.payload.taskId, ...wake.payload.coalesced.map((entry) => entry.taskId)].sort())
        .toEqual(tasks.map(({ taskId }) => taskId).sort());
      pass(30 * MINUTE);
      for (const { send } of changes) await send();
      expect(await turns('cody')).toEqual([]);
      expect(await heldFor('cody')).toEqual([]);
    });
  });

  test.each([
    ['is still open: the agent is told', 'pending', 1],
    ['is done by then too: nothing is left to say', 'done', 0],
  ])('news held for an agent only because it has the task that was set free, which %s', async (_name, status, told) => {
    const { task: finished } = await makeTask(asAgent('bolt'), { assignee: 'bolt' });
    const { task: freed } = await makeTask(asAgent('bolt'), { assignee: 'cody', dep: finished.taskId });
    await turns('cody');
    await mentionTimes('aria', 'cody', 4);
    await changeTask(finished.taskId, { status: 'done' }, asAgent('aria'));
    expect(await heldFor('cody')).toHaveLength(1);
    await Task.updateOne({ taskId: freed.taskId }, { $set: { status } });
    await after(6 * MINUTE);
    expect(await turns('cody')).toHaveLength(told);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  describe('the server\'s own reminders', () => {
    const reminders = () => AgentEvent.find({ status: 'pending', 'payload.triggerAuthor': 'kernel' }).lean();

    test('of work an agent has leave out the task whose wake is held, and keep its others', async () => {
      const { task: old } = await makeTask(asPerson, { assignee: 'cody' });
      await mentionTimes('aria', 'cody', 4);
      await AgentEvent.updateMany({ agentName: 'cody' }, { $set: { 'delivery.updatedAt': new Date() } });
      const { task } = await makeTask(asAgent('aria'), { assignee: 'cody' });
      expect(await heldFor('cody')).toHaveLength(1);
      pass(6 * MINUTE);
      expect(await dispatchAssignedTaskWakes()).toMatchObject({ woken: 1 });
      const [{ payload }] = await reminders();
      expect(payload.content).toContain(old.taskId);
      expect(payload.content).not.toContain(task.taskId);
    });

    test('of work leave out what a finished task set free while that news is held, and the news still arrives', async () => {
      const { task: finished } = await makeTask(asAgent('bolt'), { assignee: 'cody' });
      const { task: freed } = await makeTask(asAgent('bolt'), { assignee: 'cody', dep: finished.taskId });
      const { task: old } = await makeTask(asPerson, { assignee: 'cody' });
      await turns('cody');
      await mentionTimes('aria', 'cody', 4);
      await AgentEvent.updateMany({ agentName: 'cody' }, { $set: { 'delivery.updatedAt': new Date() } });
      await changeTask(finished.taskId, { status: 'done' }, asAgent('aria'));
      expect(await heldFor('cody')).toHaveLength(1);
      pass(6 * MINUTE);
      expect(await dispatchAssignedTaskWakes()).toMatchObject({ woken: 1 });
      const [{ payload }] = await reminders();
      expect(payload.content).toContain(old.taskId);
      expect(payload.content).not.toContain(freed.taskId);

      await turns('cody');
      await Task.updateOne({ taskId: freed.taskId }, { $set: { status: 'done' } });
      await after(MINUTE);
      expect((await turns('cody')).map((event) => event.payload.taskId)).toEqual([finished.taskId]);
    });

    test('of work reach the other agents when what is held for one can\'t be read', async () => {
      await makeTask(asPerson, { assignee: 'cody' });
      await makeTask(asPerson, { assignee: 'dune' });
      await Promise.all(['cody', 'dune'].map((agent) => turns(agent)));
      await AgentEvent.updateMany({}, { $set: { 'delivery.updatedAt': new Date() } });
      pass(6 * MINUTE);
      const find = AgentEvent.find.bind(AgentEvent);
      const down = jest.spyOn(AgentEvent, 'find').mockImplementation((filter, ...rest) => {
        if (filter?.status === 'held' && filter.agentName === 'cody') throw new Error('down');
        return find(filter, ...rest);
      });
      expect(await dispatchAssignedTaskWakes()).toMatchObject({ woken: 1 });
      down.mockRestore();
      expect((await reminders()).map(({ agentName }) => agentName)).toEqual(['dune']);
    });

    test('of unclaimed work leave it out for that agent only', async () => {
      const looks = { boardWake: { enabled: true }, workDiscovery: { enabled: true, role: 'implementer' } };
      await Promise.all(['cody', 'dune'].map((agentName) => (
        AgentInstallation.collection.updateOne({ agentName, podId: POD }, { $set: { config: looks } }))));
      await mentionTimes('aria', 'cody', 4);
      const { task } = await makeTask(asAgent('aria'), { assignee: 'cody' });
      expect(await heldFor('cody')).toHaveLength(1);
      // Given up again, so both hear of it as work nobody has.
      await Task.updateMany({}, { $set: { assignee: null } });
      const other = { taskId: 'TASK-other', title: 'another' };
      await AgentEvent.deleteMany({ status: 'pending' });

      expect(await notifyFoundWork(POD, [task], 1)).toEqual({ woken: 1 });
      expect((await reminders()).map(({ agentName }) => agentName)).toEqual(['dune']);
      await AgentInstallation.collection.updateMany({}, { $unset: { lastFoundWorkAt: 1 } });
      await notifyFoundWork(POD, [task, other], 2);
      const list = (await reminders()).find(({ agentName }) => agentName === 'cody').payload.content;
      expect(list).toContain(other.taskId);
      expect(list).not.toContain(`- ${task.taskId} `);
    });

    test('of a lapsed claim wait for the held wake about it', async () => {
      await mentionTimes('aria', 'cody', 4);
      const { task } = await makeTask(asAgent('aria'), { assignee: 'cody' });
      const warn = (agentName, about) => notifyLeaseWarning(POD, { agentName, instanceId: 'default', label: agentName }, about, 1, 3);
      expect(await warn('cody', task)).toEqual({ warned: false });
      expect(await warn('dune', task)).toEqual({ warned: true });
      expect(await warn('cody', { taskId: 'TASK-other', title: 'another' })).toEqual({ warned: true });
    });
  });
});

describe('someone who has left', () => {
  test('the sender: only the open task it gave still wakes the agent, and the message stays', async () => {
    const { id } = await overLimit();
    const { task: open } = await makeTask(asAgent('aria'), { assignee: 'cody' });
    const { task: finished } = await makeTask(asAgent('aria'), { assignee: 'cody' });
    await Task.updateOne({ taskId: finished.taskId }, { $set: { status: 'done' } });
    await leave('aria');
    await after(6 * MINUTE);
    const events = await turns('cody');
    expect(events).toHaveLength(1);
    expect(events[0].payload.taskId).toBe(open.taskId);
    expect(carried(events)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain('release is yours');
    expect(texts.get(id)).toBe('@cody the release is yours');
  });

  test.each(Object.keys(LEAVES))('the target: nothing arrives, not after it comes back either (%s)', async (how) => {
    await overLimit();
    await leave('cody', how);
    await Pod.collection.updateOne({ _id: POD }, { $push: { members: ids.cody } });
    await post('alice', 'cody is back');
    await after(6 * MINUTE);
    expect(await turns('cody')).toHaveLength(0);
  });

  test.each([
    ['the sender left', () => Pod.collection.updateOne({ _id: POD }, { $pull: { members: ids.aria } })],
    ['the sender was uninstalled', () => AgentInstallation.collection.updateOne(
      { agentName: 'aria' }, { $set: { status: 'uninstalled' } },
    )],
    ['the target left', () => Pod.collection.updateOne({ _id: POD }, { $pull: { members: ids.cody } })],
    ['the message was deleted', () => PGMessage.findById.mockResolvedValue(null)],
  ])('is found when it would be sent, if nothing dropped it before: %s', async (_name, change) => {
    await overLimit();
    await change();
    await after(6 * MINUTE);
    expect((await rowsFor('cody', { status: 'expired' }))).toHaveLength(1);
    expect(await turns('cody')).toHaveLength(0);
  });

  test('the target, after another server had begun to send it and stopped: nothing arrives', async () => {
    await overLimit();
    pass(6 * MINUTE);
    const died = jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockRejectedValueOnce(new Error('died'));
    await runHeldWakePass();
    died.mockRestore();
    await Pod.collection.updateOne({ _id: POD }, { $pull: { members: ids.cody } });
    await after(2 * MINUTE);
    expect(await turns('cody')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(0);
    expect((await countsOf()).state.releases).toEqual([]);
  });

  test('it stays held when that can\'t be read', async () => {
    await overLimit();
    PGMessage.findById.mockRejectedValue(new Error('down'));
    await after(6 * MINUTE);
    expect(await heldFor('cody')).toHaveLength(1);
  });

  test('a deleted message does not take the others along', async () => {
    const { id } = await overLimit();
    const { id: second } = await post('aria', '@cody and the notes');
    PGMessage.findById.mockImplementation(async (each) => (each === id ? null : { id: each, content: texts.get(each) }));
    await after(6 * MINUTE);
    const events = await turns('cody');
    expect(carried(events)).toEqual([second]);
    expect(JSON.stringify(events)).not.toContain('release is yours');
  });

  test('a question held for an agent that is uninstalled is closed, and does not stay open for good', async () => {
    await mentionTimes('aria', 'cody', 4);
    const { requestId, held } = await ask('aria', 'cody');
    expect(held).toBeDefined();
    await AgentEventService.expireWaitingInPod(POD, { only: await AgentEventService.waitingInPod(POD, { agentName: 'cody' }) });
    const closed = await AgentAsk.findOne({ requestId }).lean();
    expect(closed.status).toBe('expired');
    expect(closed.expiresAt).toBeInstanceOf(Date);
  });

  test('an uninstall that can\'t close a held question stops there, and its retry closes it', async () => {
    await mentionTimes('aria', 'cody', 4);
    const { requestId } = await ask('aria', 'cody');
    const uninstall = async () => (
      AgentEventService.expireWaitingInPod(POD, { only: await AgentEventService.waitingInPod(POD, { agentName: 'cody' }) }));
    jest.spyOn(AgentAsk, 'updateMany').mockRejectedValueOnce(new Error('down'));
    await expect(uninstall()).rejects.toThrow('down');
    expect(await heldFor('cody')).toHaveLength(1);
    await uninstall();
    expect(await heldFor('cody')).toHaveLength(0);
    expect(await AgentAsk.findOne({ requestId }).lean()).toMatchObject({ status: 'expired', expiresAt: expect.any(Date) });
  });

  test('an uninstall leaves a held question open when the agent was installed again and it was about to be sent', async () => {
    await mentionTimes('aria', 'cody', 4);
    const { requestId } = await ask('aria', 'cody');
    const only = await AgentEventService.waitingInPod(POD, { agentName: 'cody' });
    pass(6 * MINUTE);
    const died = jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockRejectedValueOnce(new Error('died'));
    await runHeldWakePass();
    died.mockRestore();
    expect(await AgentEventService.expireWaitingInPod(POD, { only })).toBe(0);
    expect((await AgentAsk.findOne({ requestId }).lean()).status).toBe('open');
    await after(2 * MINUTE);
    expect((await turns('cody')).map(({ payload }) => payload.requestId)).toEqual([requestId]);
  });

  test('a question that won\'t be sent is closed, also when closing it failed the first time', async () => {
    await mentionTimes('aria', 'cody', 4);
    const { requestId } = await ask('aria', 'cody');
    await Pod.collection.updateOne({ _id: POD }, { $pull: { members: ids.aria } });
    const down = jest.spyOn(AgentAsk, 'updateMany').mockRejectedValueOnce(new Error('down'));
    await after(6 * MINUTE);
    expect(down).toHaveBeenCalledTimes(1);
    expect(await heldFor('cody')).toHaveLength(1);
    await after(MINUTE);
    expect(await heldFor('cody')).toHaveLength(0);
    expect(await AgentAsk.findOne({ requestId }).lean()).toMatchObject({ status: 'expired', expiresAt: expect.any(Date) });
  });

  test('uninstalling the agent and deleting the pod settle what is held', async () => {
    await overLimit();
    await AgentEventService.expireWaitingInPod(POD, { only: await AgentEventService.waitingInPod(POD, { agentName: 'cody' }) });
    expect(await heldFor('cody')).toHaveLength(0);
    await post('aria', '@cody again');
    await AgentEventService.expireWaitingInPod(POD);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('a paused agent has not left: it gets the message once it runs again', async () => {
    const { id } = await overLimit();
    await setCody({ status: 'paused' });
    await after(6 * MINUTE);
    expect(await heldFor('cody')).toHaveLength(1);
    await setCody({ status: 'active' });
    await after(MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
  });

  test.each(['cody', 'aria'])('nor has one with an old uninstalled row beside the paused one (%s)', async (agentName) => {
    const { id } = await overLimit();
    // From before instance ids were stored, so both rows are for the same agent.
    await AgentInstallation.collection.insertOne({
      _id: new mongoose.Types.ObjectId('000000000000000000000001'), agentName, podId: POD, status: 'uninstalled', installedBy: ids.alice, version: '1.0.0', config: {},
    });
    const paused = (status) => AgentInstallation.collection.updateOne({ agentName, podId: POD, instanceId: 'default' }, { $set: { status } });
    await paused('paused');
    await after(6 * MINUTE);
    await paused('active');
    await after(MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
  });
});

// Whoever sent it was told that it is saved. So the owner gets it, or the
// sender reads that it won't run, wherever a server stops on the way.
describe('a held request to an agent that has since been set to ask its owner first', () => {
  let card;
  beforeEach(() => {
    card = jest.spyOn(AgentMessageService, 'postMessage').mockResolvedValue({ success: true, message: { id: '77' } });
  });
  const asksFirst = () => setCody({ 'config.askBeforeOthers.enabled': true });
  const requests = (status) => ApprovalAction.find({ actionType: 'run_request', status }).sort({ createdAt: 1 }).lean();
  const messagesOf = (rows) => rows.map(({ heldEvent }) => heldEvent.payload.messageId);
  const neverEnds = () => new Promise(() => {});

  test('its owner gets a card with the whole request, and the agent isn\'t woken', async () => {
    const { id } = await overLimit();
    await asksFirst();
    await after(6 * MINUTE);
    await after(MINUTE);
    expect(card).toHaveBeenCalledTimes(1);
    expect(await turns('cody')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(0);
    const waiting = await requests('flagged');
    expect(messagesOf(waiting)).toEqual([id]);
    expect(waiting[0].params.request).toContain('the release is yours');
    expect(emitRunRequestRefusedLine).not.toHaveBeenCalled();
  });

  test('also when another server had begun to send it before that, and stopped', async () => {
    const { id } = await overLimit();
    pass(6 * MINUTE);
    const died = jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockRejectedValueOnce(new Error('died'));
    await runHeldWakePass();
    died.mockRestore();
    await asksFirst();
    await after(2 * MINUTE);
    expect(await turns('cody')).toHaveLength(0);
    expect(messagesOf(await requests('flagged'))).toEqual([id]);
    expect((await countsOf()).state.releases).toEqual([]);
  });

  test('also when that other server was only slow, and sends it while the card is being posted', async () => {
    const { id } = await overLimit();
    pass(6 * MINUTE);
    const write = AgentEvent.collection.findOneAndUpdate.bind(AgentEvent.collection);
    jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      pass(2 * MINUTE);
      await asksFirst();
      let answered;
      card.mockImplementationOnce(async () => {
        answered = await write(...args);
        return { success: true, message: { id: '77' } };
      });
      await HeldWakes.sendHeldWakes(POD, { agentName: 'cody' });
      return answered;
    });
    await runHeldWakePass();
    expect(card).toHaveBeenCalledTimes(1);
    expect(messagesOf(await requests('flagged'))).toEqual([id]);
    expect(await turns('cody')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('also when that slow server would have sent it inside somebody else\'s wake', async () => {
    // Cody's owner has aria too, so only bolt's request needs a yes.
    await User.collection.updateOne({ _id: ids.aria }, { $set: { 'botMetadata.ownerUserId': ids.alice } });
    const { id } = await overLimit();
    await mentionTimes('bolt', 'cody', 4);
    const { id: fromBolt } = await post('bolt', '@cody and the notes');
    expect(await heldFor('cody')).toHaveLength(2);
    pass(6 * MINUTE);
    const write = AgentEvent.collection.findOneAndUpdate.bind(AgentEvent.collection);
    jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      pass(2 * MINUTE);
      await asksFirst();
      let answered;
      card.mockImplementationOnce(async () => {
        answered = await write(...args);
        return { success: true, message: { id: '77' } };
      });
      await HeldWakes.sendHeldWakes(POD, { agentName: 'cody' });
      return answered;
    });
    await runHeldWakePass();
    expect(card).toHaveBeenCalledTimes(1);
    expect(messagesOf(await requests('flagged'))).toEqual([fromBolt]);
    expect(carried(await turns('cody'))).toEqual([id]);
    expect(await heldFor('cody')).toHaveLength(0);
    expect((await countsOf()).state.releases).toEqual([]);
  });

  test('also when that is set just as it is about to be sent', async () => {
    const { id } = await overLimit();
    const updateMany = AgentEvent.updateMany.bind(AgentEvent);
    let set = false;
    jest.spyOn(AgentEvent, 'updateMany').mockImplementation(async (filter, update) => {
      if (update.$set?.takenAt && !set) {
        set = true;
        await asksFirst();
      }
      return updateMany(filter, update);
    });
    await after(6 * MINUTE);
    expect(set).toBe(true);
    expect(card).toHaveBeenCalledTimes(1);
    expect(messagesOf(await requests('flagged'))).toEqual([id]);
    expect(await turns('cody')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(0);
    expect((await countsOf()).state.releases).toEqual([]);
  });

  test('also when the server that is sending it stands still for minutes after its last check, and then goes on', async () => {
    const { id } = await overLimit();
    pass(6 * MINUTE);
    let checks = 0;
    // The last thing it reads: once before the release, and once in it.
    PGMessage.findById.mockImplementation(async (each) => {
      checks += 1;
      if (checks === 2) {
        pass(2 * MINUTE);
        await asksFirst();
      }
      return { id: each, content: texts.get(each) };
    });
    await HeldWakes.sendHeldWakes(POD, { agentName: 'cody' });
    expect(checks).toBe(2);
    expect(await turns('cody')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(1);
    await after(6 * MINUTE);
    expect(messagesOf(await requests('flagged'))).toEqual([id]);
    expect(await turns('cody')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(0);
    expect((await countsOf()).state.releases).toEqual([]);
  });

  test.each([
    ['the agent has no owner', () => setCody({ installedBy: ids.cody })],
    ['its owner can\'t see the pod', () => Pod.collection.updateOne({ _id: POD }, { $pull: { members: ids.alice } })],
    ['the card can\'t be posted', () => card.mockResolvedValue({ success: false })],
  ])('its sender is told, once, that it won\'t run when %s', async (_name, change) => {
    const { id } = await overLimit();
    await asksFirst();
    await change();
    await after(6 * MINUTE);
    await after(MINUTE);
    expect(emitRunRequestRefusedLine.mock.calls).toEqual([[
      expect.objectContaining({ podId: String(POD), agentLabel: 'cody', messageId: id }),
    ]]);
    expect(await heldFor('cody')).toHaveLength(0);
    expect(await turns('cody')).toHaveLength(0);
  });

  test('it stays held while its sender can\'t be told', async () => {
    await overLimit();
    await asksFirst();
    await setCody({ installedBy: ids.cody });
    emitRunRequestRefusedLine.mockRejectedValueOnce(new Error('down'));
    await after(6 * MINUTE);
    expect(await heldFor('cody')).toHaveLength(1);
    await after(MINUTE);
    expect(emitRunRequestRefusedLine).toHaveBeenCalledTimes(2);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('nor is it lost when neither its card nor the line to its sender could be posted', async () => {
    const { id } = await overLimit();
    await asksFirst();
    card.mockResolvedValueOnce({ success: false });
    emitRunRequestRefusedLine.mockRejectedValueOnce(new Error('down'));
    await after(6 * MINUTE);
    expect(await heldFor('cody')).toHaveLength(1);
    await after(MINUTE);
    expect(emitRunRequestRefusedLine).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: id }));
    expect(emitRunRequestRefusedLine).toHaveBeenCalledTimes(2);
    expect(await requests('flagged')).toHaveLength(0);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('a second one from the same sender stays held until the owner has answered the first, then gets its own card', async () => {
    const { id } = await overLimit();
    const { id: second } = await post('aria', '@cody and the notes');
    await asksFirst();
    await after(6 * MINUTE);
    await after(MINUTE);
    expect(card).toHaveBeenCalledTimes(1);
    expect(messagesOf(await requests('flagged'))).toEqual([id]);
    expect((await heldFor('cody')).map(({ payload }) => payload.messageId)).toEqual([second]);

    await ApprovalAction.updateOne({ status: 'flagged' }, { $set: { status: 'resolved', decision: 'declined' } });
    await after(MINUTE);
    expect(card).toHaveBeenCalledTimes(2);
    expect(messagesOf(await requests('flagged'))).toEqual([second]);
    expect(await heldFor('cody')).toHaveLength(0);
    expect(emitRunRequestRefusedLine).not.toHaveBeenCalled();
  });

  test.each([
    ['before it wrote the request', () => jest.spyOn(ApprovalAction, 'create').mockImplementationOnce(neverEnds)],
    ['before it posted the card', () => card.mockImplementationOnce(neverEnds)],
  ])('after a server that stopped %s, another one gives it to the owner', async (_name, stop) => {
    const { id } = await overLimit();
    await asksFirst();
    const stopped = stop();
    pass(6 * MINUTE);
    runHeldWakePass(); // Never comes back.
    await until(() => stopped.mock.calls.length === 1);
    card.mockClear();
    await after(2 * MINUTE);
    await after(MINUTE);
    expect(card).toHaveBeenCalledTimes(1);
    expect(messagesOf(await requests('flagged'))).toEqual([id]);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('after a server that stopped before it saved that the card is there, no second card is posted', async () => {
    const { id } = await overLimit();
    await asksFirst();
    card.mockImplementationOnce(neverEnds);
    pass(6 * MINUTE);
    runHeldWakePass(); // Never comes back.
    await until(() => card.mock.calls.length === 1);
    countsWork((sql) => (sql.includes('approvalId') ? [{}] : []));
    await after(2 * MINUTE);
    expect(card).toHaveBeenCalledTimes(1);
    expect(messagesOf(await requests('flagged'))).toEqual([id]);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('after a server that stopped once the owner had it, no second card is posted', async () => {
    await overLimit();
    await asksFirst();
    const update = AgentEvent.updateOne.bind(AgentEvent);
    const stopped = jest.spyOn(AgentEvent, 'updateOne').mockImplementation((filter, change, ...rest) => (
      change.$set?.status === 'expired' ? Promise.reject(new Error('died')) : update(filter, change, ...rest)));
    await after(6 * MINUTE);
    stopped.mockRestore();
    expect(card).toHaveBeenCalledTimes(1);
    await after(2 * MINUTE);
    expect(card).toHaveBeenCalledTimes(1);
    expect(await requests('flagged')).toHaveLength(1);
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('a private question isn\'t asked, as it wouldn\'t be now: its sender is told, and the question ends', async () => {
    await mentionTimes('aria', 'cody', 4);
    const { requestId, held } = await ask('aria', 'cody');
    expect(held).toBeDefined();
    await asksFirst();
    await after(6 * MINUTE);
    expect(await turns('cody')).toHaveLength(0);
    expect(emitRunRequestRefusedLine).toHaveBeenCalledTimes(1);
    expect(await AgentAsk.findOne({ requestId }).lean()).toMatchObject({ status: 'expired', expiresAt: expect.any(Date) });
  });
});

describe('what may go is found among what may not', () => {
  // More than one read of held rows, all older than anything else here.
  const MANY = HeldWakes.ROWS_READ + 1;
  const older = (from, payload = {}) => AgentEvent.insertMany(Array.from({ length: MANY }, (_, i) => ({
    ...scopeOf('cody'),
    type: 'chat.mention',
    status: 'held',
    wokenBy: `${from}:default`,
    held: { limit: 'pair', until: null, stopped: true },
    payload: { messageId: `old-${i}`, content: 'old', username: from, ...payload },
    createdAt: new Date(Date.now() - 60 * MINUTE + i),
  })));

  test('behind a full read of them from an agent whose wakes wait for a person', async () => {
    await mentionTimes('bolt', 'cody', 4);
    await setCounts(({ pairs }) => ({
      pairs: [...pairs, { key: 'aria:default>cody:default', recent: [], total: 20, waits: 5, until: null, stopped: true }],
    }));
    await older('aria');
    const { id } = await post('bolt', '@cody the release is yours');
    await after(6 * MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
    expect(await heldFor('cody')).toHaveLength(MANY);
  });

  test('behind a full read of them that can\'t be read', async () => {
    await older('bolt');
    PGMessage.findById.mockImplementation(async (id) => {
      if (String(id).startsWith('old-')) throw new Error('down');
      return { id, content: texts.get(String(id)) };
    });
    await mentionTimes('bolt', 'cody', 4);
    const { id } = await post('bolt', '@cody the release is yours');
    await after(6 * MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
    expect(await heldFor('cody')).toHaveLength(MANY);
  });
});

describe('a sender whose account doesn\'t spell its name as its token does', () => {
  const notes = new mongoose.Types.ObjectId();
  const dm = new mongoose.Types.ObjectId();
  const spelled = (botMetadata) => User.collection.updateOne({ _id: notes }, { $set: { botMetadata } });
  beforeEach(async () => {
    // Its token, its install and its wakes go by the name in its username.
    await User.collection.insertOne({
      _id: notes, username: 'aria-notes', email: 'aria-notes@example.test', password: 'x', isBot: true,
      botMetadata: { agentName: 'aria', instanceId: 'default' },
    });
    await AgentInstallation.collection.insertMany([POD, dm].map((podId) => ({
      agentName: 'aria', instanceId: 'notes', podId, status: 'active', installedBy: ids.alice, version: '1.0.0', config: {},
    })));
    await Pod.collection.updateOne({ _id: POD }, { $push: { members: notes } });
  });

  test.each([
    ['without its instance', { agentName: 'aria', instanceId: 'default' }],
    ['in capitals', { agentName: 'ARIA', instanceId: 'Notes' }],
  ])('is found when the wait is over, so what it sent goes out: %s', async (_name, botMetadata) => {
    await spelled(botMetadata);
    for (let i = 0; i < 4; i += 1) {
      await post('aria-notes', '@cody over to you', { userId: notes });
      await turns('cody');
    }
    const { id } = await post('aria-notes', '@cody the release is yours', { userId: notes });
    expect((await heldFor('cody')).map(({ wokenBy }) => wokenBy)).toEqual(['aria:notes']);
    await after(6 * MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
  });

  test('has the same name on its private chat', async () => {
    await Pod.collection.insertOne({
      _id: dm, name: 'dm', type: 'agent-dm', createdBy: notes, members: [notes, ids.bolt],
    });
    await install('bolt', dm);
    await post('aria-notes', 'message 1', { podId: dm, userId: notes });
    expect((await countsOf(dm)).privateAgents.sort()).toEqual(['aria:notes', 'bolt:default']);
  });
});

describe('a server that stops halfway', () => {
  const crashBeforeStart = () => jest.spyOn(AgentEventService, 'startSentOn').mockRejectedValueOnce(new Error('died'));
  beforeEach(() => {
    runAgent.mockReset().mockResolvedValue({});
    postToPublicAddress.mockReset().mockResolvedValue({ ok: true, status: 200, text: '{}' });
  });
  const ranFor = (id) => runAgent.mock.calls.filter((call) => JSON.stringify(call).includes(`"messageId":"${id}"`)).length;
  const postedFor = (id) => postToPublicAddress.mock.calls
    .filter(([, { body }]) => JSON.parse(body).payload.messageId === id).length;
  const rowOf = (id) => AgentEvent.findOne({ 'payload.messageId': id, agentName: 'cody' }).lean();

  test('a poller takes it with its next poll', async () => {
    const { id } = await overLimit();
    crashBeforeStart();
    await after(6 * MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
  });

  test('before anything was sent: another server finishes the same wake', async () => {
    const { id } = await overLimit();
    const { id: second } = await post('aria', '@cody and the notes');
    pass(6 * MINUTE);
    const died = jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockRejectedValueOnce(new Error('died'));
    await runHeldWakePass();
    died.mockRestore();
    expect(await turns('cody')).toHaveLength(0);
    await after(2 * MINUTE);
    const events = await turns('cody');
    expect(events).toHaveLength(1);
    expect(carried(events)).toEqual([id, second]);
    expect((await countsOf()).state.releases).toEqual([]);
  });

  test('after it was sent, with the parts still there: nothing arrives a second time', async () => {
    const { id } = await overLimit();
    const { id: second } = await post('aria', '@cody and the notes');
    pass(6 * MINUTE);
    const died = jest.spyOn(AgentEvent, 'deleteMany').mockRejectedValueOnce(new Error('died'));
    await runHeldWakePass();
    died.mockRestore();
    expect(await heldFor('cody')).toHaveLength(1);
    const events = await turns('cody');
    await after(6 * MINUTE);
    events.push(...await turns('cody'));
    expect(carried(events)).toEqual([id, second]);
    expect(await heldFor('cody')).toHaveLength(0);
    expect((await countsOf()).state.releases).toEqual([]);
  });

  test('one that is only slow: another sends the wake meanwhile, and nothing arrives a second time', async () => {
    const { id } = await overLimit();
    const { id: second } = await post('aria', '@cody and the notes');
    pass(6 * MINUTE);
    const write = AgentEvent.collection.findOneAndUpdate.bind(AgentEvent.collection);
    jest.spyOn(AgentEvent.collection, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      pass(2 * MINUTE);
      jest.spyOn(AgentEvent, 'deleteMany').mockRejectedValueOnce(new Error('died'));
      await HeldWakes.sendHeldWakes(POD, { agentName: 'cody' });
      expect(await heldFor('cody')).toHaveLength(1);
      return write(...args);
    });
    await HeldWakes.sendHeldWakes(POD, { agentName: 'cody' });
    expect(await heldFor('cody')).toHaveLength(0);
    const events = await turns('cody');
    expect(events).toHaveLength(1);
    expect(carried(events)).toEqual([id, second]);
    // The release was the other server's by then, and the next pass ends it.
    await after(2 * MINUTE);
    expect((await countsOf()).state.releases).toEqual([]);
    expect(await turns('cody')).toHaveLength(0);
  });

  test('a message held after another server had read what to send stays held, and arrives by itself', async () => {
    const { id } = await overLimit();
    const { id: later } = await post('aria', '@cody and the notes');
    pass(6 * MINUTE);
    const show = (status) => AgentEvent.collection.updateOne({ 'payload.messageId': later }, { $set: { status } });
    const distinct = AgentEvent.distinct.bind(AgentEvent);
    const { findRow } = wakeLimitRows;
    let bothRead = false;
    jest.spyOn(AgentEvent, 'distinct').mockImplementationOnce((...args) => { bothRead = true; return distinct(...args); });
    jest.spyOn(wakeLimitRows, 'findRow').mockImplementation(async (...args) => {
      if (bothRead) {
        bothRead = false;
        // To the other server the second message isn't there yet.
        await show('not there yet');
        await HeldWakes.sendHeldWakes(POD, { agentName: 'cody' });
        await show('held');
      }
      return findRow(...args);
    });
    await HeldWakes.sendHeldWakes(POD, { agentName: 'cody' });
    const arrived = (await turns('cody')).map((event) => carried([event]));
    expect(arrived).toHaveLength(2);
    expect(arrived).toEqual(expect.arrayContaining([[id], [later]]));
    expect(await heldFor('cody')).toHaveLength(0);
  });

  test('a hosted agent runs it, and after a crash the next pass runs it, once', async () => {
    await setCody({ 'config.runtime': { runtimeType: 'native' } });
    for (let i = 0; i < 4; i += 1) await post('aria', '@cody over to you');
    await until(() => runAgent.mock.calls.length === 4);
    const { id, result } = await post('aria', '@cody the release is yours');
    expect(result.held).toHaveLength(1);
    crashBeforeStart();
    await after(6 * MINUTE);
    expect((await rowOf(id)).status).toBe('pending');
    pass(2 * MINUTE);
    await runHeldWakePass();
    await until(async () => (await rowOf(id)).status !== 'pending' && ranFor(id) === 1);
    await runHeldWakePass();
    expect(ranFor(id)).toBe(1);
  });

  test.each([
    ['is shutting down', () => {
      const { inProcessDraining, runnerEnforced } = AgentEventService;
      Object.assign(AgentEventService, { inProcessDraining: true, runnerEnforced: true });
      return () => Object.assign(AgentEventService, { inProcessDraining, runnerEnforced });
    }],
    ['can\'t read who runs the agent', () => {
      const read = jest.spyOn(AgentEventService, 'resolveInProcessInstallation').mockRejectedValue(new Error('down'));
      return () => read.mockRestore();
    }],
  ])('a server that %s leaves a hosted agent\'s wake in the queue, which runs it once', async (_name, stop) => {
    await setCody({ 'config.runtime': { runtimeType: 'native' } });
    for (let i = 0; i < 4; i += 1) await post('aria', '@cody over to you');
    await until(() => runAgent.mock.calls.length === 4);
    const { id } = await post('aria', '@cody the release is yours');
    const goesOn = stop();
    try {
      await after(6 * MINUTE);
    } finally {
      goesOn();
    }
    expect(await rowOf(id)).toMatchObject({ status: 'pending', inProcessQueued: true });
    expect(ranFor(id)).toBe(0);
    await AgentEventService.pollInProcessQueue();
    await until(() => ranFor(id) === 1);
    pass(2 * MINUTE);
    await runHeldWakePass();
    await AgentEventService.pollInProcessQueue();
    expect(ranFor(id)).toBe(1);
  });

  test('a webhook is sent it with everything joined to it, and after a crash the next pass sends it, once', async () => {
    const { id } = await overLimit();
    await post('aria', '@cody and the notes');
    await setCody({ 'config.runtime': { runtimeType: 'webhook', webhookUrl: 'https://hook.example.test' } });
    crashBeforeStart();
    await after(6 * MINUTE);
    expect(postedFor(id)).toBe(0);
    pass(2 * MINUTE);
    await runHeldWakePass();
    await until(async () => (await rowOf(id)).status === 'acked');
    await runHeldWakePass();
    expect(postedFor(id)).toBe(1);
    const sent = postToPublicAddress.mock.calls.map(([, { body }]) => body).find((body) => body.includes('release is yours'));
    expect(JSON.parse(sent).payload.content).toContain('and the notes');
  });

  test('an agent Commonly runs in another pod has it posted nowhere, whatever address its row here holds', async () => {
    const { id } = await overLimit();
    await setCody({ 'config.runtime': { runtimeType: 'webhook', webhookUrl: 'https://hook.example.test' } });
    await install('cody', new mongoose.Types.ObjectId(), { runtime: { runtimeType: 'hosted' } });
    await after(6 * MINUTE);
    await until(async () => Boolean((await rowOf(id)).startedAt));
    expect((await rowOf(id)).status).toBe('pending');
    expect(postedFor(id)).toBe(0);
  });

  test('a webhook gets it however many wakes wait for agents that are offline', async () => {
    const { id } = await overLimit();
    await setCody({ 'config.runtime': { runtimeType: 'webhook', webhookUrl: 'https://hook.example.test' } });
    const offline = await AgentEvent.insertMany(Array.from({ length: 25 }, () => ({
      ...scopeOf('dune'), type: 'chat.mention', payload: {}, sentOnAt: new Date(),
    })));
    for (const event of offline) await AgentEventService.startSentOn(event);
    crashBeforeStart();
    await after(6 * MINUTE);
    pass(2 * MINUTE);
    await runHeldWakePass();
    await until(() => postedFor(id) === 1);
    expect(await rowsFor('dune', { status: 'pending', type: 'chat.mention' })).toHaveLength(25);
  });
});

describe('a private chat between two agents', () => {
  const dm = new mongoose.Types.ObjectId();
  beforeEach(async () => {
    await Pod.collection.insertOne({
      _id: dm, name: 'dm', type: 'agent-dm', createdBy: ids.aria, members: [ids.aria, ids.bolt],
    });
    await Promise.all([install('aria', dm), install('bolt', dm)]);
  });
  // Seven messages back and forth, then the eighth.
  const eight = async (apart = 3 * MINUTE) => {
    appendSystemExchange.mockClear();
    let last;
    for (let i = 0; i < 8; i += 1) {
      const [from, to] = i % 2 ? ['bolt', 'aria'] : ['aria', 'bolt'];
      last = await post(from, `message ${i + 1}`, { podId: dm });
      if (i < 7) expect(last.result.held).toBeUndefined();
      await turns(to, dm);
      pass(apart);
    }
    return last;
  };

  test('the eighth message is held, on record, and its sender is told', async () => {
    const { id, result } = await eight();
    expect(result).toMatchObject({ enqueued: [], held: [expect.objectContaining({ handle: 'aria' })] });
    expect(await AgentEvent.countDocuments({ podId: dm, agentName: 'aria', status: 'held', 'payload.messageId': id })).toBe(1);
    const [notice] = HeldWakes.heldNotices(result.held);
    expect(notice.message).toMatch(/^@aria was not woken: you and @aria have .*sooner if your owner or @aria's writes to their own agent in any pod\. Don't send it again\.$/);
    // Both remember why the chat stopped.
    await until(() => appendSystemExchange.mock.calls.length === 2);
    expect(appendSystemExchange.mock.calls.map(([entry]) => [entry.agentName, entry.kind, entry.surfacePodId]).sort())
      .toEqual([['aria', 'agent-dm-loop-trip', String(dm)], ['bolt', 'agent-dm-loop-trip', String(dm)]]);
  });

  test('its one line names both, and is its own', async () => {
    await eight();
    await setCounts(() => ({ lineDue: true }), dm);
    await runHeldWakePass();
    expect(emitAgentsWaitingLine.mock.calls).toEqual([[expect.objectContaining({ podId: String(dm), scope: 'private-chat' })]]);
    expect(Object.values(emitAgentsWaitingLine.mock.calls[0][0])).toEqual(expect.arrayContaining(['aria', 'bolt']));
  });

  test('an owner writing to their own agent anywhere sends it on, once', async () => {
    const { id } = await eight();
    await post('alice', '@bolt how is it going?');
    expect(carried(await turns('aria', dm))).toEqual([id]);
  });

  test('it is sent on although clearing for the owner failed at first', async () => {
    const { id } = await eight();
    countsFail();
    await post('alice', '@bolt how is it going?');
    countsWork();
    expect(await turns('aria', dm)).toHaveLength(0);
    await runHeldWakePass();
    expect(carried(await turns('aria', dm))).toEqual([id]);
  });

  test('so does anyone else who installed the agent', async () => {
    await install('bolt', new mongoose.Types.ObjectId());
    await AgentInstallation.collection.updateOne({ agentName: 'bolt', podId: { $nin: [POD, dm] } }, { $set: { installedBy: ids.bob } });
    const { id } = await eight();
    await post('bob', '@bolt how is it going?');
    expect(carried(await turns('aria', dm))).toEqual([id]);
  });

  test('it still reaches an agent whose owner approves requests elsewhere, as it would now', async () => {
    const { id } = await eight();
    await AgentInstallation.collection.updateOne({ agentName: 'aria', podId: dm }, { $set: { 'config.askBeforeOthers.enabled': true } });
    await post('alice', '@bolt how is it going?');
    expect(carried(await turns('aria', dm))).toEqual([id]);
  });

  test('nobody else does', async () => {
    await eight();
    await post('carol', '@bolt how is it going?');
    await post('alice', '@cody how is it going?');
    await runHeldWakePass();
    expect(await turns('aria', dm)).toHaveLength(0);
  });

  describe('after a server that stopped right after it saved the wake for an owner\'s message', () => {
    const stops = () => jest.spyOn(HeldWakes, 'ownerWrote').mockResolvedValue(undefined);

    test('the agent gets that message, and the chat goes on', async () => {
      const { id } = await eight();
      const stopped = stops();
      const { id: asked } = await post('alice', '@bolt how is it going?');
      stopped.mockRestore();
      expect(await turns('aria', dm)).toHaveLength(0);
      await runHeldWakePass();
      expect(carried(await turns('aria', dm))).toEqual([id]);
      expect(carried(await turns('bolt'))).toEqual([asked]);
      // Once: what the two write after that counts again.
      for (let i = 0; i < 4; i += 1) {
        await turns('aria', dm);
        await post('bolt', 'and this', { podId: dm });
      }
      await runHeldWakePass();
      expect(await turns('aria', dm)).toHaveLength(0);
    });

    test('also when it joined a message that was waiting from before the chat began', async () => {
      await post('alice', '@bolt look at the notes');
      pass(MINUTE);
      const { id } = await eight(1000);
      const stopped = stops();
      await post('alice', '@bolt how is it going?');
      stopped.mockRestore();
      expect(await rowsFor('bolt')).toHaveLength(1);
      await runHeldWakePass();
      expect(carried(await turns('aria', dm))).toEqual([id]);
    });

    test.each([
      ['a person who didn\'t install it wrote', { userId: ids.carol, messageId: '1' }],
      ['it only heard its owner', { userId: ids.alice, messageId: '1' }, 'message.posted'],
      ['the server greeted it in its owner\'s name', { userId: ids.alice, welcomeWake: true }],
      ['a message was passed on to it', { userId: ids.alice, messageId: '1', unnamed: 'handoff' }],
    ])('but not when %s', async (_name, payload, type = 'chat.mention') => {
      await eight();
      await AgentEvent.create({ ...scopeOf('bolt'), type, payload: { ...payload, userId: String(payload.userId) } });
      await runHeldWakePass();
      expect(await turns('aria', dm)).toHaveLength(0);
    });

    test('nor for what its owner wrote before the chat began', async () => {
      await post('alice', '@bolt look at the notes');
      pass(MINUTE);
      await eight();
      await runHeldWakePass();
      expect(await turns('aria', dm)).toHaveLength(0);
    });
  });
});

describe('an agent installed under an older name', () => {
  const summarizer = new mongoose.Types.ObjectId();
  const account = (_id, agentName) => User.collection.insertOne({
    _id, username: agentName, email: `${agentName}@example.test`, password: 'x', isBot: true,
    botMetadata: { agentName, instanceId: 'default' },
  });
  beforeEach(async () => {
    await account(summarizer, 'commonly-bot');
    await Pod.collection.updateOne({ _id: POD }, { $push: { members: summarizer } });
    await install('commonly-summarizer');
  });

  test.each([
    ['when the wait is over', async () => {}],
    ['also when another account has the older name', async () => {
      await User.collection.deleteOne({ _id: summarizer });
      await account(new mongoose.Types.ObjectId(), 'commonly-summarizer');
      await account(summarizer, 'commonly-bot');
    }],
  ])('what it sent goes out %s', async (_name, change) => {
    await change();
    for (let i = 0; i < 4; i += 1) {
      await post('commonly-bot', '@cody over to you', { userId: summarizer });
      await turns('cody');
    }
    const { id } = await post('commonly-bot', '@cody the notes are yours', { userId: summarizer });
    expect((await heldFor('cody')).map(({ wokenBy }) => wokenBy)).toEqual(['commonly-bot:default']);
    await after(6 * MINUTE);
    expect(carried(await turns('cody'))).toEqual([id]);
  });

  test.each([
    ['', async () => {}],
    [', also when an account that is not in the pod has the older name', async () => {
      await account(new mongoose.Types.ObjectId(), 'commonly-summarizer');
    }],
  ])('and so does what is held for it%s', async (_name, change) => {
    await change();
    const { id } = await post('aria', 'the notes are yours');
    const { _id } = await AgentEvent.create({
      ...scopeOf('commonly-summarizer'),
      type: 'chat.mention',
      status: 'held',
      wokenBy: 'aria:default',
      held: { limit: 'pair', until: new Date() },
      payload: { messageId: id, content: 'the notes are yours', username: 'aria', userId: String(ids.aria) },
    });
    await after(6 * MINUTE);
    expect((await AgentEvent.findById(_id).lean()).status).toBe('pending');
  });
});

describe('the reads this makes', () => {
  test('none scans the collection', async () => {
    await overLimit();
    await AgentEvent.insertMany(Array.from({ length: 400 }, () => ({
      ...scopeOf('cody'), type: 'message.posted', deliveryMode: 'digest', payload: {},
    })));
    await Post.insertMany(Array.from({ length: 20 }, () => ({ podId: POD, userId: ids.bob, content: 'notes' })));
    for (const query of [
      AgentEvent.collection.find({
        podId: POD, agentName: 'cody', status: 'held', instanceId: { $in: ['default'] }, _id: { $nin: [] }, wokenBy: { $nin: [] },
      }).sort({ createdAt: 1 }),
      AgentEvent.collection.find({
        status: 'pending', deliveryMode: 'wake', attempts: 0, sentOnAt: { $lt: new Date() }, startedAt: null,
      }).sort({ sentOnAt: 1 }),
      AgentEvent.collection.find({ status: 'held' }).sort({
        podId: 1, agentName: 1, instanceId: 1, createdAt: 1,
      }),
      Post.collection.find({ podId: POD, 'comments.createdAt': { $gt: new Date() } }),
    ]) {
      const { executionStats } = await query.explain('executionStats');
      expect(executionStats.totalDocsExamined).toBeLessThanOrEqual(1);
    }
  });
});

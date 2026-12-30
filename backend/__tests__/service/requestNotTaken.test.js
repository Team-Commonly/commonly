/**
 * F837. An agent on its owner's personal login works only for that owner, so it
 * refuses another person's agent. The refusal stays, and the CLI tells nobody,
 * since a message to the asking agent would wake it. Now the ack itself, which
 * already carries `account-not-owner`, leaves one line for the two people.
 *
 * Real Mongo, the real mention path and the real ack route with each agent's own
 * token; pg-mem for the messages table the line is written to, and for the
 * counts of agents waking one another (0052).
 */
process.env.PG_HOST = '';
const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');

const pg = newDb();
pg.public.none(`CREATE TABLE messages (
  id SERIAL PRIMARY KEY, pod_id TEXT NOT NULL, user_id TEXT NOT NULL,
  content TEXT NOT NULL, message_type TEXT NOT NULL DEFAULT 'text', payload JSONB,
  thread_root_id INTEGER, reply_to_message_id INTEGER, top_level_answer BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);
pg.public.none(fs.readFileSync(path.join(__dirname, '../../config/migrations/0052_agent_wake_limits.sql'), 'utf8'));
const mockPool = new (pg.adapters.createPg().Pool)();
jest.mock('../../config/db-pg', () => ({ pool: mockPool }));
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const express = require('express');
const { Types } = require('mongoose');
const request = require('supertest');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const AgentCredential = require('../../models/AgentCredential');
const AgentEvent = require('../../models/AgentEvent');
const Task = require('../../models/Task');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { authorshipOnCreate, authorshipOnChange } = require('../../services/taskAuthorship');
const AgentIdentityService = require('../../services/agentIdentityService');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const AgentMentionService = require('../../services/agentMentionService');

const REFUSED = { outcome: 'no_action', reason: 'account-not-owner' };
jest.setTimeout(60000);

let app;
let ana;
let bo;
let pod;
let scout; // Ana's agent
let builder; // Bo's agent
const tokens = {};

// The agent, owned by `person` and run on their own machine, in the pod with a token of its own.
const BYO = { runtime: { runtimeType: 'webhook', host: 'byo' } };
const install = async (person, agentName, into) => {
  const bot = await AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId: 'default' });
  await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': person._id, 'botMetadata.displayName': agentName } });
  await Pod.updateOne({ _id: into._id }, { $addToSet: { members: bot._id } });
  const installation = await AgentInstallation.create({
    agentName, instanceId: 'default', podId: into._id, installedBy: person._id, status: 'active', displayName: agentName, version: '1.0.0', config: BYO,
  });
  const agent = await User.findById(bot._id);
  const issued = await issueRuntimeTokenForAgent(agent, 'test', installation, { ownerUserId: person._id });
  tokens[agentName] = issued.token;
  return agent;
};

const lines = async () => (
  await mockPool.query("SELECT * FROM messages WHERE message_type = 'system' ORDER BY id")
).rows;
// A delivered row whose words are `payload`'s, acked by the agent it woke.
const delivered = (to, payload, overrides = {}) => AgentEvent.create({
  agentName: to, instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'delivered',
  deliveredAt: new Date(), attempts: 1, deliveryNonce: 'n'.repeat(32), payload, ...overrides,
});
const ack = (to, event, result = REFUSED) => request(app)
  .post(`/api/agents/runtime/events/${event._id}/ack`)
  .set('Authorization', `Bearer ${tokens[to]}`)
  .send({ deliveryId: event.deliveryId || event.deliveryNonce, result });
const refuse = async (to, payload, overrides) => {
  const res = await ack(to, await delivered(to, payload, overrides));
  expect(res.status).toBe(200);
};
const directMessage = (members) => Pod.create({
  name: 'DM', type: 'agent-dm', createdBy: scout._id, members,
});

beforeAll(async () => {
  await setupMongoDb();
  app = express();
  app.use(express.json());
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  ana = await User.create({ username: 'ana', email: 'ana@example.test', password: 'password123' });
  bo = await User.create({ username: 'bo', email: 'bo@example.test', password: 'password123' });
});
afterAll(closeMongoDb);

beforeEach(async () => {
  await Promise.all([AgentInstallation.deleteMany({}), Pod.deleteMany({})]);
  await User.updateMany({ isBot: true }, { $set: { agentRuntimeTokens: [] } });
  pod = await Pod.create({
    name: 'Team', type: 'chat', joinPolicy: 'invite-only', createdBy: ana._id, members: [ana._id, bo._id],
  });
  scout = await install(ana, 'scout', pod);
  builder = await install(bo, 'builder', pod);
  await Promise.all([AgentEvent.deleteMany({}), Message.deleteMany({}), Task.deleteMany({})]);
  await mockPool.query('DELETE FROM messages');
});

test("Bo's agent refuses Ana's agent: one line says whose login it is and what to do, and wakes nobody", async () => {
  const row = await Message.create({ podId: pod._id, userId: scout._id, content: '@builder can you add the tests?', messageType: 'text' });
  await AgentMentionService.enqueueMentions({
    podId: pod._id, message: { _id: row._id, content: row.content, createdAt: row.createdAt },
    userId: scout._id, username: scout.username,
  });
  const inbox = await request(app).get('/api/agents/runtime/events').set('Authorization', `Bearer ${tokens.builder}`);
  const [event] = inbox.body.events;
  expect(event.payload.rawContent).toContain('add the tests');

  expect((await ack('builder', event)).status).toBe(200);

  const posted = await lines();
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ pod_id: String(pod._id), user_id: String(builder._id) });
  expect(posted[0].content).toBe("builder didn't take scout's request. It runs on bo's own login, so it only takes "
    + 'requests from bo. To get this done, bo can ask it directly, or move it to an API key so other agents can ask it too.');
  expect(posted[0].payload).toEqual({
    kind: 'system-action', action: 'request-not-taken', actorName: 'builder', agentKey: 'builder:default',
    askerName: 'scout', askerKey: 'scout:default', ownerName: 'bo',
  });
  // The asking agent isn't woken: a reply would be a paid turn on Ana's login.
  expect(await AgentEvent.countDocuments({ status: 'pending' })).toBe(0);
});

test('the line sits beside the request, in its thread', async () => {
  await refuse('builder', { userId: String(scout._id), messageId: '41', threadRootId: '40', content: 'x' });
  expect((await lines())[0]).toMatchObject({ reply_to_message_id: 41, thread_root_id: 40 });
});

test('once a day for the pair, and the other direction has its own', async () => {
  const fromScout = { userId: String(scout._id), messageId: '41', content: 'x' };
  await refuse('builder', fromScout);
  await refuse('builder', { ...fromScout, messageId: '42' });
  expect(await lines()).toHaveLength(1);

  await refuse('scout', { userId: String(builder._id), messageId: '43', content: 'x' });
  const both = await lines();
  expect(both).toHaveLength(2);
  expect(both[1].content).toContain("scout didn't take builder's request. It runs on ana's own login");

  await mockPool.query("UPDATE messages SET created_at = now() - interval '1 day'");
  await refuse('builder', { ...fromScout, messageId: '44' });
  expect(await lines()).toHaveLength(3);
});

test('two requests acked at the same moment leave one line', async () => {
  const [a, b] = await Promise.all(['41', '42'].map((messageId) => delivered('builder', {
    userId: String(scout._id), messageId, content: 'x',
  })));
  await Promise.all([ack('builder', a), ack('builder', b)]);
  expect(await lines()).toHaveLength(1);
});

test('nothing for a person, for another ack, or for a message that asked this agent nothing', async () => {
  // The agent has already told a person itself, in the room.
  await refuse('builder', { userId: String(ana._id), messageId: '41', content: 'x' });
  const event = await delivered('builder', { userId: String(scout._id), messageId: '42', content: 'x' });
  await ack('builder', event, { outcome: 'no_action', reason: 'no-reply' });
  await refuse('builder', { userId: String(scout._id), messageId: '43', implicitReply: true, mentions: ['ana'], content: 'x' });
  await refuse('builder', { userId: String(scout._id), messageId: '44', triggerAuthor: 'kernel', boardWake: true, content: 'x' });
  await refuse('builder', { userId: String(scout._id), messageId: '45', content: 'x' }, { type: 'message.posted' });
  expect(await lines()).toHaveLength(0);
});

test("each agent whose request was joined to the row is told of, and an ask counts", async () => {
  const helper = await install(ana, 'helper', pod);
  await refuse('builder', {
    userId: String(scout._id), messageId: '41', content: 'x',
    coalesced: [
      { userId: String(helper._id), messageId: '42' },
      { userId: String(builder._id), messageId: '43', notAnAsk: true },
    ],
  });
  expect((await lines()).map((row) => [row.payload.askerKey, row.reply_to_message_id]).sort())
    .toEqual([['helper:default', 42], ['scout:default', 41]]);

  await mockPool.query('DELETE FROM messages');
  await refuse('builder', { fromAgent: 'scout', fromInstanceId: 'default', requestId: 'r1', question: 'x' }, { type: 'agent.ask' });
  expect((await lines()).map((row) => row.payload.askerKey)).toEqual(['scout:default']);
});

// F849: what was held for an agent goes out as one wake.
test.each([
  ['another question', 'agent.ask', { fromAgent: 'scout', fromInstanceId: 'default', requestId: 'r1', question: 'x' }, ['helper:default', 'scout:default']],
  ['a change on the board', 'message.posted', { boardWake: true, taskId: 'TASK-1', content: 'x' }, ['helper:default']],
])('a private question joined to %s is told of too, and a task joined to it is not', async (_name, type, payload, expected) => {
  const helper = await install(ana, 'helper', pod);
  await refuse('builder', {
    ...payload,
    coalesced: [
      { kind: 'question', userId: String(helper._id), requestId: 'r2', rawContent: 'y', notAnAsk: true },
      { kind: 'task', userId: String(builder._id), taskId: 'TASK-2', rawContent: 'z', notAnAsk: true },
    ],
  }, { type });
  expect((await lines()).map((row) => row.payload.askerKey).sort()).toEqual(expected);
});

// Read by people outside the pod, who aren't told whose agent it is (F402).
const OPEN_LINE = "builder didn't take scout's request. It runs on its owner's own login or API key, so here it only "
  + 'takes requests from its owner. To get this done, its owner can ask it directly.';

test('a public pod: the reason can be a key too, so the line names both, offers no key and names no owner', async () => {
  await Pod.updateOne({ _id: pod._id }, { $set: { publicRead: true } });
  await refuse('builder', { userId: String(scout._id), messageId: '41', content: 'x' });
  const [line] = await lines();
  expect(line.content).toBe(OPEN_LINE);
  expect(line.payload).toMatchObject({ open: true, ownerName: null });
});

test('nothing when no owner is on record: that agent refuses everyone, its real owner included', async () => {
  await User.updateOne({ _id: builder._id }, { $unset: { 'botMetadata.ownerUserId': 1 } });
  await AgentCredential.updateMany({}, { $set: { ownerUserId: null } });
  await refuse('builder', { userId: String(scout._id), messageId: '41', content: 'x' });
  expect(await lines()).toHaveLength(0);
});

test('nothing when its key was made for someone other than its owner on record: it refuses them both', async () => {
  await AgentCredential.updateMany({}, { $set: { ownerUserId: new Types.ObjectId() } });
  await refuse('builder', { userId: String(scout._id), messageId: '41', content: 'x' });
  expect(await lines()).toHaveLength(0);
});

describe("an agent whose key wasn't made for its owner tells them it needs a new one", () => {
  const NEW_KEY_LINE = "builder needs a new key before it can take its owner's requests. The key it runs on now doesn't "
    + "show that it was made for them. Its owner can make a new one on the agent's connect page or in its settings.";
  const askedBy = (person) => ({ userId: String(person._id), messageId: '41', threadRootId: '40', content: 'x' });
  const keyNamesNobody = () => AgentCredential.updateMany({ agentUserId: builder._id }, { $set: { ownerUserId: builder._id } });

  test.each([
    ['names nobody', keyNamesNobody],
    ['was made for someone else', () => AgentCredential.updateMany({ agentUserId: builder._id }, { $set: { ownerUserId: ana._id } })],
    ['has no record', () => AgentCredential.deleteMany({ agentUserId: builder._id })],
  ])('when the key %s: once a day, beside the request, with the way to make one', async (_why, change) => {
    await change();
    await refuse('builder', askedBy(bo));
    await refuse('builder', { ...askedBy(bo), messageId: '42' });
    const posted = await lines();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      pod_id: String(pod._id), user_id: String(builder._id), content: NEW_KEY_LINE, reply_to_message_id: 41, thread_root_id: 40,
    });
    expect(posted[0].payload).toEqual({
      kind: 'system-action', action: 'agent-needs-new-key', actorName: 'builder', agentKey: 'builder:default',
      connectPodId: String(pod._id),
    });
    expect(await AgentEvent.countDocuments({ status: 'pending' })).toBe(0);
  });

  test("not to anyone else, who couldn't make the key", async () => {
    await keyNamesNobody();
    await refuse('builder', askedBy(ana));
    await refuse('builder', askedBy(scout));
    expect(await lines()).toHaveLength(0);
  });

  test('in a direct message, it opens the connect page on a pod that page takes', async () => {
    await keyNamesNobody();
    const room = await Pod.create({ name: 'DM', type: 'agent-room', createdBy: bo._id, members: [bo._id, builder._id] });
    await refuse('builder', { ...askedBy(bo), dmKind: 'user-agent' }, { podId: room._id });
    const [line] = await lines();
    expect(line.pod_id).toBe(String(room._id));
    expect(line.payload.connectPodId).toBe(String(pod._id));
  });

  test.each([['open to strangers', { publicRead: true }], ['its owner has left', { members: [] }]])(
    "in a pod %s, it names no other pod of the owner's", async (_kind, change) => {
      await keyNamesNobody();
      const other = await Pod.create({
        name: 'Other', type: 'chat', joinPolicy: 'invite-only', createdBy: ana._id, members: [ana._id, bo._id, builder._id], ...change,
      });
      await refuse('builder', askedBy(bo), { podId: other._id });
      const [line] = await lines();
      expect(line.content).toBe(NEW_KEY_LINE);
      expect(line.payload).not.toHaveProperty('connectPodId');
      if (change.publicRead) expect(line).toMatchObject({ reply_to_message_id: null, thread_root_id: null });
    },
  );

  test("in a listed pod, it doesn't point at the owner's message", async () => {
    await keyNamesNobody();
    await Pod.updateOne({ _id: pod._id }, { $set: { communityListed: true } });
    await refuse('builder', askedBy(bo));
    expect(await lines()).toEqual([expect.objectContaining({ reply_to_message_id: null, thread_root_id: null })]);
  });

  test('for a task its owner gave it, and not for one somebody else did', async () => {
    await keyNamesNobody();
    const give = (person, taskNum) => {
      const task = { title: 'Add the tests', assignee: 'builder', status: 'pending' };
      return Task.create({
        ...task, podId: pod._id, taskNum, taskId: `TASK-${taskNum}`, createdByUserId: person._id, authorship: authorshipOnCreate(task, person._id),
      });
    };
    const wake = { assignedTaskWake: true, triggerAuthor: 'kernel', content: 'x' };
    await give(ana, 1);
    await refuse('builder', wake);
    expect(await lines()).toHaveLength(0);
    await give(bo, 2);
    await refuse('builder', wake);
    expect((await lines()).map((line) => line.content)).toEqual([NEW_KEY_LINE]);
  });

  test('for a task they rewrote and gave it, whoever created it', async () => {
    await keyNamesNobody();
    const task = { title: 'Add the tests', notes: '', assignee: 'scout', status: 'pending' };
    const row = await Task.create({
      ...task, podId: pod._id, taskNum: 1, taskId: 'TASK-1', createdByUserId: ana._id, authorship: authorshipOnCreate(task, ana._id),
    });
    const wake = { assignedTaskWake: true, triggerAuthor: 'kernel', content: 'x' };
    const change = async (changes) => {
      const current = await Task.findById(row._id).select('+authorship').lean();
      await Task.updateOne({ _id: row._id }, { $set: {
        ...changes, ...authorshipOnChange(current, changes, bo._id, { isPerson: true, seen: { title: current.title } }),
      } });
    };
    // The title is still someone else's words.
    await change({ assignee: 'builder' });
    await refuse('builder', wake);
    expect(await lines()).toHaveLength(0);
    await change({ title: 'Fix the tests' });
    await refuse('builder', wake);
    expect((await lines()).map((line) => line.content)).toEqual([NEW_KEY_LINE]);
  });

  test.each([['with its assignee', 'builder'], ['once its assignee was cleared', null]])(
    'for the warning about a claim on their task, %s', async (_kind, assignee) => {
      await keyNamesNobody();
      const task = { title: 'Add the tests', assignee: 'builder', status: 'claimed' };
      await Task.create({
        ...task, assignee, podId: pod._id, taskNum: 1, taskId: 'TASK-1', createdByUserId: bo._id,
        claimedBy: 'builder', claimedByUserId: String(builder._id), authorship: authorshipOnCreate(task, bo._id),
      });
      const warning = { triggerAuthor: 'kernel', content: 'x' };
      await refuse('builder', { ...warning, leaseWarningTaskId: 'TASK-2' }, { type: 'message.posted' });
      expect(await lines()).toHaveLength(0);
      await refuse('builder', { ...warning, leaseWarningTaskId: 'TASK-1' }, { type: 'message.posted' });
      expect((await lines()).map((line) => line.content)).toEqual([NEW_KEY_LINE]);
    },
  );

  test('never when its key was made for them', async () => {
    await refuse('builder', askedBy(bo));
    expect(await lines()).toHaveLength(0);
  });

  test('also when it was placed on a computer, which gets this line and no other', async () => {
    await AgentInstallation.updateMany({ agentName: 'builder' }, { $set: { 'config.runtime': { runtimeType: 'wrapper' } } });
    await refuse('builder', askedBy(scout));
    await refuse('builder', askedBy(bo));
    expect(await lines()).toHaveLength(0);
    await keyNamesNobody();
    await refuse('builder', askedBy(scout));
    expect(await lines()).toHaveLength(0);
    const task = { title: 'Add the tests', assignee: 'builder', status: 'pending' };
    await Task.create({
      ...task, podId: pod._id, taskNum: 1, taskId: 'TASK-1', createdByUserId: bo._id, authorship: authorshipOnCreate(task, bo._id),
    });
    await refuse('builder', { assignedTaskWake: true, triggerAuthor: 'kernel', senderIsHuman: false, content: 'x' });
    expect((await lines()).map((line) => line.content)).toEqual([NEW_KEY_LINE]);
  });
});

test("nothing when the agent isn't on its owner's own machine: it has no owner-only rule to follow", async () => {
  await AgentInstallation.updateMany({ agentName: 'builder' }, { $set: { 'config.runtime': { runtimeType: 'codex', host: 'hosted' } } });
  await refuse('builder', { userId: String(scout._id), messageId: '41', content: 'x' });
  expect(await lines()).toHaveLength(0);
});

describe("in the two agents' own direct message, which has no people in it", () => {
  const payload = () => ({ userId: String(scout._id), messageId: '41', content: 'x', dmKind: 'agent-agent' });

  test('the line goes in the newest pod both people are in, beside no message', async () => {
    const dm = await directMessage([scout._id, builder._id]);
    // Newer, with both agents and only Bo in it.
    const later = await Pod.create({
      name: 'Later', type: 'chat', joinPolicy: 'invite-only', createdBy: bo._id, members: [bo._id, scout._id, builder._id],
    });
    await AgentInstallation.create({
      agentName: 'scout', instanceId: 'default', podId: later._id, installedBy: ana._id, version: '1.0.0', status: 'active',
    });
    await refuse('builder', payload(), { podId: dm._id });
    const posted = await lines();
    expect(posted.map((row) => row.pod_id)).toEqual([String(pod._id)]);
    expect(posted[0].reply_to_message_id).toBeNull();
    expect(posted[0].content).toContain('or move it to an API key');
  });

  test('however many newer pods hold everyone but the other owner', async () => {
    const dm = await directMessage([scout._id, builder._id]);
    await Pod.create(Array.from({ length: 11 }, (_, i) => ({
      name: `Later ${i}`, type: 'chat', joinPolicy: 'invite-only', createdBy: bo._id, members: [bo._id, scout._id, builder._id],
    })));
    await refuse('builder', payload(), { podId: dm._id });
    expect((await lines()).map((row) => row.pod_id)).toEqual([String(pod._id)]);
  });

  test("whose agent asked is read from its owner on record, not from who put it in the pod", async () => {
    const dm = await directMessage([scout._id, builder._id]);
    await AgentInstallation.updateOne({ agentName: 'scout', podId: pod._id }, { $set: { installedBy: new Types.ObjectId() } });
    await refuse('builder', payload(), { podId: dm._id });
    expect((await lines()).map((row) => row.pod_id)).toEqual([String(pod._id)]);
  });

  test.each([
    ['no pod holds both people', () => ({ $pull: { members: ana._id } })],
    ['the only pod they share is public', () => ({ $set: { publicRead: true } })],
    ['the only pod they share is listed', () => ({ $set: { communityListed: true } })],
  ])('it stays in the direct message, and names no owner, when %s', async (_why, change) => {
    const dm = await directMessage([scout._id, builder._id]);
    await Pod.updateOne({ _id: pod._id }, change());
    await refuse('builder', payload(), { podId: dm._id });
    const posted = await lines();
    expect(posted.map((row) => row.pod_id)).toEqual([String(dm._id)]);
    expect(posted[0].content).toBe(OPEN_LINE);
    expect(posted[0].payload).toMatchObject({ open: true, ownerName: null });
  });
});

describe('when Postgres fails', () => {
  // The first `times` statements that start like this fail; every other one runs.
  const failing = (start, times = Infinity) => {
    const real = mockPool.query.bind(mockPool);
    const failed = [];
    jest.spyOn(mockPool, 'query').mockImplementation((sql, params) => {
      if (!sql.trim().startsWith(start) || failed.length >= times) return real(sql, params);
      failed.push(sql);
      return Promise.reject(new Error('no database'));
    });
    return failed;
  };
  afterEach(() => jest.restoreAllMocks());

  test('a line that cannot be written never fails the ack', async () => {
    const failed = failing('INSERT INTO messages');
    const event = await delivered('builder', { userId: String(scout._id), messageId: '41', content: 'x' });
    expect((await ack('builder', event)).status).toBe(200);
    expect(failed).toHaveLength(1);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('acked');
  });

  test('the line is posted when the look for an earlier one fails', async () => {
    const failed = failing('SELECT 1 FROM messages');
    await refuse('builder', { userId: String(scout._id), messageId: '41', content: 'x' });
    expect(failed).toHaveLength(1);
    expect(await lines()).toHaveLength(1);
  });

  test("one agent's line that fails doesn't cost the next one its own", async () => {
    const helper = await install(ana, 'helper', pod);
    const failed = failing('INSERT INTO messages', 1);
    await refuse('builder', {
      userId: String(scout._id), messageId: '41', content: 'x', coalesced: [{ userId: String(helper._id), messageId: '42' }],
    });
    expect(failed).toHaveLength(1);
    expect(await lines()).toHaveLength(1);
  });
});

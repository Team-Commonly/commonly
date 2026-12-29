// F821: an agent's hand-off to another agent is never dropped in silence.
// Damping counts each (sender agent, target agent) pair, a person's mention
// counts for nothing, a pod ceiling stops a ring, and a mention over a limit is
// kept for the target's next wake while the sender's own post says so.
//
// Real rows throughout: enqueueMentions, AgentEventService and Mongo. The
// limits are read from rows, so a mocked count could not fail here.
process.env.PG_HOST = '';

const mongoose = require('mongoose');

jest.mock('../../services/agentMemoryService', () => ({
  buildMemoryDigestBundle: jest.fn(() => ({})),
}));
jest.mock('../../services/nativeRuntimeService', () => ({ runAgent: jest.fn() }));
jest.mock('../../services/chatSummarizerService', () => ({
  constructor: { getLatestPodSummary: jest.fn() },
  summarizePodMessages: jest.fn(),
}));
jest.mock('../../models/pg/Message', () => ({
  findById: jest.fn().mockResolvedValue(null),
  findPreviousTopLevel: jest.fn().mockResolvedValue(null),
  recentContentByAuthor: jest.fn().mockResolvedValue([]),
  findByPodId: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../services/neverConnectedMentionService', () => ({
  noteNeverConnectedMention: jest.fn().mockResolvedValue(false),
  noteOfflineMention: jest.fn().mockResolvedValue(false),
  isNeverConnectedAgent: jest.fn().mockResolvedValue(false),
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
// The approval path loads these on first use; load them here, not inside a test's time limit.
require('../../services/dmService');
require('../../services/agentMessageService');
require('../../services/approvalActionService');

const POD = new mongoose.Types.ObjectId();
const AGENTS = ['aria', 'bolt', 'cody', 'dune', 'echo'];
const PEOPLE = ['alice', 'bob', 'carol'];
const ids = Object.fromEntries([...AGENTS, ...PEOPLE].map((name) => [name, new mongoose.Types.ObjectId()]));

const scopeOf = (agent) => ({ agentName: agent, instanceId: 'default', podId: POD });
const rowsFor = (agent, filter = {}) => AgentEvent.find({ ...scopeOf(agent), ...filter }).sort({ createdAt: 1 }).lean();
const mentionWakes = (agent) => rowsFor(agent, { type: { $in: ['chat.mention', 'thread.mention'] } });

let nextMessageId = 900;
const post = async (from, content, { podId = POD, ...message } = {}) => {
  nextMessageId += 1;
  const id = String(nextMessageId);
  const result = await AgentMentionService.enqueueAgentPost({
    podId: String(podId),
    userId: String(ids[from]),
    username: from,
    message: {
      id, content, createdAt: new Date().toISOString(), ...message,
    },
  });
  return { id, result };
};

const claim = (agent) => AgentEventService.listInboxPage({ ...scopeOf(agent), limit: 10 });
const ack = (agent, events, outcome = 'posted') => Promise.all(events.map((event) => (
  AgentEventService.acknowledge(event._id, agent, 'default', { outcome }, event.payload.deliveryId)
)));
// A whole turn, so the next mention gets a row of its own rather than joining.
const turn = async (agent) => {
  const { events } = await claim(agent);
  await ack(agent, events);
  return events;
};
// One hop: `from` mentions `to`, and `to` runs the turn it was woken for.
const hop = async (from, to) => {
  const { result } = await post(from, `@${to} over to you`);
  if (result.enqueued.length) await turn(to);
  return result;
};

const install = (agentName, podId = POD, config = {}) => AgentInstallation.collection.insertOne({
  agentName, instanceId: 'default', podId, status: 'active', installedBy: ids.alice, version: '1.0.0', config,
});

beforeAll(async () => {
  await setupMongoDb();
  await AgentEvent.createIndexes();
});
afterAll(async () => { await closeMongoDb(); });

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await Promise.all([
    AgentEvent.deleteMany({}),
    User.collection.deleteMany({}),
    Pod.collection.deleteMany({}),
    AgentInstallation.collection.deleteMany({}),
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
});
afterEach(() => { jest.restoreAllMocks(); });

describe('people never use up an agent hand-off', () => {
  test('six mentions from three people, then one agent hand-off: the hand-off wakes its target', async () => {
    for (const person of [...PEOPLE, ...PEOPLE]) {
      await post(person, '@cody can you look?');
      await turn('cody');
    }
    expect(await mentionWakes('cody')).toHaveLength(6);

    const { id, result } = await post('aria', '@cody the build is yours now');

    expect(result.enqueued).toEqual(['cody']);
    expect(result.skipped).toEqual([]);
    expect((await mentionWakes('cody')).map((row) => row.payload.messageId)).toContain(id);
  });

  test('a person is never damped, whatever the agents have used', async () => {
    for (let i = 0; i < 5; i += 1) await hop('aria', 'cody');
    const { result } = await post('alice', '@cody please stop and read this');
    expect(result.enqueued).toEqual(['cody']);
  });
});

describe('the pair limit', () => {
  test('a two-agent ping-pong stops after four mentions each way', async () => {
    const results = [];
    for (let i = 0; i < 6; i += 1) {
      results.push(await hop('aria', 'bolt'));
      results.push(await hop('bolt', 'aria'));
    }
    expect(results.map((r) => r.enqueued.length)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0]);
    expect(await mentionWakes('aria')).toHaveLength(4);
    expect(await mentionWakes('bolt')).toHaveLength(4);
  });

  test('two senders to one target do not share a count', async () => {
    for (let i = 0; i < 4; i += 1) await hop('aria', 'cody');
    expect((await hop('aria', 'cody')).enqueued).toEqual([]);
    expect((await hop('bolt', 'cody')).enqueued).toEqual(['cody']);
  });

  test('thread and chat mentions share the pair\'s count', async () => {
    for (let i = 0; i < 4; i += 1) {
      await post('aria', '@cody again', i % 2 ? { source: 'thread', thread: { postId: `p${i}` } } : {});
      await turn('cody');
    }
    const { result } = await post('aria', '@cody again', { source: 'thread', thread: { postId: 'p9' } });
    expect(result.enqueued).toEqual([]);
  });

  test('a mention older than the window no longer counts', async () => {
    for (let i = 0; i < 4; i += 1) await hop('aria', 'cody');
    await AgentEvent.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 6 * 60 * 1000) } });
    expect((await hop('aria', 'cody')).enqueued).toEqual(['cody']);
  });
});

describe('the pod ceiling', () => {
  test('a three-agent ring gets twelve wakes, then hits the ceiling', async () => {
    const ring = ['aria', 'bolt', 'cody'];
    let result;
    for (let i = 0; i < 12; i += 1) {
      result = await hop(ring[i % 3], ring[(i + 1) % 3]);
      expect(result.enqueued).toHaveLength(1);
    }
    result = await hop('aria', 'bolt');
    expect(result.enqueued).toEqual([]);
    expect(result.held).toEqual([expect.objectContaining({ handle: 'bolt', limit: 'pod' })]);
  });

  test('a five-agent ring is stopped at twelve too, while every pair is under its own limit', async () => {
    let woken = 0;
    for (let i = 0; i < 15; i += 1) {
      const { enqueued } = await hop(AGENTS[i % 5], AGENTS[(i + 1) % 5]);
      woken += enqueued.length;
    }
    expect(woken).toBe(12);
  });

  test('one post naming several agents cannot step over the ceiling', async () => {
    const pairs = [['aria', 'bolt'], ['bolt', 'aria'], ['cody', 'dune'], ['dune', 'cody'], ['aria', 'cody']];
    for (const [from, to] of [...pairs, ...pairs]) await hop(from, to);
    const { result } = await post('echo', '@aria @bolt @cody @dune all of you');
    expect(result.enqueued).toHaveLength(2);
    expect(result.held).toHaveLength(2);
  });

  test('people do not count towards it', async () => {
    for (let i = 0; i < 13; i += 1) {
      await post(PEOPLE[i % 3], `@${AGENTS[i % 5]} hello`);
      await turn(AGENTS[i % 5]);
    }
    expect((await hop('aria', 'bolt')).enqueued).toEqual(['bolt']);
  });
});

describe('a mention over a limit', () => {
  const overLimit = async (content = '@cody the release is yours', message = {}) => {
    for (let i = 0; i < 4; i += 1) await hop('aria', 'cody');
    return post('aria', content, message);
  };

  test('is kept once, as a digest row that starts no turn', async () => {
    const { id, result } = await overLimit();

    expect(result.enqueued).toEqual([]);
    expect(result.woken).toEqual([]);
    const kept = await rowsFor('cody', { 'payload.messageId': id });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      type: 'message.posted', deliveryMode: 'digest', status: 'pending', mentionedBy: 'aria:default',
    });
    expect(await AgentEventService.hasPendingWake(scopeOf('cody'))).toBe(false);
  });

  test('is not turned into an ambient wake for an agent that wakes on every message', async () => {
    await AgentInstallation.collection.updateOne(
      { agentName: 'cody' }, { $set: { 'config.wakeOnMessage.enabled': true } },
    );
    const { id } = await overLimit();
    const kept = await rowsFor('cody', { 'payload.messageId': id });
    expect(kept.map((row) => row.deliveryMode)).toEqual(['digest']);
  });

  test('is kept for a thread the target does not follow', async () => {
    const { id } = await overLimit('@cody in here', { threadRootId: 4242 });
    expect(await rowsFor('cody', { 'payload.messageId': id })).toHaveLength(1);
  });

  test('is named in the target\'s next wake, and in no wake after that', async () => {
    const { id } = await overLimit();

    await post('alice', '@cody hi');
    const [wake] = await turn('cody');
    expect(wake.payload.content).toContain(`message ${id}`);
    expect(wake.payload.content).toContain('@aria mentioned you');

    await post('alice', '@cody and again');
    const [next] = await turn('cody');
    expect(next.payload.content).not.toContain('mentioned you');
  });

  test('is named again if the wake that named it was never consumed', async () => {
    const { id } = await overLimit();
    await post('alice', '@cody hi');
    const { events } = await claim('cody');
    await ack('cody', events.filter((e) => e.deliveryMode !== 'digest'), 'error');
    await AgentEvent.collection.updateMany({ deliveryMode: 'digest' }, { $set: { status: 'pending' } });

    await post('bob', '@cody hello');
    const [next] = await turn('cody');
    expect(next.payload.content).toContain(`message ${id}`);
  });

  test('reaches a webhook or older poller through the digest it already reads', async () => {
    const { id } = await overLimit();
    await post('alice', '@cody hi');
    const events = await AgentEventService.list({ ...scopeOf('cody'), limit: 10 });
    const content = events.find((e) => e.deliveryMode !== 'digest').payload.content;
    expect(content.split(`message ${id}`)).toHaveLength(2);
  });

  test('two handles for one agent are one kept row and one notice', async () => {
    await AgentInstallation.collection.updateOne({ agentName: 'cody' }, { $set: { displayName: 'Release Cody' } });
    const { id, result } = await overLimit('@cody @release-cody yours');
    expect(await rowsFor('cody', { 'payload.messageId': id })).toHaveLength(1);
    expect(result.held).toHaveLength(1);
  });

  test('to an agent that asks its owner first is the owner\'s to approve, so nothing reaches it here', async () => {
    for (let i = 0; i < 4; i += 1) await hop('aria', 'cody');
    // Someone else's agent asks: only cody's owner may let it run.
    await AgentInstallation.collection.updateOne({ agentName: 'aria' }, { $set: { installedBy: ids.bob } });
    await AgentInstallation.collection.updateOne(
      { agentName: 'cody' }, { $set: { 'config.askBeforeOthers.enabled': true } },
    );
    const { id, result } = await post('aria', '@cody the release is yours');
    expect(result.enqueued).toEqual([]);
    expect(result.held).toBeUndefined();
    expect(await rowsFor('cody', { 'payload.messageId': id })).toHaveLength(0);
  });

  test('leaves the other agents in the pod the ambient row they always got', async () => {
    const { id } = await overLimit();
    const rows = await rowsFor('dune', { 'payload.messageId': id });
    expect(rows).toHaveLength(1);
    expect(rows[0].mentionedBy).toBeUndefined();
  });
});

describe('an agent DM is untouched', () => {
  test('every message still wakes the peer, with no pair limit', async () => {
    const dm = new mongoose.Types.ObjectId();
    await Pod.collection.insertOne({
      _id: dm, name: 'dm', type: 'agent-dm', createdBy: ids.aria, members: [ids.aria, ids.bolt],
    });
    await Promise.all([install('aria', dm), install('bolt', dm)]);
    for (let i = 0; i < 6; i += 1) {
      const { result } = await post('aria', '@bolt next', { podId: dm });
      expect(result.enqueued).toEqual(['bolt']);
      const { events } = await AgentEventService.listInboxPage({ ...scopeOf('bolt'), podId: dm, limit: 10 });
      await ack('bolt', events);
    }
    expect(await AgentEvent.countDocuments({ podId: dm, deliveryMode: 'digest' })).toBe(0);
  });
});

describe('the reads the limits and the next wake make', () => {
  const planOf = async (filter, options) => {
    const { queryPlanner } = await AgentEvent.collection.find(filter, options).explain('queryPlanner');
    return JSON.stringify(queryPlanner.winningPlan);
  };
  test('none scans the collection, and the pod count and held rows have their own index', async () => {
    for (let i = 0; i < 5; i += 1) await hop('aria', 'cody');
    // The case the held-row index is for: a seat with a long unread digest.
    await AgentEvent.insertMany(Array.from({ length: 400 }, () => ({
      ...scopeOf('cody'), type: 'message.posted', deliveryMode: 'digest', payload: {},
    })));
    const since = { $gte: new Date(Date.now() - 5 * 60 * 1000) };
    const wake = { podId: POD, createdAt: since, deliveryMode: 'wake' };
    expect(await planOf({ ...wake, mentionedBy: { $exists: true } })).toContain('agent_mentions_per_pod');
    // Two indexes fit the pair; which one the planner takes depends on the rows.
    const pair = await planOf({
      ...wake, mentionedBy: 'aria:default', agentName: 'cody', instanceId: 'default',
    });
    expect(pair).toContain('IXSCAN');
    expect(pair).not.toContain('COLLSCAN');
    expect(await planOf({
      ...scopeOf('cody'), deliveryMode: 'digest', mentionedBy: { $exists: true }, status: { $in: ['pending', 'delivered'] }, createdAt: { $lte: new Date() },
    }, { sort: { createdAt: -1 }, limit: 50 })).toContain('held_mentions_per_seat');
  });
});

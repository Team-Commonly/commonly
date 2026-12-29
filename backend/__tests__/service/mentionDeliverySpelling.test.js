/**
 * F759: a mention for an agent whose install rows in a pod differ only by the
 * case of their instance (a legacy 'ReviewSeat' beside a newer 'reviewseat')
 * reaches the runtime that listens for it.
 *
 * The runtime's token reads its identity lowercased and finds only the row
 * spelled that way (agentRuntimeAuth), and the event inbox matches the
 * instance exactly, so the mention has to be stored under the lowercase
 * spelling. Each case writes the rows in both orders, so the order a read
 * returns them in differs between the two runs.
 * The agent is a plain one: a cloud runtime's poll (codex's) also needs an
 * entitled owner, which this doesn't test.
 *
 * The same holds for the two paths a person addresses an agent without its
 * handle: a reply to its message, and an answer to the agent that just spoke
 * in a pod where they are the only person.
 *
 * Also: whether a request needs the owner's approval first is read from the
 * oldest of those rows, as every setting is (AgentInstallation.rowInPod),
 * whatever order the read returned them in.
 */
process.env.PG_HOST = '';

// Not what this tests: the runtime limiter.
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const { createHash } = require('crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentMentionService = require('../../services/agentMentionService');
const PGMessage = require('../../models/pg/Message');
const ApprovalAction = require('../../models/ApprovalAction');
const Message = require('../../models/Message');
const { releaseRunRequest } = require('../../services/runRequestService');

jest.setTimeout(60000);

const RAW_TOKEN = 'cm_agent_f759-delivery-spelling';
const ORDERS = [
  ['the oldest written first', ['older', 'newer']],
  ['the newest written first', ['newer', 'older']],
];
const secondsAgo = (s) => mongoose.Types.ObjectId.createFromTime(Math.floor(Date.now() / 1000) - s);

let app;
// Each case gets its own agent: a write from the case before can land after
// the clear, and a shared name would collide with it.
let seq = 0;

beforeAll(async () => {
  await setupMongoDb();
  app = express();
  app.use(express.json());
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
});
afterAll(closeMongoDb);
afterEach(async () => {
  jest.restoreAllMocks();
  await clearMongoDb();
});

/**
 * A pod with its owner, another person (unless `alone`), the listening seat's
 * bot user, and these rows written in `order`.
 */
const podWith = async (rows, order, { alone = false } = {}) => {
  seq += 1;
  const agentName = `seatbot${seq}`;
  const owner = await User.create({ username: `ana-f759d${seq}`, email: `ana-f759d${seq}@example.com`, password: 'unused' });
  const other = await User.create({ username: `ben-f759d${seq}`, email: `ben-f759d${seq}@example.com`, password: 'unused' });
  // The seat that listens: its token reads seatbot/reviewseat.
  const seat = await User.create({
    username: `${agentName}-reviewseat`, email: `${agentName}-reviewseat@agents.example.com`, password: 'unused', isBot: true,
    botMetadata: { agentName, instanceId: 'reviewseat', ownerUserId: String(owner._id) },
    agentRuntimeTokens: [{
      tokenHash: createHash('sha256').update(RAW_TOKEN).digest('hex'), label: 'seat', createdAt: new Date(), lastUsedAt: new Date(),
    }],
  });
  const pod = await Pod.create({
    name: 'Team', type: 'team', createdBy: owner._id, members: alone ? [owner._id, seat._id] : [owner._id, other._id, seat._id],
  });
  for (const which of order) {
    // eslint-disable-next-line no-await-in-loop
    await AgentInstallation.collection.insertOne({
      podId: pod._id, agentName, installedBy: owner._id, version: '1.0.0', status: 'active', createdAt: new Date(),
      ...rows[which],
    });
  }
  return {
    owner, other, seat, pod, agentName,
  };
};

const mention = async (pod, from, content) => AgentMentionService.enqueueMentions({
  podId: pod._id,
  userId: from._id,
  username: from.username,
  // Stored, as every message is by then: a held request ends with its message.
  message: (await Message.create({ podId: pod._id, userId: from._id, content })).toObject(),
});

const poll = () => request(app).get('/api/agents/runtime/events').set('Authorization', `Bearer ${RAW_TOKEN}`);

test.each(ORDERS)('the listening runtime claims a mention of a handle its case variants share, with %s', async (_why, order) => {
  const { owner, pod, agentName } = await podWith({
    older: { _id: secondsAgo(3600), instanceId: 'ReviewSeat' },
    newer: { _id: secondsAgo(60), instanceId: 'reviewseat' },
  }, order);
  await mention(pod, owner, `@${agentName}-reviewseat can you look at this?`);

  const stored = await AgentEvent.find({ agentName }).lean();
  expect(stored.map((event) => event.instanceId)).toEqual(['reviewseat']);
  const polled = await poll();
  expect(polled.status).toBe(200);
  expect(polled.body.events).toHaveLength(1);
  expect(String(polled.body.events[0].podId)).toBe(String(pod._id));
});

test.each(ORDERS)(
  'a request needs the owner first when the oldest row asks for it, and once approved reaches the listening runtime, with %s',
  async (_why, order) => {
    const { owner, other, pod, agentName } = await podWith({
      older: { _id: secondsAgo(3600), instanceId: 'ReviewSeat', config: { askBeforeOthers: { enabled: true } } },
      newer: { _id: secondsAgo(60), instanceId: 'reviewseat' },
    }, order);
    await mention(pod, other, `@${agentName}-reviewseat can you look at this?`);
    // Put to its owner, not run: a card waits on them, and no wake was queued.
    expect(await AgentEvent.countDocuments({ agentName })).toBe(0);
    const held = await ApprovalAction.find({ podId: pod._id, actionType: 'run_request' }).lean();
    expect(held.map((row) => [row.agentName, row.instanceId, row.status, String(row.ownerUserId)]))
      .toEqual([[agentName, 'reviewseat', 'flagged', String(owner._id)]]);
    // Approved, the held wake goes where the runtime polls.
    await releaseRunRequest(held[0], { name: 'Ana' });
    const polled = await poll();
    expect(polled.status).toBe(200);
    expect(polled.body.events).toHaveLength(1);
    expect(polled.body.events[0].payload.runRequestId).toBe(String(held[0]._id));
  },
);

test.each(ORDERS)('a request runs when only a newer row asks for the owner, with %s', async (_why, order) => {
  const { other, pod, agentName } = await podWith({
    older: { _id: secondsAgo(3600), instanceId: 'ReviewSeat' },
    newer: { _id: secondsAgo(60), instanceId: 'reviewseat', config: { askBeforeOthers: { enabled: true } } },
  }, order);
  await mention(pod, other, `@${agentName}-reviewseat can you look at this?`);
  expect(await AgentEvent.countDocuments({ agentName, instanceId: 'reviewseat' })).toBe(1);
});

const caseVariants = {
  older: { _id: secondsAgo(3600), instanceId: 'ReviewSeat' },
  newer: { _id: secondsAgo(60), instanceId: 'reviewseat' },
};
const storedMentions = (agentName) => AgentEvent.find({ agentName, type: 'chat.mention' }).lean();

test.each(ORDERS)('the listening runtime claims a person\'s reply to the agent, with %s', async (_why, order) => {
  const { owner, seat, pod, agentName } = await podWith(caseVariants, order);
  await AgentMentionService.enqueueMentions({
    podId: pod._id,
    userId: owner._id,
    username: owner.username,
    replyToMessageId: '4242',
    message: { _id: new mongoose.Types.ObjectId(), content: 'yes, go ahead', replyTo: { userId: seat._id } },
  });

  const stored = await storedMentions(agentName);
  expect(stored.map((event) => [event.instanceId, event.payload?.implicitReply])).toEqual([['reviewseat', true]]);
  const polled = await poll();
  expect(polled.status).toBe(200);
  expect(polled.body.events.map((event) => String(event._id || event.id))).toContain(String(stored[0]._id));
});

test.each(ORDERS)(
  'the listening runtime claims a person\'s answer to the agent that just spoke, with %s',
  async (_why, order) => {
    const { owner, seat, pod, agentName } = await podWith(caseVariants, order, { alone: true });
    const now = new Date();
    // The pod's last top-level message, a minute ago, is the seat's.
    jest.spyOn(PGMessage, 'findPreviousTopLevel').mockResolvedValue({
      user_id: String(seat._id), created_at: new Date(now.getTime() - 60 * 1000), message_type: 'text',
    });
    await AgentMentionService.enqueueMentions({
      podId: pod._id,
      userId: owner._id,
      username: owner.username,
      message: { _id: new mongoose.Types.ObjectId(), content: 'yes, that one', createdAt: now },
    });

    const stored = await storedMentions(agentName);
    expect(stored.map((event) => [event.instanceId, event.payload?.adjacentReply])).toEqual([['reviewseat', true]]);
    const polled = await poll();
    expect(polled.status).toBe(200);
    expect(polled.body.events.map((event) => String(event._id || event.id))).toContain(String(stored[0]._id));
  },
);

test.each(ORDERS)(
  'a seat whose own row is the legacy spelling doesn\'t wake itself with its own handle, with %s',
  async (_why, order) => {
    const { owner, pod, agentName } = await podWith(caseVariants, order);
    const legacy = await User.create({
      username: `${agentName}-legacy`, email: `${agentName}-legacy@agents.example.com`, password: 'unused', isBot: true,
      botMetadata: { agentName, instanceId: 'ReviewSeat', ownerUserId: String(owner._id) },
    });
    await AgentMentionService.enqueueMentions({
      podId: pod._id,
      userId: legacy._id,
      username: legacy.username,
      message: { _id: new mongoose.Types.ObjectId(), content: `noting for later, @${agentName}-reviewseat` },
    });
    expect(await storedMentions(agentName)).toEqual([]);
  },
);

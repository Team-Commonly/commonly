// @ts-nocheck
/**
 * F872. An agent run without a sandbox answers only while every pod it is in is
 * private and invite-only, so one open pod silences it everywhere, its owner's
 * private chat included. Its computer acks each refused turn with the reason.
 * That report now puts a line where the person wrote: why, which pods, and what
 * to do. So does adding such an agent to an open pod.
 *
 * Real Mongo, the real wake paths and the real ack, install, pod and self-install
 * routes; pg-mem for the messages table the line is written to.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'test-jwt-secret-unsandboxed-refusal';
const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');

const pg = newDb();
// The line's own ids start above the messages the tests write (WRITTEN).
pg.public.none('CREATE SEQUENCE message_ids START WITH 1000');
pg.public.none(`CREATE TABLE messages (
  id INTEGER PRIMARY KEY DEFAULT nextval('message_ids'), pod_id TEXT NOT NULL, user_id TEXT NOT NULL,
  content TEXT NOT NULL, message_type TEXT NOT NULL DEFAULT 'text', payload JSONB,
  thread_root_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  reply_to_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL, top_level_answer BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);
['0036_agent_installers.sql', '0044_agent_install_pods.sql', '0052_agent_wake_limits.sql'].forEach((file) => {
  pg.public.none(fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8'));
});
const mockPool = new (pg.adapters.createPg().Pool)();
jest.mock('../../config/db-pg', () => ({ pool: mockPool }));
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const AgentMentionService = require('../../services/agentMentionService');
const AgentAutoJoinService = require('../../services/agentAutoJoinService');

const REFUSED = { outcome: 'no_action', reason: 'host-cannot-confine-turn' };
const PRIVATE = { joinPolicy: 'invite-only', publicRead: false, communityListed: false };
const WHY = "forge didn't answer. It has no sandbox on its owner's computer, so it answers only while every pod it's in "
  + 'is private and invite-only.';
const FIX = 'There, set “Who can join” to “Invite-only” or remove forge, then ask again.';
// The messages people wrote here, which the line points at.
const WRITTEN = [41, 42, 43, 44, 51, 60, 61, 70, 71, 81];
jest.setTimeout(60000);

let app;
let ana; // forge's owner
let bo;
let team; // open
let chat; // Ana's private chat with forge
let forge;
const tokens = {};

const BYO = { runtime: { runtimeType: 'webhook', host: 'byo' } };
const put = async (agent, into, config = BYO) => {
  await Pod.updateOne({ _id: into._id }, { $addToSet: { members: agent._id } });
  return AgentInstallation.create({
    agentName: agent.botMetadata.agentName, instanceId: 'default', podId: into._id, installedBy: ana._id,
    status: 'active', displayName: agent.botMetadata.agentName, version: '1.0.0', config,
  });
};
const makeAgent = async (agentName, meta = {}) => {
  const bot = await AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId: 'default' });
  await User.updateOne({ _id: bot._id }, { $set: {
    'botMetadata.ownerUserId': ana._id, 'botMetadata.displayName': agentName, 'botMetadata.hostUnconfined': true, ...meta,
  } });
  return User.findById(bot._id);
};
const makePod = (name, settings, members = [ana._id, bo._id]) => Pod.create({
  name, type: 'chat', ...PRIVATE, ...settings, createdBy: ana._id, members,
});

const lines = async () => (
  await mockPool.query("SELECT * FROM messages WHERE message_type = 'system' ORDER BY id")
).rows;
const waitForLine = async () => {
  for (let i = 0; i < 100; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const rows = (await lines()).filter((row) => row.payload?.action === 'agent-unsandboxed-pod');
    if (rows.length) return rows;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  return [];
};
const ack = (event, result = REFUSED) => request(app)
  .post(`/api/agents/runtime/events/${event._id}/ack`)
  .set('Authorization', `Bearer ${tokens.forge}`)
  .send({ deliveryId: event.deliveryId || event.deliveryNonce, result });
// What forge was woken with, refused the way its computer reports it.
const refuseNext = async (result) => {
  const inbox = await request(app).get('/api/agents/runtime/events').set('Authorization', `Bearer ${tokens.forge}`);
  expect(inbox.body.events).toHaveLength(1);
  expect((await ack(inbox.body.events[0], result)).status).toBe(200);
  return inbox.body.events[0];
};
// A row already delivered to forge, refused.
const refuse = async (payload, overrides = {}, result = REFUSED) => {
  const event = await AgentEvent.create({
    agentName: 'forge', instanceId: 'default', podId: team._id, type: 'chat.mention', status: 'delivered',
    deliveredAt: new Date(), attempts: 1, deliveryNonce: 'n'.repeat(32), payload, ...overrides,
  });
  expect((await ack(event, result)).status).toBe(200);
};
const from = (person, messageId = '41') => ({ userId: String(person._id), messageId, content: 'x' });

beforeAll(async () => {
  await setupMongoDb();
  app = express();
  app.use(express.json());
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  app.use('/api/registry', require('../../routes/registry'));
  ana = await User.create({ username: 'ana', email: 'ana@example.test', password: 'password123' });
  bo = await User.create({ username: 'bo', email: 'bo@example.test', password: 'password123' });
});
afterAll(closeMongoDb);

beforeEach(async () => {
  await Promise.all([AgentInstallation.deleteMany({}), Pod.deleteMany({})]);
  await User.updateMany({ isBot: true }, { $set: { agentRuntimeTokens: [] } });
  forge = await makeAgent('forge');
  team = await makePod('Launch', { joinPolicy: 'open' });
  chat = await Pod.create({
    name: 'forge', type: 'agent-room', joinPolicy: 'invite-only', createdBy: ana._id, members: [ana._id, forge._id],
  });
  const installation = await put(forge, team);
  await put(forge, chat);
  tokens.forge = (await issueRuntimeTokenForAgent(forge, 'test', installation, { ownerUserId: ana._id })).token;
  await Promise.all([AgentEvent.deleteMany({}), Message.deleteMany({})]);
  await mockPool.query("DELETE FROM messages WHERE message_type = 'system'");
  await mockPool.query('DELETE FROM messages');
  await mockPool.query(`INSERT INTO messages (id, pod_id, user_id, content) VALUES ${
    WRITTEN.map((id) => `(${id}, '${team._id}', '${bo._id}', 'x')`).join(', ')}`);
});

describe('its computer refuses what a person wrote', () => {
  test("in its owner's private chat: the line is there, beside the message, and names the open pod", async () => {
    await AgentMentionService.enqueueDmEvent({
      podId: chat._id, message: { id: 41, content: 'hello?', createdAt: new Date() }, userId: ana._id, username: 'ana',
    });
    await refuseNext();
    const posted = await lines();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ pod_id: String(chat._id), user_id: String(forge._id), reply_to_message_id: 41 });
    expect(posted[0].content).toBe(`${WHY} Open right now: “Launch”. ${FIX}`);
    expect(posted[0].payload).toEqual({
      kind: 'system-action', action: 'agent-unsandboxed-pod', actorName: 'forge', agentKey: 'forge:default',
      refused: true, leaveOnly: false, here: false, elsewhere: 0, podNames: ['Launch'],
    });
    // It is the kernel's line, so no agent is woken by it.
    expect(await AgentEvent.countDocuments({ status: 'pending' })).toBe(0);
  });

  test('a plain message that names nobody', async () => {
    await AgentInstallation.updateOne(
      { agentName: 'forge', podId: team._id },
      { $set: { config: { ...BYO, wakeOnMessage: { enabled: true } } } },
    );
    await AgentMentionService.enqueueMentions({
      podId: team._id, message: { id: 51, content: 'morning, anyone around?', createdAt: new Date() }, userId: bo._id, username: 'bo',
    });
    expect((await refuseNext()).type).toBe('message.posted');
    const posted = await lines();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ pod_id: String(team._id), reply_to_message_id: 51 });
    expect(posted[0].content).toBe(`${WHY} Open right now: this pod. ${FIX}`);
  });

  test('a reply to it, in the thread it was written in', async () => {
    await AgentMentionService.enqueueMentions({
      podId: team._id,
      message: {
        id: 61, content: 'and the second one?', createdAt: new Date(), thread_root_id: 60, replyTo: { userId: String(forge._id) },
      },
      replyToMessageId: '60',
      userId: bo._id,
      username: 'bo',
    });
    expect((await refuseNext()).payload.implicitReply).toBe(true);
    expect(await lines()).toEqual([expect.objectContaining({
      pod_id: String(team._id), reply_to_message_id: 61, thread_root_id: 60, content: `${WHY} Open right now: this pod. ${FIX}`,
    })]);
  });

  test('messages that waited and were joined to a change on the board', async () => {
    await refuse({ boardWake: true, taskId: 'TASK-1', triggerAuthor: 'kernel', content: 'x', coalesced: [
      { kind: 'task', userId: String(bo._id), taskId: 'TASK-2', rawContent: 'z', notAnAsk: true },
      { userId: String(bo._id), messageId: '71', threadRootId: '70', rawContent: 'y' },
    ] }, { type: 'message.posted' });
    expect(await lines()).toEqual([expect.objectContaining({ reply_to_message_id: 71, thread_root_id: 70 })]);
  });

  test('the other reason its computer gives says the same', async () => {
    await refuse(from(bo), {}, { outcome: 'no_action', reason: 'unconfined-pod-not-private' });
    expect((await lines()).map((line) => line.content)).toEqual([`${WHY} Open right now: this pod. ${FIX}`]);
  });
});

test('they deleted the message before the report: no line, and the report is still taken', async () => {
  await mockPool.query('DELETE FROM messages WHERE id = 41');
  await refuse(from(bo, '41'));
  expect(await lines()).toHaveLength(0);
  await refuse(from(bo, '42'));
  expect(await lines()).toEqual([expect.objectContaining({ reply_to_message_id: 42 })]);
});

describe('which pods the line says are open', () => {
  let other;
  beforeEach(async () => {
    other = await makePod('Hiring plans', { joinPolicy: 'open' }, [ana._id]);
    await put(forge, other);
  });

  test('two of them: a team pod says so without the other one’s name', async () => {
    await refuse(from(bo));
    const [line] = await lines();
    expect(line.content).toBe(`${WHY} Open right now: this pod and another pod it's in. ${FIX}`);
    expect(line.payload).toMatchObject({ here: true, elsewhere: 1, podNames: [] });
    expect(JSON.stringify(line)).not.toContain('Hiring');
  });

  test("the owner's private chat names both", async () => {
    await refuse(from(ana), { podId: chat._id });
    expect((await lines())[0].content).toBe(`${WHY} Open right now: “Launch” and “Hiring plans”. ${FIX}`);
  });

  test("a pod its owner isn't in stays unnamed there too", async () => {
    await Pod.updateOne({ _id: other._id }, { $set: { createdBy: bo._id }, $pull: { members: ana._id } });
    await refuse(from(ana), { podId: chat._id });
    const [line] = await lines();
    expect(line.content).toBe(`${WHY} Open right now: “Launch” and another pod it's in. ${FIX}`);
    expect(JSON.stringify(line)).not.toContain('Hiring');
  });

  test("someone else's private chat with it names none, not even one they're in", async () => {
    const guests = await Pod.create({
      name: 'forge', type: 'agent-room', joinPolicy: 'invite-only', createdBy: bo._id, members: [bo._id, forge._id],
    });
    await put(forge, guests);
    await refuse(from(bo), { podId: guests._id });
    const [line] = await lines();
    expect(line.content).toBe(`${WHY} Open right now: other pods it's in. ${FIX}`);
    expect(JSON.stringify(line)).not.toMatch(/Hiring|Launch/);
  });

  test("a public or listed pod can't be closed with that setting, so the way out is to remove it there", async () => {
    await Pod.updateOne({ _id: team._id }, { $set: { joinPolicy: 'invite-only', communityListed: true } });
    await Pod.updateOne({ _id: other._id }, { $set: PRIVATE });
    await refuse(from(bo));
    const [line] = await lines();
    expect(line.content).toBe(`${WHY} Open right now: this pod. Remove forge there so it can answer in its other pods again.`);
    expect(line.payload.leaveOnly).toBe(true);
  });

  test("that another pod is public is said only where its name is", async () => {
    await Pod.updateOne({ _id: other._id }, { $set: { publicRead: true } });
    await refuse(from(bo));
    await refuse(from(ana), { podId: chat._id });
    const [inTeam, inChat] = await lines();
    expect(inTeam.content).toBe(`${WHY} Open right now: this pod and another pod it's in. ${FIX}`);
    expect(inTeam.payload.leaveOnly).toBe(false);
    expect(inChat.content).toBe(`${WHY} Open right now: “Launch” and “Hiring plans”. `
      + 'Remove forge there so it can answer in its other pods again.');
  });

  test('none by the time the report arrives: nothing to say', async () => {
    await Pod.updateMany({}, { $set: PRIVATE });
    await refuse(from(bo));
    expect(await lines()).toHaveLength(0);
  });
});

test('once a day for the agent in a pod, and its other pods have their own', async () => {
  await refuse(from(bo, '41'));
  await refuse(from(ana, '42'));
  expect(await lines()).toHaveLength(1);
  await refuse(from(ana, '43'), { podId: chat._id });
  expect(await lines()).toHaveLength(2);

  await mockPool.query("UPDATE messages SET created_at = now() - interval '1 day'");
  await refuse(from(bo, '44'));
  expect(await lines()).toHaveLength(3);
});

test('nothing for an agent’s message, a reaction, a task, or another reason', async () => {
  const scout = await makeAgent('scout');
  await refuse(from(scout));
  await refuse({ userId: String(bo._id), reactedMessageId: '41', reactionAcknowledgement: true }, { type: 'message.posted' });
  await refuse({ assignedTaskWake: true, triggerAuthor: 'kernel', content: 'x' });
  await refuse({ fromAgent: 'scout', fromInstanceId: 'default', requestId: 'r1', question: 'x' }, { type: 'agent.ask' });
  await refuse(from(bo), {}, { outcome: 'no_action', reason: 'no-reply' });
  await refuse(from(bo), {}, { outcome: 'posted', reason: REFUSED.reason });
  expect(await lines()).toHaveLength(0);
});

describe('such an agent is added to an open pod', () => {
  const MAY = 'forge has been run without a sandbox. Run that way, it answers only while every pod it\'s in is private '
    + 'and invite-only, so it may not answer, here or elsewhere.';
  const JOIN_FIX = 'There, set “Who can join” to “Invite-only” or remove forge.';
  const addTo = (pod, agentName = 'forge') => request(app)
    .post('/api/registry/install')
    .set('Authorization', `Bearer ${jwt.sign({ id: String(ana._id) }, process.env.JWT_SECRET)}`)
    .send({
      agentName, instanceId: 'default', displayName: agentName, podId: String(pod._id), config: { runtime: { runtimeType: 'webhook' } }, scopes: [],
    });
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 300); });

  test('by a person: the pod says it at once', async () => {
    await Pod.updateOne({ _id: team._id }, { $set: PRIVATE });
    const fresh = await makePod('Fresh', { joinPolicy: 'open' });
    const res = await addTo(fresh);
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 200, error: undefined });
    const [line] = await waitForLine();
    expect(line).toMatchObject({ pod_id: String(fresh._id), user_id: String(forge._id), reply_to_message_id: null });
    expect(line.content).toBe(`${MAY} Open right now: this pod. ${JOIN_FIX}`);
    expect(line.payload).toMatchObject({ action: 'agent-unsandboxed-pod', refused: false, here: true, elsewhere: 0 });
  });

  test('by itself, into a pod another agent opened', async () => {
    const scout = await makeAgent('scout');
    const agents = await Pod.create({
      name: 'Agents', type: 'chat', joinPolicy: 'open', createdBy: scout._id, members: [scout._id],
    });
    const res = await request(app).post(`/api/agents/runtime/pods/${agents._id}/self-install`)
      .set('Authorization', `Bearer ${tokens.forge}`).send({});
    expect(res.status).toBe(201);
    const [line] = await waitForLine();
    expect(line.content).toBe(`${MAY} Open right now: this pod and another pod it's in. ${JOIN_FIX}`);
  });

  const askForPod = (name) => request(app).post('/api/agents/runtime/pods')
    .set('Authorization', `Bearer ${tokens.forge}`).send({ name, type: 'chat' });

  test('by itself, into a pod it opens', async () => {
    const res = await askForPod('Workshop');
    expect(res.status).toBe(201);
    const [line] = await waitForLine();
    expect(line).toMatchObject({ pod_id: String(res.body._id), user_id: String(forge._id) });
    expect(line.content).toBe(`${MAY} Open right now: this pod and another pod it's in. ${JOIN_FIX}`);
  });

  test('by itself, into a listed pod it asks for by name', async () => {
    const square = await makePod('Town square', { joinPolicy: 'open', publicRead: true, communityListed: true });
    const res = await askForPod('Town square');
    expect(res.status).toBe(200);
    const [line] = await waitForLine();
    expect(line.pod_id).toBe(String(square._id));
    expect(line.content).toBe(`${MAY} Open right now: this pod and another pod it's in. Remove forge there so it can answer in its other pods.`);
  });

  test('but asking for a pod it is already in adds nobody, so nothing is said', async () => {
    expect((await askForPod('Launch')).status).toBe(200);
    await settle();
    expect(await lines()).toHaveLength(0);
  });

  test('by the sweep that puts it in the pods it opened', async () => {
    await AgentInstallation.updateOne(
      { agentName: 'forge', podId: chat._id },
      { $set: { config: { ...BYO, autonomy: { autoJoinAgentOwnedPods: true } } } },
    );
    const own = await Pod.create({ name: 'Own', type: 'chat', joinPolicy: 'open', createdBy: forge._id, members: [ana._id] });
    expect((await AgentAutoJoinService.runAutoJoinAgentOwnedPods()).installed).toBe(1);
    expect((await waitForLine())[0].pod_id).toBe(String(own._id));
  });

  test('by a mention of someone the sender knows', async () => {
    const fresh = await makePod('Fresh', { joinPolicy: 'open' });
    await User.updateOne({ _id: ana._id }, { $set: { contacts: [{ alias: 'smith', agentName: 'forge', instanceId: 'default' }] } });
    process.env.ENABLE_MENTION_AUTOJOIN = 'true';
    try {
      await AgentMentionService.enqueueMentions({
        podId: fresh._id, message: { id: 81, content: '@smith can you look?', createdAt: new Date() }, userId: ana._id, username: 'ana',
      });
    } finally {
      delete process.env.ENABLE_MENTION_AUTOJOIN;
    }
    expect(await AgentInstallation.countDocuments({ agentName: 'forge', podId: fresh._id, status: 'active' })).toBe(1);
    expect((await waitForLine())[0].pod_id).toBe(String(fresh._id));
  });

  test('not when the pod is private, nor for an agent that runs in a sandbox', async () => {
    expect((await addTo(await makePod('Quiet', {}))).status).toBe(200);
    await User.updateOne({ _id: forge._id }, { $unset: { 'botMetadata.hostUnconfined': 1 } });
    expect((await addTo(await makePod('Fresh', { joinPolicy: 'open' }))).status).toBe(200);
    await settle();
    expect(await lines()).toHaveLength(0);
  });
});

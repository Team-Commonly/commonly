// @ts-nocheck
/**
 * F873. On Windows a command is at most 32,767 characters, and the CLI passes
 * what the agent should read inside it. A few long messages waiting together are
 * over that, so the agent's tool never starts, the turn is retried with the same
 * messages, and the person sees nothing until they are given up. Its computer
 * reports each failure. That report now puts one line where the person wrote,
 * and the two lines that used to follow don't say something else after it.
 *
 * Real Mongo, the real wake path, the real inbox, renew, report and post routes
 * and the real pass that gives messages up; pg-mem for the messages table.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'test-jwt-secret-turn-not-started';
const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');

const pg = newDb();
// The lines' own ids start above the messages the tests write (WRITTEN).
pg.public.none('CREATE SEQUENCE message_ids START WITH 1000');
pg.public.none(`CREATE TABLE messages (
  id INTEGER PRIMARY KEY DEFAULT nextval('message_ids'), pod_id TEXT NOT NULL, user_id TEXT NOT NULL,
  content TEXT NOT NULL, message_type TEXT NOT NULL DEFAULT 'text', payload JSONB,
  thread_root_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  reply_to_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL, top_level_answer BOOLEAN,
  author_kind TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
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
const request = require('supertest');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const AgentEventService = require('../../services/agentEventService');
const AgentMentionService = require('../../services/agentMentionService');

const COULD_NOT_START = "forge didn't answer. It couldn't start on its owner's computer. Ask again, one message at a time.";
const TOO_LONG = "forge didn't answer. What it had to read was too long for its owner's computer to take in at once. "
  + 'Ask again, one message at a time.';
// What the CLI sends today when Windows refuses the command (measured 2026-12-31).
const WINDOWS_REFUSED = {
  harness: 'claude', version: '2.1.358', outcome: 'failed', reason: null,
  failure: { platform: 'win32', exitCode: null, status: null, providerCode: null, ms: 36 },
};
// The CLI's own line after three failures in a row that it can't name.
const TRIES_FAILED = fs.readFileSync(path.join(__dirname, '../../../cli/src/lib/turn-failure-notice.js'), 'utf8')
  .match(/export const UNRECOGNISED_FAILURE_NOTICE = '(.+)'\n {2}\+ '(.+)';/).slice(1).join('');
const WRITTEN = [41, 42, 43, 44, 45, 60, 61, 71];
const MINUTE = 60 * 1000;
jest.setTimeout(60000);

let app;
let ana; // forge's owner
let bo;
let team;
let chat; // Ana's private chat with forge
let forge;
let token;

const as = (call) => call.set('Authorization', `Bearer ${token}`);
const rows = async (action) => (
  await mockPool.query("SELECT * FROM messages WHERE message_type = 'system' ORDER BY id")
).rows.filter((row) => !action || row.payload?.action === action);
const lines = () => rows('agent-turn-not-started');
// The line is written after the report is answered.
const settled = async (count) => {
  for (let i = 0; i < 100 && (await lines()).length < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  return lines();
};
const report = async (body = WINDOWS_REFUSED) => {
  const answer = await as(request(app).post('/api/agents/runtime/turn-report')).send(body);
  expect(answer.status).toBe(200);
};
const writes = (person, id, into = team, extra = {}) => (into === chat
  ? AgentMentionService.enqueueDmEvent({
    podId: chat._id, message: { id, content: 'hello?', createdAt: new Date() }, userId: person._id, username: person.username,
  })
  : AgentMentionService.enqueueMentions({
    podId: into._id, message: { id, content: '@forge hello?', createdAt: new Date(), ...extra }, userId: person._id, username: person.username,
  }));
// The CLI takes what is waiting, and renews it as the turn starts.
const startTurn = async () => {
  const inbox = await as(request(app).get('/api/agents/runtime/events'));
  const { events } = inbox.body;
  expect(events.length).toBeGreaterThan(0);
  const renewed = await as(request(app).post('/api/agents/runtime/events/renew')).send({
    events: events.map((event) => ({ eventId: event._id, deliveryId: event.deliveryId })), silenceMeansStopped: true,
  });
  expect(renewed.status).toBe(200);
  return events;
};
// A row the agent already holds.
const holds = (payload, overrides = {}) => AgentEvent.create({
  agentName: 'forge', instanceId: 'default', podId: team._id, type: 'chat.mention', status: 'delivered',
  deliveredAt: new Date(), attempts: 1, deliveryNonce: 'n'.repeat(32), payload, ...overrides,
});
const from = (person, messageId = '41') => ({ userId: String(person._id), messageId, content: 'x' });
const say = (content, into = team) => as(request(app).post(`/api/agents/runtime/pods/${into._id}/messages`))
  .send({ content, continueAnyway: true });
// Three deliveries without an answer, the last over ten minutes ago.
const giveUp = async () => {
  await AgentEvent.updateMany({ status: 'delivered' }, { $set: { attempts: 3, deliveredAt: new Date(Date.now() - 11 * MINUTE) } });
  await AgentEventService.garbageCollect({ requeueDeliveredMinutes: 10, requeueMaxAttempts: 3 });
};
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE);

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
  await Promise.all([
    AgentInstallation.deleteMany({}), Pod.deleteMany({}), AgentEvent.deleteMany({}), Message.deleteMany({}),
  ]);
  await User.deleteMany({ isBot: true });
  const bot = await AgentIdentityService.getOrCreateAgentUser('forge', { instanceId: 'default' });
  await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': ana._id, 'botMetadata.displayName': 'forge' } });
  forge = await User.findById(bot._id);
  const members = [ana._id, bo._id, forge._id];
  team = await Pod.create({ name: 'Launch', type: 'chat', joinPolicy: 'invite-only', createdBy: ana._id, members });
  chat = await Pod.create({
    name: 'forge', type: 'agent-room', joinPolicy: 'invite-only', createdBy: ana._id, members: [ana._id, forge._id],
  });
  const [installation] = await Promise.all([team, chat].map((pod) => AgentInstallation.create({
    agentName: 'forge', instanceId: 'default', podId: pod._id, installedBy: ana._id, status: 'active', displayName: 'forge',
    version: '1.0.0', config: { runtime: { runtimeType: 'webhook', host: 'byo' } },
  })));
  token = (await issueRuntimeTokenForAgent(forge, 'test', installation, { ownerUserId: ana._id })).token;
  await mockPool.query("DELETE FROM messages WHERE message_type = 'system'");
  await mockPool.query('DELETE FROM messages');
  await mockPool.query(`INSERT INTO messages (id, pod_id, user_id, content, created_at) VALUES ${
    WRITTEN.map((id) => `(${id}, '${team._id}', '${bo._id}', 'x', now() - interval '1 hour')`).join(', ')}`);
});

describe('its computer reports that the turn never started', () => {
  test("in its owner's private chat: one line, beside the message", async () => {
    await writes(ana, 41, chat);
    await startTurn();
    await report();
    const posted = await settled(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      pod_id: String(chat._id), user_id: String(forge._id), reply_to_message_id: 41, content: COULD_NOT_START,
    });
    expect(posted[0].payload).toEqual({
      kind: 'system-action', action: 'agent-turn-not-started', actorName: 'forge', agentKey: 'forge:default', tooLong: false,
    });
    // It is the kernel's line, so no agent is woken by it.
    expect(await AgentEvent.countDocuments({ status: 'pending' })).toBe(0);
  });

  test('the code a newer CLI sends names the cause, on any computer', async () => {
    await writes(bo, 41);
    await startTurn();
    await report({ ...WINDOWS_REFUSED, reason: 'prompt-too-long', failure: { ...WINDOWS_REFUSED.failure, platform: 'linux' } });
    expect(await settled(1)).toEqual([expect.objectContaining({ content: TOO_LONG, reply_to_message_id: 41 })]);
  });

  test('several waiting: one line, beside the newest, in its thread', async () => {
    await holds(from(bo, '41'));
    await holds({ ...from(ana, '61'), threadRootId: '60' });
    await holds(from(bo, '42'));
    await report();
    expect(await settled(1)).toEqual([expect.objectContaining({ reply_to_message_id: 61, thread_root_id: 60 })]);
  });

  test('a message that waited and was joined to a change on the board', async () => {
    await holds({ boardWake: true, taskId: 'TASK-1', triggerAuthor: 'kernel', content: 'x', coalesced: [
      { userId: String(bo._id), messageId: '71', rawContent: 'y' },
    ] }, { type: 'message.posted' });
    await report();
    expect(await settled(1)).toEqual([expect.objectContaining({ reply_to_message_id: 71 })]);
  });

  test('the pod whose turn just started gets it, not one still waiting its turn', async () => {
    await holds(from(ana, '45'), { podId: chat._id, deliveredAt: ago(2) });
    await holds(from(bo, '41'), { deliveredAt: ago(0) });
    await report();
    expect(await settled(1)).toEqual([expect.objectContaining({ pod_id: String(team._id), reply_to_message_id: 41 })]);
  });

  test('once a day in a pod, and its other pods have their own', async () => {
    const first = await holds(from(bo, '41'));
    await report();
    await settled(1);
    await report();
    expect(await settled(2)).toHaveLength(1);
    await AgentEvent.deleteOne({ _id: first._id });
    await holds(from(ana, '42'), { podId: chat._id });
    await report();
    expect(await settled(2)).toHaveLength(2);

    await mockPool.query("UPDATE messages SET created_at = now() - interval '1 day' WHERE message_type = 'system'");
    await report();
    expect(await settled(3)).toHaveLength(3);
  });

  test('they deleted the message meanwhile: no line, and the report is still taken', async () => {
    await mockPool.query('DELETE FROM messages WHERE id = 41');
    await holds(from(bo, '41'));
    await report();
    expect(await settled(0)).toHaveLength(0);
    expect((await User.findById(forge._id).select('+lastTurn')).lastTurn.outcome).toBe('failed');
  });

  test('nobody waits: an agent’s message, a task, or nothing at all', async () => {
    await report();
    const scout = await AgentIdentityService.getOrCreateAgentUser('scout', { instanceId: 'default' });
    await holds(from(scout, '41'));
    await holds({ assignedTaskWake: true, triggerAuthor: 'kernel', content: 'x' });
    await report();
    expect(await settled(0)).toHaveLength(0);
  });

  const { failure } = WINDOWS_REFUSED;
  test.each([
    ['one that ran a while', { failure: { ...failure, ms: 4200 } }],
    ['one that ran and exited', { failure: { ...failure, exitCode: 1 } }],
    ['one its provider refused', { failure: { ...failure, status: 500 } }],
    ['one on a Mac', { failure: { ...failure, platform: 'darwin' } }],
    ['one with another reason', { reason: 'login' }],
    ['one that says nothing about itself', { failure: undefined }],
    ['a turn that ran', { outcome: 'completed', failure: undefined }],
  ])('another turn says nothing here: %s', async (_name, change) => {
    await holds(from(bo));
    await report(JSON.parse(JSON.stringify({ ...WINDOWS_REFUSED, ...change })));
    expect(await settled(0)).toHaveLength(0);
  });
});

describe('the person gets one line, not two that disagree', () => {
  test("the CLI's own line, seconds later, isn't posted after ours", async () => {
    await holds(from(bo));
    await report();
    await settled(1);
    const answer = await say(TRIES_FAILED);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ skipped: true, reason: 'not_started_told' });
    // Anything else it says is posted, and so is that line where ours isn't.
    expect((await say('Here I am again.')).body.skipped).toBeUndefined();
    expect((await say(TRIES_FAILED, chat)).body.skipped).toBeUndefined();
  });

  test('an hour later it is posted again, since a later failure may be another one', async () => {
    await holds(from(bo));
    await report();
    await settled(1);
    await mockPool.query("UPDATE messages SET created_at = now() - interval '61 minutes' WHERE message_type = 'system'");
    expect((await say(TRIES_FAILED)).body.skipped).toBeUndefined();
  });

  test('given up later: the messages it already covers get no second line', async () => {
    await holds(from(bo, '41'), { createdAt: ago(20) });
    await holds(from(ana, '42'), { createdAt: ago(19) });
    await report();
    await settled(1);
    await giveUp();
    expect((await AgentEvent.find().lean()).map((row) => row.status)).toEqual(['failed', 'failed']);
    expect(await rows()).toHaveLength(1);
  });

  test('given up, and written after that line: one more, which says the same and not “offline”', async () => {
    await holds(from(bo, '41'), { createdAt: ago(40) });
    await report();
    await settled(1);
    await mockPool.query("UPDATE messages SET created_at = now() - interval '30 minutes' WHERE message_type = 'system'");
    await AgentEvent.deleteMany({});
    await holds(from(bo, '43'), { createdAt: ago(20) });
    await holds(from(bo, '44'), { createdAt: ago(19) });
    await report();
    expect(await settled(2)).toHaveLength(1); // once a day
    await giveUp();
    const all = await rows();
    expect(all.map((row) => row.payload.action)).toEqual(['agent-turn-not-started', 'agent-turn-not-started']);
    expect(all[1]).toMatchObject({ content: COULD_NOT_START, pod_id: String(team._id) });
  });

  test('an agent whose last turn ran, or failed before they wrote, still gets the line that it may be offline', async () => {
    await report();
    await holds(from(bo, '41'), { createdAt: new Date(Date.now() + MINUTE) });
    await giveUp();
    expect((await rows()).map((row) => row.payload.action)).toEqual(['mention-unanswered']);

    await AgentEvent.deleteMany({});
    await holds(from(bo, '42'), { createdAt: ago(20) });
    await report();
    await mockPool.query("DELETE FROM messages WHERE message_type = 'system'");
    await report({ harness: 'claude', version: null, outcome: 'completed', reason: null });
    await settled(0);
    await mockPool.query("DELETE FROM messages WHERE message_type = 'system'");
    await giveUp();
    expect((await rows()).map((row) => row.payload.action)).toEqual(['mention-unanswered']);
  });
});

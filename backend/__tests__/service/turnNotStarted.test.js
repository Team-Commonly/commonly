// @ts-nocheck
/**
 * F873. On Windows a command is at most 32,767 characters, and the CLI passes
 * what the agent should read inside it. A few long messages waiting together are
 * over that, so the agent's tool never starts, the turn is retried with the same
 * messages, and the person sees nothing until they are given up. Its computer
 * reports the failure. From then on the agent gets one waiting message at a time,
 * the chat says so, and says it if a message is given up all the same.
 *
 * Real Mongo, the real wake path, the real inbox, renew, ack, report and post
 * routes and the real passes that put messages back and give them up; pg-mem for
 * the messages table.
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
  author_kind TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  legacy_mongo_id TEXT, summary TEXT, kind TEXT, receipt JSONB, mention_targets JSONB
)`);
// PGMessage's read names the author from here.
pg.public.none('CREATE TABLE users (_id TEXT PRIMARY KEY, username TEXT, profile_picture TEXT, is_bot BOOLEAN)');
pg.public.none('CREATE TABLE system_line_keys (key TEXT PRIMARY KEY, message_id INTEGER NOT NULL)');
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
const PGMessage = require('../../models/pg/Message');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const AgentEventService = require('../../services/agentEventService');
const AgentMentionService = require('../../services/agentMentionService');
const SystemActionLines = require('../../services/systemActionLineService');

const UPDATE = 'npx.cmd -y @commonlyai/cli@latest agent run forge';
const TRIES_AGAIN = "forge couldn't start on its owner's computer. It will try again, one message at a time.";
const COULD_NOT_START = `${TRIES_AGAIN} Updating Commonly on that computer may fix it: stop the agent there, then run ${UPDATE}. `
  + 'If it was started with --unsandboxed, add that again.';
const TOO_LONG = "forge couldn't start on its owner's computer: what it had to read was too long. "
  + 'It will try again, one message at a time.';
const GIVEN_UP = "forge couldn't start on its owner's computer, so it didn't answer. A shorter message may work.";
// What the CLI sends today when Windows refuses the command (measured 2026-12-31).
const WINDOWS_REFUSED = {
  harness: 'claude', version: '2.1.358', outcome: 'failed', reason: null,
  failure: { platform: 'win32', exitCode: null, status: null, providerCode: null, ms: 36 },
};
const TURN_RAN = {
  harness: 'claude', version: '2.1.358', outcome: 'completed', reason: null,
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
const report = async (body = WINDOWS_REFUSED, query = '') => {
  const answer = await as(request(app).post(`/api/agents/runtime/turn-report${query}`)).send(body);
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
    events: events.map((event) => ({ eventId: event._id, deliveryId: event.payload.deliveryId })), silenceMeansStopped: true,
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
const collect = () => AgentEventService.garbageCollect({ requeueDeliveredMinutes: 10, requeueMaxAttempts: 3 });
const giveUp = async () => {
  await AgentEvent.updateMany({ status: 'delivered' }, { $set: { attempts: 3, deliveredAt: new Date(Date.now() - 11 * MINUTE) } });
  await collect();
};
const actions = async () => (await rows()).map((row) => row.payload.action);
// Moves the lines written so far back in time.
const linesAge = (minutes) => mockPool.query(
  `UPDATE messages SET created_at = created_at - interval '${minutes} minutes' WHERE message_type = 'system'`,
);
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
      updateCommand: UPDATE,
    });
    // It is the kernel's line, so no agent is woken by it.
    expect(await AgentEvent.countDocuments({ status: 'pending' })).toBe(0);
  });

  test('the code a newer CLI sends names the cause, on any computer, and asks for no update', async () => {
    await writes(bo, 41);
    await startTurn();
    await report({ ...WINDOWS_REFUSED, reason: 'prompt-too-long', failure: { ...WINDOWS_REFUSED.failure, platform: 'linux' } });
    const posted = await settled(1);
    expect(posted).toEqual([expect.objectContaining({ content: TOO_LONG, reply_to_message_id: 41 })]);
    expect(posted[0].payload).toEqual({
      kind: 'system-action', action: 'agent-turn-not-started', actorName: 'forge', agentKey: 'forge:default', tooLong: true,
    });
    // The page names the cause from this mark, so the chat's own read has to bring it.
    const read = await PGMessage.findByPodId(String(team._id), 10);
    expect(read.find((message) => message.content === TOO_LONG)?.payload).toMatchObject({ tooLong: true });
  });

  // The name alone would start the default one.
  test('an agent with an instance name of its own: the command names it', async () => {
    const nova = await AgentIdentityService.getOrCreateAgentUser('forge', { instanceId: 'nova' });
    await User.updateOne({ _id: nova._id }, { $set: { 'botMetadata.ownerUserId': ana._id } });
    await Pod.updateOne({ _id: team._id }, { $addToSet: { members: nova._id } });
    const installation = await AgentInstallation.create({
      agentName: 'forge', instanceId: 'nova', podId: team._id, installedBy: ana._id, status: 'active', displayName: 'nova',
      version: '1.0.0', config: { runtime: { runtimeType: 'webhook', host: 'byo' } },
    });
    token = (await issueRuntimeTokenForAgent(nova, 'test', installation, { ownerUserId: ana._id })).token;
    await holds(from(bo), { instanceId: 'nova' });
    await report();
    const posted = await settled(1);
    const updateCommand = `${UPDATE} --instance-id nova`;
    expect(posted).toEqual([expect.objectContaining({
      user_id: String(nova._id),
      reply_to_message_id: 41,
      content: expect.stringContaining(`then run ${updateCommand}. If it was`),
      payload: expect.objectContaining({ agentKey: 'forge:nova', updateCommand }),
    })]);
  });

  // It already has the fix, so another update wouldn't help.
  test("a CLI that says its version asks for no update, though it can't name the cause", async () => {
    await writes(bo, 41);
    await startTurn();
    await report(WINDOWS_REFUSED, '?cli=0.1.460');
    const posted = await settled(1);
    expect(posted).toEqual([expect.objectContaining({ content: TRIES_AGAIN, reply_to_message_id: 41 })]);
    expect(posted[0].payload).not.toHaveProperty('updateCommand');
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

  test('given up all the same: one line for the messages given up together', async () => {
    await holds(from(bo, '41'), { createdAt: ago(20) });
    await holds(from(ana, '42'), { createdAt: ago(19) });
    await report();
    await settled(1);
    await giveUp();
    expect((await AgentEvent.find().lean()).map((row) => row.status)).toEqual(['failed', 'failed']);
    expect(await actions()).toEqual(['agent-turn-not-started', 'agent-turn-given-up']);
    const [line] = await rows('agent-turn-given-up');
    expect(line).toMatchObject({ content: GIVEN_UP, pod_id: String(team._id), user_id: String(forge._id) });
    expect([41, 42]).toContain(line.reply_to_message_id);
    expect(line.payload).toEqual({
      kind: 'system-action', action: 'agent-turn-given-up', actorName: 'forge', agentKey: 'forge:default',
    });
  });

  test('another is given up more than an hour later, or was written after that line: it gets its own', async () => {
    await holds(from(bo, '41'), { createdAt: ago(200) });
    await report();
    await settled(1);
    await giveUp();
    await linesAge(61);
    await holds(from(bo, '42'), { createdAt: ago(190), notStartedAt: ago(5) });
    await giveUp();
    expect(await rows('agent-turn-given-up')).toHaveLength(2);

    await linesAge(30);
    await holds(from(bo, '43'), { createdAt: ago(20), notStartedAt: ago(5) });
    await giveUp();
    expect((await rows('agent-turn-given-up')).map((row) => row.reply_to_message_id)).toEqual([41, 42, 43]);
  });

  test('it answered the others meanwhile, here and in the same thread: the line still comes', async () => {
    await holds({ ...from(bo, '61'), threadRootId: '60' }, { createdAt: ago(20) });
    await report();
    await settled(1);
    await report(TURN_RAN);
    await mockPool.query(`INSERT INTO messages (pod_id, user_id, content, thread_root_id, reply_to_message_id) VALUES
      ('${team._id}', '${forge._id}', 'to another', NULL, NULL), ('${team._id}', '${forge._id}', 'to another', 60, NULL),
      ('${team._id}', '${forge._id}', 'to the thread''s first message', 60, 60)`);
    await giveUp();
    expect(await rows('agent-turn-given-up')).toEqual([expect.objectContaining({ reply_to_message_id: 61, thread_root_id: 60 })]);
  });

  test('it replied to that very message: no line that it didn’t answer', async () => {
    await holds(from(bo, '41'), { createdAt: ago(20) });
    await report();
    await settled(1);
    await mockPool.query(`INSERT INTO messages (pod_id, user_id, content, reply_to_message_id)
      VALUES ('${team._id}', '${forge._id}', 'here', 41)`);
    await giveUp();
    expect(await actions()).toEqual(['agent-turn-not-started']);
  });

  // Messages that joined before the first failure stay one wake, and one reply answers it.
  test('it replied to one of two messages that came as one: no line for either', async () => {
    await holds({ ...from(bo, '41'), coalesced: [{ ...from(ana, '42'), createdAt: ago(19) }] }, { createdAt: ago(20) });
    await report();
    await settled(1);
    await mockPool.query(`INSERT INTO messages (pod_id, user_id, content, reply_to_message_id)
      VALUES ('${team._id}', '${forge._id}', 'to both', 42)`);
    await giveUp();
    expect((await AgentEvent.find().lean()).map((row) => row.status)).toEqual(['failed']);
    expect(await actions()).toEqual(['agent-turn-not-started']);
  });

  test('its report was about another pod’s turn: a message it answered here is left alone, one it didn’t gets the line', async () => {
    await holds(from(bo, '41'), { createdAt: ago(20), deliveredAt: ago(5) });
    await holds(from(bo, '42'), { createdAt: ago(10), deliveredAt: ago(5) });
    await mockPool.query(`INSERT INTO messages (pod_id, user_id, content, created_at)
      VALUES ('${team._id}', '${forge._id}', 'the answer to 41', now() - interval '15 minutes')`);
    await holds(from(ana, '71'), { podId: chat._id });
    await report();
    expect((await settled(1)).map((line) => line.pod_id)).toEqual([String(chat._id)]);
    expect(await AgentEvent.countDocuments({ podId: team._id, notStartedAt: { $ne: null } })).toBe(0);
    await AgentEvent.deleteMany({ podId: chat._id });
    await giveUp();
    expect(await rows('agent-turn-given-up')).toEqual([expect.objectContaining({ reply_to_message_id: 42 })]);
  });

  test('another agent’s message in the same pod isn’t marked by its report', async () => {
    await holds(from(bo, '41'));
    await holds(from(bo, '42'), { agentName: 'anvil' });
    await report();
    await settled(1);
    const marked = await AgentEvent.find({ notStartedAt: { $ne: null } }).lean();
    expect(marked.map((row) => row.payload.messageId)).toEqual(['41']);
  });

  test('that line can’t be looked up for one agent: the next one’s person still hears that it may be offline', async () => {
    const waitingAgain = async (id, minutes, extra = {}) => {
      const { _id } = await holds(from(bo, id), { createdAt: ago(40), ...extra });
      await AgentEvent.collection.updateOne({ _id }, {
        $set: {
          status: 'pending', deliveryNonce: null, releasedAt: ago(minutes), updatedAt: ago(minutes),
        },
      });
      return _id;
    };
    const first = await waitingAgain('41', 25, { notStartedAt: ago(30) });
    await waitingAgain('42', 20);
    const lookup = jest.spyOn(SystemActionLines, 'hasTurnNotStartedLineSince').mockRejectedValueOnce(new Error('down'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await collect();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await rows('mention-unanswered')).toEqual([expect.objectContaining({ reply_to_message_id: 42 })]);
    expect((await AgentEvent.findById(first).lean()).unansweredNoticeAt).toBeFalsy();
  });

  test('waiting again, and its computer went off: no “may be offline” beside the line that it will try again', async () => {
    const { _id } = await holds(from(bo, '41'), { createdAt: ago(40) });
    await report();
    await settled(1);
    const backInTheQueue = () => AgentEvent.collection.updateOne({ _id }, {
      $set: {
        status: 'pending', deliveryNonce: null, releasedAt: ago(20), updatedAt: ago(20),
      },
    });
    await backInTheQueue();
    await collect();
    expect(await actions()).toEqual(['agent-turn-not-started']);
    const row = await AgentEvent.findById(_id).lean();
    expect(row).toMatchObject({ status: 'pending', unansweredNoticeAt: null });
    expect(row.updatedAt.getTime()).toBeGreaterThan(ago(1).getTime());

    // Given up after all: they hear it.
    await AgentEvent.updateOne({ _id }, { $set: { status: 'delivered' } });
    await giveUp();
    expect(await actions()).toEqual(['agent-turn-not-started', 'agent-turn-given-up']);
  });

  test('waiting again, and its turn never failed to start: it may be offline, as before', async () => {
    const { _id } = await holds(from(bo, '41'), { createdAt: ago(40) });
    await AgentEvent.collection.updateOne({ _id }, {
      $set: {
        status: 'pending', deliveryNonce: null, releasedAt: ago(20), updatedAt: ago(20),
      },
    });
    await collect();
    expect(await actions()).toEqual(['mention-unanswered']);
  });

  test('an agent whose last turn ran, or failed before they wrote, still gets the line that it may be offline', async () => {
    await report();
    await settled(0); // it found nobody waiting
    await holds(from(bo, '41'), { createdAt: new Date(Date.now() + MINUTE) });
    await giveUp();
    expect(await actions()).toEqual(['mention-unanswered']);

    await AgentEvent.deleteMany({});
    await mockPool.query("DELETE FROM messages WHERE message_type = 'system'");
    await holds(from(bo, '42'), { createdAt: ago(20) });
    await report(TURN_RAN);
    await giveUp();
    expect(await actions()).toEqual(['mention-unanswered']);
  });
});

describe('after such a report it gets one waiting message at a time', () => {
  const poll = async (limit = 10) => (await as(request(app).get(`/api/agents/runtime/events?limit=${limit}`))).body;
  const idsOf = ({ events }) => events.map((event) => event.payload.messageId);
  const answer = (event) => as(request(app).post(`/api/agents/runtime/events/${event._id}/ack`))
    .send({ deliveryId: event.payload.deliveryId, result: { outcome: 'posted' } });
  let minute = 100;
  // A message that waits, each a minute newer than the one before.
  const waits = (id, length = 4500, overrides = {}) => {
    minute -= 1;
    return AgentEvent.create({
      agentName: 'forge', instanceId: 'default', podId: chat._id, type: 'chat.mention', createdAt: ago(minute),
      payload: { userId: String(ana._id), messageId: String(id), content: 'x'.repeat(length), source: 'dm', dmKind: 'user-agent' },
      ...overrides,
    });
  };
  const waitAll = async (ids, length, overrides) => {
    // eslint-disable-next-line no-await-in-loop
    for (const id of ids) await waits(id, length, overrides);
  };

  /**
   * What the CLI does on a computer where a turn starts only if what it should
   * read fits. It keeps what a failed turn carried, tries it again together with
   * whatever comes next, stops renewing a message at its third failure, and
   * doesn't repeat the same report.
   */
  const computer = () => {
    const ROOM = 15500;
    const kept = new Map();
    const answered = [];
    let said = '';
    const tell = async (body) => {
      if (said !== body.outcome) await report(body);
      said = body.outcome;
    };
    const renew = () => as(request(app).post('/api/agents/runtime/events/renew')).send({
      events: [...kept.values()].map(({ event }) => ({ eventId: event._id, deliveryId: event.payload.deliveryId })),
      silenceMeansStopped: true,
    });
    const turn = async () => {
      (await poll()).events.forEach((event) => kept.set(event._id, { event, failures: 0 }));
      if (!kept.size) return;
      await renew();
      const carried = [...kept.values()];
      if (carried.reduce((sum, { event }) => sum + event.payload.content.length, 0) > ROOM) {
        await tell(WINDOWS_REFUSED);
        carried.forEach((one) => {
          one.failures += 1;
          if (one.failures === 3) kept.delete(one.event._id);
        });
        return;
      }
      await tell(TURN_RAN);
      for (const { event } of carried) {
        // eslint-disable-next-line no-await-in-loop
        expect((await answer(event)).status).toBe(200);
        answered.push(event.payload.messageId);
        kept.delete(event._id);
      }
    };
    const aMinutePasses = async () => {
      await AgentEvent.collection.updateMany(
        { status: 'delivered' }, [{ $set: { deliveredAt: { $subtract: ['$deliveredAt', MINUTE] } } }],
      );
      if (kept.size) await renew();
      await AgentEventService.requeueSilentRenewed();
      await collect();
    };
    return {
      answered,
      runs: async (minutes) => {
        for (let i = 0; i < minutes; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await turn();
          // eslint-disable-next-line no-await-in-loop
          await aMinutePasses();
        }
      },
    };
  };
  const statuses = async () => Object.fromEntries((await AgentEvent.find().lean())
    .map((row) => [row.payload.messageId, row.status]));

  test('five long ones that failed together go out one by one, oldest first, each answered once', async () => {
    await waitAll([41, 42, 43, 44, 45]);
    const laptop = computer();
    await laptop.runs(16);
    expect(laptop.answered).toEqual(['41', '42', '43', '44', '45']);
    expect(await statuses()).toEqual({
      41: 'acked', 42: 'acked', 43: 'acked', 44: 'acked', 45: 'acked',
    });
    expect(await actions()).toEqual(['agent-turn-not-started']);
  });

  test('one too long by itself comes first: three tries, and the others are answered meanwhile', async () => {
    await waits(41, 20000);
    await waitAll([42, 43, 44, 45], 4000);
    const laptop = computer();
    await laptop.runs(45);
    expect(laptop.answered).toEqual(['42', '43', '44', '45']);
    expect(await statuses()).toEqual({
      41: 'failed', 42: 'acked', 43: 'acked', 44: 'acked', 45: 'acked',
    });
    expect((await AgentEvent.findOne({ 'payload.messageId': '41' }).lean()).attempts).toBe(3);
    expect(await rows('agent-turn-given-up')).toEqual([expect.objectContaining({ reply_to_message_id: 41, content: GIVEN_UP })]);
    expect(await actions()).not.toContain('mention-unanswered');
  });

  test('two of three tries used, and the only sign is a report from before this rule', async () => {
    await waitAll([41, 42, 43, 44], 4500, { attempts: 2 });
    const reportedAt = ago(600);
    await User.collection.updateOne({ _id: forge._id }, { $set: { lastTurn: { ...WINDOWS_REFUSED, at: reportedAt } } });
    const laptop = computer();
    await laptop.runs(5);
    // The first answered turn replaced that report, and the rest still came one by one.
    expect(laptop.answered).toEqual(['41', '42', '43', '44']);
    expect((await User.findById(forge._id).select('+turnNotStartedAt')).turnNotStartedAt).toEqual(reportedAt);
  });

  test('two polls at the same moment get one message between them', async () => {
    await waitAll([41, 42, 43, 44, 45]);
    await report();
    const both = await Promise.all([poll(), poll()]);
    expect(both.flatMap(idsOf)).toEqual(['41']);
    expect(idsOf(await poll())).toEqual([]);
    await answer(both.flatMap(({ events }) => events)[0]);
    expect(idsOf(await poll())).toEqual(['42']);
  });

  test('while it holds one, another chat’s message goes out, and a held poll has nothing to wake for', async () => {
    const pending = () => AgentEventService.hasPendingWake({
      agentName: 'forge', instanceId: 'default', podIds: [team._id, chat._id], agentUserId: forge._id,
    });
    await waitAll([41, 42]);
    await waits(43, 4500, { podId: team._id });
    await report();
    expect(idsOf(await poll())).toEqual(['41']);
    expect(await pending()).toBe(true);
    expect(idsOf(await poll())).toEqual(['43']);
    expect(await pending()).toBe(false);
    // It gave the first one back by no longer renewing it.
    await AgentEvent.updateMany({ status: 'delivered' }, { $set: { deliveredAt: ago(2) } });
    expect(await pending()).toBe(true);
    expect(idsOf(await poll())).toEqual(['42']);
  });

  const unread = (count) => AgentEvent.collection.insertMany(Array.from({ length: count }, (_, index) => ({
    agentName: 'forge',
    instanceId: 'default',
    podId: team._id,
    type: 'message.posted',
    deliveryMode: 'digest',
    status: 'pending',
    attempts: 0,
    payload: { messageId: `u${index}`, content: 'y'.repeat(500) },
    createdAt: ago(300 - index),
    updatedAt: ago(300 - index),
  })));
  const stillUnread = () => AgentEvent.countDocuments({ deliveryMode: 'digest', status: 'pending' });

  test('the pod’s unread messages stay out of that turn, and its answer marks none as read', async () => {
    await unread(30);
    // An earlier page showed some of them beside it.
    const shown = await AgentEvent.findOne({ deliveryMode: 'digest' });
    await waits(41, 4500, { podId: team._id, attempts: 1, digestSnapshotAt: ago(10), digestEventIds: [shown._id] });
    await report();
    const page = await poll();
    expect(idsOf(page)).toEqual(['41']);
    expect((await answer(page.events[0])).status).toBe(200);
    expect(await statuses()).toMatchObject({ 41: 'acked' });
    expect(await stillUnread()).toBe(30);
  });

  test('an agent with no such report gets the page it always got', async () => {
    await unread(30);
    await waitAll([41, 42, 43, 44, 45], 4500, { podId: team._id });
    await report(TURN_RAN);
    await report({ ...WINDOWS_REFUSED, failure: { ...WINDOWS_REFUSED.failure, platform: 'darwin' } });
    const page = await poll();
    expect(idsOf(page)).toEqual(['41', '42', '43', '44', '45', 'u25', 'u26', 'u27', 'u28', 'u29']);
    await answer(page.events[0]);
    expect(await stillUnread()).toBe(0);
  });

  test('a new message isn’t joined to one that waits, as it is for any other agent', async () => {
    const waiting = () => AgentEvent.find({ status: 'pending' }).sort({ createdAt: 1 }).lean();
    await writes(bo, 41);
    await writes(bo, 42);
    expect((await waiting()).map((row) => row.payload.coalesced?.length)).toEqual([1]);
    await AgentEvent.deleteMany({});
    await report();
    await writes(bo, 43);
    await writes(bo, 44);
    expect((await waiting()).map((row) => [row.payload.messageId, row.payload.coalesced])).toEqual([['43', undefined], ['44', undefined]]);
  });

  test('its last report can’t be read: the ordinary page goes out', async () => {
    await waitAll([41, 42, 43]);
    await report();
    const find = User.findOne.bind(User);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const read = jest.spyOn(User, 'findOne').mockImplementation((filter, ...rest) => {
      if (filter?._id && filter.isBot) throw new Error('down');
      return find(filter, ...rest);
    });
    expect(idsOf(await poll())).toEqual(['41', '42', '43']);
    read.mockRestore();
  });

  test('it asks again for the ones it already holds: it gets each of them', async () => {
    await waitAll([41, 42, 43]);
    const { events } = await poll();
    await report();
    await AgentEvent.updateMany({}, { $set: { status: 'pending', deliveredAt: null } });
    const again = await as(request(app).get(`/api/agents/runtime/events?onlyIds=${events.map(({ _id }) => _id).join(',')}`));
    expect(idsOf(again.body)).toEqual(['41', '42', '43']);
  });

  test('a poll that waits stays open while it holds one, and leaves the next in the queue', async () => {
    await waitAll([41, 42]);
    await report();
    expect(idsOf(await poll())).toEqual(['41']);
    const claims = jest.spyOn(AgentEventService, 'listInboxPage');
    const asked = Date.now();
    // Long enough for the held poll to look again (every 2.5 seconds).
    const { body } = await as(request(app).get('/api/agents/runtime/events?waitMs=3000'));
    expect(Date.now() - asked).toBeGreaterThan(2900);
    expect(body.events).toEqual([]);
    expect(claims).toHaveBeenCalledTimes(1);
    expect(await statuses()).toEqual({ 41: 'delivered', 42: 'pending' });
  });

  test('it lasts a week from the last such report', async () => {
    await waitAll([41, 42, 43]);
    const reported = (at) => User.updateOne({ _id: forge._id }, { $set: { turnNotStartedAt: at } });
    await reported(ago(6 * 24 * 60));
    const [first] = (await poll()).events;
    expect(first.payload.messageId).toBe('41');
    await answer(first);
    await reported(ago(8 * 24 * 60));
    expect(idsOf(await poll())).toEqual(['42', '43']);
  });
});

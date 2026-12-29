/**
 * An agent on its owner's personal login refuses everyone but that owner. Its
 * refusal gives the owner a draft that quotes the request, and nothing else
 * happens until the owner sends a message of their own.
 *
 * Real Mongo, the real message, task, poll and ack routes, and the CLI's own
 * guard judging what the agent is served; pg-mem for messages and asks.
 * The rule: docs/agents/byo-account-use.md.
 */
process.env.PG_HOST = 'pg-mem';
process.env.JWT_SECRET = 'owner-ask-test-only';

const mockDbPg = {};
const mockEmitted = [];
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../config/socket', () => ({
  getIO: () => ({ to: (channel) => ({ emit: (event, body) => mockEmitted.push({ channel, event, body }) }) }),
}));
const mockSendEmail = jest.fn().mockResolvedValue({});
jest.mock('../../services/needsYouEmailService', () => ({ sendNeedsYouEmail: (...args) => mockSendEmail(...args) }));
const mockMail = jest.fn().mockResolvedValue({ data: { data: { succeeded: 1, failed: 0, failures: [] } } });
jest.mock('../../services/emailService', () => ({ sendEmail: (...args) => mockMail(...args) }));
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const express = require('express');
const { newDb } = require('pg-mem');
const { Types } = require('mongoose');
const request = require('supertest');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

const pool = new (newDb().adapters.createPg().Pool)();
mockDbPg.pool = pool;
// pg-mem won't put a text parameter in a jsonb column without the cast PostgreSQL infers.
const pgQuery = pool.query.bind(pool);
pool.query = (sql, values) => pgQuery(typeof sql === 'string' ? sql.replace('$6::int, $7,', '$6::int, $7::jsonb,') : sql, values);

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const ownerAsks = require('../../repositories/ownerAskRepository');
const AgentEvent = require('../../models/AgentEvent');
const ApprovalAction = require('../../models/ApprovalAction');
const AttentionItem = require('../../models/AttentionItem');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const { getOpenQueue } = require('../../services/attentionItemService');
const { deletePodCascade } = require('../../services/podDeletionService');
const { pruneStaleInstallations } = require('../../services/agentInstallationCleanupService');
const { extractMentions, withoutQuotedLines } = require('../../services/agentMentionService');
const { quietHandles } = require('../../services/ownerAskService');
const Post = require('../../models/Post');
const PGMessage = require('../../models/pg/Message');
// The page's own draft builder and wording.
const { askDraftText, quoteOf } = require('../../../frontend/src/v2/utils/ownerAskDraft');
const { podChat } = require('../../../frontend/src/i18n/locales/en.json');

const GUARD = pathToFileURL(path.resolve(__dirname, '../../../cli/src/lib/account-use-guard.js')).href;
const JUDGE = `
  const { accountUseVerdict, factsFromStamp } = await import(${JSON.stringify(GUARD)});
  const events = JSON.parse(await new Response(process.stdin).text());
  console.log(JSON.stringify(events.map((event) => accountUseVerdict({
    event, adapterName: 'claude', facts: factsFromStamp(event),
  }))));`;
const judge = (events) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', JUDGE], {
  input: JSON.stringify(events), encoding: 'utf8',
}));

jest.setTimeout(120000);

let app;
let ana; // Nova's owner
let ben; // her teammate
let pod;
let nova; // Ana's agent, on Ana's own login
let scout; // Ben's agent
const tokens = {};
const REQUEST = 'can you summarize the launch notes?';

const person = async (username, fields = {}) => {
  const user = await User.create({
    username, email: `${username}@test.com`, password: 'Password123!', verified: true, ...fields,
  });
  await pool.query('INSERT INTO users (_id, username, is_bot) VALUES ($1, $2, false)', [String(user._id), username]);
  return user;
};
const makePod = async (fields = {}) => {
  const row = await Pod.create({
    name: 'Team', type: 'chat', joinPolicy: 'invite-only', createdBy: ana._id, members: [ana._id, ben._id], ...fields,
  });
  await pool.query('INSERT INTO pods (id, name, type) VALUES ($1, $2, $3)', [String(row._id), row.name, row.type]);
  return row;
};
const install = async (owner, agentName, displayName, { instanceId = 'default', into = pod, config = {} } = {}) => {
  const bot = await AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId });
  await User.updateOne({ _id: bot._id }, {
    $set: { 'botMetadata.ownerUserId': owner._id, 'botMetadata.displayName': displayName },
  });
  await Pod.updateOne({ _id: into._id }, { $addToSet: { members: bot._id } });
  const row = await AgentInstallation.create({
    agentName, instanceId, podId: into._id, installedBy: owner._id, status: 'active', displayName, version: '1.0.0',
    config: { runtime: { runtimeType: 'webhook', host: 'byo' }, ...config },
  });
  const agent = await User.findById(bot._id);
  // One token covers an agent in every pod it is in.
  tokens[String(agent._id)] ||= (await issueRuntimeTokenForAgent(agent, 'test', row, { ownerUserId: owner._id })).token;
  // Its runtime has checked in, so nobody is told it isn't connected.
  await request(app).get('/api/agents/runtime/events').set({ Authorization: `Bearer ${tokens[String(agent._id)]}` }).expect(200);
  return agent;
};

const as = (user) => ({ Authorization: `Bearer ${generateTestToken(user._id)}` });
const asAgent = (agent) => ({ Authorization: `Bearer ${tokens[String(agent._id)]}` });
const say = (who, content, extra = {}, into = pod) => request(app)
  .post(`/api/messages/${into._id}`).set(as(who)).send({ content, ...extra });
// continueAnyway: the check for messages it hasn't seen uses SQL pg-mem can't parse.
const sayAsAgent = async (agent, content, into = pod) => {
  const res = await request(app).post(`/api/agents/runtime/pods/${into._id}/messages`).set(asAgent(agent))
    .send({ content, continueAnyway: true });
  expect(res.status).toBe(200);
  return res.body.message;
};
const poll = async (agent) => (
  await request(app).get('/api/agents/runtime/events').set(asAgent(agent)).expect(200)
).body.events.filter((event) => event.deliveryMode !== 'digest');
const refuse = (agent, event) => request(app)
  .post(`/api/agents/runtime/events/${event._id}/ack`).set(asAgent(agent))
  .send({ result: { outcome: 'no_action', reason: 'account-not-owner' }, deliveryId: event.payload.deliveryId })
  .expect(200);
const refuseAll = async (agent) => {
  const events = await poll(agent);
  for (const event of events) await refuse(agent, event); // eslint-disable-line no-await-in-loop
  return events;
};
// Ben asks and Nova turns him down.
const benAsks = async (content = `@nova ${REQUEST}`, extra = {}, into = pod) => {
  const sent = await say(ben, content, extra, into);
  expect(sent.status).toBe(200);
  await refuseAll(nova);
  return sent.body;
};
const lines = async () => (
  await pool.query("SELECT * FROM messages WHERE message_type = 'system' ORDER BY id")
).rows;
const draftOf = (who, id) => request(app).get(`/api/owner-asks/${id}/draft`).set(as(who));
const asksOf = async (who, podId = pod._id) => (
  await request(app).get(`/api/owner-asks?podId=${podId}`).set(as(who)).expect(200)
).body.asks;
const countAsks = async () => Number((await pool.query('SELECT COUNT(*) AS n FROM owner_asks')).rows[0].n);
const theAsk = async () => (await pool.query('SELECT * FROM owner_asks')).rows[0];
const ageAsks = (ms) => pool.query('UPDATE owner_asks SET created_at = $1', [new Date(Date.now() - ms)]);
// The composer's text for a draft, with Ana's own line above the quote.
const written = (draft, mine = 'Yes, please do this one.') => [
  `@${draft.agent.handle} ${mine}`, '', `> ${draft.asker.name} asked:`, ...draft.request.split('\n').map((line) => `> ${line}`),
].join('\n');
const inThread = (draft) => ({ threadRootId: draft.threadRootId, replyToMessageId: draft.replyToMessageId });
const until = async (check) => {
  for (let i = 0; i < 60; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await check()) return true;
    await new Promise((done) => { setTimeout(done, 50); }); // eslint-disable-line no-await-in-loop, no-promise-executor-return
  }
  return false;
};
const isSent = () => until(async () => (await theAsk())?.status === 'sent');
// The check runs beside the reply, so a "still open" needs time to be wrong.
const staysOpen = async () => {
  await new Promise((done) => { setTimeout(done, 400); }); // eslint-disable-line no-promise-executor-return
  return (await theAsk()).status === 'open';
};
const itemsOf = async (who) => (await getOpenQueue(who._id)).items;
// Everything kept or sent for Ana that isn't the pod's own messages.
const keptForAna = async () => JSON.stringify([
  await AttentionItem.find({}).lean(), (await pool.query('SELECT * FROM owner_asks')).rows, mockSendEmail.mock.calls,
]);
const wakes = () => AgentEvent.find({ status: 'pending', type: { $ne: 'message.posted' } }).lean();
// Everyone who gets a turn, whatever kind of event starts it.
const turns = async () => (await AgentEvent.find({ deliveryMode: { $ne: 'digest' }, status: 'pending' }).lean())
  .map((row) => `${row.agentName}:${row.instanceId}`).sort();
// The longest time the process answered nobody else while `work` ran.
const longestPause = async (work) => {
  let last = performance.now();
  let longest = 0;
  const tick = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; };
  const timer = setInterval(tick, 5);
  try { await work(); } finally { tick(); clearInterval(timer); }
  return longest;
};
const LONGEST = 95000; // The JSON body limit is 100 kB, and no other limit is on a message.
const nothingToldAna = async () => {
  expect(await countAsks()).toBe(0);
  expect(await AttentionItem.countDocuments({ 'source.type': 'owner_ask' })).toBe(0);
  expect(mockSendEmail).not.toHaveBeenCalled();
  expect((await lines()).filter((row) => row.payload.action === 'owner-asked' || row.payload.askId)).toHaveLength(0);
  expect(await itemsOf(ana)).toEqual([]);
  expect(await asksOf(ana)).toEqual([]);
};

beforeAll(async () => {
  await setupMongoDb();
  await pool.query('CREATE TABLE users (_id VARCHAR(255) PRIMARY KEY, username VARCHAR(255), profile_picture TEXT, is_bot BOOLEAN, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)');
  await pool.query('CREATE TABLE pods (id VARCHAR(255) PRIMARY KEY, name VARCHAR(100), description TEXT, type VARCHAR(50), created_by VARCHAR(255), created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)');
  await pool.query('CREATE TABLE pod_members (pod_id VARCHAR(255), user_id VARCHAR(255), PRIMARY KEY (pod_id, user_id))');
  await pool.query(`CREATE TABLE messages (
    id SERIAL PRIMARY KEY, legacy_mongo_id VARCHAR(255), pod_id VARCHAR(255) NOT NULL, user_id VARCHAR(255) NOT NULL,
    content TEXT, message_type VARCHAR(50) DEFAULT 'text', author_kind VARCHAR(20), payload JSONB, summary TEXT,
    kind VARCHAR(20), receipt JSONB, mention_targets JSONB, reply_to_message_id INTEGER, thread_root_id INTEGER,
    top_level_answer BOOLEAN, owner_user_id VARCHAR(24), on_behalf_of_user_id VARCHAR(24),
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
  )`);
  // Without it the lookup of a thread's authors fails, and a wake it should make goes missing.
  await pool.query(`CREATE TABLE message_claims (
    message_id TEXT PRIMARY KEY, pod_id TEXT NOT NULL, claimed_by TEXT NOT NULL, instance_id TEXT NOT NULL DEFAULT 'default',
    expires_at TIMESTAMPTZ NOT NULL, state TEXT NOT NULL DEFAULT 'claimed', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0052_owner_asks.sql'), 'utf8'));
  await Promise.all([Task.init(), AttentionItem.init()]);
  app = express();
  app.use(express.json());
  app.use('/api/messages', require('../../routes/messages'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  app.use('/api/owner-asks', require('../../routes/ownerAsks'));
  app.use('/api/approvals', require('../../routes/approvals'));
  app.use('/api/v1/tasks', require('../../routes/tasksApi'));
  app.use('/api/posts', require('../../routes/posts'));
  app.use('/api/registry', require('../../routes/registry'));
});
afterAll(closeMongoDb);

beforeEach(async () => {
  await clearMongoDb();
  await Promise.all(['messages', 'users', 'pods', 'pod_members', 'owner_asks'].map((table) => pool.query(`DELETE FROM ${table}`)));
  jest.spyOn(AgentIdentityService, 'syncUserToPostgreSQL').mockResolvedValue(true);
  mockSendEmail.mockClear();
  mockEmitted.length = 0;
  ana = await person('ana', { displayName: 'Ana' });
  ben = await person('ben', { displayName: 'Ben' });
  pod = await makePod();
  nova = await install(ana, 'nova', 'Nova');
  scout = await install(ben, 'scout', 'Scout');
});

describe("a teammate's request, from the refusal to the owner's own message", () => {
  test('Ana sends the draft as her own message, Nova runs it as hers, and only Nova wakes', async () => {
    const asked = await say(ben, `@nova ${REQUEST}`);
    const [event] = await poll(nova);
    expect(judge([event])).not.toEqual(['run']);
    await refuse(nova, event);

    const ask = await theAsk();
    expect(ask).toMatchObject({
      pod_id: String(pod._id), agent_user_id: String(nova._id), agent_key: 'nova:default', owner_user_id: String(ana._id),
      asker_user_id: String(ben._id), asker_is_agent: false, source_type: 'message', source_id: String(asked.body.id),
      status: 'open', sent_message_id: null, sent_at: null,
    });
    // The record points at the request and never holds it.
    expect(JSON.stringify(ask)).not.toContain('launch notes');

    const [line] = await lines();
    expect(line.content).toBe('Ana has been asked to send this to Nova.');
    expect(line.payload).toEqual({
      kind: 'system-action', action: 'owner-asked', askId: String(ask.id), actorName: 'Nova', agentKey: 'nova:default',
      askerName: 'Ben', askerKey: String(ben._id), ownerName: 'Ana',
    });
    expect(line.reply_to_message_id).toBe(Number(asked.body.id));
    expect(ask.line_message_id).toBe(String(line.id));
    expect(await asksOf(ana)).toEqual([{
      id: String(ask.id), status: 'open', source: { type: 'message', id: String(asked.body.id) }, lineMessageId: String(line.id),
    }]);

    const { body: draft } = await draftOf(ana, ask.id).expect(200);
    expect(draft).toEqual({
      id: String(ask.id), podId: String(pod._id), status: 'open', threadRootId: null,
      replyToMessageId: String(asked.body.id), agent: { handle: 'nova', name: 'Nova' },
      asker: { name: 'Ben', isAgent: false }, source: { type: 'message', id: String(asked.body.id) }, request: `nova ${REQUEST}`,
    });
    // Opening it starts nothing.
    expect(await wakes()).toHaveLength(0);

    const sent = await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id });
    expect(sent.status).toBe(200);
    expect((await wakes()).map((row) => row.agentName)).toEqual(['nova']);
    const [hers] = await poll(nova);
    expect(hers.payload.accountUse).toMatchObject({
      requesterKind: 'human', requesterUserIds: [String(ana._id)], ownerUserId: String(ana._id),
    });
    expect(judge([hers])).toEqual(['run']);

    expect(await isSent()).toBe(true);
    expect(await theAsk()).toMatchObject({ sent_message_id: String(sent.body.id), sent_at: expect.any(Date) });
    await until(async () => (await lines())[0].payload.sent);
    expect((await lines())[0].payload).toEqual({ ...line.payload, sent: true });
    expect(mockEmitted.find((row) => row.event === 'messageUpdated')).toEqual({
      channel: `pod_${pod._id}`, event: 'messageUpdated',
      body: { messageId: String(line.id), podId: String(pod._id), payload: { ...line.payload, sent: true } },
    });
    await until(async () => (await AttentionItem.findOne({ 'source.type': 'owner_ask' })).status === 'resolved');
    expect(await AttentionItem.findOne({ 'source.type': 'owner_ask' }).lean()).toMatchObject({ resolvedBy: 'actioned' });
  });

  test('if Ana does nothing, nothing is queued, closed or repeated', async () => {
    await benAsks();
    expect(await wakes()).toHaveLength(0);
    await ageAsks(90 * 86400000);
    expect(await wakes()).toHaveLength(0);
    expect(await theAsk()).toMatchObject({ status: 'open' });
    expect(await lines()).toHaveLength(1);
    expect((await getOpenQueue(ana._id)).items).toHaveLength(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  test("Ana's Activity row and email", async () => {
    await benAsks();
    const ask = await theAsk();
    const { items } = await getOpenQueue(ana._id);
    expect(items).toEqual([expect.objectContaining({
      id: String(ask.id), kind: 'handoff', sourceType: 'owner_ask', title: 'Ben asked Nova', detail: `@nova ${REQUEST}`,
      podId: String(pod._id), i18n: { title: { key: 'runRequestAsked', params: { requester: 'Ben', agent: 'Nova' } } },
    })]);
    expect((await getOpenQueue(ben._id)).items).toHaveLength(0);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0]).toMatchObject({
      recipientUserId: String(ana._id),
      notice: {
        subject: 'Someone asked your agent for something',
        line: 'Your agent takes requests only from you. Open the request to ask it yourself.',
      },
    });
  });

  test.each([['has them on', undefined, 1], ['switched them off', false, 0]])(
    'an owner who %s, with the real email service', async (_name, needsYou, emails) => {
      const env = { SMTP2GO_API_KEY: 'test-key', SMTP2GO_FROM_EMAIL: 'team@commonly.me', FRONTEND_URL: 'https://commonly.me', BACKEND_URL: 'https://api.commonly.me' };
      const before = Object.keys(env).map((key) => [key, process.env[key]]);
      Object.assign(process.env, env);
      mockMail.mockClear();
      mockSendEmail.mockImplementation(jest.requireActual('../../services/needsYouEmailService').sendNeedsYouEmail);
      try {
        await User.updateOne({ _id: ana._id }, { $set: {
          email: 'ana@mail.example.org', lastActive: new Date(Date.now() - 3600000),
          ...(needsYou === undefined ? {} : { 'emailPreferences.needsYou': needsYou }),
        } });
        await benAsks();
        expect(mockSendEmail).toHaveBeenCalledTimes(1);
        expect(mockMail).toHaveBeenCalledTimes(emails);
        expect(JSON.stringify(mockMail.mock.calls)).not.toMatch(/launch notes|Ben|Nova/);
        expect(await itemsOf(ana)).toHaveLength(1);
      } finally {
        mockSendEmail.mockReset().mockResolvedValue({});
        before.forEach(([key, value]) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; });
      }
    },
  );

  test('a request in a thread: the line and the draft stay in it, and a long one is quoted whole', async () => {
    const root = await say(ana, 'Launch prep');
    const long = `@nova ${'please read this part too. '.repeat(120)}the end`;
    const asked = await benAsks(long, { threadRootId: root.body.id });
    expect((await lines())[0]).toMatchObject({
      thread_root_id: Number(root.body.id), reply_to_message_id: Number(asked.id),
    });
    const { body } = await draftOf(ana, (await theAsk()).id).expect(200);
    expect(body.request).toBe(long.replace('@nova', 'nova'));
    expect(String(body.threadRootId)).toBe(String(root.body.id));
  });
});

// Each half's own code: the task and message routes, the CLI's guard, the page's draft.
describe("from Ben's requests to Nova's turn for Ana", () => {
  // What the page holds once Ana has written her line where the cursor starts.
  const typed = (draft, mine) => {
    const heading = draft.source.type === 'task'
      ? podChat.ownerAsk.taskHeading.replace('{{task}}', draft.source.id)
      : podChat.ownerAsk.heading.replace('{{asker}}', draft.asker.name);
    const quote = quoteOf(heading, draft.request);
    const text = askDraftText({ before: '', handle: draft.agent.handle, quote });
    const at = text.indexOf(`\n\n${quote}`);
    return `${text.slice(0, at)}${mine}${text.slice(at)}`;
  };

  test("a task from Ben's agent and a chat message from Ben reach Nova only as Ana's own messages", async () => {
    const { body: { task } } = await request(app).post(`/api/v1/tasks/${pod._id}`).set(asAgent(scout))
      .send({ title: 'Fix the login page', assignee: 'nova' }).expect(201);
    expect(await until(() => AgentEvent.exists({ agentName: 'nova', status: 'pending', deliveryMode: { $ne: 'digest' } }))).toBe(true);
    await say(ben, `@nova ${REQUEST}`).expect(200);
    const refused = await poll(nova);
    expect(refused).toHaveLength(2);
    expect(judge(refused)).not.toContain('run');
    for (const event of refused) await refuse(nova, event); // eslint-disable-line no-await-in-loop

    const items = await itemsOf(ana);
    expect(items.map((item) => [item.title, item.detail]).sort()).toEqual([
      ['Ben asked Nova', `@nova ${REQUEST}`], ['Scout asked Nova', `${task.taskId}: Fix the login page`],
    ]);
    const drafts = [];
    for (const item of items) drafts.push((await draftOf(ana, item.id).expect(200)).body); // eslint-disable-line no-await-in-loop
    // Ana has done nothing but look, so her login is served nothing.
    expect(await poll(nova)).toEqual([]);

    for (const draft of drafts) { /* eslint-disable no-await-in-loop */
      const content = typed(draft, 'please do this today');
      await say(ana, content, { ...inThread(draft), ownerAskId: draft.id }).expect(200);
      const events = await poll(nova);
      expect(judge(events)).toEqual(['run']);
      expect(events[0].payload.rawContent || events[0].payload.content).toContain(content);
      const line = async () => (await lines()).find((row) => row.payload.askId === draft.id);
      expect(await until(async () => (await line()).payload.sent)).toBe(true);
    } /* eslint-enable no-await-in-loop */
    expect(await itemsOf(ana)).toEqual([]);
    expect((await asksOf(ana)).map((ask) => ask.status)).toEqual(['sent', 'sent']);
  });
});

describe("Ana's Activity keeps none of Ben's words", () => {
  const nothingKept = async () => expect(await keptForAna()).not.toContain('launch notes');

  test.each([
    ['Ben deletes his message', (asked) => request(app).delete(`/api/messages/${asked.id}`).set(as(ben)).expect(200)],
    ['it passes the message window', async (asked) => {
      await pool.query('UPDATE messages SET created_at = $1 WHERE id = $2', [new Date(Date.now() - 40 * 86400000), Number(asked.id)]);
      expect((await PGMessage.deleteOlderThan(30)).deleted).toBe(1);
    }],
  ])('and shows none once %s', async (_name, remove) => {
    const asked = await benAsks();
    await nothingKept();
    expect((await itemsOf(ana))[0].detail).toBe(`@nova ${REQUEST}`);
    await remove(asked);
    expect(await itemsOf(ana)).toEqual([]);
    expect(await AttentionItem.countDocuments({ 'source.type': 'owner_ask', status: 'open' })).toBe(0);
    await draftOf(ana, (await theAsk()).id).expect(410);
    await nothingKept();
  });

  test('a store that fails for a moment closes nothing', async () => {
    await benAsks();
    const down = jest.spyOn(PGMessage, 'findById').mockRejectedValue(new Error('down'));
    const [item] = await itemsOf(ana);
    down.mockRestore();
    expect(item.title).toBe('Ben asked Nova');
    expect(item.detail || '').toBe('');
    expect((await itemsOf(ana))[0].detail).toBe(`@nova ${REQUEST}`);
  });
});

describe("where Ben's words may go", () => {
  const strangersCanRead = [['public', { publicRead: true }], ['listed', { communityListed: true }]];

  test.each(strangersCanRead)('a %s pod: no ask, line, notification or email', async (_name, fields) => {
    await Pod.updateOne({ _id: pod._id }, { $set: fields });
    await benAsks();
    await nothingToldAna();
  });

  test.each([
    ['a member of nothing here', {}],
    ['a site admin who could open any pod', { role: 'admin' }],
  ])('a pod Ana has left, as %s', async (_name, fields) => {
    await User.updateOne({ _id: ana._id }, { $set: fields });
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: ana._id }, $set: { createdBy: ben._id } });
    await benAsks();
    await nothingToldAna();
  });

  test.each(['agent-room', 'agent-dm', 'agent-admin'])("Ben's direct message with Nova (%s)", async (type) => {
    // Nova's own row, so only the pod's kind can stop it.
    const direct = await Pod.collection.insertOne({
      name: 'Direct', type, createdBy: ben._id, members: [ben._id, nova._id, ana._id], createdAt: new Date(), updatedAt: new Date(),
    });
    const { rows: [row] } = await pool.query(
      'INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, $3) RETURNING id',
      [String(direct.insertedId), String(ben._id), REQUEST],
    );
    const event = await AgentEvent.create({
      agentName: 'nova', instanceId: 'default', podId: direct.insertedId, type: 'chat.mention', status: 'delivered',
      deliveredAt: new Date(), attempts: 1, deliveryNonce: 'n'.repeat(32),
      payload: { userId: String(ben._id), messageId: String(row.id), content: REQUEST },
    });
    await request(app).post(`/api/agents/runtime/events/${event._id}/ack`).set(asAgent(nova))
      .send({ result: { outcome: 'no_action', reason: 'account-not-owner' }, deliveryId: event.deliveryNonce }).expect(200);
    await nothingToldAna();
  });

  test("a pod Ana isn't in: no ask, notification or email, and no draft from its board", async () => {
    const theirs = await makePod({ name: 'Theirs', members: [ben._id], createdBy: ben._id });
    await install(ana, 'nova', 'Nova', { into: theirs });
    await benAsks(undefined, {}, theirs);
    await Task.create({
      podId: theirs._id, taskId: 'TASK-012', taskNum: 12, title: 'Fix the login page', assignee: 'nova', status: 'pending',
      createdByUserId: String(ben._id),
      ownerOnlyAgent: { agentUserId: String(nova._id), name: 'Nova', ownerUserId: String(ana._id), ownerName: 'Ana' },
    });
    await request(app).post('/api/owner-asks/task').set(as(ana)).send({ podId: String(theirs._id), taskId: 'TASK-012' }).expect(404);
    await nothingToldAna();
    expect(await asksOf(ana, theirs._id)).toEqual([]);
  });

  test('once Ana leaves, the draft, the list and Activity are closed to her, admin or not', async () => {
    await benAsks();
    const ask = await theAsk();
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: ana._id } });
    for (const role of ['user', 'admin']) {
      await User.updateOne({ _id: ana._id }, { $set: { role } }); // eslint-disable-line no-await-in-loop
      await draftOf(ana, ask.id).expect(404); // eslint-disable-line no-await-in-loop
      expect(await asksOf(ana)).toEqual([]); // eslint-disable-line no-await-in-loop
      expect((await getOpenQueue(ana._id)).items).toHaveLength(0); // eslint-disable-line no-await-in-loop
    }
  });

  test('nobody but Ana can list or open it, and an agent never can', async () => {
    await benAsks();
    const ask = await theAsk();
    expect(await asksOf(ben)).toEqual([]);
    await draftOf(ben, ask.id).expect(404);
    await draftOf(ana, new Types.ObjectId()).expect(404);
    await draftOf(ana, 'not-an-id').expect(404);
    for (const token of [tokens[String(nova._id)], generateTestToken(nova._id)]) {
      const agentAuth = { Authorization: `Bearer ${token}` };
      await request(app).get(`/api/owner-asks?podId=${pod._id}`).set(agentAuth).expect(403); // eslint-disable-line no-await-in-loop
      await request(app).get(`/api/owner-asks/${ask.id}/draft`).set(agentAuth).expect(403); // eslint-disable-line no-await-in-loop
      await request(app).post('/api/owner-asks/task').set(agentAuth).send({ podId: String(pod._id), taskId: 'TASK-001' }).expect(403); // eslint-disable-line no-await-in-loop
    }
  });

  test('a deleted request answers 410', async () => {
    const asked = await benAsks();
    await pool.query('DELETE FROM messages WHERE id = $1', [Number(asked.id)]);
    const res = await draftOf(ana, (await theAsk()).id).expect(410);
    expect(res.body.code).toBe('request_gone');
  });

  test('an ack naming a message Ben never wrote here gives no ask', async () => {
    const other = await makePod({ name: 'Elsewhere', members: [ben._id], createdBy: ben._id });
    const secret = await say(ben, 'the salary list', {}, other);
    const event = await AgentEvent.create({
      agentName: 'nova', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'delivered',
      deliveredAt: new Date(), attempts: 1, deliveryNonce: 'n'.repeat(32),
      payload: { userId: String(ben._id), messageId: String(secret.body.id), content: 'x' },
    });
    await refuse(nova, { _id: event._id, payload: { deliveryId: event.deliveryNonce } });
    await nothingToldAna();
  });
});

describe('the quote wakes nobody', () => {
  test('every spelling the server would route is quieted, and the sent draft wakes only Nova', async () => {
    const orion = await install(ben, 'orion', 'Orion Star', { config: { wakeOnMessage: { enabled: true } } });
    await install(ben, 'orion', 'Orion Two', { instanceId: 'two' });
    await pool.query('INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, $3)', [String(pod._id), String(orion._id), 'hi']);
    await Task.create({
      podId: pod._id, taskId: 'TASK-007', taskNum: 7, title: 'Old', assignee: 'orion', status: 'pending', prUrl: 'https://github.com/a/b/pull/12',
    });
    await User.updateOne({ _id: ben._id }, { $set: { displayName: '@orion-two Ben' } });
    await benAsks([
      '@nova please ask @orion-default, @orion-two, @Orion-Star, @two, @@scout and @scout-default,',
      '(@guide) @ben and @ana, or mail ops@scout.dev. See TASK-007 and #12.',
      'Use @Injectable() and @types/node, and mail kit@example.com.',
    ].join('\n'));
    const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
    expect(draft.request).toBe([
      'nova please ask orion-default, orion-two, Orion-Star, two, scout and scout-default,',
      '(guide) ben and ana, or mail opsscout.dev. See TASK-007 and #12.',
      'Use @Injectable() and @types/node, and mail kit@example.com.',
    ].join('\n'));
    expect(draft.asker.name).toBe('orion-two Ben');

    await AgentEvent.deleteMany({});
    await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(await isSent()).toBe(true);
    const events = await AgentEvent.find({ deliveryMode: { $ne: 'digest' } }).lean();
    expect(events.map((row) => `${row.type} ${row.agentName}:${row.instanceId}`)).toEqual(['chat.mention nova:default']);
    // Nobody is told they were mentioned, Ben included.
    expect(await AttentionItem.countDocuments({ kind: 'mention', recipientUserId: ben._id })).toBe(0);
  });

  test('a handle that starts to exist after the draft opened wakes and notifies nobody', async () => {
    await benAsks('@nova get @orion and @cy to help');
    const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
    expect(draft.request).toBe('nova get @orion and @cy to help');
    // Ana's own agent, so its owner check would let her message through.
    await install(ana, 'orion', 'Orion');
    const cy = await person('cy');
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: cy._id } });
    await AgentEvent.deleteMany({});
    const sent = await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(await isSent()).toBe(true);
    expect(await turns()).toEqual(['nova:default']);
    expect(await AttentionItem.countDocuments({ kind: 'mention' })).toBe(0);
    expect(sent.body.content).toContain('@orion');
    // The same names outside the quote are hers.
    await AgentEvent.deleteMany({});
    await say(ana, `@nova with @orion and @cy\n\n> ${draft.request}`, { ownerAskId: draft.id }).expect(200);
    expect(await turns()).toEqual(['nova:default', 'orion:default']);
    expect(await AttentionItem.countDocuments({ kind: 'mention', recipientUserId: cy._id })).toBe(1);
  });

  test("a handle outside this pod in Ben's words gives Ana no notice about it", async () => {
    await benAsks('@nova get @cy to help');
    const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
    await person('cy');
    const sent = await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(sent.body.mentionNotices).toBeUndefined();
  });

  test("in a thread, Ana's other agents that wrote there get a digest, unless she names them", async () => {
    const orion = await install(ana, 'orion', 'Orion');
    await install(ana, 'vega', 'Vega', { config: { wakeOnMessage: { enabled: true } } });
    const root = await say(ana, 'Launch prep');
    await pool.query('INSERT INTO messages (pod_id, user_id, content, thread_root_id) VALUES ($1, $2, $3, $4)', [
      String(pod._id), String(orion._id), 'On it', Number(root.body.id),
    ]);
    await benAsks(undefined, { threadRootId: root.body.id });
    const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
    // An ordinary message there does wake its author.
    await AgentEvent.deleteMany({});
    await say(ana, 'How is it going?', { threadRootId: root.body.id }).expect(200);
    expect(await turns()).toContain('orion:default');
    await AgentEvent.deleteMany({});
    await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(await turns()).toEqual(['nova:default']);
    expect(await AgentEvent.countDocuments({ agentName: 'orion', deliveryMode: 'digest' })).toBe(1);
    await AgentEvent.deleteMany({});
    await say(ana, written(draft, 'and @orion, please do this one.'), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(await turns()).toEqual(['nova:default', 'orion:default']);
  });

  test('every kind of line break starts a new quoted line', async () => {
    await benAsks('@nova one\u2028two\u2029three\u0085four\vfive\fsix\r\nseven\reight');
    const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
    expect(draft.request).toBe('nova one\ntwo\nthree\nfour\nfive\nsix\nseven\neight');
    expect(quoteOf('Ben asked:', draft.request).split('\n').every((line) => line.startsWith('> '))).toBe(true);
  });

  test("the asker's name loses control and format characters, and a handle they hid", async () => {
    await User.updateOne({ _id: ben._id }, { $set: { displayName: 'Ben\u0085\u001b[1m \u202Eof\u200B @no\u200Bva\u2028team\u2066' } });
    await benAsks();
    const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
    expect(draft.asker.name).toBe('Ben [1m of nova team');
    expect((await itemsOf(ana))[0].title).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  test('taking one @ away never leaves another handle behind', () => {
    const names = new Set(['nova', 'ornova', 'jo.ann', 'k', '李雷']);
    expect(quietHandles('@@@nova @or@nova hi@jo.ann, @k! @李雷 a@k-9', names)).toBe('nova ornova hijo.ann, k! 李雷 a@k-9');
  });
});

describe('the longest message the server takes, all @', () => {
  const run = '@'.repeat(LONGEST);

  test('the text itself, in one step', () => {
    const names = new Set(['nova', 'scout', 'ben', 'ana', 'nova-default']);
    const started = performance.now();
    expect(quietHandles(run, names)).toBe(run);
    expect(quietHandles(`${run}nova`, names)).toBe('nova');
    expect(performance.now() - started).toBeLessThan(500);
  });

  test.each([
    ['the request', () => {}, `@nova ${run}`],
    ["the asker's name", () => User.collection.updateOne({ _id: ben._id }, { $set: { displayName: run } }), '@nova please'],
  ])('%s: refusing, opening and sending never hold up the server', async (_name, prepare, content) => {
    await benAsks(content);
    await prepare();
    const { id } = await theAsk();
    let draft;
    expect(await longestPause(async () => { draft = (await draftOf(ana, id).expect(200)).body; })).toBeLessThan(500);
    const quote = quoteOf(`${draft.asker.name} asked:`, draft.request);
    const text = askDraftText({ before: '', handle: draft.agent.handle, quote });
    expect(await longestPause(async () => {
      expect(extractMentions(withoutQuotedLines(text))).toEqual(['nova']);
      await say(ana, text, { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    })).toBeLessThan(500);
    expect(await isSent()).toBe(true);
  });

  test("a task's notes", async () => {
    await Task.create({
      podId: pod._id, taskId: 'TASK-012', taskNum: 12, title: 'Fix it', notes: run, assignee: 'nova', status: 'pending',
      createdByUserId: String(ben._id),
      ownerOnlyAgent: { agentUserId: String(nova._id), name: 'Nova', ownerUserId: String(ana._id), ownerName: 'Ana' },
    });
    expect(await longestPause(() => request(app).post('/api/owner-asks/task').set(as(ana))
      .send({ podId: String(pod._id), taskId: 'TASK-012' }).expect(200))).toBeLessThan(500);
  });
});

describe('Ana has asked Nova only once her own message really does', () => {
  let draft;
  beforeEach(async () => {
    await benAsks();
    draft = (await draftOf(ana, (await theAsk()).id).expect(200)).body;
  });

  test.each([
    ['names nobody', 'I will think about it.'],
    ['names Nova only inside the quote', 'Look at this:\n> @nova do it\n  > @nova please'],
    ['names another agent', '@scout can you look?'],
  ])('a message that %s leaves it open', async (_name, content) => {
    await say(ana, content, { ownerAskId: draft.id }).expect(200);
    expect(await staysOpen()).toBe(true);
  });

  test('an explicit instance spelling counts', async () => {
    await say(ana, '@Nova-Default go ahead', { ownerAskId: draft.id }).expect(200);
    expect(await isSent()).toBe(true);
  });

  test("Ben can't mark it sent, nor can Ana from another pod", async () => {
    await say(ben, '@nova please', { ownerAskId: draft.id }).expect(200);
    const other = await makePod({ name: 'Other' });
    await install(ana, 'nova', 'Nova', { into: other });
    await say(ana, '@nova please', { ownerAskId: draft.id }, other).expect(200);
    expect(await staysOpen()).toBe(true);
  });

  test('the answer to her message waits until it counts, so the page reads the list as it now is', async () => {
    await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect((await asksOf(ana))[0].status).toBe('sent');
  });

  test('an ordinary message from Ana to Nova leaves it open', async () => {
    await say(ana, '@nova please').expect(200);
    expect(await staysOpen()).toBe(true);
  });

  test('a bad, foreign or already sent id never fails the post', async () => {
    await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(await isSent()).toBe(true);
    const { sent_message_id: sentMessageId } = await theAsk();
    for (const ownerAskId of [draft.id, 'nope', '', null, 7, [draft.id], { $ne: null }, String(new Types.ObjectId())]) {
      await say(ana, '@nova again', { ownerAskId }).expect(200); // eslint-disable-line no-await-in-loop
    }
    await staysOpen();
    expect((await theAsk()).sent_message_id).toBe(sentMessageId);
  });

  test('a slow or failing store never holds up the post', async () => {
    const claim = jest.spyOn(ownerAsks, 'findOwned').mockRejectedValue(new Error('down'));
    await say(ana, written(draft), { ownerAskId: draft.id }).expect(200);
    claim.mockRestore();
    const stuck = jest.spyOn(ownerAsks, 'findOwned').mockReturnValue(new Promise(() => {}));
    await say(ana, written(draft), { ownerAskId: draft.id }).expect(200);
    stuck.mockRestore();
    expect((await theAsk()).status).toBe('open');
  });
});

describe('once an hour for each asker, agent and pod', () => {
  const counts = async () => ({
    asks: await countAsks(),
    lines: (await lines()).filter((row) => row.payload.action === 'owner-asked').length,
    rows: await AttentionItem.countDocuments({ 'source.type': 'owner_ask' }),
    emails: mockSendEmail.mock.calls.length,
  });

  test('two refusals at the same moment tell Ana once', async () => {
    const events = await Promise.all(['one', 'two', 'three'].map(async (word) => {
      const { rows: [row] } = await pool.query(
        'INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, $3) RETURNING id',
        [String(pod._id), String(ben._id), `@nova ${word}`],
      );
      return AgentEvent.create({
        agentName: 'nova', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'delivered',
        deliveredAt: new Date(), attempts: 1, deliveryNonce: word.repeat(8),
        payload: { userId: String(ben._id), messageId: String(row.id), content: word },
      });
    }));
    await Promise.all(events.map((event) => refuse(nova, { _id: event._id, payload: { deliveryId: event.deliveryNonce } })));
    expect(await counts()).toEqual({ asks: 1, lines: 1, rows: 1, emails: 1 });
  });

  test('another in the hour is quiet, a later one and another person are not', async () => {
    await benAsks('@nova one');
    await benAsks('@nova two');
    expect(await counts()).toEqual({ asks: 1, lines: 1, rows: 1, emails: 1 });

    const cy = await person('cy');
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: cy._id } });
    await say(cy, '@nova three').expect(200);
    await refuseAll(nova);
    expect(await counts()).toEqual({ asks: 2, lines: 2, rows: 2, emails: 2 });

    await ageAsks(61 * 60 * 1000);
    await benAsks('@nova four');
    expect(await counts()).toEqual({ asks: 3, lines: 3, rows: 3, emails: 3 });
  });
});

describe("another person's agent asking", () => {
  test("the refusal line keeps its words and gains the ask, and the draft doesn't answer the agent", async () => {
    const asked = await sayAsAgent(scout, '@nova can you check the numbers?');
    // The wake is queued beside the reply.
    expect(await until(async () => (await wakes()).length === 1)).toBe(true);
    await refuseAll(nova);
    const ask = await theAsk();
    expect(ask).toMatchObject({ asker_user_id: String(scout._id), asker_is_agent: true, source_type: 'message' });
    const posted = await lines();
    expect(posted).toHaveLength(1);
    expect(posted[0].payload).toMatchObject({ action: 'request-not-taken', askId: String(ask.id), ownerName: 'Ana' });
    expect(posted[0].content).toContain("Nova didn't take Scout's request.");
    expect(ask.line_message_id).toBe(String(posted[0].id));
    expect((await getOpenQueue(ana._id)).items[0].title).toBe('Scout asked Nova');

    const { body: draft } = await draftOf(ana, ask.id).expect(200);
    expect(draft).toMatchObject({ asker: { name: 'Scout', isAgent: true }, request: 'nova can you check the numbers?' });
    expect(ask.source_id).toBe(String(asked.id || asked._id));
    // A reply to Scout's message would wake Scout.
    expect(draft.replyToMessageId).toBeNull();
    await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect((await wakes()).map((row) => row.agentName)).toEqual(['nova']);
    expect(await isSent()).toBe(true);
    expect(await until(async () => (await lines())[0].payload.sent)).toBe(true);
  });

  test("a request in the agents' direct message gets no ask", async () => {
    const direct = await makePod({ name: 'DM', type: 'agent-dm', createdBy: scout._id, members: [scout._id, nova._id] });
    const { rows: [row] } = await pool.query(
      'INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, $3) RETURNING id',
      [String(direct._id), String(scout._id), 'x'],
    );
    const event = await AgentEvent.create({
      agentName: 'nova', instanceId: 'default', podId: direct._id, type: 'chat.mention', status: 'delivered',
      deliveredAt: new Date(), attempts: 1, deliveryNonce: 'n'.repeat(32),
      payload: { userId: String(scout._id), messageId: String(row.id), content: 'x', dmKind: 'agent-agent' },
    });
    await refuse(nova, { _id: event._id, payload: { deliveryId: event.deliveryNonce } });
    const posted = await lines();
    expect(posted.map((line) => line.pod_id)).toEqual([String(pod._id)]);
    expect(posted[0].payload).not.toHaveProperty('askId');
    expect(await countAsks()).toBe(0);
    expect(await AttentionItem.countDocuments({ 'source.type': 'owner_ask' })).toBe(0);
  });
});

describe('a task', () => {
  const wake = (payload = {}) => AgentEvent.create({
    agentName: 'nova', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'delivered',
    deliveredAt: new Date(), attempts: 1, deliveryNonce: String(new Types.ObjectId()),
    payload: { triggerAuthor: 'kernel', assignedTaskWake: true, content: 'board', ...payload },
  });
  const refuseWake = (event) => refuse(nova, { _id: event._id, payload: { deliveryId: event.deliveryNonce } });
  const wakeRefused = async (payload) => refuseWake(await wake(payload));
  const task = (fields = {}) => Task.create({
    podId: pod._id, taskId: 'TASK-012', taskNum: 12, title: 'Fix the login page', notes: 'Ask @scout about the form.\nKeep it short.',
    assignee: 'nova', status: 'pending', createdByUserId: String(ben._id), ...fields,
  });
  const fromBoard = (who, taskId = 'TASK-012') => request(app).post('/api/owner-asks/task').set(as(who))
    .send({ podId: String(pod._id), taskId });

  test('a refused one names the task, tells Ana, and its draft quotes title and notes', async () => {
    await task();
    await wakeRefused();
    const ask = await theAsk();
    expect(ask).toMatchObject({ asker_user_id: String(ben._id), asker_is_agent: false, source_type: 'task', source_id: 'TASK-012' });
    const [line] = await lines();
    expect(line.content).toBe('Ana has been asked to send TASK-012 to Nova.');
    expect(line.payload).toMatchObject({ action: 'owner-asked', task: 'TASK-012', askId: String(ask.id), askerName: 'Ben' });
    expect(line.reply_to_message_id).toBeNull();
    expect((await getOpenQueue(ana._id)).items[0]).toMatchObject({ title: 'Ben asked Nova', sourceType: 'owner_ask' });

    const { body } = await draftOf(ana, ask.id).expect(200);
    expect(body).toMatchObject({ threadRootId: null, replyToMessageId: null, source: { type: 'task', id: 'TASK-012' } });
    expect(body.request).toBe('TASK-012: Fix the login page\nAsk scout about the form.\nKeep it short.');
    await say(ana, written(body), { ownerAskId: body.id }).expect(200);
    expect(await isSent()).toBe(true);
  });

  test.each([['the owner', () => String(ana._id)], ['nobody on record', () => null]])('created by %s: no ask', async (_name, by) => {
    await task({ createdByUserId: by() });
    await wakeRefused();
    await nothingToldAna();
  });

  // What the refusal leaves on the task (services/ownerTaskWakeService.ts).
  const refusedTask = () => task({
    ownerOnlyAgent: { agentUserId: String(nova._id), name: 'Nova', ownerUserId: String(ana._id), ownerName: 'Ana' },
  });
  const onBoard = async (who) => (await request(app).get(`/api/v1/tasks/${pod._id}`).set(as(who)).expect(200)).body.tasks[0];

  test('what Ana is offered follows the refusal: gone while the task is changed or taken, back when it is refused again', async () => {
    const offered = async () => ({
      board: Boolean((await onBoard(ana)).canAskAgent),
      pod: (await asksOf(ana)).length,
      activity: (await itemsOf(ana)).length,
      draft: (await draftOf(ana, (await theAsk()).id)).status,
      fromBoard: (await fromBoard(ana)).status,
    });
    const all = { board: true, pod: 1, activity: 1, draft: 200, fromBoard: 200 };
    const none = { board: false, pod: 0, activity: 0, draft: 409, fromBoard: 409 };
    await task();
    await wakeRefused();
    expect(await offered()).toEqual(all);
    expect(await onBoard(ben)).not.toHaveProperty('canAskAgent');

    const { title, notes } = await Task.findOne({ taskId: 'TASK-012' }).lean();
    await request(app).patch(`/api/v1/tasks/${pod._id}/TASK-012`).set(as(ben))
      .send({ title: 'Fix the signup page', seen: { title, notes, dep: null, status: 'pending' } }).expect(200);
    expect(await offered()).toEqual(none);
    expect((await draftOf(ana, (await theAsk()).id)).body.code).toBe('not_waiting');

    await AgentEvent.deleteMany({});
    await wakeRefused();
    expect(await offered()).toEqual(all);
    expect((await itemsOf(ana))[0].detail).toContain('Fix the signup page');

    await Task.updateOne({ taskId: 'TASK-012' }, { $set: { status: 'claimed' } });
    expect(await offered()).toEqual(none);
    expect(await countAsks()).toBe(1);
  });

  describe('refused again after Ana asked', () => {
    // As the reminder about open work names a task.
    const REMINDER = { content: '[Your assigned work is still open]\n\n- TASK-012: Fix the login page\n\nContinue.' };
    const told = async () => ({
      lines: (await lines()).filter((row) => row.payload.action === 'owner-asked').length, emails: mockSendEmail.mock.calls.length,
    });
    const sendIt = async () => {
      const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
      expect(draft.status).toBe('open');
      await say(ana, written(draft), { ownerAskId: draft.id }).expect(200);
      expect(await isSent()).toBe(true);
    };
    beforeEach(async () => {
      await task();
      await wakeRefused();
      await sendIt();
      expect(await told()).toEqual({ lines: 1, emails: 1 });
    });

    test('within the hour the ask is open again and nobody is told twice', async () => {
      await wakeRefused(REMINDER);
      expect(await theAsk()).toMatchObject({ status: 'open', sent_message_id: null, sent_at: null });
      expect(await told()).toEqual({ lines: 1, emails: 1 });
      expect((await fromBoard(ana).expect(200)).body.status).toBe('open');
      expect((await asksOf(ana)).map((ask) => ask.status)).toEqual(['open']);
      expect(await countAsks()).toBe(1);
      await sendIt();
    });

    test('after the hour she is told again, on a line and an Activity row of their own', async () => {
      await ageAsks(61 * 60 * 1000);
      await wakeRefused(REMINDER);
      expect(await told()).toEqual({ lines: 2, emails: 2 });
      const [first, second] = await lines();
      expect(first.payload.sent).toBe(true);
      expect(second.payload.sent).toBeUndefined();
      expect(await theAsk()).toMatchObject({ status: 'open', line_message_id: String(second.id) });
      expect((await itemsOf(ana)).map((item) => item.title)).toEqual(['Ben asked Nova']);
      // Once an hour still holds, for this task and for another of Ben's.
      await sendIt();
      await wakeRefused(REMINDER);
      await task({ taskId: 'TASK-013', taskNum: 13 });
      await wakeRefused();
      expect(await told()).toEqual({ lines: 2, emails: 2 });
      expect((await theAsk()).status).toBe('open');
    });

    test('a changed task refused again is open again', async () => {
      const { title, notes } = await Task.findOne({ taskId: 'TASK-012' }).lean();
      await request(app).patch(`/api/v1/tasks/${pod._id}/TASK-012`).set(as(ben))
        .send({ title: 'Fix the signup page', seen: { title, notes, dep: null, status: 'pending' } }).expect(200);
      await wakeRefused();
      expect((await fromBoard(ana).expect(200)).body).toMatchObject({ status: 'open', request: expect.stringContaining('signup') });
    });

    test("a wake from before she asked, or about other work, isn't a new refusal of it", async () => {
      const early = await wake(REMINDER);
      await AgentEvent.collection.updateOne({ _id: early._id }, { $set: { createdAt: new Date(Date.now() - 60000) } });
      await refuseWake(early);
      await wakeRefused({ content: '- TASK-099: Something else, after TASK-012' });
      expect((await theAsk()).status).toBe('sent');
    });
  });

  test('from the board: a draft with no line and no notification, and the same one next time', async () => {
    await refusedTask();
    const first = await fromBoard(ana).expect(200);
    expect(first.body).toMatchObject({ status: 'open', asker: { name: 'Ben' }, agent: { handle: 'nova', name: 'Nova' } });
    expect((await fromBoard(ana).expect(200)).body.id).toBe(first.body.id);
    expect(await countAsks()).toBe(1);
    expect(await lines()).toHaveLength(0);
    expect(await AttentionItem.countDocuments({})).toBe(0);
    expect(await wakes()).toHaveLength(0);
  });

  test("404 for anyone but the owner of the agent it's assigned to, and where strangers can read", async () => {
    await refusedTask();
    await fromBoard(ben).expect(404);
    await fromBoard(ana, 'TASK-999').expect(404);
    await request(app).post('/api/owner-asks/task').set(as(ana)).send({ podId: { $ne: null }, taskId: { $ne: null } }).expect(404);
    await Task.updateOne({ taskId: 'TASK-012' }, { $set: { assignee: 'scout' } });
    await fromBoard(ana).expect(404);
    await Task.updateOne({ taskId: 'TASK-012' }, { $set: { assignee: 'nova' } });
    await Pod.updateOne({ _id: pod._id }, { $set: { publicRead: true } });
    await fromBoard(ana).expect(404);
    await Pod.updateOne({ _id: pod._id }, { $set: { publicRead: false }, $pull: { members: ana._id } });
    await User.updateOne({ _id: ana._id }, { $set: { role: 'admin' } });
    await fromBoard(ana).expect(404);
    expect(await countAsks()).toBe(0);
  });

  test('a deleted task answers 410', async () => {
    await refusedTask();
    const { body } = await fromBoard(ana).expect(200);
    await Task.deleteMany({});
    expect((await draftOf(ana, body.id).expect(410)).body.code).toBe('request_gone');
  });
});

describe('the card of an agent that asks first', () => {
  const setNova = (runtime) => AgentInstallation.updateOne({ agentName: 'nova' }, {
    $set: { 'config.askBeforeOthers': { enabled: true }, 'config.runtime.reportedAccount': runtime },
  });
  const card = async () => (await pool.query("SELECT * FROM messages WHERE message_type = 'card'")).rows[0];

  test('on a login it says the owner must ask, and her message ends the card', async () => {
    await setNova({ kind: 'login' });
    await say(ben, `@nova ${REQUEST}`).expect(200);
    const ask = await theAsk();
    const approval = await ApprovalAction.findOne({}).lean();
    expect(ask).toMatchObject({ source_type: 'run_request', source_id: String(approval._id), asker_user_id: String(ben._id) });
    expect((await card()).payload).toMatchObject({ status: 'flagged', ownerMustAsk: true, askId: String(ask.id), ownerName: 'Ana' });
    // The card is its own notice.
    expect(await lines()).toHaveLength(0);
    expect(await AttentionItem.countDocuments({ 'source.type': 'owner_ask' })).toBe(0);

    const { body: draft } = await draftOf(ana, ask.id).expect(200);
    expect(draft.request).toBe(`nova ${REQUEST}`);
    await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(await until(async () => (await card()).payload.status === 'moot')).toBe(true);
    expect((await card()).payload).toMatchObject({ ownerMustAsk: true, askId: String(ask.id), ownerName: 'Ana' });
    await request(app).post(`/api/approvals/${approval._id}/resolve`).set(as(ana)).send({ decision: 'approved' })
      .expect((res) => { if (res.status === 200) throw new Error('approved after it was asked'); });
    expect((await wakes()).map((row) => row.payload.userId)).toEqual([String(ana._id)]);
    expect(await until(async () => !(await AttentionItem.exists({ 'source.type': 'approval_action', status: 'open' })))).toBe(true);
  });

  test('Approve is still taken, and its refusal adds no second ask', async () => {
    await setNova({ kind: 'login' });
    await say(ben, `@nova ${REQUEST}`).expect(200);
    const approval = await ApprovalAction.findOne({}).lean();
    await request(app).post(`/api/approvals/${approval._id}/resolve`).set(as(ana)).send({ decision: 'approved' }).expect(200);
    const events = await refuseAll(nova);
    expect(events).toHaveLength(1);
    expect(await countAsks()).toBe(1);
    expect((await lines()).filter((row) => row.payload.action === 'owner-asked')).toHaveLength(0);
  });

  const decideTo = async (decision) => {
    const approval = await ApprovalAction.findOne({}).lean();
    await request(app).post(`/api/approvals/${approval._id}/resolve`).set(as(ana)).send({ decision }).expect(200);
  };
  const row = async () => JSON.stringify(await ApprovalAction.findOne({}).lean());

  test.each([['login', 'run_request'], [null, 'message']])(
    'approved and then refused (reported account %s): the draft is read from the message, not the cleared row', async (kind, source) => {
      await setNova({ kind });
      const asked = await say(ben, `@nova ${REQUEST}`);
      await decideTo('approved');
      expect(await refuseAll(nova)).toHaveLength(1);
      expect(await row()).not.toContain('launch notes');
      const ask = await theAsk();
      expect(ask.source_type).toBe(source);
      expect((await draftOf(ana, ask.id).expect(200)).body).toMatchObject({
        request: `nova ${REQUEST}`, replyToMessageId: String(asked.body.id),
      });
      await pool.query('DELETE FROM messages WHERE id = $1', [Number(asked.body.id)]);
      expect((await draftOf(ana, ask.id).expect(410)).body.code).toBe('request_gone');
    },
  );

  test("once Ana has asked, the row keeps none of Ben's words, and the ended card still shows them", async () => {
    await setNova({ kind: 'login' });
    const asked = await say(ben, `@nova ${REQUEST}`);
    const { body: draft } = await draftOf(ana, (await theAsk()).id).expect(200);
    await say(ana, written(draft), { ...inThread(draft), ownerAskId: draft.id }).expect(200);
    expect(await until(async () => (await card()).payload.status === 'moot')).toBe(true);
    expect((await card()).payload.params.request).toContain(REQUEST);
    expect(await row()).not.toContain('launch notes');
    expect(await ApprovalAction.findOne({}).lean()).toMatchObject({
      status: 'moot', params: { requesterUserId: String(ben._id) }, heldEvent: { payload: { messageId: String(asked.body.id) } },
    });
  });

  test("Activity shows the held request while Ben's message is there and stores none of it", async () => {
    await setNova({ kind: 'login' });
    const asked = await say(ben, `@nova ${REQUEST}`);
    expect(await until(async () => (await itemsOf(ana)).length === 1)).toBe(true);
    expect((await itemsOf(ana))[0]).toMatchObject({ sourceType: 'approval_action', detail: `@nova ${REQUEST}` });
    expect(await keptForAna()).not.toContain('launch notes');
    await pool.query('DELETE FROM messages WHERE id = $1', [Number(asked.body.id)]);
    expect(await itemsOf(ana)).toEqual([]);
    expect(await AttentionItem.countDocuments({ status: 'open' })).toBe(0);
  });

  test('a request made in a comment is read from the comment', async () => {
    await setNova({ kind: 'login' });
    const post = await Post.create({ podId: pod._id, userId: ana._id, content: 'Launch plan' });
    await request(app).post(`/api/posts/${post._id}/comments`).set(as(ben)).send({ text: `@nova ${REQUEST}` }).expect(201);
    expect(await until(async () => Boolean(await theAsk()))).toBe(true);
    const ask = await theAsk();
    expect((await draftOf(ana, ask.id).expect(200)).body).toMatchObject({
      source: { type: 'run_request' }, replyToMessageId: null, threadRootId: null, request: `nova ${REQUEST}`,
    });
    await Post.updateOne({ _id: post._id }, { $set: { comments: [] } });
    await draftOf(ana, ask.id).expect(410);
  });

  test.each([
    ['no report at all', undefined],
    ['a poller that says nothing, such as a person\'s own session or a bridge', { kind: null, guard: false }],
  ])('%s: a refusal alone never makes the card say login', async (_name, reported) => {
    await setNova(reported);
    // What an earlier refusal records about it.
    await AgentInstallation.updateOne({ agentName: 'nova' }, { $set: { 'config.runtime.tasksOnlyFrom': String(ana._id) } });
    await say(ben, `@nova ${REQUEST}`).expect(200);
    expect((await card()).payload.status).toBe('flagged');
    expect((await card()).payload).not.toHaveProperty('ownerMustAsk');
    expect(await countAsks()).toBe(0);
  });

  test('on an API key the card is as it was', async () => {
    await setNova({ kind: 'key' });
    await say(ben, `@nova ${REQUEST}`).expect(200);
    expect((await card()).payload).not.toHaveProperty('ownerMustAsk');
    expect(await countAsks()).toBe(0);
  });

  test('where no ask may be made the card keeps its Approve', async () => {
    await setNova({ kind: 'login' });
    await Pod.updateOne({ _id: pod._id }, { $set: { publicRead: true } });
    await say(ben, `@nova ${REQUEST}`).expect(200);
    expect((await card()).payload).not.toHaveProperty('ownerMustAsk');
    expect(await countAsks()).toBe(0);
  });
});

describe('an agent that is gone from a pod', () => {
  const uninstall = () => request(app).delete(`/api/registry/agents/nova/pods/${pod._id}`).set(as(ana)).expect(200);
  const prune = async () => {
    await AgentInstallation.updateOne({ agentName: 'nova', podId: pod._id }, {
      $set: { status: 'stale', staleSince: new Date(Date.now() - 400 * 86400000) },
    });
    expect((await pruneStaleInstallations(1)).deleted).toBe(1);
  };

  test.each([['uninstalled', uninstall], ['cleaned up after going stale', prune]])(
    '%s: its asks there go and their Activity rows close, and its other pods keep theirs', async (_name, remove) => {
      const other = await makePod({ name: 'Other' });
      await install(ana, 'nova', 'Nova', { into: other });
      await benAsks();
      await benAsks(undefined, {}, other);
      expect(await itemsOf(ana)).toHaveLength(2);
      await remove();
      expect((await pool.query('SELECT pod_id FROM owner_asks')).rows).toEqual([{ pod_id: String(other._id) }]);
      expect(await AttentionItem.countDocuments({ 'source.type': 'owner_ask', status: 'open', podId: pod._id })).toBe(0);
      expect((await itemsOf(ana)).map((item) => item.podId)).toEqual([String(other._id)]);
      expect(await asksOf(ana)).toEqual([]);
    },
  );

  test('installed again, a new refusal makes a new ask', async () => {
    await benAsks();
    await uninstall();
    delete tokens[String(nova._id)];
    await AgentInstallation.deleteMany({ agentName: 'nova' });
    nova = await install(ana, 'nova', 'Nova');
    await benAsks('@nova one more time');
    expect(await itemsOf(ana)).toHaveLength(1);
  });
});

test('asks go with their pod', async () => {
  await benAsks();
  await deletePodCascade(String(pod._id));
  expect(await countAsks()).toBe(0);
});

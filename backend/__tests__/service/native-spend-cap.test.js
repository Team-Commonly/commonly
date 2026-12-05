/**
 * F695 (ADR-023 A4): an opt-in daily spend cap per install. With
 * `spendCapUsdPerDay` set, a run stops before it starts once the agent's
 * priced spend for the UTC day has reached the cap, and stops before a model
 * call that would take it past the cap. The person who asked gets one line in
 * the pod, and the install's owner one Needs-you row a day. With no cap set,
 * nothing is counted and nothing changes.
 *
 * Real: memory Mongo, the message pipeline, the Needs-you rows, an HTTP model
 * boundary. Prices: deepseek-v4-flash at $0.30 per million input tokens.
 */
const http = require('http');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

jest.mock('../../models/pg/Message', () => ({ findByPodId: jest.fn().mockResolvedValue([]) }));
jest.mock('../../services/agentTypingService', () => ({
  emitAgentTypingStart: jest.fn(),
  emitAgentTypingStop: jest.fn(),
}));
jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../../services/installable/eventHandlers', () => ({ dispatch: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/starterTaskService', () => ({ completeFirstTaskOnAnswer: jest.fn() }));
jest.mock('../../services/agentComputerBroker', () => ({ agentComputerBroker: {}, agentComputerEnabled: false }));
jest.mock('../../services/needsYouEmailService', () => ({ sendNeedsYouEmail: jest.fn(async () => {}) }));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentRun = require('../../models/AgentRun');
const Message = require('../../models/Message');
const AttentionItem = require('../../models/AttentionItem');
const AgentMessageService = require('../../services/agentMessageService');
const agentAnswerService = require('../../services/agentAnswerService');
const { agentSpendForDay, SANDBOX_USD_PER_SECOND, WEB_SEARCH_USD } = require('../../services/spendAlarmService');
const { sendNeedsYouEmail } = require('../../services/needsYouEmailService');
const { getOpenQueue } = require('../../services/attentionItemService');
const {
  runAgent, forgetStopLines, HOSTED_RUN_FAILED_LINE, SPEND_CAP_LINE,
} = require('../../services/nativeRuntimeService');

let server;
let previousEnv;
let owner;
let other;
let seat;
let pod;
let elsewhere;
let requests;
let script;

const MODEL = 'deepseek-v4-flash';
// Input tokens that cost `usd` at $0.30 per million.
const promptFor = (usd) => Math.round((usd / 0.3) * 1_000_000);
const call = (id, name, args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const usage = (prompt, completion) => ({
  prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
});
const toolRound = (calls, prompt) => ({
  choices: [{ message: { role: 'assistant', content: null, tool_calls: calls } }], usage: usage(prompt, 0),
});
const textRound = (content, prompt) => ({
  choices: [{ message: { role: 'assistant', content } }], usage: usage(prompt, 0),
});

beforeAll(async () => {
  await setupMongoDb();
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push(JSON.parse(raw));
      res.setHeader('Content-Type', 'application/json');
      const next = script.shift();
      if (!next) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: 'unexpected model call' } }));
        return;
      }
      res.end(JSON.stringify({ model: MODEL, ...next }));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
});
afterAll(async () => {
  if (server) await new Promise((resolve) => { server.close(resolve); });
  await closeMongoDb();
});
beforeEach(async () => {
  previousEnv = { ...process.env };
  process.env.LITELLM_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.LITELLM_MASTER_KEY = 'test-only';
  delete process.env.PG_HOST;
  await Promise.all([User.deleteMany({}), Pod.deleteMany({}), AgentRun.deleteMany({}), Message.deleteMany({}),
    AttentionItem.deleteMany({})]);
  owner = await User.create({ username: 'cap-owner', email: 'cap-owner@example.test', password: 'test-password' });
  other = await User.create({ username: 'cap-other', email: 'cap-other@example.test', password: 'test-password' });
  seat = await User.create({
    username: 'cap-agent',
    email: 'cap-agent@agents.commonly.local',
    password: 'test-password',
    isBot: true,
    botMetadata: { agentName: 'cap-agent', instanceId: 'default', displayName: 'Ledger' },
  });
  pod = await Pod.create({
    name: 'Spend cap test', type: 'team', createdBy: owner._id,
    members: [owner._id, other._id, seat._id], publicRead: false, joinPolicy: 'invite-only',
  });
  elsewhere = await Pod.create({
    name: 'Another pod', type: 'team', createdBy: owner._id,
    members: [owner._id, seat._id], publicRead: false, joinPolicy: 'invite-only',
  });
  requests = [];
  script = [];
  forgetStopLines();
  sendNeedsYouEmail.mockClear();
});
afterEach(() => {
  process.env = previousEnv;
  jest.restoreAllMocks();
});

const install = (config = {}, runtimeType = 'hosted') => ({
  podId: pod._id,
  agentName: 'cap-agent',
  instanceId: 'default',
  displayName: 'Ledger',
  installedBy: owner._id,
  config: {
    model: MODEL,
    runtime: { runtimeType },
    ...(runtimeType === 'hosted' ? { hosted: { engine: 'native', provisionedAt: new Date() } } : { tools: [] }),
    ...config,
  },
});
const ask = (by = owner, thread = 'msg-1') => ({
  type: 'chat.mention',
  payload: { content: '@cap-agent sum this week', userId: String(by._id), messageId: thread },
});
// A run earlier today that cost `usd`.
const spent = (usd, extra = {}) => AgentRun.create({
  podId: pod._id, agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id),
  trigger: 'mention', status: 'succeeded', startedAt: new Date(),
  turns: [{ turnIndex: 0, model: MODEL, promptTokens: promptFor(usd), completionTokens: 0, totalTokens: promptFor(usd) }],
  ...extra,
});
const agentPosts = async () => (await Message.find({ podId: pod._id, userId: seat._id }).sort({ createdAt: 1 }).lean())
  .map((m) => m.content);
const capRows = () => AttentionItem.find({ 'source.type': 'spend_cap' }).lean();

describe('no cap set', () => {
  test.each([undefined, 0, -1, '', 'lots', null])('a cap of %p counts nothing and changes nothing', async (value) => {
    await spent(50);
    const aggregate = jest.spyOn(AgentRun, 'aggregate');
    script = [textRound('Here is the week.', 10)];
    const result = await runAgent(install(value === undefined ? {} : { spendCapUsdPerDay: value }), ask());
    expect(result.status).toBe('succeeded');
    expect(await agentPosts()).toEqual(['Here is the week.']);
    expect(aggregate).not.toHaveBeenCalled();
    expect(await capRows()).toHaveLength(0);
  });
});

describe('before a run', () => {
  test('a day already at the cap stops the run: no model call, one line, one row for the owner', async () => {
    await spent(0.3);
    const result = await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(requests).toHaveLength(0);
    expect(await agentPosts()).toEqual([SPEND_CAP_LINE]);
    const rows = await capRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'blocked', status: 'open', podName: 'Spend cap test', actorName: 'Ledger' });
    expect(String(rows[0].recipientUserId)).toBe(String(owner._id));
    expect(rows[0].title).toContain('Ledger');
    expect(rows[0].detail).toContain('$0.25');
    expect(rows[0].detail).toContain('admin');
    expect(sendNeedsYouEmail).toHaveBeenCalledTimes(1);
    // It is in the owner's Needs-you queue, not only in the collection.
    const queue = await getOpenQueue(owner._id);
    expect(queue.items.map((item) => item.title)).toContain('Ledger stopped at its daily spend cap');
    // The line names no amount; the person may not be the owner.
    expect(SPEND_CAP_LINE).not.toMatch(/\$|\d/);
  });

  test('a second ask the same day: the same person and thread hear nothing new, the owner gets no second row', async () => {
    await spent(0.3);
    await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask());
    await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask());
    expect(await agentPosts()).toEqual([SPEND_CAP_LINE]);
    // Someone else asking in their own thread is told too.
    await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask(other, 'msg-2'));
    expect(await agentPosts()).toEqual([SPEND_CAP_LINE, SPEND_CAP_LINE]);
    expect(await capRows()).toHaveLength(1);
    expect(sendNeedsYouEmail).toHaveBeenCalledTimes(1);
    // A hosted agent's cap spans its pods, so its row does too.
    await runAgent({ ...install({ spendCapUsdPerDay: 0.25 }), podId: elsewhere._id }, ask(owner, 'msg-4'));
    expect(await capRows()).toHaveLength(1);
    expect(sendNeedsYouEmail).toHaveBeenCalledTimes(1);
  });

  const capRow = (id) => AttentionItem.create({
    recipientUserId: owner._id, podId: pod._id, kind: 'blocked', status: 'open',
    source: { type: 'spend_cap', id }, title: 'Ledger stopped at its daily spend cap',
  });
  const statusOf = async (row) => (await AttentionItem.findById(row._id).lean()).status;

  test('a hosted agent\'s new row closes its open rows from earlier days; another agent\'s stay', async () => {
    const stale = await capRow('cap-agent:default:2026-01-01');
    const otherAgent = await capRow('another-agent:default:2026-01-01');
    await spent(0.3);
    await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask());
    expect(await statusOf(stale)).toBe('resolved');
    expect(await statusOf(otherAgent)).toBe('open');
    expect((await capRows()).filter((item) => item.status === 'open')).toHaveLength(2);
  });

  test('a native agent\'s row is per pod: it closes this pod\'s earlier rows, not another pod\'s', async () => {
    const stale = await capRow(`cap-agent:default:${pod._id}:2026-01-01`);
    const otherPod = await capRow(`cap-agent:default:${elsewhere._id}:2026-01-01`);
    await spent(0.3);
    await runAgent(install({ spendCapUsdPerDay: 0.25 }, 'native'), ask());
    expect(await statusOf(stale)).toBe('resolved');
    expect(await statusOf(otherPod)).toBe('open');
  });

  test('the day\'s spend prices sandbox seconds, web searches and a turn with no token split', async () => {
    await AgentRun.create({
      podId: pod._id, agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id),
      trigger: 'mention', status: 'succeeded', startedAt: new Date(), sandboxSeconds: 100, webSearches: 2,
      turns: [
        // No split: priced as all output, $1.20 per million.
        { turnIndex: 0, model: MODEL, totalTokens: 1_000_000 },
        { turnIndex: 1, model: MODEL, promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 },
      ],
    });
    await spent(9, { userId: String(other._id) });
    const usd = await agentSpendForDay({ agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id) });
    // The run's seconds and searches count once, though it has two turns.
    expect(usd).toBeCloseTo(1.2 + 0.3 + 100 * SANDBOX_USD_PER_SECOND + 2 * WEB_SEARCH_USD, 6);
  });

  test('under the cap the run goes ahead', async () => {
    await spent(0.1);
    script = [textRound('Here is the week.', 10)];
    const result = await runAgent(install({ spendCapUsdPerDay: '0.25' }), ask());
    expect(result.status).toBe('succeeded');
    expect(await agentPosts()).toEqual(['Here is the week.']);
    expect(await capRows()).toHaveLength(0);
  });

  test('a hosted agent counts its owner\'s runs in every pod, not other people\'s or other agents\'', async () => {
    await spent(0.2, { podId: elsewhere._id });
    await spent(5, { userId: String(other._id) });
    await spent(5, { agentName: 'another-agent' });
    await spent(5, { startedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
    script = [textRound('Here is the week.', 10)];
    expect((await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask())).status).toBe('succeeded');
    await spent(0.1, { podId: elsewhere._id });
    expect(await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask(owner, 'msg-3')))
      .toMatchObject({ errorKind: 'spend_cap' });
  });

  test('a native agent that is not hosted counts its runs in this pod only', async () => {
    await spent(5, { podId: elsewhere._id });
    script = [textRound('Here is the week.', 10)];
    expect((await runAgent(install({ spendCapUsdPerDay: 0.25 }, 'native'), ask())).status).toBe('succeeded');
    await spent(0.3);
    expect(await runAgent(install({ spendCapUsdPerDay: 0.25 }, 'native'), ask(owner, 'msg-3')))
      .toMatchObject({ errorKind: 'spend_cap' });
  });

  test('a failed count with a cap set stops the run with the generic line', async () => {
    jest.spyOn(AgentRun, 'aggregate').mockRejectedValue(new Error('mongo down'));
    const result = await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap_check_failed' });
    expect(requests).toHaveLength(0);
    expect(await agentPosts()).toEqual([HOSTED_RUN_FAILED_LINE]);
    expect(await capRows()).toHaveLength(0);
  });

  test('an owner who is not a listed pod member, or is a bot, gets no row; the line still posts', async () => {
    await spent(0.3);
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: owner._id } });
    await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask(other));
    expect(await agentPosts()).toEqual([SPEND_CAP_LINE]);
    await runAgent({ ...install({ spendCapUsdPerDay: 0.25 }), installedBy: seat._id }, ask(other, 'msg-2'));
    expect(await capRows()).toHaveLength(0);
  });
});

describe('during a run', () => {
  test('a run stops before a model call that would pass the cap, though it has not passed it yet', async () => {
    await spent(0.01);
    // The first call costs $0.03 (100k tokens, under the run's token budget):
    // 0.01 + 0.03 = 0.04 is under 0.05, but the next call reads at least as
    // much, and 0.07 would pass it.
    script = [
      toolRound([call('c1', 'commonly_read_context')], promptFor(0.03)),
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.05 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(requests).toHaveLength(1);
    expect(await agentPosts()).toEqual([SPEND_CAP_LINE]);
    const saved = await AgentRun.findById(result.runId).lean();
    expect(saved.turns).toHaveLength(1);
    expect(saved.metered).toBe(false);
    expect(await capRows()).toHaveLength(1);
  });

  test('with room for another call like the last, the run goes on', async () => {
    await spent(0.01);
    script = [
      toolRound([call('c1', 'commonly_read_context')], promptFor(0.03)),
      textRound('Here is the week.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.08 }), ask());
    expect(result.status).toBe('succeeded');
    expect(requests).toHaveLength(2);
    expect(await agentPosts()).toEqual(['Here is the week.']);
  });

  test('a run that already posted part of its answer still says it stopped at the cap', async () => {
    script = [
      toolRound([call('c1', 'commonly_post_message', { content: 'First half of the week.' })], promptFor(0.03)),
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.05 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(await agentPosts()).toEqual(['First half of the week.', SPEND_CAP_LINE]);
    // Something was posted, so the turn still counts.
    expect((await AgentRun.findById(result.runId).lean()).metered).not.toBe(false);
  });

  test('in a pod that answers in a thread, the cap line goes in the answer\'s thread', async () => {
    // A top-level ask in a shared pod is answered in that message's thread.
    jest.spyOn(agentAnswerService, 'threadOfMessage').mockResolvedValue(77);
    const post = jest.spyOn(AgentMessageService, 'postMessage');
    await spent(0.01);
    script = [
      toolRound([call('c1', 'commonly_read_context')], promptFor(0.03)),
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.05 }), ask(owner, '77'));
    expect(result).toMatchObject({ errorKind: 'spend_cap' });
    const line = post.mock.calls.map(([args]) => args).find((args) => args.content === SPEND_CAP_LINE);
    expect(line).toMatchObject({ threadRootId: 77 });
  });
});

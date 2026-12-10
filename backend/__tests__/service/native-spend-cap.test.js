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
const { renderRowEn, storedKeyedFields } = require('../utils/attentionTextEn');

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
// Web search is off unless a test turns it on; a search returns nothing.
const mockSearch = { on: false };
jest.mock('../../services/webSearchService', () => ({
  isSearchConfigured: () => mockSearch.on,
  searchWeb: async () => ({ results: [] }),
}));
// Running code is off unless a test turns it on; the sandbox reports the
// seconds a test sets when it closes.
const mockSandbox = { on: false, seconds: 0 };
jest.mock('../../services/turnSandboxService', () => ({
  ...jest.requireActual('../../services/turnSandboxService'),
  isSandboxConfigured: () => mockSandbox.on,
  TurnSandbox: class {
    async run() { return { ok: true, stdout: '1\n', stderr: '' }; }

    async close() { return mockSandbox.seconds; }
  },
}));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentRun = require('../../models/AgentRun');
const Message = require('../../models/Message');
const AttentionItem = require('../../models/AttentionItem');
const AgentMessageService = require('../../services/agentMessageService');
const agentAnswerService = require('../../services/agentAnswerService');
const { agentSpendForDay, SANDBOX_USD_PER_SECOND, WEB_SEARCH_USD } = require('../../services/spendAlarmService');
const { sendNeedsYouEmail } = require('../../services/needsYouEmailService');
const { getOpenQueue, recordSpendCapHit } = require('../../services/attentionItemService');
const {
  runAgent, forgetStopLines, HOSTED_RUN_FAILED_LINE, SPEND_CAP_LINE, STOPPED_PARTWAY_LINE,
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
      // A step can do something first (another run spends, the clock moves).
      Promise.resolve(next.before ? next.before() : undefined).then(() => {
        const { before, ...body } = next;
        res.end(JSON.stringify({ model: MODEL, ...body }));
      });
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
  mockSearch.on = false;
  mockSandbox.on = false;
  mockSandbox.seconds = 0;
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
const agentMessages = () => Message.find({ podId: pod._id, userId: seat._id }).sort({ createdAt: 1 }).lean();
const agentPosts = async () => (await agentMessages()).map((m) => m.content);
// F704: the stored key each line is shown by in the app's language.
const agentPostKeys = async () => (await agentMessages()).map((m) => m.payload?.line ?? null);
const capRows = () => AttentionItem.find({ 'source.type': 'spend_cap' }).lean();
// Fakes Date only; the model server and Mongo keep real timers.
const fakeDateOnly = (now) => jest.useFakeTimers({
  now,
  doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
    'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
});
const turnOf = (turnIndex, usd, at) => ({
  turnIndex, model: MODEL, promptTokens: promptFor(usd), completionTokens: 0, totalTokens: promptFor(usd), returnedAt: at,
});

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
    expect(await agentPostKeys()).toEqual(['spendCap']);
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
    // F704: with the same words as keys, for the owner's language.
    expect(queue.items.find((item) => item.sourceType === 'spend_cap').i18n).toEqual({
      title: { key: 'spendCapStopped', params: { name: 'Ledger' } },
      detail: { key: 'spendCapStoppedDetail', params: { name: 'Ledger', pod: 'Spend cap test', cap: '$0.25' } },
    });
    const capItem = queue.items.find((item) => item.sourceType === 'spend_cap');
    expect(renderRowEn(capItem)).toEqual(storedKeyedFields(capItem));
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
    // A hosted agent's cap spans its pods, so its row does too. It moves to the
    // latest pod, so an owner who has left the first still sees it.
    await runAgent({ ...install({ spendCapUsdPerDay: 0.25 }), podId: elsewhere._id }, ask(owner, 'msg-4'));
    const rows = await capRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'open', podName: 'Another pod' });
    expect(String(rows[0].podId)).toBe(String(elsewhere._id));
    expect(rows[0].detail).toContain('Another pod');
    // The detail's key moves to the latest pod with it.
    expect(rows[0].i18n.detail.params.pod).toBe('Another pod');
    expect(renderRowEn(rows[0])).toEqual(storedKeyedFields(rows[0]));
    expect(sendNeedsYouEmail).toHaveBeenCalledTimes(1);
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: owner._id } });
    expect((await getOpenQueue(owner._id)).items.map((item) => item.title))
      .toContain('Ledger stopped at its daily spend cap');
    expect(sendNeedsYouEmail).toHaveBeenCalledTimes(1);
  });

  const capRow = (id) => AttentionItem.create({
    recipientUserId: owner._id, podId: pod._id, kind: 'blocked', status: 'open',
    source: { type: 'spend_cap', id }, title: 'Ledger stopped at its daily spend cap',
  });
  const statusOf = async (row) => (await AttentionItem.findById(row._id).lean()).status;

  test('a hosted agent\'s new row closes its open rows from earlier days; another agent\'s and its native rows stay', async () => {
    const stale = await capRow('cap-agent:default:2026-01-01');
    const otherAgent = await capRow('another-agent:default:2026-01-01');
    // The same agent installed native in another pod: its own cap, its own row.
    const native = await capRow(`cap-agent:default:${elsewhere._id}:2026-01-01`);
    await spent(0.3);
    await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask());
    expect(await statusOf(stale)).toBe('resolved');
    expect(await statusOf(otherAgent)).toBe('open');
    expect(await statusOf(native)).toBe('open');
    expect((await capRows()).filter((item) => item.status === 'open')).toHaveLength(3);
  });

  test('a write for a day that is already over closes its own row, not the next day\'s', async () => {
    // A call for the 1st that waited past midnight lands after the 2nd's row.
    const next = await capRow('cap-agent:default:2030-01-02');
    await recordSpendCapHit({
      podId: pod._id, podName: 'Spend cap test', sourceId: 'cap-agent:default:2030-01-01',
      recipientUserId: owner._id, title: 'Ledger stopped at its daily spend cap', detail: 'late', actorName: 'Ledger',
    });
    expect(await statusOf(next)).toBe('open');
    const late = await AttentionItem.findOne({ 'source.id': 'cap-agent:default:2030-01-01' }).lean();
    expect(late.status).toBe('resolved');
    // A row closed as soon as it's written sends no email for an item Activity hides.
    expect(sendNeedsYouEmail).not.toHaveBeenCalled();
  });

  test('a late write closes its own row even when the next day\'s row is already handled', async () => {
    const next = await capRow('cap-agent:default:2030-01-02');
    await AttentionItem.updateOne({ _id: next._id }, {
      $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'acknowledged' },
    });
    await recordSpendCapHit({
      podId: pod._id, podName: 'Spend cap test', sourceId: 'cap-agent:default:2030-01-01',
      recipientUserId: owner._id, title: 'Ledger stopped at its daily spend cap', detail: 'late', actorName: 'Ledger',
    });
    const late = await AttentionItem.findOne({ 'source.id': 'cap-agent:default:2030-01-01' }).lean();
    expect(late.status).toBe('resolved');
    expect(sendNeedsYouEmail).not.toHaveBeenCalled();
  });

  test('a hit that finishes after a later one leaves the row in the later hit\'s pod', async () => {
    const hit = (where, name) => recordSpendCapHit({
      podId: where._id, podName: name, sourceId: 'cap-agent:default:2030-01-01',
      recipientUserId: owner._id, title: 'Ledger stopped at its daily spend cap', detail: name, actorName: 'Ledger',
    });
    // The first hit has written its row but not yet set its pod when a later
    // hit lands in the other pod.
    const realUpdateOne = AttentionItem.updateOne.bind(AttentionItem);
    let raced = false;
    jest.spyOn(AttentionItem, 'updateOne').mockImplementation(async (...args) => {
      const out = await realUpdateOne(...args);
      if (!raced && args[2] && args[2].upsert) {
        raced = true;
        await new Promise((resolve) => { setTimeout(resolve, 5); });
        await hit(elsewhere, 'Another pod');
      }
      return out;
    });
    await hit(pod, 'Spend cap test');
    const row = await AttentionItem.findOne({ 'source.id': 'cap-agent:default:2030-01-01' }).lean();
    expect(String(row.podId)).toBe(String(elsewhere._id));
    expect(row).toMatchObject({ podName: 'Another pod', detail: 'Another pod', status: 'open' });
    expect(sendNeedsYouEmail).toHaveBeenCalledTimes(1);
  });

  test('a stop in one pod whose notice is slow leaves the row in the pod that stopped after it', async () => {
    await spent(0.3);
    let second;
    // The first stop's line to the person is still posting when the agent
    // stops in another pod, and that stop finishes first.
    const realPost = AgentMessageService.postMessage.bind(AgentMessageService);
    jest.spyOn(AgentMessageService, 'postMessage').mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      second = await runAgent({ ...install({ spendCapUsdPerDay: 0.25 }), podId: elsewhere._id }, ask(owner, 'msg-2'));
      return realPost(...args);
    });
    const first = await runAgent(install({ spendCapUsdPerDay: 0.25 }), ask());
    expect(first).toMatchObject({ errorKind: 'spend_cap' });
    expect(second).toMatchObject({ errorKind: 'spend_cap' });
    const rows = await capRows();
    expect(rows).toHaveLength(1);
    expect(String(rows[0].podId)).toBe(String(elsewhere._id));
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

  test('a call saved after the count\'s moment, past midnight, is not counted on the day before', async () => {
    const now = new Date('2030-01-01T23:30:00Z');
    await spent(0, {
      startedAt: new Date('2030-01-01T23:00:00Z'),
      turns: [turnOf(0, 0.5, new Date('2030-01-02T00:10:00Z')), turnOf(1, 0.02, new Date('2030-01-01T23:10:00Z'))],
    });
    // A turn from before the stamp counts on the day its run started.
    await spent(0.03, { startedAt: new Date('2030-01-01T22:00:00Z') });
    const usd = await agentSpendForDay({ agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id) }, now);
    expect(usd).toBeCloseTo(0.05, 6);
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
    await spent(0.3, { userId: String(seat._id) });
    // The same person in the same pod-root thread would be deduped; start over.
    forgetStopLines();
    const byBot = await runAgent({ ...install({ spendCapUsdPerDay: 0.25 }), installedBy: seat._id }, ask(other, 'msg-2'));
    expect(byBot).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(await agentPosts()).toEqual([SPEND_CAP_LINE, SPEND_CAP_LINE]);
    expect(await capRows()).toHaveLength(0);
    expect(sendNeedsYouEmail).not.toHaveBeenCalled();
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
    // Each call records when it returned, so other runs count it on its day.
    expect(saved.turns[0].returnedAt).toBeInstanceOf(Date);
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

  test('a count that fails mid-run stops the run before its next call', async () => {
    // While the first call is out, a run in another pod spends $0.04, and the
    // next count fails. Keeping the last count (nothing) would allow the next
    // call: 0.01 + 0.01 is under 0.05. Counted, 0.04 + 0.02 passes it.
    script = [
      {
        ...toolRound([call('c1', 'commonly_read_context')], promptFor(0.01)),
        before: async () => {
          await spent(0.04, { podId: elsewhere._id });
          jest.spyOn(AgentRun, 'aggregate').mockRejectedValue(new Error('mongo blip'));
        },
      },
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.05 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap_check_failed' });
    expect(requests).toHaveLength(1);
    expect(await agentPosts()).toEqual([HOSTED_RUN_FAILED_LINE]);
    expect(await capRows()).toHaveLength(0);
  });

  test('a call that has returned counts for another run while its tools are still running', async () => {
    // eslint-disable-next-line global-require
    const AgentMemory = require('../../models/AgentMemory');
    let second;
    // The first run's call has returned and its tool is running: a second run
    // starts in another pod and counts the day.
    jest.spyOn(AgentMemory, 'findOne').mockImplementationOnce(() => ({
      lean: async () => {
        second = await runAgent({ ...install({ spendCapUsdPerDay: 0.03 }), podId: elsewhere._id }, ask(owner, 'msg-2'));
        return null;
      },
    }));
    script = [
      toolRound([call('c1', 'commonly_read_memory')], promptFor(0.03)),
      textRound('Never asked.', 10),
    ];
    const first = await runAgent(install({ spendCapUsdPerDay: 0.03 }), ask());
    expect(second).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    // Only the first run's call reached the model.
    expect(requests).toHaveLength(1);
    expect(first).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    const saved = await AgentRun.findById(first.runId).lean();
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0].toolCalls.map((tc) => tc.name)).toEqual(['commonly_read_memory']);
  });

  test('a returned call that cannot be saved stops a capped run before its tools run', async () => {
    // eslint-disable-next-line global-require
    const AgentMemory = require('../../models/AgentMemory');
    const tool = jest.spyOn(AgentMemory, 'findOne');
    // The save right after the call returns fails, while a count by another run
    // would succeed: the call can't be left unseen while the run goes on.
    script = [
      {
        ...toolRound([call('c1', 'commonly_read_memory')], promptFor(0.01)),
        before: () => { jest.spyOn(AgentRun.prototype, 'save').mockRejectedValueOnce(new Error('mongo blip')); },
      },
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 5 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap_check_failed' });
    expect(tool).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(await agentPosts()).toEqual([HOSTED_RUN_FAILED_LINE]);
    // The run's last save records the call, so other runs count it from then.
    const saved = await AgentRun.findById(result.runId).lean();
    expect(saved.turns).toHaveLength(1);
    expect(await agentSpendForDay({ agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id) }))
      .toBeCloseTo(0.01, 6);
    // Its tokens are the run's too, saved and reported.
    expect(saved.turns[0].totalTokens).toBeGreaterThan(0);
    expect(saved.totalTokens).toBe(saved.turns[0].totalTokens);
    expect(result.totalTokens).toBe(saved.turns[0].totalTokens);
  });

  test('when every save after the call fails, the call is still recorded for later runs to count', async () => {
    // A save that fails for this run alone (a value its schema refuses, say),
    // while counts and plain writes work: the early save and the last one both
    // fail.
    script = [
      {
        ...toolRound([call('c1', 'commonly_read_memory')], promptFor(0.01)),
        before: () => { jest.spyOn(AgentRun.prototype, 'save').mockRejectedValue(new Error('validation failed')); },
      },
      textRound('Never asked.', 10),
    ];
    // The call (just under $0.01) passes a $0.009 cap only once it has run.
    const result = await runAgent(install({ spendCapUsdPerDay: 0.009 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap_check_failed' });
    AgentRun.prototype.save.mockRestore();
    expect(await agentSpendForDay({ agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id) }))
      .toBeCloseTo(0.01, 6);
    // The next capped run counts it and doesn't start.
    expect(await runAgent(install({ spendCapUsdPerDay: 0.009 }), ask(owner, 'msg-2')))
      .toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(requests).toHaveLength(1);
  });

  test('a last save that fails keeps the tool trail an earlier save wrote', async () => {
    const realSave = AgentRun.prototype.save;
    // Every save works until the last one, which fails for this run alone.
    jest.spyOn(AgentRun.prototype, 'save').mockImplementation(function save(...args) {
      if (this.completedAt) return Promise.reject(new Error('validation failed'));
      return realSave.apply(this, args);
    });
    script = [
      toolRound([call('c1', 'commonly_read_memory')], promptFor(0.01)),
      textRound('All done.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 5 }), ask());
    AgentRun.prototype.save.mockRestore();
    const saved = await AgentRun.findById(result.runId).lean();
    expect(saved.completedAt).toBeInstanceOf(Date);
    expect(saved.turns).toHaveLength(2);
    expect(saved.turns[0].toolCalls.map((tc) => tc.name)).toEqual(['commonly_read_memory']);
    expect(saved.turns[0].toolCalls[0].elapsedMs).toEqual(expect.any(Number));
    expect(saved.totalTokens).toBe(saved.turns[0].totalTokens + saved.turns[1].totalTokens);
  });

  test('a last save that fails still leaves a hosted run that posted nothing out of the hosted cap', async () => {
    await spent(0.01);
    const realSave = AgentRun.prototype.save;
    jest.spyOn(AgentRun.prototype, 'save').mockImplementation(function save(...args) {
      if (this.completedAt) return Promise.reject(new Error('validation failed'));
      return realSave.apply(this, args);
    });
    // Stopped by the spend cap before it answered: the run costs no turn.
    script = [
      toolRound([call('c1', 'commonly_read_context')], promptFor(0.03)),
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.05 }), ask());
    AgentRun.prototype.save.mockRestore();
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(await agentPosts()).toEqual([SPEND_CAP_LINE]);
    const saved = await AgentRun.findById(result.runId).lean();
    expect(saved.completedAt).toBeInstanceOf(Date);
    expect(saved.metered).toBe(false);
  });

  test('a last save that fails still records the run\'s searches for later counts', async () => {
    mockSearch.on = true;
    const realSave = AgentRun.prototype.save;
    jest.spyOn(AgentRun.prototype, 'save').mockImplementation(function save(...args) {
      if (this.completedAt) return Promise.reject(new Error('validation failed'));
      return realSave.apply(this, args);
    });
    script = [
      toolRound([call('s1', 'commonly_web_search', { query: 'q' })], promptFor(0.01)),
      textRound('All done.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 5 }), ask());
    AgentRun.prototype.save.mockRestore();
    const saved = await AgentRun.findById(result.runId).lean();
    expect(saved.completedAt).toBeInstanceOf(Date);
    expect(saved.webSearches).toBe(1);
    const scope = { agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id) };
    const withSearch = await agentSpendForDay(scope);
    await AgentRun.updateOne({ _id: result.runId }, { $unset: { webSearches: 1 } });
    expect(withSearch - await agentSpendForDay(scope)).toBeCloseTo(WEB_SEARCH_USD, 6);
  });

  test('a last save that fails still records the run\'s sandbox seconds for later counts', async () => {
    mockSandbox.on = true;
    mockSandbox.seconds = 30;
    const realSave = AgentRun.prototype.save;
    jest.spyOn(AgentRun.prototype, 'save').mockImplementation(function save(...args) {
      if (this.completedAt) return Promise.reject(new Error('validation failed'));
      return realSave.apply(this, args);
    });
    script = [
      toolRound([call('r1', 'commonly_run_code', { language: 'python', code: 'print(1)' })], promptFor(0.01)),
      textRound('All done.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 5 }), ask());
    AgentRun.prototype.save.mockRestore();
    const saved = await AgentRun.findById(result.runId).lean();
    expect(saved.completedAt).toBeInstanceOf(Date);
    expect(saved.sandboxSeconds).toBe(30);
    const scope = { agentName: 'cap-agent', instanceId: 'default', userId: String(owner._id) };
    const withSandbox = await agentSpendForDay(scope);
    await AgentRun.updateOne({ _id: result.runId }, { $unset: { sandboxSeconds: 1 } });
    expect(withSandbox - await agentSpendForDay(scope)).toBeCloseTo(30 * SANDBOX_USD_PER_SECOND, 6);
  });

  test('a search counts toward the cap on the day its run started', async () => {
    mockSearch.on = true;
    // 0.01 + 0.01 for the next call, plus the search's 0.012, passes 0.03.
    script = [
      toolRound([call('s1', 'commonly_web_search', { query: 'q' })], promptFor(0.01)),
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.03 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(requests).toHaveLength(1);
  });

  test('spend in another pod during the run counts before the next call', async () => {
    // A hosted cap spans pods: while this run's first call is out, a run in
    // another pod spends $0.03. 0.03 + 0.03 + 0.03 would pass 0.08.
    script = [
      {
        ...toolRound([call('c1', 'commonly_read_context')], promptFor(0.03)),
        before: () => spent(0.03, { podId: elsewhere._id }),
      },
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 0.08 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
    expect(requests).toHaveLength(1);
  });

  // A run that starts at 23:59:50 and crosses midnight during its second call.
  // Only that call returned after midnight. Its calls count by when they
  // returned: the first stays with yesterday, the second is today's.
  const acrossMidnight = (first, second) => {
    fakeDateOnly(new Date('2030-01-01T23:59:50Z'));
    script = [
      toolRound([call('c1', 'commonly_read_context')], promptFor(first)),
      {
        ...toolRound([call('c2', 'commonly_read_context')], promptFor(second)),
        before: () => { jest.setSystemTime(new Date('2030-01-02T00:00:05Z')); },
      },
      textRound('Here is the week.', 10),
    ];
  };

  test('a call that returned after midnight counts toward the new day', async () => {
    try {
      acrossMidnight(0.003, 0.01);
      await spent(0.003);
      // Before midnight: 0.003 + 0.003 + 0.003 is under 0.015, so it goes on.
      // After: 0.01 + 0.01 would pass it, so it stops before the third call.
      const result = await runAgent(install({ spendCapUsdPerDay: 0.015 }), ask());
      expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
      expect(requests).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test('yesterday\'s spend and a call that returned before midnight stop counting past it', async () => {
    try {
      acrossMidnight(0.01, 0.01);
      await spent(0.004);
      // Before midnight: 0.004 + 0.01 + 0.01 is under 0.025. After: 0.01 + 0.01
      // is too. Counting the first call again would make 0.03, over it.
      const result = await runAgent(install({ spendCapUsdPerDay: 0.025 }), ask());
      expect(result.status).toBe('succeeded');
      expect(requests).toHaveLength(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a search after midnight by a run that started the day before stays with that day', async () => {
    mockSearch.on = true;
    fakeDateOnly(new Date('2030-01-01T23:59:50Z'));
    try {
      // The second call returns after midnight; the third, a search, comes after
      // the run's first count of the new day. Other runs count a search on the
      // day its run started, and so does this one: 0.01 + 0.01 + 0.01 fits 0.04,
      // and adding the search's 0.012 would not.
      script = [
        toolRound([call('c1', 'commonly_read_context')], promptFor(0.003)),
        {
          ...toolRound([call('c2', 'commonly_read_context')], promptFor(0.01)),
          before: () => { jest.setSystemTime(new Date('2030-01-02T00:00:05Z')); },
        },
        toolRound([call('s1', 'commonly_web_search', { query: 'q' })], promptFor(0.01)),
        textRound('Here is the week.', 10),
      ];
      const result = await runAgent(install({ spendCapUsdPerDay: 0.04 }), ask());
      expect(result.status).toBe('succeeded');
      expect(requests).toHaveLength(4);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a run in another pod that started before midnight counts its calls since midnight', async () => {
    fakeDateOnly(new Date('2030-01-02T00:10:00Z'));
    try {
      // Started at 23:50: $0.05 before midnight, which was yesterday's, then $0.03 after.
      await spent(0, {
        podId: elsewhere._id,
        startedAt: new Date('2030-01-01T23:50:00Z'),
        turns: [turnOf(0, 0.05, new Date('2030-01-01T23:55:00Z')), turnOf(1, 0.03, new Date('2030-01-02T00:05:00Z'))],
      });
      script = [
        toolRound([call('c1', 'commonly_read_context')], promptFor(0.03)),
        textRound('Never asked.', 10),
      ];
      // 0.03 + 0.03 + 0.03 would pass 0.07. Counting the $0.05 from before
      // midnight would stop the run before any call.
      const result = await runAgent(install({ spendCapUsdPerDay: 0.07 }), ask());
      expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap' });
      expect(requests).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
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

  test('a count that fails after part of the answer went out says the answer stopped there', async () => {
    script = [
      {
        ...toolRound([call('c1', 'commonly_post_message', { content: 'First half of the week.' })], promptFor(0.01)),
        before: () => { jest.spyOn(AgentRun, 'aggregate').mockRejectedValue(new Error('mongo blip')); },
      },
      textRound('Never asked.', 10),
    ];
    const result = await runAgent(install({ spendCapUsdPerDay: 5 }), ask());
    expect(result).toMatchObject({ status: 'failed', errorKind: 'spend_cap_check_failed' });
    expect(requests).toHaveLength(1);
    expect(await agentPosts()).toEqual(['First half of the week.', STOPPED_PARTWAY_LINE]);
    expect(await agentPostKeys()).toEqual([null, 'stoppedPartway']);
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

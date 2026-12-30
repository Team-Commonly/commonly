/**
 * A hosted turn the guard stops, or one that fails, must not leave the person
 * in silence or cost them a turn (2026-10-17: a research brief went unanswered
 * twice and used two turns, because the guard stopped on a site's footer).
 *
 * Contract under test:
 *  - a guard stop after page reads sets aside the result the guard stops on
 *    its own, keeps the clean ones, and gives the model one more round with no
 *    lookups, so the person gets an answer from one run
 *  - every round after the one that brought the stopped text in is dropped
 *  - when the check cannot be made, every web result from the first web round
 *    on is set aside
 *  - a failed hosted turn someone was waiting on, with nothing posted, gets one
 *    fixed line; a declined turn, a greeting and a turn that already posted
 *    get none
 *  - a failed hosted run that posted nothing is left off the person's meter
 *    and their plan line; the per-user spend ceiling still counts it
 */

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(() => ({ lean: jest.fn().mockResolvedValue({ name: 'Research' }) })),
}));
jest.mock('../../../models/AgentRun', () => ({ create: jest.fn(), countDocuments: jest.fn() }));
jest.mock('../../../models/User', () => ({
  findOne: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(null) }) })),
  findById: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve({ entitlements: { pro: false }, isBot: false }) }) })),
}));
jest.mock('../../../services/agentTypingService', () => ({ emitAgentTypingStart: jest.fn(), emitAgentTypingStop: jest.fn() }));
jest.mock('../../../services/agentMessageService', () => ({
  postMessage: jest.fn(),
  // The real sentinel rules, so a NO_REPLY reads as silent.
  sanitizeAgentContent: (content) => jest.requireActual('../../../services/agentMessageService').sanitizeAgentContent(content),
}));
jest.mock('../../../services/messageClaimService', () => ({
  claim: jest.fn().mockResolvedValue({ claimed: true, expiresAt: new Date() }),
  release: jest.fn().mockResolvedValue({ released: true }),
}));
jest.mock('../../../services/messageClaimHandoffService', () => ({
  handOff: jest.fn().mockResolvedValue(undefined),
  release: jest.fn().mockResolvedValue({ released: true }),
}));
jest.mock('../../../models/pg/Message', () => ({ findByPodId: jest.fn().mockResolvedValue([]) }));
jest.mock('../../../services/nativeOutsiderGrantPolicy', () => ({
  podHasOutsiderWritableGrant: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../../services/webSearchService', () => ({ isSearchConfigured: () => false, searchWeb: jest.fn() }));
// F530: off unless a test gives the turn its own user (User.findOne below).
jest.mock('../../../services/agentSendFreshness', () => ({ readStart: jest.fn(), unseenMessages: jest.fn() }));
const mockBridged = jest.fn();
jest.mock('../../../services/outsiderGrantPodEligibility', () => ({
  podIsBridged: (...args) => mockBridged(...args),
}));
jest.mock('../../../services/turnSandboxService', () => ({ isSandboxConfigured: () => false, TurnSandbox: jest.fn() }));
const mockGetPage = jest.fn();
jest.mock('../../../services/outboundUrlGuard', () => ({
  ...jest.requireActual('../../../services/outboundUrlGuard'),
  getFromPublicAddress: (...args) => mockGetPage(...args),
}));
// The run's broker projection; real unless a test hands it a Calendar tool.
const mockHostedBroker = jest.fn();
jest.mock('../../../services/grantBrokerProjectionService', () => {
  const actual = jest.requireActual('../../../services/grantBrokerProjectionService');
  return { ...actual, hostedBrokerToolsForRun: (...args) => mockHostedBroker(actual, ...args) };
});
const mockComputerSnapshot = jest.fn();
const mockComputerScreenshot = jest.fn();
const mockComputerUrl = jest.fn();
jest.mock('../../../services/agentComputerBroker', () => ({
  agentComputerEnabled: () => true,
  agentComputerBroker: {
    snapshot: (...args) => mockComputerSnapshot(...args),
    screenshot: (...args) => mockComputerScreenshot(...args),
    currentUrl: (...args) => mockComputerUrl(...args),
    click: async () => 'clicked',
  },
}));
jest.mock('../../../models/Message', () => {
  const chain = {
    sort: () => chain, limit: () => chain, select: () => chain, populate: () => chain, lean: () => Promise.resolve([]),
  };
  return { find: jest.fn(() => chain) };
});

const axios = require('axios').default;
const AgentRun = require('../../../models/AgentRun');
const AgentMessageService = require('../../../services/agentMessageService');
const User = require('../../../models/User');
const Freshness = require('../../../services/agentSendFreshness');
const ClaimHandoff = require('../../../services/messageClaimHandoffService');
const {
  runAgent, HOSTED_RUN_FAILED_LINE, NATIVE_RUN_FAILED_LINE, HOSTED_TURNS_USED_LINE, ROOM_TURNS_USED_LINE, TURN_UNAVAILABLE_LINE, forgetStopLines,
  stopLineAlreadySaid, triggerTextIsHumanWritten,
} = require('../../../services/nativeRuntimeService');

const POD = '507f1f77bcf86cd799439011';
const OWNER = '507f1f77bcf86cd799439099';
const STOPPED_URL = 'https://stopped.example/blog';
const CLEAN_URL = 'https://clean.example/changelog';
const LATER_URL = 'https://later.example/releases';
const STOPPED_TEXT = 'A page the filter stops.';
const CLEAN_TEXT = 'Clean changelog entries.';
const LATER_TEXT = 'Later release notes.';
const GUARD_BODY = { error: { message: 'Rejected by guardrail: test-rule matched' } };

const hostedInstall = () => ({
  podId: POD,
  agentName: 'maya-agent',
  instanceId: 'default',
  displayName: 'Maya',
  installedBy: OWNER,
  config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() } },
});
const mention = {
  type: 'chat.mention',
  eventId: '507f1f77bcf86cd799439012',
  payload: {
    content: `@maya-agent read ${STOPPED_URL} and ${CLEAN_URL} and ${LATER_URL}`,
    userId: OWNER,
    messageId: 'msg-1',
  },
};

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const toolCalls = (...calls) => ({
  status: 200,
  headers: {},
  data: {
    choices: [{ message: { role: 'assistant', content: null, tool_calls: calls } }],
    usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
  },
});
const reply = (content) => ({
  status: 200,
  headers: {},
  data: { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } },
});
const guardStop = { status: 400, headers: {}, data: GUARD_BODY };
const fetchCall = (id, url) => call(id, 'commonly_fetch_url', { url });

// The model's replies, in order. The guard check (no model call) answers by
// text: it stops only the page the filter stops.
let chatReplies;
let checkUnavailable;
let chatBodies;
const guardChecks = () => axios.post.mock.calls.filter(([url]) => url.endsWith('/guardrails/apply_guardrail'));
const offeredIn = (body) => body.tools.map((tool) => tool.function.name);
const posted = () => AgentMessageService.postMessage.mock.calls.map(([args]) => args.content);

describe('a hosted turn the guard stops, or that fails', () => {
  let savedRun;
  beforeEach(() => {
    jest.clearAllMocks();
    forgetStopLines();
    process.env.LITELLM_BASE_URL = 'http://litellm.test';
    process.env.LITELLM_MASTER_KEY = 'test-key';
    mockHostedBroker.mockImplementation((actual, ...args) => actual.hostedBrokerToolsForRun(...args));
    chatReplies = [];
    chatBodies = [];
    checkUnavailable = false;
    mockBridged.mockResolvedValue(false);
    AgentMessageService.postMessage.mockResolvedValue({ success: true });
    AgentRun.countDocuments.mockResolvedValue(0);
    AgentRun.create.mockImplementation(async (doc) => {
      savedRun = { _id: 'run-1', ...doc, save: jest.fn().mockResolvedValue(undefined) };
      return savedRun;
    });
    const pages = { [STOPPED_URL]: STOPPED_TEXT, [CLEAN_URL]: CLEAN_TEXT, [LATER_URL]: LATER_TEXT };
    mockGetPage.mockImplementation(async (url) => ({
      ok: true, status: 200, contentType: 'text/html', text: pages[url], truncated: false, url,
    }));
    axios.post.mockImplementation(async (url, body) => {
      if (url.endsWith('/guardrails/apply_guardrail')) {
        if (checkUnavailable) return { status: 404, data: {} };
        return String(body.text).includes(STOPPED_TEXT) ? { status: 400, data: {} } : { status: 200, data: {} };
      }
      // The runtime re-sends one messages array; keep what each call carried.
      chatBodies.push(JSON.parse(JSON.stringify(body)));
      const next = chatReplies.shift();
      if (!next) throw new Error('unexpected model call');
      return next;
    });
  });

  // CodeRabbit on #3384 and #3389: once a run is offered a Limited-Use tool
  // (Calendar), the standalone check that finds the stopped web result sends
  // only the local guardrails, like the chat request; without it, every
  // guardrail in order. Moderation passes the page and injection-guard stops
  // it, so the no-Calendar case must reach both. The runtime is loaded fresh
  // on a no-training model with the guardrails pinned (both are read at module
  // load), and the projection offers Calendar only when the runtime asks for
  // Limited-Use tools, as the real one does.
  test.each([
    ['offered Calendar', true, ['injection-guard'], ['injection-guard']],
    ['without Calendar', false, ['openai-moderation-enforce', 'injection-guard'], ['openai-moderation-enforce', 'injection-guard']],
  ])('a turn %s checks a stopped web result with only its own guardrails', async (_label, calendar, requested, checked) => {
    const SEAT = '507f1f77bcf86cd799439013';
    const saved = { model: process.env.NATIVE_RUNTIME_MODEL, guardrails: process.env.NATIVE_RUNTIME_GUARDRAILS };
    process.env.NATIVE_RUNTIME_MODEL = 'claude-haiku-5-5';
    process.env.NATIVE_RUNTIME_GUARDRAILS = 'openai-moderation-enforce,injection-guard';
    let iso;
    try {
      jest.isolateModules(() => {
        iso = {
          axios: require('axios').default,
          AgentRun: require('../../../models/AgentRun'),
          Messages: require('../../../services/agentMessageService'),
          User: require('../../../models/User'),
          Pod: require('../../../models/Pod'),
          runtime: require('../../../services/nativeRuntimeService'),
        };
      });
    } finally {
      for (const [key, name] of [['model', 'NATIVE_RUNTIME_MODEL'], ['guardrails', 'NATIVE_RUNTIME_GUARDRAILS']]) {
        if (saved[key] === undefined) delete process.env[name];
        else process.env[name] = saved[key];
      }
    }
    iso.AgentRun.countDocuments.mockResolvedValue(0);
    iso.AgentRun.create.mockImplementation(async (doc) => ({ _id: 'run-1', ...doc, save: jest.fn().mockResolvedValue(undefined) }));
    iso.Messages.postMessage.mockResolvedValue({ success: true });
    iso.User.findOne.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ _id: SEAT }) }) }));
    iso.Pod.findById.mockImplementation(() => {
      const row = { name: 'Research', members: [SEAT] };
      return { select: () => ({ lean: async () => row }), lean: async () => row };
    });
    mockHostedBroker.mockImplementation(async (_actual, { limitedUse }) => (calendar && limitedUse ? {
      tools: [{ type: 'function', function: { name: 'google-calendar_list_events', description: 'List events', parameters: { type: 'object', properties: {} } } }],
      dispatch: new Map([['google-calendar_list_events', { grantId: 'grant-calendar', tool: 'google-calendar.list_events' }]]),
      limitedUse: true,
    } : { tools: [], dispatch: new Map(), limitedUse: false }));
    const replies = [toolCalls(fetchCall('c1', STOPPED_URL)), guardStop, reply('I could not use that page.')];
    const bodies = [];
    iso.axios.post.mockImplementation(async (url, body) => {
      if (url.endsWith('/guardrails/apply_guardrail')) {
        const stops = body.guardrail_name === 'injection-guard' && String(body.text).includes(STOPPED_TEXT);
        return stops ? { status: 400, data: {} } : { status: 200, data: {} };
      }
      bodies.push(JSON.parse(JSON.stringify(body)));
      const next = replies.shift();
      if (!next) throw new Error('unexpected model call');
      return next;
    });

    await iso.runtime.runAgent(hostedInstall(), mention);

    // The runtime asked for Limited-Use tools because its model is on the no-training route.
    expect(mockHostedBroker.mock.calls[0][1]).toEqual(expect.objectContaining({ limitedUse: true }));
    const stoppedChecks = iso.axios.post.mock.calls
      .filter(([url, body]) => url.endsWith('/guardrails/apply_guardrail') && String(body.text).includes(STOPPED_TEXT))
      .map(([, body]) => body.guardrail_name);
    expect(stoppedChecks).toEqual(checked);
    expect(bodies[0].guardrails).toEqual(requested);
  });

  test('sets aside the page the guard stops alone, keeps the clean one, and answers in one more round', async () => {
    chatReplies = [
      toolCalls(fetchCall('c1', STOPPED_URL), fetchCall('c2', CLEAN_URL)),
      guardStop,
      reply('Here is the changelog. I could not use the blog page.'),
    ];

    const result = await runAgent(hostedInstall(), mention);

    expect(result.status).toBe('succeeded');
    expect(savedRun.webSetAside).toBe(1);
    expect(savedRun.metered).toBeUndefined();
    const extra = JSON.stringify(chatBodies[2].messages);
    expect(extra).not.toContain(STOPPED_TEXT);
    expect(extra).toContain(CLEAN_TEXT);
    expect(extra).toMatch(/This result was set aside/);
    // The extra round is offered a post and nothing else.
    expect(offeredIn(chatBodies[2])).toEqual(['commonly_post_message']);
    expect(offeredIn(chatBodies[0])).toContain('commonly_fetch_url');
    expect(chatBodies).toHaveLength(3);
    expect(posted()).toEqual(['Here is the changelog. I could not use the blog page.']);
  });

  // The extra round is one model call, not the rest of the budget. A call that
  // asked only for tools it was not offered gets one more, after the refusal.
  describe('the extra round is one model call, or two when the first asks only for other tools', () => {
    const neverAsked = reply('A later round.');

    test('a reply posted through the tool ends the run, with one post', async () => {
      chatReplies = [
        toolCalls(fetchCall('c1', STOPPED_URL)),
        guardStop,
        toolCalls(call('c2', 'commonly_post_message', { podId: POD, content: 'Recovered once.' })),
        neverAsked,
      ];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(chatBodies).toHaveLength(3);
      expect(posted()).toEqual(['Recovered once.']);
      expect(savedRun.metered).toBeUndefined();
    });

    test('two posts in that call publish one', async () => {
      chatReplies = [
        toolCalls(fetchCall('c1', STOPPED_URL)),
        guardStop,
        toolCalls(
          call('c2', 'commonly_post_message', { podId: POD, content: 'Recovered once.' }),
          call('c3', 'commonly_post_message', { podId: POD, content: 'Recovered twice.' }),
        ),
        neverAsked,
      ];

      await runAgent(hostedInstall(), mention);

      expect(chatBodies).toHaveLength(3);
      expect(posted()).toEqual(['Recovered once.']);
    });

    // F33 (11-01): a research turn read two releases pages, the guard stopped
    // one, and in the extra round the model asked for that page again. The
    // refusal ended the run before the model saw it, 4 runs in 3 days.
    test('a lookup asked for in that call is refused, and one more call answers', async () => {
      chatReplies = [
        toolCalls(fetchCall('c1', CLEAN_URL), fetchCall('c2', STOPPED_URL)),
        guardStop,
        toolCalls(fetchCall('c3', STOPPED_URL)),
        toolCalls(call('c4', 'commonly_post_message', { podId: POD, content: 'The changelog says this. I could not use the blog page.' })),
        neverAsked,
      ];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(chatBodies).toHaveLength(4);
      expect(mockGetPage.mock.calls).toEqual([[CLEAN_URL], [STOPPED_URL]]);
      // The model reads the refusal before its last call, offered a post only.
      const last = chatBodies[3];
      expect(offeredIn(last)).toEqual(['commonly_post_message']);
      expect(last.messages[last.messages.length - 1]).toEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'c3' }));
      expect(String(last.messages[last.messages.length - 1].content)).toMatch(/No more lookups/);
      expect(JSON.stringify(last.messages)).not.toContain(STOPPED_TEXT);
      expect(posted()).toEqual(['The changelog says this. I could not use the blog page.']);
      expect(savedRun.metered).toBeUndefined();
    });

    // F317 holds a post that follows a failed call in the same response, but
    // not here: this call is the last chance to reply, and a hold would end
    // the run on the fixed line instead of the model's answer.
    test('a refused lookup ahead of a post in that call does not hold the post', async () => {
      chatReplies = [
        toolCalls(fetchCall('c1', STOPPED_URL)),
        guardStop,
        toolCalls(
          fetchCall('c2', CLEAN_URL),
          call('c3', 'commonly_post_message', { podId: POD, content: 'I could not use the blog page.' }),
        ),
        neverAsked,
      ];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(chatBodies).toHaveLength(3);
      expect(posted()).toEqual(['I could not use the blog page.']);
      const [lookup, post] = savedRun.turns[savedRun.turns.length - 1].toolCalls;
      expect(lookup.error).toBeTruthy();
      expect(post.error).toBeUndefined();
    });

    test('a second refused lookup ends the run, naming the step and the tool, with the fixed line', async () => {
      chatReplies = [
        toolCalls(fetchCall('c1', STOPPED_URL)),
        guardStop,
        toolCalls(fetchCall('c2', CLEAN_URL)),
        toolCalls(fetchCall('c3', CLEAN_URL)),
        neverAsked,
      ];

      const result = await runAgent(hostedInstall(), mention);

      expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
      expect(savedRun.errorMessage).toMatch(/round after .* ended without a reply/);
      expect(savedRun.errorMessage).toContain('commonly_fetch_url');
      expect(chatBodies).toHaveLength(4);
      expect(mockGetPage.mock.calls).toEqual([[STOPPED_URL]]);
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
      // Marked as a failed-turn notice, so a shared pod's duplicate guard
      // cannot swallow the line for a second failed ask.
      expect(AgentMessageService.postMessage.mock.calls[0][0].failureNotice).toBe(true);
      // The runtime composed this line, so it sets its kind.
      expect(AgentMessageService.postMessage.mock.calls[0][0].kind).toBe('error');
      // F442: it is our line, stored under the agent, so it is marked kernel
      // and the agent may not delete or rewrite it.
      expect(AgentMessageService.postMessage.mock.calls[0][0].authorKind).toBe('kernel');
      expect(savedRun.metered).toBe(false);
    });

    // The extra call was given because the model meant to answer, so silence
    // from it is a failed reply, not a decline.
    test('an empty extra call ends the run with the fixed line', async () => {
      chatReplies = [toolCalls(fetchCall('c1', STOPPED_URL)), guardStop, toolCalls(fetchCall('c2', STOPPED_URL)), reply(''), neverAsked];

      const result = await runAgent(hostedInstall(), mention);

      expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
      expect(savedRun.errorMessage).toMatch(/ended without a reply: its extra call returned nothing\.$/);
      expect(chatBodies).toHaveLength(4);
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
      expect(savedRun.metered).toBe(false);
    });

    test('a reply held back because the pod was bridged after a page read fails the run, unmetered', async () => {
      mockBridged.mockImplementation(async () => mockGetPage.mock.calls.length > 0);
      chatReplies = [toolCalls(fetchCall('c1', STOPPED_URL)), guardStop, reply('From what I have.'), neverAsked];

      const result = await runAgent(hostedInstall(), mention);

      expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
      expect(savedRun.metered).toBe(false);
      // The reply stays held back. The fixed line carries nothing from the turn,
      // and noOutboundRelay keeps it out of the bridge (F56).
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
      expect(AgentMessageService.postMessage.mock.calls[0][0].noOutboundRelay).toBe(true);
    });

    // CodeRabbit on 67496fac9: a decline is not a held-back reply. In a bridged
    // pod it must still end as a decline, so the wake goes on to another agent.
    test('a NO_REPLY after a page read in a bridged pod stays a decline, handed on', async () => {
      mockBridged.mockImplementation(async () => mockGetPage.mock.calls.length > 0);
      AgentMessageService.postMessage.mockResolvedValue({ skipped: true });
      chatReplies = [toolCalls(fetchCall('c1', CLEAN_URL)), reply('NO_REPLY'), neverAsked];

      // A hosted install never takes a message.posted wake; a native one does.
      const result = await runAgent({
        podId: POD,
        agentName: 'analyst',
        instanceId: 'default',
        displayName: 'Analyst',
        installedBy: OWNER,
        config: { runtime: { runtimeType: 'native' }, tools: ['commonly_fetch_url', 'commonly_post_message'] },
      }, {
        type: 'message.posted',
        eventId: '507f1f77bcf86cd799439014',
        payload: { content: `anyone read ${CLEAN_URL}?`, userId: OWNER, messageId: 'msg-2', senderIsHuman: true },
      });

      expect(mockGetPage).toHaveBeenCalledWith(CLEAN_URL);
      expect(mockBridged).toHaveBeenCalled();
      expect(result.status).toBe('succeeded');
      expect(savedRun.errorKind).toBeUndefined();
      expect(ClaimHandoff.release).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'declined' }));
    });

    test('a post refused in that call ends the run, with no second call', async () => {
      // The bridge is added once the page is in the turn, so the post is refused.
      mockBridged.mockImplementation(async () => mockGetPage.mock.calls.length > 0);
      chatReplies = [
        toolCalls(fetchCall('c1', STOPPED_URL)),
        guardStop,
        toolCalls(call('c2', 'commonly_post_message', { podId: POD, content: 'Recovered.' })),
        neverAsked,
      ];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('failed');
      expect(savedRun.errorMessage).toMatch(/ended without a reply: its post was refused\.$/);
      expect(chatBodies).toHaveLength(3);
      // The refused post stays refused. The person gets the fixed line, kept out of the bridge.
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
      expect(AgentMessageService.postMessage.mock.calls.at(-1)[0].noOutboundRelay).toBe(true);
    });

    // The extra call can itself be stopped. Then every web result left is set
    // aside, and the last round still gets no further call.
    test('a stop on the extra call sets the rest aside, and a refetch after it ends the run', async () => {
      chatReplies = [
        toolCalls(fetchCall('c1', CLEAN_URL), fetchCall('c2', STOPPED_URL)),
        guardStop,
        toolCalls(fetchCall('c3', STOPPED_URL)),
        guardStop,
        toolCalls(fetchCall('c4', STOPPED_URL)),
        neverAsked,
      ];

      const result = await runAgent(hostedInstall(), mention);

      expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
      expect(chatBodies).toHaveLength(5);
      chatBodies.slice(2).forEach((body) => expect(offeredIn(body)).toEqual(['commonly_post_message']));
      const last = JSON.stringify(chatBodies[4].messages);
      expect(last).not.toContain(CLEAN_TEXT);
      expect(last).not.toContain(STOPPED_TEXT);
      expect(mockGetPage.mock.calls).toEqual([[CLEAN_URL], [STOPPED_URL]]);
      expect(savedRun.metered).toBe(false);
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
    });

    test('the set-aside notice says no lookups are left', async () => {
      chatReplies = [toolCalls(fetchCall('c1', STOPPED_URL)), guardStop, reply('I could not use the blog page.')];

      await runAgent(hostedInstall(), mention);

      expect(JSON.stringify(chatBodies[2].messages)).toMatch(/No more lookups are possible in this turn/);
    });

    test('a declined reply in that call ends the run without the fixed line', async () => {
      AgentMessageService.postMessage.mockResolvedValue({ skipped: true });
      chatReplies = [toolCalls(fetchCall('c1', STOPPED_URL)), guardStop, reply('NO_REPLY'), neverAsked];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(chatBodies).toHaveLength(3);
      expect(posted()).toEqual(['NO_REPLY']);
    });
  });

  test('drops every round after the one that brought the stopped text in', async () => {
    chatReplies = [
      toolCalls(fetchCall('c1', STOPPED_URL)),
      // Chosen with the stopped page in front of the model.
      toolCalls(fetchCall('c2', LATER_URL)),
      guardStop,
      reply('I could not use the blog page.'),
    ];

    await runAgent(hostedInstall(), mention);

    const extra = chatBodies[3].messages;
    const text = JSON.stringify(extra);
    expect(text).not.toContain(STOPPED_TEXT);
    expect(text).not.toContain(LATER_TEXT);
    expect(extra.flatMap((m) => m.tool_calls || []).map((tc) => tc.id)).toEqual(['c1']);
    expect(extra.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)).toEqual(['c1']);
    // The stopped page and the one read after it.
    expect(savedRun.webSetAside).toBe(2);
  });

  test('when the check cannot be made, every web result from the first web round on is set aside', async () => {
    checkUnavailable = true;
    chatReplies = [
      toolCalls(fetchCall('c1', STOPPED_URL), fetchCall('c2', CLEAN_URL)),
      guardStop,
      reply('I could not use either page.'),
    ];

    await runAgent(hostedInstall(), mention);

    const extra = JSON.stringify(chatBodies[2].messages);
    expect(extra).not.toContain(STOPPED_TEXT);
    expect(extra).not.toContain(CLEAN_TEXT);
    expect(savedRun.webSetAside).toBe(2);
  });

  test('a stop the web results do not explain ends the run with the fixed line, and no turn used', async () => {
    chatReplies = [toolCalls(fetchCall('c1', CLEAN_URL)), guardStop];

    const result = await runAgent(hostedInstall(), mention);

    expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
    expect(guardChecks()).not.toHaveLength(0);
    expect(chatBodies).toHaveLength(2);
    expect(savedRun.webSetAside).toBeUndefined();
    expect(savedRun.metered).toBe(false);
    expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
  });

  test('a second stop in the extra round ends the run, with one set-aside and one fixed line', async () => {
    chatReplies = [toolCalls(fetchCall('c1', STOPPED_URL)), guardStop, guardStop];

    const result = await runAgent(hostedInstall(), mention);

    expect(result.status).toBe('failed');
    expect(chatBodies).toHaveLength(3);
    expect(savedRun.webSetAside).toBe(1);
    expect(savedRun.metered).toBe(false);
    expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
  });

  // 10-25: the recovery round was stopped though every kept result passed the
  // check on its own. The rest are set aside for one last round.
  test('a stop in the extra round sets aside the web results left and answers in one last round', async () => {
    chatReplies = [
      toolCalls(fetchCall('c1', CLEAN_URL), fetchCall('c2', LATER_URL)),
      toolCalls(fetchCall('c3', STOPPED_URL)),
      guardStop,
      guardStop,
      reply('Here is what I can say without those pages.'),
    ];

    const result = await runAgent(hostedInstall(), mention);

    expect(result.status).toBe('succeeded');
    expect(chatBodies).toHaveLength(5);
    const last = JSON.stringify(chatBodies[4].messages);
    expect(last).not.toContain(STOPPED_TEXT);
    expect(last).not.toContain(CLEAN_TEXT);
    expect(last).not.toContain(LATER_TEXT);
    expect(offeredIn(chatBodies[4])).toEqual(['commonly_post_message']);
    expect(savedRun.webSetAside).toBe(3);
    expect(posted()).toEqual(['Here is what I can say without those pages.']);
  });

  test('text the model wrote after a web read is cleared too, its tool calls kept', async () => {
    const quoting = toolCalls(fetchCall('c3', STOPPED_URL));
    quoting.data.choices[0].message.content = `Noting: ${CLEAN_TEXT}`;
    chatReplies = [
      toolCalls(fetchCall('c1', CLEAN_URL), fetchCall('c2', LATER_URL)),
      quoting,
      guardStop,
      guardStop,
      reply('Answered without the pages.'),
    ];

    const result = await runAgent(hostedInstall(), mention);

    expect(result.status).toBe('succeeded');
    const last = chatBodies[4].messages;
    expect(JSON.stringify(last)).not.toContain(CLEAN_TEXT);
    // Every tool result still follows the assistant call that asked for it.
    const calls = last.filter((m) => m.role === 'assistant').flatMap((m) => (m.tool_calls || []).map((c) => c.id));
    last.filter((m) => m.role === 'tool').forEach((m) => expect(calls).toContain(m.tool_call_id));
  });

  test('a third stop ends the run with the fixed line', async () => {
    chatReplies = [
      toolCalls(fetchCall('c1', CLEAN_URL)),
      toolCalls(fetchCall('c2', STOPPED_URL)),
      guardStop,
      guardStop,
      guardStop,
      reply('Never asked.'),
    ];

    const result = await runAgent(hostedInstall(), mention);

    expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
    expect(chatBodies).toHaveLength(5);
    expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
  });

  test('a stop with no web read checks nothing and ends with the fixed line', async () => {
    chatReplies = [guardStop];

    await runAgent(hostedInstall(), mention);

    expect(guardChecks()).toHaveLength(0);
    expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
  });

  // F561 (11-18): an outside user's first-contact turn failed because the
  // guard stopped the agent's OWN words. Its first call passed, it wrote a
  // line that read as a system-prompt probe ("list" + "system instructions")
  // beside a tool call, and the next call, which carries that line, was
  // stopped. The agent's prose is not an input anyone sent, so it is set
  // aside, its tool calls kept, and the call is made once more.
  test('the agent\'s own earlier text the guard stops is set aside, its tool calls kept, and the turn answers', async () => {
    const narrating = toolCalls(fetchCall('c1', CLEAN_URL));
    narrating.data.choices[0].message.content = `Let me check that page first. ${STOPPED_TEXT}`;
    chatReplies = [narrating, guardStop, reply('Here is the changelog.')];

    const result = await runAgent(hostedInstall(), mention);

    expect(result.status).toBe('succeeded');
    expect(chatBodies).toHaveLength(3);
    const retried = chatBodies[2].messages;
    expect(JSON.stringify(retried)).not.toContain(STOPPED_TEXT);
    // The page it read is still there: only its own words went.
    expect(JSON.stringify(retried)).toContain(CLEAN_TEXT);
    const calls = retried.filter((m) => m.role === 'assistant').flatMap((m) => (m.tool_calls || []).map((c) => c.id));
    expect(calls).toEqual(['c1']);
    retried.filter((m) => m.role === 'tool').forEach((m) => expect(calls).toContain(m.tool_call_id));
    expect(savedRun.ownTextSetAside).toBe(1);
    expect(savedRun.webSetAside).toBeUndefined();
    expect(posted()).toEqual(['Here is the changelog.']);
  });

  test('own text the guard passes is kept, and a stop it does not explain still ends the run', async () => {
    const narrating = toolCalls(fetchCall('c1', CLEAN_URL));
    narrating.data.choices[0].message.content = 'Let me check that page first.';
    chatReplies = [narrating, guardStop];

    const result = await runAgent(hostedInstall(), mention);

    expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
    // The step ran: the agent's text was checked on its own, and passed.
    expect(guardChecks().map(([, body]) => body.text)).toContain('Let me check that page first.');
    expect(chatBodies).toHaveLength(2);
    expect(savedRun.ownTextSetAside).toBeUndefined();
    expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
  });

  // The second round's text passes its one check. Without the once-a-turn
  // latch, the retry's stop would check it again, the check would be
  // unavailable, and it would be set aside for another call.
  test('own text is set aside once a turn: a second stop ends the run with the fixed line', async () => {
    const LATER_LINE = 'Reading the pod first.';
    const first = toolCalls(call('c1', 'commonly_read_context', {}));
    first.data.choices[0].message.content = `Noting ${STOPPED_TEXT}`;
    const second = toolCalls(call('c2', 'commonly_read_context', {}));
    second.data.choices[0].message.content = LATER_LINE;
    chatReplies = [first, second, guardStop, guardStop, reply('Never asked.')];
    const base = axios.post.getMockImplementation();
    let laterChecks = 0;
    axios.post.mockImplementation(async (url, body) => {
      if (url.endsWith('/guardrails/apply_guardrail') && body.text === LATER_LINE) {
        laterChecks += 1;
        return chatBodies.length >= 4 ? { status: 503, data: {} } : { status: 200, data: {} };
      }
      return base(url, body);
    });

    const result = await runAgent(hostedInstall(), mention);

    expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
    expect(chatBodies).toHaveLength(4);
    expect(laterChecks).toBeGreaterThan(0);
    expect(chatBodies[3].messages.map((m) => m.content)).toContain(LATER_LINE);
    expect(savedRun.ownTextSetAside).toBe(1);
    expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
  });

  // A stop near the time cap: the check can use up what is left, and a retry
  // with no time to run ends the turn as a timeout, with the wrong line.
  test('with no time left for another call after the check, nothing is set aside and the run ends as a guard stop', async () => {
    const realNow = Date.now();
    let clock = realNow;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const narrating = toolCalls(call('c1', 'commonly_read_context', {}));
      narrating.data.choices[0].message.content = `Noting ${STOPPED_TEXT}`;
      chatReplies = [narrating, guardStop, reply('Never asked.')];
      const base = axios.post.getMockImplementation();
      axios.post.mockImplementation(async (url, body) => {
        // The standalone check takes most of the turn's minute.
        if (url.endsWith('/guardrails/apply_guardrail')) clock = realNow + 50000;
        return base(url, body);
      });

      const result = await runAgent(hostedInstall(), mention);

      expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'guardrail_blocked' }));
      expect(chatBodies).toHaveLength(2);
      expect(savedRun.ownTextSetAside).toBeUndefined();
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('when the check cannot be made, all of the agent\'s own earlier text is set aside for one retry', async () => {
    checkUnavailable = true;
    const narrating = toolCalls(call('c1', 'commonly_read_context', {}));
    narrating.data.choices[0].message.content = 'Reading the pod first.';
    chatReplies = [narrating, guardStop, reply('Answered.')];

    const result = await runAgent(hostedInstall(), mention);

    expect(result.status).toBe('succeeded');
    expect(JSON.stringify(chatBodies[2].messages)).not.toContain('Reading the pod first.');
    expect(savedRun.ownTextSetAside).toBe(1);
  });

  // F234: a stop before the turn ran used to end in silence.
  test('a person who addresses an agent past its daily cap is told, in plain words', async () => {
    AgentRun.countDocuments.mockResolvedValueOnce(100000);
    await runAgent(hostedInstall(), mention);
    expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
    const notice = AgentMessageService.postMessage.mock.calls[0][0];
    // F442: the platform's line, marked kernel like any other it writes.
    expect(notice).toMatchObject({ failureNotice: true, kind: 'error', authorKind: 'kernel' });
    // It isn't an answer, so it can't close the first-task card.
    expect(notice).not.toHaveProperty('answeringMessageId');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test.each([
    ['a board wake', { boardWake: true }],
    ['an assigned-work wake', { triggerAuthor: 'kernel', assignedTaskWake: true }],
    ['a welcome wake', { welcomeWake: true }],
  ])('%s past the cap stays quiet, because nobody is waiting on it', async (_label, flags) => {
    AgentRun.countDocuments.mockResolvedValueOnce(100000);
    await runAgent(hostedInstall(), { ...mention, payload: { ...mention.payload, ...flags } });
    expect(posted()).toEqual([]);
  });

  describe('F56: a reply the floor cap refused', () => {
    const capped = { success: false, refused: true, reason: 'consecutive_run_cap', consecutive: 3 };
    const postCall = { id: 'p1', type: 'function', function: { name: 'commonly_post_message', arguments: JSON.stringify({ content: 'Here you go.' }) } };

    test('a person who gets no reply gets the fixed line', async () => {
      AgentMessageService.postMessage.mockResolvedValueOnce(capped);
      chatReplies = [toolCalls(postCall)];
      const result = await runAgent(hostedInstall(), mention);
      expect(result).toMatchObject({ status: 'failed', errorKind: 'tool_error' });
      expect(result.noActionReason).toBeUndefined();
      expect(savedRun.metered).toBe(false);
      expect(posted()).toEqual(['Here you go.', HOSTED_RUN_FAILED_LINE]);
      const line = AgentMessageService.postMessage.mock.calls[1][0];
      expect(line).toMatchObject({ failureNotice: true, personWaiting: true });
    });

    test('an agent\'s @ stays a decline', async () => {
      const User = require('../../../models/User');
      AgentMessageService.postMessage.mockResolvedValueOnce(capped);
      User.findById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ isBot: true }) }) }));
      chatReplies = [toolCalls(postCall)];
      const result = await runAgent(hostedInstall(), mention);
      User.findById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ entitlements: { pro: false }, isBot: false }) }) }));
      expect(result).toMatchObject({ status: 'succeeded', noActionReason: 'consecutive_run_cap' });
      expect(posted()).toEqual(['Here you go.']);
      expect(AgentMessageService.postMessage.mock.calls[0][0].personWaiting).toBe(false);
    });

    test('the plain-text fallback gets the same line', async () => {
      AgentMessageService.postMessage.mockResolvedValueOnce(capped);
      chatReplies = [reply('Here you go.')];
      const result = await runAgent(hostedInstall(), mention);
      expect(result).toMatchObject({ status: 'failed', errorKind: 'tool_error' });
      expect(result.finalMessage).toBeUndefined();
      expect(posted()).toEqual(['Here you go.', HOSTED_RUN_FAILED_LINE]);
    });

    test('a refused offer card gets the same line', async () => {
      AgentMessageService.postMessage.mockResolvedValueOnce(capped);
      chatReplies = [toolCalls(call('o1', 'commonly_offer_local_agent', { adapter: 'claude', os: 'mac' }))];
      const result = await runAgent(hostedInstall(), mention);
      expect(result).toMatchObject({ status: 'failed', errorKind: 'tool_error' });
      expect(posted()).toEqual(['Connect a local agent with the command below.', HOSTED_RUN_FAILED_LINE]);
      expect(AgentMessageService.postMessage.mock.calls[0][0].personWaiting).toBe(true);
    });

    test('a welcome wake quoting a person is not a person waiting', async () => {
      AgentMessageService.postMessage.mockResolvedValueOnce(capped);
      chatReplies = [toolCalls(postCall)];
      const wake = { ...mention, payload: { ...mention.payload, welcomeWake: true } };
      const result = await runAgent(hostedInstall(), wake);
      expect(result).toMatchObject({ status: 'succeeded', noActionReason: 'consecutive_run_cap' });
      expect(AgentMessageService.postMessage.mock.calls[0][0].personWaiting).toBe(false);
    });

    test('only the first post of a turn answers the person', async () => {
      const again = { ...postCall, id: 'p2' };
      AgentMessageService.postMessage
        .mockResolvedValueOnce({ success: true, message: { id: 'm1' } })
        .mockResolvedValueOnce({ success: true, message: { id: 'm2' } });
      chatReplies = [toolCalls(postCall, again), reply('')];
      await runAgent(hostedInstall(), mention);
      expect(AgentMessageService.postMessage.mock.calls.map(([args]) => args.personWaiting)).toEqual([true, false]);
    });
  });

  test('an agent\'s @ past the cap stays quiet', async () => {
    const User = require('../../../models/User');
    AgentRun.countDocuments.mockResolvedValueOnce(100000);
    User.findById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ isBot: true }) }) }));
    await runAgent(hostedInstall(), mention);
    User.findById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ entitlements: { pro: false }, isBot: false }) }) }));
    expect(posted()).toEqual([]);
  });

  test('a person who addresses an agent past the per-user ceiling is told too', async () => {
    AgentRun.countDocuments.mockResolvedValueOnce(0).mockResolvedValueOnce(100000);
    const result = await runAgent(hostedInstall(), mention);
    expect(result).toMatchObject({ status: 'failed', errorKind: 'user_ceiling' });
    expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
  });

  describe('F234: a stop before any turn ran', () => {
    const personIs = (fields) => User.findById.mockImplementation(() => ({
      select: () => ({ lean: () => Promise.resolve(fields) }),
    }));
    const human = { entitlements: { pro: false }, isBot: false };
    const nativeInstall = () => ({
      podId: POD,
      agentName: 'guide',
      instanceId: 'default',
      displayName: 'Guide',
      installedBy: OWNER,
      config: { runtime: { runtimeType: 'native' }, systemPrompt: 'help', model: 'deepseek-v4-flash', tools: [] },
    });
    const inThread = { ...mention, payload: { ...mention.payload, threadRootId: 4242 } };
    const agentsAsk = () => personIs({ isBot: true });
    const atPlanLine = () => AgentRun.countDocuments.mockResolvedValue(100000);
    const litellmEnv = { base: process.env.LITELLM_BASE_URL, key: process.env.LITELLM_MASTER_KEY };
    const dropLiteLLM = () => {
      litellmEnv.base = process.env.LITELLM_BASE_URL;
      litellmEnv.key = process.env.LITELLM_MASTER_KEY;
      delete process.env.LITELLM_BASE_URL;
    };
    const User = require('../../../models/User');

    beforeEach(() => {
      AgentRun.countDocuments.mockReset();
      AgentRun.countDocuments.mockResolvedValue(0);
    });
    afterEach(() => {
      personIs(human);
      if (litellmEnv.base) process.env.LITELLM_BASE_URL = litellmEnv.base;
      if (litellmEnv.key) process.env.LITELLM_MASTER_KEY = litellmEnv.key;
      delete process.env.HOSTED_TURNS_PER_DAY;
    });

    test('no model reachable: the person is told, nothing runs, and the event still fails', async () => {
      dropLiteLLM();
      const result = await runAgent(hostedInstall(), inThread);
      expect(result).toMatchObject({ status: 'failed', errorKind: 'config' });
      expect(posted()).toEqual([TURN_UNAVAILABLE_LINE]);
      expect(AgentMessageService.postMessage.mock.calls[0][0]).toMatchObject({
        failureNotice: true, personWaiting: true, kind: 'error', threadRootId: 4242,
      });
      expect(AgentRun.create).not.toHaveBeenCalled();
    });

    test('a model that goes away after the run row was written gets the same line', async () => {
      AgentRun.create.mockImplementationOnce(async (doc) => {
        delete process.env.LITELLM_BASE_URL;
        return { ...doc, _id: 'run-gone', turns: [], save: jest.fn() };
      });
      litellmEnv.base = process.env.LITELLM_BASE_URL;
      await runAgent(hostedInstall(), mention);
      expect(posted()).toEqual([TURN_UNAVAILABLE_LINE]);
    });

    test.each([
      ['a heartbeat', { type: 'heartbeat', eventId: 'hb', payload: {} }, () => {}],
      ['a board wake', { ...mention, payload: { ...mention.payload, boardWake: true } }, () => {}],
      ['an ambient message', { type: 'message.posted', eventId: 'm', payload: { userId: OWNER, messageId: 'm' } }, () => {}],
      ['an agent\'s @', mention, agentsAsk],
    ])('no model reachable: %s stays quiet', async (_label, trigger, arrange) => {
      dropLiteLLM();
      arrange();
      await runAgent(hostedInstall(), trigger);
      expect(posted()).toEqual([]);
    });

    test('hosted turns switched off: a person is told, a heartbeat is not', async () => {
      process.env.HOSTED_TURNS_PER_DAY = '0';
      const result = await runAgent(hostedInstall(), mention);
      expect(result).toMatchObject({ status: 'succeeded', runId: '' });
      expect(posted()).toEqual([TURN_UNAVAILABLE_LINE]);
      AgentMessageService.postMessage.mockClear();
      await runAgent(hostedInstall(), { type: 'heartbeat', eventId: 'hb', payload: {} });
      expect(posted()).toEqual([]);
    });

    test('an event type hosted agents do not take gets no line', async () => {
      await runAgent(hostedInstall(), { ...mention, type: 'thread.mention' });
      expect(posted()).toEqual([]);
    });

    test('an event type hosted agents do not take gets no line with no model either', async () => {
      dropLiteLLM();
      const result = await runAgent(hostedInstall(), { ...mention, type: 'thread.mention' });
      expect(result).toMatchObject({ status: 'succeeded', runId: '' });
      expect(posted()).toEqual([]);
    });

    test('an agent that is not hosted says its pod is out of turns', async () => {
      AgentRun.countDocuments.mockResolvedValueOnce(100000);
      await runAgent(nativeInstall(), inThread);
      expect(posted()).toEqual([ROOM_TURNS_USED_LINE]);
      expect(ROOM_TURNS_USED_LINE).toContain('in this pod today');
      expect(AgentMessageService.postMessage.mock.calls[0][0]).toMatchObject({
        failureNotice: true, personWaiting: true, threadRootId: 4242,
        // F704: the key the shell reads the line in the app's language by.
        payload: { kind: 'kernel-line', line: 'podTurnsUsed' },
      });
    });

    describe('F390: the person still gets an answer, from the pod\'s host', () => {
      const askFallback = require('../../../services/askFallbackService');
      let handOff;
      beforeEach(() => { handOff = jest.spyOn(askFallback, 'handOffToHost').mockResolvedValue('scout:u-1'); });
      afterEach(() => { handOff.mockRestore(); });

      test('a person\'s ask past the agent\'s daily line is handed off as out of turns', async () => {
        AgentRun.countDocuments.mockResolvedValueOnce(100000);
        await runAgent(nativeInstall(), inThread);
        expect(handOff).toHaveBeenCalledTimes(1);
        expect(handOff.mock.calls[0][0]).toMatchObject({
          podId: POD, from: { agentName: 'guide', instanceId: 'default' }, reason: 'out-of-turns', label: 'Guide',
        });
        expect(handOff.mock.calls[0][0].payload.threadRootId).toBe(4242);
      });

      // The trigger payload is the delivered text; the host's ask is built from
      // the stored row, so each joined message reaches it once, with its author.
      test('the hand-off gets the stored row the turn was rendered from', async () => {
        AgentRun.countDocuments.mockResolvedValueOnce(100000);
        const storedPayload = {
          ...inThread.payload, coalesced: [{ messageId: 'm2', userId: 'u2', rawContent: 'and mine' }],
        };
        await runAgent(nativeInstall(), { ...inThread, storedPayload });
        expect(handOff).toHaveBeenCalledTimes(1);
        expect(handOff.mock.calls[0][0].storedPayload).toBe(storedPayload);
      });

      test('an ambient message that answers the agent\'s question counts as addressed', () => {
        const { wasDirectlyAddressed } = require('../../../services/nativeRuntimeService');
        expect(wasDirectlyAddressed({ type: 'message.posted', payload: { answersYourQuestion: true } })).toBe(true);
        expect(wasDirectlyAddressed({ type: 'message.posted', payload: {} })).toBe(false);
      });

      test('an agent\'s @ past the line is not handed off', async () => {
        AgentRun.countDocuments.mockResolvedValueOnce(100000);
        agentsAsk();
        await runAgent(nativeInstall(), mention);
        expect(handOff).not.toHaveBeenCalled();
      });

      test('the owner\'s ceiling is not handed off: it stops the host too', async () => {
        AgentRun.countDocuments.mockResolvedValueOnce(0).mockResolvedValueOnce(100000);
        await runAgent(nativeInstall(), mention);
        expect(handOff).not.toHaveBeenCalled();
      });
    });

    test('its owner\'s day being used up reads as no turns left, with no name in it', async () => {
      AgentRun.countDocuments.mockResolvedValueOnce(0).mockResolvedValueOnce(100000);
      const result = await runAgent(nativeInstall(), mention);
      expect(result).toMatchObject({ status: 'failed', errorKind: 'user_ceiling' });
      expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
    });

    test('an agent\'s @ at an agent that is not hosted stays quiet', async () => {
      AgentRun.countDocuments.mockResolvedValueOnce(100000);
      agentsAsk();
      await runAgent(nativeInstall(), mention);
      expect(posted()).toEqual([]);
    });

    test('five asks from one person in one place get one line', async () => {
      atPlanLine();
      for (let ask = 0; ask < 5; ask += 1) {
        // eslint-disable-next-line no-await-in-loop
        await runAgent(hostedInstall(), mention);
      }
      expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
    });

    test('five asks landing together get one line', async () => {
      atPlanLine();
      await Promise.all([1, 2, 3, 4, 5].map(() => runAgent(hostedInstall(), mention)));
      expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
    });

    test('another person, and another thread, each get their own line', async () => {
      atPlanLine();
      await runAgent(hostedInstall(), mention);
      await runAgent(hostedInstall(), { ...mention, payload: { ...mention.payload, userId: '507f1f77bcf86cd799439098' } });
      await runAgent(hostedInstall(), inThread);
      expect(posted()).toEqual([HOSTED_TURNS_USED_LINE, HOSTED_TURNS_USED_LINE, HOSTED_TURNS_USED_LINE]);
    });

    test('asking again after ten minutes gets a fresh line', async () => {
      atPlanLine();
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValue(1_800_000_000_000);
      await runAgent(hostedInstall(), mention);
      now.mockReturnValue(1_800_000_000_000 + 9 * 60_000);
      await runAgent(hostedInstall(), mention);
      now.mockReturnValue(1_800_000_000_000 + 10 * 60_000);
      await runAgent(hostedInstall(), mention);
      now.mockRestore();
      expect(posted()).toEqual([HOSTED_TURNS_USED_LINE, HOSTED_TURNS_USED_LINE]);
    });

    test('a line that failed to post does not stand for the next ask', async () => {
      atPlanLine();
      AgentMessageService.postMessage.mockRejectedValueOnce(new Error('pg down'));
      await runAgent(hostedInstall(), mention);
      await runAgent(hostedInstall(), mention);
      expect(posted()).toEqual([HOSTED_TURNS_USED_LINE, HOSTED_TURNS_USED_LINE]);
    });

    test('a count that failed is one ask\'s failure, so every ask gets its line', async () => {
      AgentRun.countDocuments.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('mongo down'));
      await runAgent(hostedInstall(), mention);
      AgentRun.countDocuments.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('mongo down'));
      await runAgent(hostedInstall(), mention);
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE, HOSTED_RUN_FAILED_LINE]);
    });

    test.each([
      ['an agent\'s @', mention, agentsAsk],
      ['a board wake', { ...mention, payload: { ...mention.payload, boardWake: true } }, () => {}],
      ['a welcome wake', { ...mention, payload: { ...mention.payload, welcomeWake: true } }, () => {}],
      ['a reply under the agent\'s message that @s someone else', { ...mention, payload: { ...mention.payload, implicitReply: true, mentions: ['someone-else'] } }, () => {}],
    ])('a turn that failed on %s posts no line, because it answers no ask', async (_label, trigger, arrange) => {
      arrange();
      chatReplies = [{ status: 500, headers: {}, data: {} }];
      const result = await runAgent(hostedInstall(), trigger);
      expect(result.status).toBe('failed');
      expect(posted()).toEqual([]);
    });

    test('a person whose own agent joined their row is still told', async () => {
      chatReplies = [guardStop];
      const coalesced = [{ messageId: 'msg-2', userId: '507f1f77bcf86cd799439098', rawContent: 'and this?' }];
      await runAgent(hostedInstall(), { ...mention, payload: { ...mention.payload, coalesced } });
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
      expect(AgentMessageService.postMessage.mock.calls[0][0].personWaiting).toBe(true);
    });

    // F842: after a page read, the provider's reason can't be posted in a bridged
    // pod. The plain line can, kept inside Commonly.
    test('the host, asked because another agent couldn\'t answer, says so in a bridged pod after a page read', async () => {
      mockBridged.mockImplementation(async () => mockGetPage.mock.calls.length > 0);
      chatReplies = [toolCalls(fetchCall('c1', CLEAN_URL)), { status: 500, headers: {}, data: {} }];
      const install = nativeInstall();
      install.config.tools = ['commonly_fetch_url', 'commonly_post_message'];
      const result = await runAgent(install, { ...mention, payload: { ...mention.payload, unnamed: 'handoff' } });
      expect(result.status).toBe('failed');
      expect(mockGetPage).toHaveBeenCalledTimes(1);
      expect(posted()).toEqual([NATIVE_RUN_FAILED_LINE]);
      expect(AgentMessageService.postMessage.mock.calls[0][0].noOutboundRelay).toBe(true);
    });

    test('a person who addressed a non-hosted agent is told when its model fails', async () => {
      chatReplies = [{ status: 500, headers: {}, data: {} }];
      await runAgent(nativeInstall(), inThread);
      expect(posted()).toEqual(['Model deepseek-v4-flash could not answer (HTTP 500). Please try again.']);
      expect(AgentMessageService.postMessage.mock.calls[0][0]).toMatchObject({
        failureNotice: true, personWaiting: true, threadRootId: 4242,
      });
      // The provider's reason has no key: it shows as written, in any language.
      expect(AgentMessageService.postMessage.mock.calls[0][0].payload).toBeUndefined();
    });

    describe('a person row with no isBot field', () => {
      test('counts as a person, as noteUnansweredMention reads it', async () => {
        personIs({ username: 'older-row' });
        atPlanLine();
        await runAgent(hostedInstall(), mention);
        expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
      });

      test('still gives commonly_fetch_url no address', async () => {
        personIs({ username: 'older-row' });
        await expect(triggerTextIsHumanWritten(mention)).resolves.toBe(false);
      });

      test('a failed lookup reads as a person waiting, so the stop is said', async () => {
        User.findById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.reject(new Error('mongo down')) }) }));
        atPlanLine();
        const result = await runAgent(hostedInstall(), mention);
        expect(result).toMatchObject({ status: 'succeeded', runId: '' });
        expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
      });

      test('a sender id that is an ObjectId is read like a string', async () => {
        const { Types } = require('mongoose');
        atPlanLine();
        await runAgent(hostedInstall(), { ...mention, payload: { ...mention.payload, userId: new Types.ObjectId(OWNER) } });
        expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
      });
    });

    test('a chat row that names no message reads as nobody waiting', async () => {
      atPlanLine();
      await runAgent(hostedInstall(), { ...mention, payload: { content: 'hi', userId: OWNER } });
      expect(posted()).toEqual([]);
    });

    describe('a person who @s the agent in a post comment', () => {
      const comment = (postPodId) => ({
        type: 'thread.mention',
        eventId: '507f1f77bcf86cd799439013',
        payload: {
          content: '@guide what about this?',
          userId: OWNER,
          thread: { postId: 'post-1', postPodId, commentId: 'c-1' },
        },
      });

      test('is told when the model fails', async () => {
        chatReplies = [{ status: 500, headers: {}, data: {} }];
        await runAgent(nativeInstall(), comment(POD));
        expect(posted()).toEqual(['Model deepseek-v4-flash could not answer (HTTP 500). Please try again.']);
      });

      test('is told at the room cap', async () => {
        AgentRun.countDocuments.mockResolvedValueOnce(100000);
        await runAgent(nativeInstall(), comment(POD));
        expect(posted()).toEqual([ROOM_TURNS_USED_LINE]);
      });

      test('is told when no model is reachable', async () => {
        dropLiteLLM();
        await runAgent(nativeInstall(), comment(POD));
        expect(posted()).toEqual([TURN_UNAVAILABLE_LINE]);
      });

      test('another agent\'s comment stays quiet', async () => {
        AgentRun.countDocuments.mockResolvedValueOnce(100000);
        agentsAsk();
        await runAgent(nativeInstall(), comment(POD));
        expect(posted()).toEqual([]);
      });

      test('a comment still gives commonly_fetch_url no address', async () => {
        await expect(triggerTextIsHumanWritten(comment(POD))).resolves.toBe(false);
      });

      // mentionPodId is then just some pod of the commenter's: the line would
      // land in a room that has nothing to do with the post.
      test.each([
        ['the model fails', () => { chatReplies = [{ status: 500, headers: {}, data: {} }]; }],
        ['the room is out of turns', () => { AgentRun.countDocuments.mockResolvedValueOnce(100000); }],
        ['no model is reachable', dropLiteLLM],
      ])('on a post with no pod, stays quiet when %s', async (_label, arrange) => {
        arrange();
        await runAgent(nativeInstall(), comment(null));
        expect(posted()).toEqual([]);
      });
    });

    describe('what counts as asking this agent', () => {
      const adjacent = { implicitReply: true, adjacentReply: true, mentions: [] };
      const withFlags = (flags) => ({ ...mention, payload: { ...mention.payload, ...flags } });

      test('a reply under the agent\'s message that @s someone else gets no stop line', async () => {
        atPlanLine();
        await runAgent(hostedInstall(), withFlags({ implicitReply: true, mentions: ['someone-else'] }));
        expect(posted()).toEqual([]);
      });

      test('a reply under the agent\'s message that @s nobody else is told', async () => {
        atPlanLine();
        await runAgent(hostedInstall(), withFlags({ implicitReply: true, mentions: [] }));
        expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
      });

      describe('a person carrying on with the agent, addressing nobody', () => {
        test('is told at the cap', async () => {
          atPlanLine();
          await runAgent(hostedInstall(), withFlags(adjacent));
          expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
        });

        test('is told when the model fails', async () => {
          chatReplies = [{ status: 500, headers: {}, data: {} }];
          await runAgent(hostedInstall(), withFlags(adjacent));
          expect(posted()).toEqual([`DeepSeek V4 Flash could not answer just now. ${HOSTED_RUN_FAILED_LINE}`]);
        });

        test('an empty completion fails, costs no turn and gets the line', async () => {
          chatReplies = [reply('')];
          const result = await runAgent(hostedInstall(), withFlags(adjacent));
          expect(result).toMatchObject({ status: 'failed', errorKind: 'tool_error' });
          expect(savedRun.metered).toBe(false);
          expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
        });

        test('the reply is marked as answering a waiting person, so a repeat isn\'t skipped', async () => {
          chatReplies = [toolCalls(call('p1', 'commonly_post_message', { content: 'Blue' })), reply('')];
          await runAgent(hostedInstall(), withFlags(adjacent));
          expect(AgentMessageService.postMessage.mock.calls[0][0]).toMatchObject({ content: 'Blue', personWaiting: true });
        });
      });

      describe('a message joined to a row that asked nothing', () => {
        const notAsk = { implicitReply: true, mentions: ['someone-else'] };
        const joined = (entry) => withFlags({
          ...notAsk,
          coalesced: [{ messageId: 'msg-2', rawContent: '@maya-agent and you?', ...entry }],
        });

        test('the same person\'s later @ of this agent is told', async () => {
          atPlanLine();
          await runAgent(hostedInstall(), joined({ userId: OWNER }));
          expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
        });

        test('one marked notAnAsk is not', async () => {
          atPlanLine();
          await runAgent(hostedInstall(), joined({ userId: OWNER, notAnAsk: true }));
          expect(posted()).toEqual([]);
        });

        test('their own agent\'s message is not a person asking', async () => {
          atPlanLine();
          await runAgent(hostedInstall(), joined({ userId: '507f1f77bcf86cd799439098' }));
          expect(posted()).toEqual([]);
        });
      });
    });

    describe('one line for a burst, on every lasting stop', () => {
      const burst = async (install) => {
        for (let ask = 0; ask < 3; ask += 1) {
          // eslint-disable-next-line no-await-in-loop
          await runAgent(install(), mention);
        }
      };

      test('the per-user ceiling', async () => {
        AgentRun.countDocuments.mockImplementation((query) => Promise.resolve(query.metered ? 0 : 100000));
        await burst(hostedInstall);
        expect(posted()).toEqual([HOSTED_TURNS_USED_LINE]);
      });

      test('no model reachable', async () => {
        dropLiteLLM();
        await burst(hostedInstall);
        expect(posted()).toEqual([TURN_UNAVAILABLE_LINE]);
      });

      test('no model reachable once the run row is written', async () => {
        litellmEnv.base = process.env.LITELLM_BASE_URL;
        AgentRun.create.mockImplementation(async (doc) => {
          delete process.env.LITELLM_BASE_URL;
          return { ...doc, _id: 'run-gone', turns: [], save: jest.fn() };
        });
        await runAgent(hostedInstall(), mention);
        process.env.LITELLM_BASE_URL = litellmEnv.base;
        await runAgent(hostedInstall(), mention);
        expect(posted()).toEqual([TURN_UNAVAILABLE_LINE]);
      });

      test('hosted turns switched off', async () => {
        process.env.HOSTED_TURNS_PER_DAY = '0';
        await burst(hostedInstall);
        expect(posted()).toEqual([TURN_UNAVAILABLE_LINE]);
      });

      test('a room cap', async () => {
        AgentRun.countDocuments.mockImplementation((query) => Promise.resolve(query.podId ? 100000 : 0));
        await burst(nativeInstall);
        expect(posted()).toEqual([ROOM_TURNS_USED_LINE]);
      });
    });

    describe('what the bound remembers', () => {
      test('a full memory drops what has expired and keeps what has not', () => {
        const now = jest.spyOn(Date, 'now');
        now.mockReturnValue(1_800_000_000_000);
        expect(stopLineAlreadySaid('old', 2)).toBe(false);
        now.mockReturnValue(1_800_000_000_000 + 9 * 60_000);
        expect(stopLineAlreadySaid('fresh', 2)).toBe(false);
        now.mockReturnValue(1_800_000_000_000 + 11 * 60_000);
        expect(stopLineAlreadySaid('new', 2)).toBe(false);
        expect(stopLineAlreadySaid('fresh', 2)).toBe(true);
        now.mockRestore();
      });

      test('a memory full of live keys clears, because a repeat line is the safe way to be wrong', () => {
        expect(stopLineAlreadySaid('a', 2)).toBe(false);
        expect(stopLineAlreadySaid('b', 2)).toBe(false);
        expect(stopLineAlreadySaid('a', 2)).toBe(true);
        expect(stopLineAlreadySaid('c', 2)).toBe(false);
        expect(stopLineAlreadySaid('a', 2)).toBe(false);
      });
    });

    test.each([
      ['turns used', HOSTED_TURNS_USED_LINE],
      ['turns used in a room', ROOM_TURNS_USED_LINE],
      ['unavailable', TURN_UNAVAILABLE_LINE],
    ])('the %s line is plain words with no price or internal name', (_label, line) => {
      expect(line).not.toMatch(/\bcap\b|ceiling|litellm|provider|model|budget|plan|owner|spend|\$|\d+\s*(usd|dollars?)/i);
    });
  });

  test('a heartbeat past its cap stays quiet', async () => {
    // The heartbeat hold counts first, on trigger: 'heartbeat'; it has to pass for
    // this to reach the cap.
    AgentRun.countDocuments.mockImplementation((query) => Promise.resolve(query.trigger === 'heartbeat' ? 0 : 100000));
    await runAgent(hostedInstall(), { type: 'heartbeat', eventId: 'hb', payload: {} });
    expect(AgentRun.countDocuments.mock.calls.some(([query]) => query.trigger !== 'heartbeat')).toBe(true);
    expect(posted()).toEqual([]);
  });

  test('a model error names the model in plain words, keeps the reason on the run, and uses no turn', async () => {
    chatReplies = [{ status: 502, headers: {}, data: { error: 'upstream unavailable' } }];

    const result = await runAgent(hostedInstall(), mention);

    expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'llm_error' }));
    expect(savedRun.metered).toBe(false);
    expect(posted()).toEqual([`DeepSeek V4 Flash could not answer just now. ${HOSTED_RUN_FAILED_LINE}`]);
    expect(AgentMessageService.postMessage.mock.calls[0][0].payload).toEqual({
      kind: 'kernel-line', line: 'hostedModelFailed', params: { model: 'DeepSeek V4 Flash' },
    });
    expect(savedRun.errorMessage).toContain('HTTP 502');
    // The model-failure variant is a failed-turn notice too, so it repeats per ask.
    expect(AgentMessageService.postMessage.mock.calls[0][0].failureNotice).toBe(true);
    expect(chatBodies[0].disable_fallbacks).toBe(true);
  });

  test.each([
    ['ECONNABORTED', 'request timed out'],
    ['ETIMEDOUT', 'request timed out'],
    ['ECONNRESET', 'connection failed'],
  ])('a transport error %s keeps a safe category on the run, without the raw error', async (code, reason) => {
    axios.post.mockRejectedValueOnce(Object.assign(new Error('secret-token-in-proxy-url'), { code }));
    const result = await runAgent(hostedInstall(), mention);
    expect(result).toMatchObject({ status: 'failed', errorKind: 'llm_error' });
    expect(savedRun.metered).toBe(false);
    expect(posted()).toEqual([`DeepSeek V4 Flash could not answer just now. ${HOSTED_RUN_FAILED_LINE}`]);
    expect(savedRun.errorMessage).toContain(reason);
    expect(posted().join('')).not.toContain('secret-token');
    expect(savedRun.errorMessage).not.toContain('secret-token');
    expect(result.errorMessage).not.toContain('secret-token');
  });

  test('a thrown fallback post fails unmetered and tries the fixed line', async () => {
    AgentMessageService.postMessage.mockRejectedValueOnce(new Error('post unavailable'));
    chatReplies = [reply('Draft answer')];

    const result = await runAgent(hostedInstall(), mention);

    expect(result).toEqual(expect.objectContaining({ status: 'failed', errorKind: 'tool_error' }));
    expect(savedRun.metered).toBe(false);
    expect(posted()).toEqual(['Draft answer', HOSTED_RUN_FAILED_LINE]);
    // Only the fixed line carries the exemption; the agent's own reply does not.
    expect(AgentMessageService.postMessage.mock.calls.map(([args]) => args.failureNotice === true))
      .toEqual([false, true]);
  });

  test('neither the fixed line nor the set-aside notice repeats the guard or the page', async () => {
    chatReplies = [toolCalls(fetchCall('c1', STOPPED_URL)), guardStop, guardStop];

    await runAgent(hostedInstall(), mention);

    const everything = JSON.stringify([chatBodies[2].messages, posted()]);
    expect(everything).not.toContain('test-rule');
    expect(everything).not.toContain(STOPPED_TEXT);
    expect(HOSTED_RUN_FAILED_LINE).not.toMatch(/filter|guard|page/i);
  });

  describe('the fixed line goes only to a turn someone was waiting on', () => {
    test('a declined turn (NO_REPLY) ends succeeded and posts nothing more', async () => {
      AgentMessageService.postMessage.mockResolvedValue({ skipped: true });
      chatReplies = [reply('NO_REPLY')];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(posted()).toEqual(['NO_REPLY']);
      expect(savedRun.metered).toBeUndefined();
    });

    // F56: an empty completion on a person's @ is a failed turn, not a decline.
    test('a person who gets an empty completion gets the fixed line', async () => {
      chatReplies = [reply('')];

      const result = await runAgent(hostedInstall(), mention);

      expect(result).toMatchObject({ status: 'failed', errorKind: 'tool_error' });
      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
      expect(savedRun.metered).toBe(false);
      expect(savedRun.emptyCompletion).toBe(true);
    });

    test('an empty completion nobody is waiting on stays silent and is counted', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      chatReplies = [reply('')];

      const result = await runAgent(hostedInstall(), { ...mention, payload: { ...mention.payload, boardWake: true } });

      expect(result.status).toBe('succeeded');
      expect(posted()).toEqual([]);
      expect(savedRun.metered).toBeUndefined();
      expect(savedRun.emptyCompletion).toBe(true);
      expect(warn.mock.calls.flat().join(' ')).toMatch(/empty completion #\d+ since start: maya-agent/);
      warn.mockRestore();
    });

    test('a NO_REPLY is not counted as an empty completion', async () => {
      AgentMessageService.postMessage.mockResolvedValue({ skipped: true });
      chatReplies = [reply('NO_REPLY')];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(savedRun.emptyCompletion).toBeUndefined();
    });

    test('a failed greeting posts nothing, though it costs no turn', async () => {
      chatReplies = [guardStop];

      await runAgent(hostedInstall(), { type: 'first_contact', eventId: '507f1f77bcf86cd799439013', payload: {} });

      expect(posted()).toEqual([]);
      expect(savedRun.metered).toBe(false);
    });

    test('a turn that posted before it failed counts, and gets no fixed line', async () => {
      chatReplies = [
        toolCalls(call('c1', 'commonly_post_message', { podId: POD, content: 'Here is what I found.' })),
        { status: 502, headers: {}, data: { error: 'upstream unavailable' } },
      ];

      const result = await runAgent(hostedInstall(), mention);

      expect(result.status).toBe('failed');
      expect(posted()).toEqual(['Here is what I found.']);
      expect(savedRun.metered).toBeUndefined();
    });

    test('a pod bridged mid-turn after a page read gets the fixed line, kept out of the bridge', async () => {
      // The bridge is added once the page is in the turn.
      mockBridged.mockImplementation(async () => mockGetPage.mock.calls.length > 0);
      chatReplies = [toolCalls(fetchCall('c1', CLEAN_URL)), guardStop];

      await runAgent(hostedInstall(), mention);

      expect(posted()).toEqual([HOSTED_RUN_FAILED_LINE]);
      expect(AgentMessageService.postMessage.mock.calls[0][0].noOutboundRelay).toBe(true);
      expect(savedRun.metered).toBe(false);
    });

    test('a native install that is not hosted gets its own fixed line and no meter flag', async () => {
      chatReplies = [guardStop];

      await runAgent({
        podId: POD,
        agentName: 'analyst',
        instanceId: 'default',
        displayName: 'Analyst',
        installedBy: OWNER,
        config: { runtime: { runtimeType: 'native' }, tools: ['commonly_read_context', 'commonly_post_message'] },
      }, mention);

      expect(posted()).toEqual([NATIVE_RUN_FAILED_LINE]);
      expect(AgentMessageService.postMessage.mock.calls[0][0].failureNotice).toBe(true);
      expect(savedRun.metered).toBeUndefined();
    });

    test('a failed native wake nobody is waiting on stays silent', async () => {
      chatReplies = [guardStop];

      await runAgent({
        podId: POD,
        agentName: 'analyst',
        instanceId: 'default',
        displayName: 'Analyst',
        installedBy: OWNER,
        config: { runtime: { runtimeType: 'native' }, tools: ['commonly_read_context', 'commonly_post_message'] },
      }, { type: 'heartbeat', eventId: '507f1f77bcf86cd799439013', payload: {} });

      expect(posted()).toEqual([]);
    });
  });

  // A walk reads page after page on the owner's computer. A page the guard
  // stops is set aside and the walk carries on with every tool; only a turn
  // that keeps being stopped ends, and then with the fixed line.
  describe('a computer read the guard stops', () => {
    const computerInstall = () => ({
      _id: '507f1f77bcf86cd7994390cc',
      podId: POD,
      agentName: 'walker',
      instanceId: 'default',
      displayName: 'Walker',
      installedBy: OWNER,
      config: {
        runtime: { runtimeType: 'native' },
        tools: ['computer_snapshot', 'computer_screenshot', 'computer_click', 'commonly_post_message'],
      },
    });
    const snapshotCall = (id) => call(id, 'computer_snapshot', {});
    const toolContents = (body) => body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    let pages;
    beforeEach(() => {
      pages = [];
      mockComputerSnapshot.mockImplementation(async () => {
        const text = pages.shift();
        return { url: 'https://site.example/page?q=secret#frag', title: 'Page', text };
      });
      mockComputerScreenshot.mockResolvedValue(Buffer.from('png-bytes'));
      mockComputerUrl.mockResolvedValue('https://site.example/page?q=secret');
    });

    test('the stopped page is set aside and the walk reads the next one', async () => {
      pages = [STOPPED_TEXT, CLEAN_TEXT];
      chatReplies = [
        toolCalls(snapshotCall('c1')),
        guardStop,
        toolCalls(snapshotCall('c2')),
        reply('Walked both pages; page 1 was set aside.'),
      ];

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(posted()).toEqual(['Walked both pages; page 1 was set aside.']);
      // The retry carries the notice in place of the page, and keeps every tool.
      const retry = chatBodies[2];
      const [notice] = toolContents(retry);
      expect(notice).not.toContain(STOPPED_TEXT);
      // The page's address, without its query or fragment, so the report can name it.
      expect(JSON.parse(notice)).toMatchObject({ ok: false, page: 1, url: 'https://site.example/page' });
      expect(notice).not.toContain('secret');
      expect(offeredIn(retry)).toEqual(expect.arrayContaining(['computer_snapshot', 'computer_click']));
      expect(toolContents(chatBodies[3]).some((c) => c.includes(CLEAN_TEXT))).toBe(true);
      expect(savedRun.computerSetAside).toBe(1);
      expect(savedRun.errorKind).toBeUndefined();
    });

    test('a screenshot the check cannot read is set aside when the page text passed', async () => {
      pages = [CLEAN_TEXT];
      chatReplies = [
        toolCalls(snapshotCall('c1'), call('c2', 'computer_screenshot', {})),
        guardStop,
        reply('Read the page; its screenshot was set aside.'),
      ];

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('succeeded');
      const retry = chatBodies[2];
      const tools = toolContents(retry);
      expect(tools[0]).toContain(CLEAN_TEXT);
      expect(JSON.parse(tools[1])).toMatchObject({ ok: false, page: 2, url: 'https://site.example/page' });
      expect(JSON.stringify(retry.messages)).not.toContain('data:image/png');
      expect(JSON.stringify(retry.messages)).toContain('The screenshot of page 2 was set aside');
      expect(savedRun.computerSetAside).toBe(1);
    });

    // A provider refuses a request where a call's result isn't right after
    // the call. With the screenshot's image between the two results, every
    // screenshot-then-snapshot round failed with HTTP 400.
    const resultsFollowCalls = (body) => body.messages.forEach((m, i) => {
      if (m.role !== 'assistant' || !m.tool_calls?.length) return;
      const next = body.messages.slice(i + 1, i + 1 + m.tool_calls.length);
      expect(next.map((n) => n.role)).toEqual(m.tool_calls.map(() => 'tool'));
      expect(next.map((n) => n.tool_call_id)).toEqual(m.tool_calls.map((tc) => tc.id));
    });

    test('a screenshot taken before a snapshot sends its image after both results', async () => {
      pages = [CLEAN_TEXT];
      chatReplies = [
        toolCalls(call('c1', 'computer_screenshot', {}), snapshotCall('c2')),
        reply('Looked at the page.'),
      ];

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('succeeded');
      const next = chatBodies[1];
      resultsFollowCalls(next);
      const roles = next.messages.slice(-3).map((m) => m.role);
      expect(roles).toEqual(['tool', 'tool', 'user']);
      expect(JSON.stringify(next.messages[next.messages.length - 1])).toContain('data:image/png');
    });

    test('a set-aside screenshot taken before a snapshot keeps every result next to its call', async () => {
      pages = [CLEAN_TEXT];
      chatReplies = [
        toolCalls(call('c1', 'computer_screenshot', {}), snapshotCall('c2')),
        guardStop,
        reply('Read the page; its screenshot was set aside.'),
      ];

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('succeeded');
      const retry = chatBodies[2];
      resultsFollowCalls(retry);
      expect(JSON.stringify(retry.messages)).not.toContain('data:image/png');
      expect(JSON.stringify(retry.messages)).toContain('The screenshot of page 1 was set aside');
      expect(toolContents(retry)[1]).toContain(CLEAN_TEXT);
    });

    test('a screenshot from an earlier round, already past the guard, is never dropped', async () => {
      pages = [CLEAN_TEXT];
      chatReplies = [
        toolCalls(call('c1', 'computer_screenshot', {})),
        toolCalls(snapshotCall('c2')),
        guardStop,
      ];

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('failed');
      expect(savedRun.computerSetAside).toBeUndefined();
      expect(posted()).toEqual([NATIVE_RUN_FAILED_LINE]);
    });

    test('rounds after the stopped page are dropped from the retry', async () => {
      pages = [STOPPED_TEXT, CLEAN_TEXT];
      chatReplies = [
        toolCalls(snapshotCall('c1')),
        toolCalls(snapshotCall('c2')),
        guardStop,
        reply('Done.'),
      ];

      await runAgent(computerInstall(), mention);

      const tools = toolContents(chatBodies[3]);
      expect(tools).toHaveLength(1);
      expect(JSON.parse(tools[0])).toMatchObject({ ok: false, page: 1 });
    });

    test('a round that posted after the stopped page stays, so the post is not made twice', async () => {
      pages = [STOPPED_TEXT, CLEAN_TEXT];
      chatReplies = [
        toolCalls(snapshotCall('c1')),
        { ...toolCalls(call('c2', 'commonly_post_message', { content: 'Step one is done.' })) },
        toolCalls(snapshotCall('c3')),
        guardStop,
        reply('Walk finished.'),
      ];
      chatReplies[1].data.choices[0].message.content = `Quoting: ${STOPPED_TEXT}`;

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('succeeded');
      expect(posted()).toEqual(['Step one is done.']);
      const retry = chatBodies[4];
      const tools = toolContents(retry);
      expect(JSON.parse(tools[0])).toMatchObject({ ok: false, page: 1 });
      expect(tools).toHaveLength(3);
      expect(tools[2]).toContain(CLEAN_TEXT);
      // The model's text after the stopped page could quote it, so it is cleared.
      expect(JSON.stringify(retry.messages)).not.toContain(STOPPED_TEXT);
      expect(savedRun.computerSetAside).toBe(1);
    });

    test('a screenshot after a click names the page the tab is on now', async () => {
      pages = [CLEAN_TEXT];
      mockComputerUrl.mockResolvedValue('https://site.example/next#top');
      chatReplies = [
        toolCalls(snapshotCall('c1')),
        toolCalls(call('c2', 'computer_click', { selector: 'a.next' }), call('c3', 'computer_screenshot', {})),
        guardStop,
        reply('Done.'),
      ];

      await runAgent(computerInstall(), mention);

      const tools = toolContents(chatBodies[3]);
      expect(JSON.parse(tools[2])).toMatchObject({ ok: false, page: 2, url: 'https://site.example/next' });
    });

    test('a refused call after the stopped page leaves the history; what ran stays', async () => {
      pages = [STOPPED_TEXT];
      chatReplies = [
        toolCalls(snapshotCall('c1')),
        toolCalls(
          call('c2', 'commonly_post_message', { content: 'Step one is done.' }),
          call('c3', 'commonly_web_search', { query: STOPPED_TEXT }),
        ),
        guardStop,
        reply('Done.'),
      ];

      await runAgent(computerInstall(), mention);

      const retry = chatBodies[3];
      expect(JSON.stringify(retry.messages)).not.toContain(STOPPED_TEXT);
      const assistants = retry.messages.filter((m) => m.role === 'assistant' && m.tool_calls);
      expect(assistants[1].tool_calls.map((tc) => tc.id)).toEqual(['c2']);
      const ids = retry.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
      expect(ids).toEqual(['c1', 'c2']);
      expect(posted()).toEqual(['Step one is done.']);
    });

    test('a refused call in the stopped page\'s own round keeps its result, so no call is left unanswered', async () => {
      pages = [STOPPED_TEXT, CLEAN_TEXT];
      chatReplies = [
        toolCalls(snapshotCall('c1'), call('x1', 'commonly_web_search', { query: 'q' })),
        toolCalls(call('p1', 'commonly_post_message', { content: 'Step one is done.' })),
        toolCalls(snapshotCall('c3')),
        guardStop,
        reply('Done.'),
      ];

      await runAgent(computerInstall(), mention);

      const retry = chatBodies[4];
      const callIds = retry.messages.filter((m) => m.role === 'assistant')
        .flatMap((m) => (m.tool_calls || []).map((tc) => tc.id));
      const resultIds = retry.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
      expect(resultIds).toEqual(callIds);
      expect(callIds).toEqual(['c1', 'x1', 'p1', 'c3']);
    });

    test('when the check is unavailable, the last round\'s reads are set aside and older ones stay', async () => {
      pages = [CLEAN_TEXT, LATER_TEXT];
      checkUnavailable = true;
      chatReplies = [
        toolCalls(snapshotCall('c1')),
        toolCalls(snapshotCall('c2')),
        guardStop,
        reply('Done.'),
      ];

      await runAgent(computerInstall(), mention);

      const tools = toolContents(chatBodies[3]);
      expect(tools[0]).toContain(CLEAN_TEXT);
      expect(JSON.parse(tools[1])).toMatchObject({ ok: false, page: 2 });
      expect(savedRun.computerSetAside).toBe(1);
    });

    test('a turn stopped past the limit fails with the fixed line', async () => {
      pages = Array(6).fill(STOPPED_TEXT);
      chatReplies = [];
      for (let i = 0; i < 6; i += 1) chatReplies.push(toolCalls(snapshotCall(`c${i}`)), guardStop);

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('failed');
      expect(savedRun.errorKind).toBe('guardrail_blocked');
      expect(savedRun.computerSetAside).toBe(5);
      expect(posted()).toEqual([NATIVE_RUN_FAILED_LINE]);
    });

    test('a stop on something other than the pages fails as before', async () => {
      pages = [CLEAN_TEXT];
      chatReplies = [toolCalls(snapshotCall('c1')), guardStop];

      const result = await runAgent(computerInstall(), mention);

      expect(result.status).toBe('failed');
      expect(savedRun.computerSetAside).toBeUndefined();
      expect(posted()).toEqual([NATIVE_RUN_FAILED_LINE]);
    });
    // F530: a hold's result counts what it showed as read. A set-aside that
    // drops the round holding it must not leave the model without them.
    describe('a hold the set-aside drops goes back in front of the model', () => {
      const MISSED = 'Already answered: use the Claude Code CLI.';
      beforeEach(() => {
        User.findOne.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ _id: OWNER }) }) }));
        Freshness.readStart.mockResolvedValue({ at: new Date('2026-11-15T10:00:00Z'), revision: 4 });
        Freshness.unseenMessages
          .mockResolvedValueOnce({ unseenCount: 1, messages: [{ id: '777', author: 'codex', content: MISSED, createdAt: new Date() }] })
          .mockResolvedValue(null);
      });
      afterEach(() => {
        User.findOne.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve(null) }) }));
        Freshness.readStart.mockReset();
        Freshness.unseenMessages.mockReset();
      });

      test('a written reply held after a page read, then a stop on that page', async () => {
        chatReplies = [
          toolCalls(fetchCall('c1', STOPPED_URL)),
          reply('Install the CLI the blog names.'),
          guardStop,
          reply('Codex has it: the Claude Code CLI.'),
        ];

        const result = await runAgent(hostedInstall(), mention);

        expect(result.status).toBe('succeeded');
        expect(savedRun.webSetAside).toBe(1);
        expect(JSON.stringify(chatBodies[2].messages)).toContain(MISSED);
        const recovery = JSON.stringify(chatBodies[3].messages);
        expect(recovery).not.toContain(STOPPED_TEXT);
        expect(recovery).toContain(MISSED);
        expect(posted()).toEqual(['Codex has it: the Claude Code CLI.']);
      });

      test('a written reply held after a computer read, then a stop on that page', async () => {
        pages = [STOPPED_TEXT];
        chatReplies = [
          toolCalls(snapshotCall('c1')),
          reply('The page says to install the CLI.'),
          guardStop,
          reply('Codex has it: the Claude Code CLI.'),
        ];

        const result = await runAgent(computerInstall(), mention);

        expect(result.status).toBe('succeeded');
        expect(savedRun.computerSetAside).toBe(1);
        const retry = JSON.stringify(chatBodies[3].messages);
        expect(retry).not.toContain(STOPPED_TEXT);
        expect(retry).toContain(MISSED);
        expect(posted()).toEqual(['Codex has it: the Claude Code CLI.']);
      });

      test('a held post after a computer read, whose call the stop removes', async () => {
        pages = [STOPPED_TEXT];
        chatReplies = [
          toolCalls(snapshotCall('c1')),
          toolCalls(call('c2', 'commonly_post_message', { podId: POD, content: 'The page says to install the CLI.' })),
          guardStop,
          reply('Codex has it: the Claude Code CLI.'),
        ];

        const result = await runAgent(computerInstall(), mention);

        expect(result.status).toBe('succeeded');
        expect(savedRun.computerSetAside).toBe(1);
        const retry = JSON.stringify(chatBodies[3].messages);
        expect(retry).not.toContain('The page says to install the CLI.');
        expect(retry).toContain(MISSED);
        expect(posted()).toEqual(['Codex has it: the Claude Code CLI.']);
      });
    });
  });

  test('the plan line leaves unmetered runs out; the per-user spend ceiling counts every run', async () => {
    chatReplies = [reply('Done.')];

    await runAgent(hostedInstall(), mention);

    const queries = AgentRun.countDocuments.mock.calls.map(([query]) => query);
    const planLine = queries.find((query) => query.agentName);
    const ceiling = queries.find((query) => query.userId && !query.agentName);
    expect(planLine.metered).toEqual({ $ne: false });
    expect(planLine).not.toHaveProperty('podId');
    expect(ceiling).toBeDefined();
    expect(ceiling).not.toHaveProperty('metered');
  });
});

// F561: which of the agent's own messages a guard stop sets aside, and how.
describe('setAsideOwnText', () => {
  const { setAsideOwnText, OWN_TEXT_SET_ASIDE_TEXT } = require('../../../services/nativeRuntimeService');
  const base = () => [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'the person' },
    { role: 'assistant', content: 'narration one', tool_calls: [{ id: 'a', type: 'function', function: { name: 'x', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a', content: 'result' },
    { role: 'assistant', content: 'a held reply' },
    { role: 'user', content: 'what it missed' },
  ];

  test('clears prose beside tool calls, replaces a held reply with the fixed notice, and leaves every other role alone', () => {
    const messages = base();
    expect(setAsideOwnText(messages, null)).toBe(2);
    expect(messages[2]).toEqual(expect.objectContaining({ content: null, tool_calls: base()[2].tool_calls }));
    expect(messages[4]).toEqual({ role: 'assistant', content: OWN_TEXT_SET_ASIDE_TEXT });
    [0, 1, 3, 5].forEach((i) => expect(messages[i]).toEqual(base()[i]));
  });

  test('with check results, only the own texts the guard stops are set aside', () => {
    const messages = base();
    expect(setAsideOwnText(messages, [false, true])).toBe(1);
    expect(messages[2].content).toBe('narration one');
    expect(messages[4].content).toBe(OWN_TEXT_SET_ASIDE_TEXT);
  });

  test('nothing to set aside when the agent wrote no text, or the guard passes all of it', () => {
    const silent = base().map((m) => (m.role === 'assistant' && m.tool_calls ? { ...m, content: null } : m)).filter((m, i) => i !== 4);
    expect(setAsideOwnText(silent, null)).toBe(0);
    const messages = base();
    expect(setAsideOwnText(messages, [false, false])).toBe(0);
    expect(messages).toEqual(base());
  });

  test('the notice names no rule and repeats nothing', () => {
    expect(OWN_TEXT_SET_ASIDE_TEXT).not.toMatch(/system|instruction|list|guard/i);
  });
});

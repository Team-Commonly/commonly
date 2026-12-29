/**
 * F842: a hosted agent that hears an unnamed message first. When its turn ends
 * without an answer, somebody else has to have the message, and the pod gets one
 * voice: the next agent's answer, or this one's own line when nobody took it.
 *
 * And the pod's guide: a turn of its own that fails on a person's message leaves
 * one line, where it used to leave nothing.
 */
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(() => ({ lean: jest.fn().mockResolvedValue({ name: 'Research', type: 'team' }) })),
}));
jest.mock('../../../models/AgentRun', () => ({ create: jest.fn(), countDocuments: jest.fn(), updateOne: jest.fn() }));
jest.mock('../../../models/AgentMemory', () => ({ findOne: jest.fn(), findOneAndUpdate: jest.fn() }));
jest.mock('../../../models/User', () => ({
  findOne: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(null) }) })),
  findById: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve({ entitlements: {}, isBot: false }) }) })),
}));
jest.mock('../../../services/agentTypingService', () => ({ emitAgentTypingStart: jest.fn(), emitAgentTypingStop: jest.fn() }));
jest.mock('../../../services/agentMessageService', () => ({ postMessage: jest.fn() }));
jest.mock('../../../services/messageClaimService', () => ({ claim: jest.fn(), release: jest.fn() }));
jest.mock('../../../services/messageClaimHandoffService', () => ({ release: jest.fn(), passUnnamedOn: jest.fn() }));
jest.mock('../../../services/agentAnswerService', () => ({
  ...jest.requireActual('../../../services/agentAnswerService'),
  threadOfMessage: jest.fn(async ({ messageId }) => messageId),
}));
jest.mock('../../../services/nativeOutsiderGrantPolicy', () => ({ podHasOutsiderWritableGrant: jest.fn().mockResolvedValue(false) }));
jest.mock('../../../services/outsiderGrantPodEligibility', () => ({ podIsBridged: jest.fn().mockResolvedValue(false) }));
jest.mock('../../../services/grantBrokerProjectionService', () => ({
  hostedBrokerToolsForRun: jest.fn().mockResolvedValue({ tools: [], dispatch: new Map() }),
  dispatchHostedBrokerTool: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../../models/pg/Message', () => ({ findByPodId: jest.fn().mockResolvedValue([]) }));
const mockSpentToday = jest.fn();
jest.mock('../../../services/spendAlarmService', () => ({
  ...jest.requireActual('../../../services/spendAlarmService'),
  agentSpendForDay: (...args) => mockSpentToday(...args),
}));

const axios = require('axios').default;
const AgentRun = require('../../../models/AgentRun');
const AgentMemory = require('../../../models/AgentMemory');
const { postMessage } = require('../../../services/agentMessageService');
const MessageClaimService = require('../../../services/messageClaimService');
const MessageClaimHandoffService = require('../../../services/messageClaimHandoffService');
const {
  runAgent, forgetStopLines, NATIVE_RUN_FAILED_LINE, HOSTED_RUN_FAILED_LINE, SPEND_CAP_LINE, TURN_UNAVAILABLE_LINE,
} = require('../../../services/nativeRuntimeService');

const POD = '507f1f77bcf86cd799439011';
const OWNER = '507f1f77bcf86cd799439099';
const hosted = (config = {}) => ({
  podId: POD,
  agentName: 'maya-agent',
  instanceId: 'default',
  displayName: 'Maya',
  installedBy: OWNER,
  config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() }, ...config },
});
const scout = {
  podId: POD,
  agentName: 'scout',
  instanceId: 'u-1',
  displayName: 'Scout',
  installedBy: OWNER,
  config: { runtime: { runtimeType: 'native' }, systemPrompt: 'guide', model: 'test/model', tools: [] },
};
const heard = (unnamed = 'own') => ({
  type: 'chat.mention',
  eventId: '507f1f77bcf86cd799439012',
  payload: {
    content: 'what did we decide?', rawContent: 'what did we decide?', userId: OWNER, messageId: '901', senderIsHuman: true,
    ...(unnamed ? { unnamed } : {}),
  },
});
const ambient = (extra = {}) => ({
  type: 'message.posted',
  eventId: '507f1f77bcf86cd799439013',
  payload: {
    content: 'what did we decide?', rawContent: 'what did we decide?', userId: OWNER, messageId: '902', senderIsHuman: true, wakeOnMessage: true, ...extra,
  },
});
const says = (content) => axios.post.mockResolvedValue({
  status: 200,
  data: { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } },
  headers: {},
});
const posted = () => postMessage.mock.calls.map(([message]) => message);
const { passUnnamedOn } = MessageClaimHandoffService;

const previous = { ...process.env };
let savedRun;
beforeEach(() => {
  jest.clearAllMocks();
  forgetStopLines();
  process.env.LITELLM_BASE_URL = 'http://litellm.test';
  process.env.LITELLM_MASTER_KEY = 'test-key';
  delete process.env.HOSTED_TURNS_PER_DAY;
  AgentRun.countDocuments.mockResolvedValue(0);
  AgentRun.create.mockImplementation(async (doc) => {
    savedRun = { _id: 'run-1', ...doc, save: jest.fn().mockResolvedValue(undefined) };
    return savedRun;
  });
  AgentMemory.findOne.mockResolvedValue(null);
  AgentMemory.findOneAndUpdate.mockResolvedValue({});
  MessageClaimService.claim.mockResolvedValue({ claimed: true, expiresAt: new Date() });
  MessageClaimService.release.mockResolvedValue({ released: true });
  MessageClaimHandoffService.release.mockResolvedValue({ released: true });
  passUnnamedOn.mockResolvedValue(true);
  postMessage.mockImplementation(async ({ content }) => (content === 'NO_REPLY' ? { skipped: true } : { success: true }));
  mockSpentToday.mockResolvedValue(0);
  says('We decided to ship Friday.');
});
afterAll(() => { process.env = previous; });

describe('the agent that heard it first', () => {
  test('answers in the main channel, and nobody else is asked', async () => {
    await runAgent(hosted(), heard());
    expect(posted()).toHaveLength(1);
    expect(posted()[0]).toMatchObject({ content: 'We decided to ship Friday.', threadRootId: null });
    expect(passUnnamedOn).not.toHaveBeenCalled();
    expect(MessageClaimService.release).toHaveBeenCalledWith(expect.objectContaining({ messageId: '901', outcome: 'completed' }));
  });

  test('a mention that names it is still answered in that message\'s thread', async () => {
    await runAgent(hosted(), heard(null));
    expect(posted()[0].threadRootId).toBe(901);
  });

  test('stays silent: the message is passed on, with its claim', async () => {
    says('NO_REPLY');
    await runAgent(hosted(), heard());
    expect(passUnnamedOn).toHaveBeenCalledTimes(1);
    expect(passUnnamedOn).toHaveBeenCalledWith({
      messageId: '901', podId: POD, agentName: 'maya-agent', instanceId: 'default', label: 'Maya', reason: 'silent', claimHeld: true,
    });
    // passUnnamedOn lets the claim go; closing it here would end the message.
    expect(MessageClaimService.release).not.toHaveBeenCalled();
  });

  test('fails and somebody takes it: that agent answers, so no line is posted and the turn costs nothing', async () => {
    axios.post.mockRejectedValue(new Error('upstream down'));
    const result = await runAgent(hosted(), heard());
    expect(result.status).toBe('failed');
    expect(passUnnamedOn).toHaveBeenCalledTimes(1);
    expect(passUnnamedOn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'failed', claimHeld: true }));
    expect(posted()).toEqual([]);
    expect(savedRun.metered).toBe(false);
  });

  test('fails with nobody to take it: its own line says so', async () => {
    axios.post.mockRejectedValue(new Error('upstream down'));
    passUnnamedOn.mockResolvedValue(false);
    await runAgent(hosted(), heard());
    expect(posted()).toHaveLength(1);
    expect(posted()[0].content).toContain(HOSTED_RUN_FAILED_LINE);
    expect(posted()[0].threadRootId).toBeNull();
  });

  test('a pass-on that throws leaves its own line', async () => {
    axios.post.mockRejectedValue(new Error('upstream down'));
    passUnnamedOn.mockRejectedValue(new Error('db down'));
    await runAgent(hosted(), heard());
    expect(posted()).toHaveLength(1);
  });

  test('is at its spend cap: the pod is told once, and the message is passed on', async () => {
    mockSpentToday.mockResolvedValue(5);
    await runAgent(hosted({ spendCapUsdPerDay: 1 }), heard());
    expect(posted().map((message) => message.content)).toEqual([SPEND_CAP_LINE]);
    expect(passUnnamedOn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'spend-cap', claimHeld: false }));
  });

  test('is switched off: passed on, and its line only when nobody took it', async () => {
    process.env.HOSTED_TURNS_PER_DAY = '0';
    await runAgent(hosted(), heard());
    expect(passUnnamedOn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'failed', claimHeld: false }));
    expect(posted()).toEqual([]);

    passUnnamedOn.mockResolvedValue(false);
    await runAgent(hosted(), heard());
    expect(posted().map((message) => message.content)).toEqual([TURN_UNAVAILABLE_LINE]);
  });

  test.each(['own', 'talking-to', 'handoff'])('stands down when somebody else holds the message (%s)', async (via) => {
    MessageClaimService.claim.mockResolvedValue({ claimed: false, claimedBy: 'seat-b' });
    await runAgent(hosted(), heard(via));
    expect(AgentRun.create).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(passUnnamedOn).not.toHaveBeenCalled();
  });

  test('a mention that names it is never passed on', async () => {
    says('NO_REPLY');
    await runAgent(hosted(), heard(null));
    expect(passUnnamedOn).not.toHaveBeenCalled();
  });

  test('the host\'s own copy is the end of the line: silent, it is not passed on again', async () => {
    says('NO_REPLY');
    await runAgent(scout, heard('handoff'));
    expect(passUnnamedOn).not.toHaveBeenCalled();
    expect(MessageClaimService.release).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'completed' }));
  });
});

describe('the guide\'s own failed turn on a person\'s message', () => {
  beforeEach(() => { axios.post.mockRejectedValue(new Error('upstream down')); });

  test('leaves one plain line', async () => {
    await runAgent(scout, ambient());
    expect(posted()).toHaveLength(1);
    expect(posted()[0]).toMatchObject({ content: NATIVE_RUN_FAILED_LINE, authorKind: 'kernel', failureNotice: true, threadRootId: null });
  });

  test('one line for a burst, not one per message', async () => {
    await runAgent(scout, ambient());
    await runAgent(scout, ambient({ messageId: '903', userId: '507f1f77bcf86cd799439098' }));
    expect(posted()).toHaveLength(1);
  });

  test('a line that couldn\'t be posted doesn\'t count as said', async () => {
    postMessage.mockRejectedValueOnce(new Error('db down'));
    await runAgent(scout, ambient());
    await runAgent(scout, ambient({ messageId: '903' }));
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  test('none when somebody else took the message', async () => {
    await runAgent(scout, ambient({ unnamed: 'talking-to' }));
    expect(passUnnamedOn).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'scout', reason: 'failed' }));
    expect(posted()).toEqual([]);
  });

  test.each([
    ['an agent wrote it', { senderIsHuman: false }],
    ['the sender is unknown', { senderIsHuman: undefined }],
  ])('none when %s', async (_label, extra) => {
    await runAgent(scout, ambient(extra));
    expect(posted()).toEqual([]);
  });

  test('none when it stayed quiet by choice', async () => {
    says('NO_REPLY');
    await runAgent(scout, ambient());
    expect(posted().filter((message) => message.content !== 'NO_REPLY')).toEqual([]);
  });
});

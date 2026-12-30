/**
 * F842: a hosted agent that hears an unnamed message first. When its turn fails,
 * somebody else has to have the message, and the pod gets one voice: the next
 * agent's answer, or this one's own line when nobody took it. When it chooses to
 * say nothing, that ends it.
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
const mockMayRun = jest.fn();
jest.mock('../../../services/cloudRuntimeOwnership', () => ({
  ...jest.requireActual('../../../services/cloudRuntimeOwnership'),
  cloudRuntimeMayRun: (...args) => mockMayRun(...args),
}));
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
  HOSTED_TURNS_USED_LINE, ROOM_TURNS_USED_LINE,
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
  mockMayRun.mockResolvedValue(true);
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

  test('stays silent: that ends it, and nobody else is asked', async () => {
    says('NO_REPLY');
    await runAgent(hosted(), heard());
    expect(passUnnamedOn).not.toHaveBeenCalled();
    expect(MessageClaimService.release).toHaveBeenCalledWith(expect.objectContaining({ messageId: '901', outcome: 'completed' }));
  });

  // A model that returns nothing didn't choose to stay silent.
  test('its model returns nothing: the message is passed on, with its claim', async () => {
    says('');
    await runAgent(hosted(), heard());
    expect(passUnnamedOn).toHaveBeenCalledTimes(1);
    expect(passUnnamedOn).toHaveBeenCalledWith({
      messageId: '901', podId: POD, agentName: 'maya-agent', instanceId: 'default', label: 'Maya', reason: 'failed', claimHeld: true,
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

  // Every way a turn can end before it starts. Each used to leave a person who
  // wrote to the pod with nobody answering and nothing said.
  describe.each([
    ['its turns for today are used', hosted(), () => {
      AgentRun.countDocuments.mockImplementation(async (query) => (query.agentName ? 999 : 0));
    }, 'turns-used', HOSTED_TURNS_USED_LINE],
    ['its owner\'s turns for today are used', hosted(), () => {
      AgentRun.countDocuments.mockImplementation(async (query) => (query.agentName ? 0 : 9999));
    }, 'turns-used', HOSTED_TURNS_USED_LINE],
    ['its owner\'s turns can\'t be counted', hosted(), () => {
      AgentRun.countDocuments.mockImplementation(async (query) => {
        if (query.agentName) return 0;
        throw new Error('db down');
      });
    }, 'failed', HOSTED_RUN_FAILED_LINE],
    ['no model is set up', hosted(), () => { delete process.env.LITELLM_BASE_URL; }, 'failed', TURN_UNAVAILABLE_LINE],
    ['the model setup goes away as it starts', hosted(), () => {
      AgentRun.create.mockImplementation(async (doc) => {
        delete process.env.LITELLM_BASE_URL;
        return { _id: 'run-1', ...doc, save: jest.fn().mockResolvedValue(undefined) };
      });
    }, 'failed', TURN_UNAVAILABLE_LINE],
    ['its account may no longer run agents here', { ...scout, agentName: 'kit', displayName: 'Kit' }, () => {
      mockMayRun.mockResolvedValue(false);
    }, 'failed', TURN_UNAVAILABLE_LINE],
  ])('%s', (_label, install, arrange, reason, line) => {
    beforeEach(arrange);

    test('the message is passed on, with no line of its own', async () => {
      await runAgent(install, heard());
      expect(passUnnamedOn).toHaveBeenCalledTimes(1);
      expect(passUnnamedOn).toHaveBeenCalledWith(expect.objectContaining({ messageId: '901', reason }));
      expect(posted()).toEqual([]);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('nobody took it: its own line says so', async () => {
      passUnnamedOn.mockResolvedValue(false);
      await runAgent(install, heard());
      expect(posted().map((message) => message.content)).toEqual([line]);
    });
  });

  test('the model setup went away after the claim: the claim goes with the message', async () => {
    AgentRun.create.mockImplementation(async (doc) => {
      delete process.env.LITELLM_BASE_URL;
      return { _id: 'run-1', ...doc, save: jest.fn().mockResolvedValue(undefined) };
    });
    await runAgent(hosted(), heard());
    expect(passUnnamedOn).toHaveBeenCalledWith(expect.objectContaining({ claimHeld: true }));
    expect(MessageClaimService.release).not.toHaveBeenCalled();
  });

  test.each(['own', 'talking-to', 'adjacent', 'its-work', 'handoff'])('stands down when somebody else holds the message (%s)', async (via) => {
    MessageClaimService.claim.mockResolvedValue({ claimed: false, claimedBy: 'seat-b' });
    await runAgent(hosted(), heard(via));
    expect(AgentRun.create).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(passUnnamedOn).not.toHaveBeenCalled();
  });

  test('a mention that names it is never passed on', async () => {
    says('');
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

// The guide hears it as an ambient wake, where an empty turn isn't a failed run.
describe('the guide, the only one that heard the message', () => {
  const turn = (extra) => runAgent(scout, ambient({ unnamed: 'talking-to', ...extra }));

  // The person asked twice, so the same answer twice is no repeat.
  test.each([
    ['its answer is posted as one to a waiting person', { unnamed: 'talking-to' }, true],
    ['every listener woke on it: a repeat is still a repeat', {}, false],
  ])('%s', async (_what, extra, personWaiting) => {
    says('Friday.');
    await runAgent(scout, ambient(extra));
    expect(posted()).toEqual([expect.objectContaining({ content: 'Friday.', personWaiting })]);
  });

  test('stays silent: its claim says it chose to, and nobody else is asked', async () => {
    says('NO_REPLY');
    expect(await turn()).toMatchObject({ status: 'succeeded', ended: 'silent' });
    expect(passUnnamedOn).not.toHaveBeenCalled();
    expect(MessageClaimHandoffService.release).toHaveBeenCalledWith(expect.objectContaining({ messageId: '902', outcome: 'declined' }));
  });

  // A run saved as succeeded is never run again, so a server that stops between
  // the two would leave the message with nobody.
  test('its model returns nothing: the message is passed on before the run is saved as finished', async () => {
    says('');
    const order = [];
    passUnnamedOn.mockImplementation(async () => { order.push('passed on'); return true; });
    AgentRun.create.mockImplementation(async (doc) => {
      savedRun = { _id: 'run-1', ...doc };
      savedRun.save = jest.fn(async () => { if (savedRun.status === 'succeeded') order.push('saved'); });
      return savedRun;
    });
    expect(await turn()).toMatchObject({ status: 'succeeded', ended: 'unanswered' });
    expect(order).toEqual(['passed on', 'saved']);
    expect(passUnnamedOn).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'scout', reason: 'failed', claimHeld: true }));
  });

  test('every listener woke on it, and its model returns nothing: its claim says it couldn\'t answer', async () => {
    says('');
    await runAgent(scout, ambient());
    expect(passUnnamedOn).not.toHaveBeenCalled();
    expect(MessageClaimHandoffService.release).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'refused' }));
    // The next listener is asked through that claim.
    expect(posted()).toEqual([]);
  });

  describe('its model returns nothing, and nobody else takes the message', () => {
    beforeEach(() => { says(''); });

    test.each([
      ['nobody is left', 'talking-to', () => passUnnamedOn.mockResolvedValue(false)],
      ['nobody is left', 'listener', () => passUnnamedOn.mockResolvedValue(false)],
      ['the next agent couldn\'t be asked', 'talking-to', () => passUnnamedOn.mockRejectedValue(new Error('db down'))],
    ])('%s (%s): the person is told once', async (_why, unnamed, arrange) => {
      arrange();
      await turn({ unnamed });
      expect(posted()).toHaveLength(1);
      expect(posted()[0]).toMatchObject({ content: NATIVE_RUN_FAILED_LINE, authorKind: 'kernel', failureNotice: true });
    });

    test('it was asked after another agent\'s turn failed: the person is told', async () => {
      await runAgent(scout, heard('handoff'));
      expect(passUnnamedOn).not.toHaveBeenCalled();
      expect(posted().map((message) => message.content)).toEqual([NATIVE_RUN_FAILED_LINE]);
    });

    test('somebody took it: that agent answers, so nothing is said', async () => {
      await turn();
      expect(passUnnamedOn).toHaveBeenCalledTimes(1);
      expect(posted()).toEqual([]);
    });
  });
});

// Someone already talking to the guide: it hears the message as an ambient wake,
// so nothing said it was the only one that did.
describe('the guide, stopped before its turn on a message only it heard', () => {
  beforeEach(() => { passUnnamedOn.mockResolvedValue(false); });

  test('its turns in this pod are used', async () => {
    AgentRun.countDocuments.mockImplementation(async (query) => (query.agentName ? 9999 : 0));
    await runAgent(scout, ambient({ unnamed: 'talking-to' }));
    expect(posted().map((message) => message.content)).toEqual([ROOM_TURNS_USED_LINE]);
  });

  test('it is at its spend cap', async () => {
    mockSpentToday.mockResolvedValue(5);
    await runAgent({ ...scout, config: { ...scout.config, spendCapUsdPerDay: 1 } }, ambient({ unnamed: 'talking-to' }));
    expect(posted().map((message) => message.content)).toEqual([SPEND_CAP_LINE]);
  });

  test('asked after another agent\'s turn failed, and its account may not run it: it says so', async () => {
    mockMayRun.mockResolvedValue(false);
    await runAgent(scout, heard('handoff'));
    expect(posted().map((message) => message.content)).toEqual([TURN_UNAVAILABLE_LINE]);
  });

  test('every listener woke on the message: it says nothing, as before', async () => {
    AgentRun.countDocuments.mockImplementation(async (query) => (query.agentName ? 9999 : 0));
    await runAgent(scout, ambient());
    expect(posted()).toEqual([]);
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

  // Nobody named the host here either, so it keeps to the same line and the same limit.
  test('asked after another agent\'s turn failed: the same plain line, once for a burst', async () => {
    axios.post.mockResolvedValue({ status: 500, headers: {}, data: {} });
    const second = heard('handoff');
    second.payload.messageId = '904';
    await runAgent(scout, heard('handoff'));
    await runAgent(scout, second);
    await runAgent(scout, ambient());
    expect(posted()).toEqual([expect.objectContaining({
      content: NATIVE_RUN_FAILED_LINE, authorKind: 'kernel', failureNotice: true, threadRootId: null,
    })]);
  });

  test('named by the person, it still gives them the model\'s reason', async () => {
    axios.post.mockResolvedValue({ status: 500, headers: {}, data: {} });
    await runAgent(scout, heard(null));
    expect(posted().map((message) => message.content)).toEqual(['Model test/model could not answer (HTTP 500). Please try again.']);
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

/**
 * F658, the run half. A hosted run reads the person it acts for once, from the
 * message it claimed, by the rule its posts use (messageActorService), and hands
 * that person to the broker twice: to order the run's own grants, and on every
 * call it dispatches, which records them. A run no person started reads no one.
 * The projection and the broker halves are pinned by grantBrokerProjectionService
 * and toolBrokerService.hosted.
 */
// The seat's id, shaped as the stores hold it (read lazily inside the mocks).
const mockSeatId = '507f1f77bcf86cd799439018';
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(() => ({
    lean: jest.fn().mockResolvedValue({ name: 'Walk Room' }),
    select: () => ({ lean: async () => ({ members: [mockSeatId] }) }),
  })),
}));
jest.mock('../../../models/AgentRun', () => ({ create: jest.fn() }));
jest.mock('../../../models/User', () => ({
  findById: jest.fn((id) => ({ select: () => ({ lean: async () => (String(id) === mockSeatId
    ? { _id: mockSeatId, username: 'walk-seat', isBot: true, botMetadata: { agentName: 'scout', instanceId: 'default' } }
    : { isBot: false }) }) })),
  findOne: jest.fn(() => ({ select: () => ({ lean: async () => ({ _id: mockSeatId }) }) })),
}));
jest.mock('../../../services/grantBrokerProjectionService', () => ({
  hostedBrokerToolsForRun: jest.fn(),
  dispatchHostedBrokerTool: jest.fn(),
}));
const mockPersonWhoAsked = jest.fn();
jest.mock('../../../services/messageActorService', () => ({
  personWhoAsked: (...args) => mockPersonWhoAsked(...args),
  resolveMessageActor: jest.fn(async () => null),
}));
jest.mock('../../../services/nativeOutsiderGrantPolicy', () => ({ podHasOutsiderWritableGrant: jest.fn(async () => false) }));
jest.mock('../../../services/agentTypingService', () => ({ emitAgentTypingStart: jest.fn(), emitAgentTypingStop: jest.fn() }));
jest.mock('../../../services/outsiderGrantPodEligibility', () => ({ podIsBridged: jest.fn(async () => false) }));
jest.mock('../../../services/messageClaimService', () => ({
  claim: jest.fn().mockResolvedValue({ claimed: true }),
  release: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/agentMessageService', () => ({ postMessage: jest.fn().mockResolvedValue({ success: true }) }));

const axios = require('axios').default;
const AgentRun = require('../../../models/AgentRun');
const brokerProjection = require('../../../services/grantBrokerProjectionService');
const { runAgent } = require('../../../services/nativeRuntimeService');

const ASKER = '507f1f77bcf86cd799439017';
const SEAT = {
  podId: '507f1f77bcf86cd799439011',
  agentName: 'scout',
  instanceId: 'default',
  displayName: 'Walk seat',
  config: { runtime: { runtimeType: 'native' }, tools: ['commonly_post_message'] },
};
const MENTION = {
  type: 'chat.mention',
  eventId: '507f1f77bcf86cd799439012',
  payload: { messageId: 'm1', userId: ASKER, content: '@walk-seat list the open issues' },
};
const HEARTBEAT = { type: 'heartbeat', eventId: 'hb', payload: {} };
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const toolCalls = (...calls) => ({
  status: 200, headers: {},
  data: { choices: [{ message: { role: 'assistant', content: null, tool_calls: calls } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
});
const modelSays = (content) => ({
  status: 200, headers: {},
  data: { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
});
const GRANTED = { type: 'function', function: { name: 'linear_list_issues', description: 'granted', parameters: { type: 'object', properties: {} } } };

describe('the person a hosted run acts for (F658)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.LITELLM_BASE_URL = 'http://litellm.test';
    process.env.LITELLM_MASTER_KEY = 'test-key';
    AgentRun.create.mockImplementation(async (doc) => ({ _id: 'run-1', ...doc, save: jest.fn().mockResolvedValue(undefined) }));
    brokerProjection.hostedBrokerToolsForRun.mockResolvedValue({
      tools: [GRANTED], dispatch: new Map([['linear_list_issues', { grantId: 'grant-a', tool: 'linear.list_issues' }]]),
    });
    brokerProjection.dispatchHostedBrokerTool.mockResolvedValue({ callId: 'b', outcome: 'ok', content: [] });
    axios.post
      .mockResolvedValueOnce(toolCalls(call('c1', 'linear_list_issues', {})))
      .mockResolvedValueOnce(modelSays('Two open issues.'));
  });

  test("a run that claimed a person's message orders its grants for them and names them on each call", async () => {
    mockPersonWhoAsked.mockResolvedValue(ASKER);
    await runAgent(SEAT, MENTION);
    // The claimed message is what is read, never the payload's userId.
    expect(mockPersonWhoAsked).toHaveBeenCalledWith(SEAT.podId, mockSeatId, 'm1');
    expect(brokerProjection.hostedBrokerToolsForRun).toHaveBeenCalledWith(
      expect.objectContaining({ identityId: mockSeatId, podId: SEAT.podId, askerUserId: ASKER }),
    );
    expect(brokerProjection.dispatchHostedBrokerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'linear_list_issues', onBehalfOfUserId: ASKER }),
    );
  });

  test('a message whose author the rule rejects (an agent, another pod) names no one', async () => {
    mockPersonWhoAsked.mockResolvedValue(null);
    await runAgent(SEAT, MENTION);
    expect(brokerProjection.hostedBrokerToolsForRun).toHaveBeenCalledWith(expect.objectContaining({ askerUserId: null }));
    expect(brokerProjection.dispatchHostedBrokerTool).toHaveBeenCalledWith(
      expect.objectContaining({ onBehalfOfUserId: null }),
    );
  });

  test('a heartbeat claims no message, so no one is read or named', async () => {
    await runAgent(SEAT, HEARTBEAT);
    expect(mockPersonWhoAsked).not.toHaveBeenCalled();
    expect(brokerProjection.hostedBrokerToolsForRun).toHaveBeenCalledWith(expect.objectContaining({ askerUserId: null }));
  });
});

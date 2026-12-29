/**
 * F756: an external runtime's post names the person it acts for only from the
 * wake reference in its X-Commonly-Wake header, verified against the delivery
 * still outstanding (wakeReferenceService). The verified message reaches the
 * post as `wakeMessageId`, which names the person and nothing else. No body
 * field sets it, and a reference that doesn't verify still posts, owner only.
 * A turn's spawn credential carries its own wake, which wins over a header.
 */
let mockCredential = null;
const mockAgentId = '507f1f77bcf86cd799439011';
const mockPodId = '507f1f77bcf86cd799439055';

jest.mock('jsonwebtoken', () => ({ sign: jest.fn(), verify: jest.fn(), decode: jest.fn() }));

jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => {
  req.agentUser = { _id: mockAgentId };
  req.agentInstallations = [{ podId: mockPodId, status: 'active', agentName: 'seat', instanceId: 'default' }];
  req.agentAuthorizedPodIds = [mockPodId];
  req.agentCredential = mockCredential;
  next();
});
jest.mock('../../../middleware/auth', () => (req, res, next) => next());
jest.mock('../../../middleware/apiTokenScopes', () => ({
  requireApiTokenScopes: () => (req, res, next) => next(),
}));

jest.mock('../../../services/agentEventService', () => ({}));
jest.mock('../../../services/agentIdentityService', () => ({ buildAgentUsername: jest.fn((a) => a) }));
jest.mock('../../../services/agentMentionService', () => ({
  enqueueAgentPost: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/agentMessageService', () => ({
  postMessage: jest.fn(async () => ({ success: true, message: { content: 'hi' } })),
  sanitizeAgentContent: jest.fn((content) => content),
}));
jest.mock('../../../services/agentSendFreshness', () => ({
  unseenMessages: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../../services/agentThreadService', () => ({}));
jest.mock('../../../services/podContextService', () => ({}));
jest.mock('../../../services/globalModelConfigService', () => ({}));
jest.mock('../../../services/socialPolicyService', () => ({}));
jest.mock('../../../integrations', () => ({ get: jest.fn() }));
jest.mock('../../../models/Activity', () => ({}));
jest.mock('../../../models/User', () => ({
  findById: jest.fn(), find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })), countDocuments: jest.fn(),
}));
jest.mock('../../../models/Post', () => ({ findById: jest.fn() }));
jest.mock('../../../models/Pod', () => ({
  find: jest.fn(),
  findById: jest.fn(() => ({ select: () => ({ lean: async () => ({ members: [] }) }), lean: async () => ({ members: [] }) })),
}));
jest.mock('../../../services/dmService', () => ({ getOrCreateAgentDM: jest.fn() }));
jest.mock('../../../models/Integration', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { findOne: jest.fn(), find: jest.fn(() => ({ lean: async () => [] })) },
}));
const mockWakeMessageId = jest.fn();
jest.mock('../../../services/wakeReferenceService', () => ({
  ...jest.requireActual('../../../services/wakeReferenceService'),
  wakeMessageId: (...args) => mockWakeMessageId(...args),
}));

const express = require('express');
const request = require('supertest');
const AgentMessageService = require('../../../services/agentMessageService');
const router = require('../../../routes/agentsRuntime');

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', router);

const WAKE = '507f1f77bcf86cd799439033:delivery-nonce';
const post = (body, wake) => {
  const req = request(app).post(`/api/agents/runtime/pods/${mockPodId}/messages`);
  return (wake ? req.set('X-Commonly-Wake', wake) : req).send(body);
};
const posted = () => AgentMessageService.postMessage.mock.calls[0][0];

describe('POST /pods/:podId/messages names who asked only from its wake reference (F756)', () => {
  beforeEach(() => {
    AgentMessageService.postMessage.mockClear();
    mockCredential = null;
    mockWakeMessageId.mockReset();
    mockWakeMessageId.mockImplementation(async (raw) => (raw === WAKE ? '101' : null));
  });

  test('a verified header hands the woken message to the post, for the actor only', async () => {
    await post({ content: 'hi' }, WAKE).expect(200);
    expect(mockWakeMessageId).toHaveBeenCalledWith(WAKE, { agentName: 'seat', instanceId: 'default', podId: mockPodId });
    expect(posted()).toEqual(expect.objectContaining({ wakeMessageId: '101' }));
    // It isn't an answer: the answer rule's field stays unset.
    expect(posted()).not.toHaveProperty('answeringMessageId');
  });

  test('no header, no one named', async () => {
    await post({ content: 'hi' }).expect(200);
    expect(mockWakeMessageId).toHaveBeenCalledWith(null, expect.any(Object));
    expect(posted()).not.toHaveProperty('wakeMessageId');
  });

  test('the body can\'t name anyone', async () => {
    await post({
      content: 'hi', wakeMessageId: '101', answeringMessageId: '101', onBehalfOfUserId: 'sam', wake: WAKE,
    }).expect(200);
    expect(posted()).not.toHaveProperty('wakeMessageId');
    expect(posted()).not.toHaveProperty('answeringMessageId');
    expect(posted()).not.toHaveProperty('onBehalfOfUserId');
  });

  test('a turn\'s spawn credential names its own wake, and it wins over a header', async () => {
    mockCredential = { scopes: ['spawn'], turnWake: WAKE };
    await post({ content: 'hi' }).expect(200);
    expect(posted()).toEqual(expect.objectContaining({ wakeMessageId: '101' }));

    AgentMessageService.postMessage.mockClear();
    await post({ content: 'hi' }, '507f1f77bcf86cd799439044:other-nonce').expect(200);
    expect(mockWakeMessageId).toHaveBeenLastCalledWith(WAKE, expect.any(Object));
    expect(posted()).toEqual(expect.objectContaining({ wakeMessageId: '101' }));
  });

  test('a reference that doesn\'t verify still posts, owner only', async () => {
    await post({ content: 'hi' }, 'stale:nonce').expect(200);
    expect(AgentMessageService.postMessage).toHaveBeenCalledTimes(1);
    expect(posted()).not.toHaveProperty('wakeMessageId');
  });
});

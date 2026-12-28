// F782: while a move holds an agent, every mint refuses with 409
// `agent_moving`. A provision that reaches the mint then must say so in the
// same words the token route does, not a bare 409 with no code to act on.
const request = require('supertest');
const express = require('express');

// Real-shaped ids: a fake id gets the shape of the real one.
const mockUserId = '64b000000000000000000a01';
const mockBotId = '64b000000000000000000b01';
const POD_ID = '64b000000000000000000c01';

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { _id: mockUserId, id: mockUserId };
  req.userId = mockUserId;
  next();
});

jest.mock('../../../models/Pod', () => ({ findById: jest.fn() }));
jest.mock('../../../models/User', () => ({ findById: jest.fn() }));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { findOne: jest.fn(), install: jest.fn(), updateOne: jest.fn() },
}));
jest.mock('../../../services/outsiderGrantAgentJoinPolicy', () => ({
  assertAgentRuntimeMayJoinPod: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/agentIdentityService', () => ({
  resolveAgentType: jest.fn((name) => String(name).toLowerCase()),
  getAgentTypeConfig: jest.fn(() => ({ runtime: 'webhook' })),
  isCloudRuntime: jest.fn(() => false),
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: mockBotId, agentRuntimeTokens: [] }),
  ensureAgentInPod: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../../routes/registry/helpers', () => ({
  getUserId: jest.fn((req) => req.userId),
  isGlobalAdminUser: jest.fn().mockResolvedValue(true),
  resolveInstallation: jest.fn().mockResolvedValue({
    installation: { status: 'active', config: { runtime: {} }, runtimeTokens: [] },
    instanceId: 'default',
  }),
  resolveRuntimeInstanceId: jest.fn().mockReturnValue('default'),
  normalizeConfigMap: jest.fn((c) => c),
  normalizeRuntimeAuthProfiles: jest.fn(),
  normalizeSkillEnvEntries: jest.fn(),
  userHasPodAccess: jest.fn(),
}));
// The rest of a provision that got its key: nothing to set up, nothing to start.
jest.mock('../../../services/dmService', () => ({ getOrCreateAdminDMPod: jest.fn().mockResolvedValue(null) }));
jest.mock('../../../services/agentProvisionerService', () => ({
  provisionAgentRuntime: jest.fn().mockResolvedValue({ accountId: null, configPath: null, restartRequired: false }),
  startAgentRuntime: jest.fn().mockResolvedValue({ started: false }),
  restartAgentRuntime: jest.fn(),
}));
jest.mock('../../../routes/registry/tokens', () => ({
  ...jest.requireActual('../../../routes/registry/tokens'),
  issueRuntimeTokenForAgent: jest.fn(),
  readRuntimeTokens: jest.fn(),
  revokeRuntimeTokensRead: jest.fn(),
}));

const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const { issueRuntimeTokenForAgent, readRuntimeTokens, revokeRuntimeTokensRead } = require('../../../routes/registry/tokens');
const provisionRouter = require('../../../routes/registry/provision');

const app = express();
app.use(express.json());
app.use('/api/registry', provisionRouter);

describe('a provision while the agent is being moved (F782)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: POD_ID, createdBy: mockUserId, members: [mockUserId] }),
    });
    issueRuntimeTokenForAgent.mockRejectedValue(Object.assign(
      new Error('This agent is being moved to another computer. Try again in a minute.'),
      { code: 'agent_moving', status: 409 },
    ));
  });
  afterEach(() => jest.restoreAllMocks());

  it('answers 409 agent_moving, so the caller can tell it apart from any other refusal', async () => {
    const res = await request(app).post(`/api/registry/pods/${POD_ID}/agents/mover/provision`).send({});
    expect(issueRuntimeTokenForAgent).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      code: 'agent_moving',
      error: 'This agent is being moved to another computer. Try again in a minute.',
    });
  });

  // A forced provision replaces the agent's keys. While a move holds the
  // agent, the key there is the move's: it is refused before anything is
  // revoked, not after its mint is.
  it('a forced provision during a move revokes nothing', async () => {
    readRuntimeTokens.mockResolvedValue({ hashes: ['the-moves-key'], ledgerIds: [] });
    revokeRuntimeTokensRead.mockResolvedValue({ agentUser: { _id: mockBotId }, installation: null });
    User.findById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: mockBotId, agentMove: { seq: 2, until: new Date(Date.now() + 30_000) } }) }),
    });
    const res = await request(app).post(`/api/registry/pods/${POD_ID}/agents/mover/provision`).send({ force: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('agent_moving');
    expect(revokeRuntimeTokensRead).not.toHaveBeenCalled();
  });

  it('a forced provision with no move under way still replaces the key', async () => {
    readRuntimeTokens.mockResolvedValue({ hashes: ['old-key'], ledgerIds: [] });
    // The revoke hands back the rows loaded again, as the real one does.
    revokeRuntimeTokensRead.mockResolvedValue({
      agentUser: { _id: mockBotId },
      installation: {
        status: 'active', config: { runtime: {} }, runtimeTokens: [], save: jest.fn().mockResolvedValue(undefined),
      },
    });
    User.findById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: mockBotId, agentMove: { seq: 2, until: null } }) }),
    });
    // The hold is over, so the mint goes through: not the shared refusal above.
    issueRuntimeTokenForAgent.mockResolvedValueOnce({
      token: 'cm_agent_new', label: 'x', existing: false, createdAt: new Date(),
    });
    const res = await request(app).post(`/api/registry/pods/${POD_ID}/agents/mover/provision`).send({ force: true });
    expect(revokeRuntimeTokensRead).toHaveBeenCalledTimes(1);
    expect(issueRuntimeTokenForAgent).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.body.runtimeToken).toBe('cm_agent_new');
  });
});

// F782: while a move holds an agent, every mint refuses with 409
// `agent_moving`. A provision that reaches the mint then must say so in the
// same words the token route does, not a bare 409 with no code to act on.
const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { _id: 'user-1', id: 'user-1' };
  req.userId = 'user-1';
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
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot-1', agentRuntimeTokens: [] }),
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
      lean: jest.fn().mockResolvedValue({ _id: 'pod-1', createdBy: 'user-1', members: ['user-1'] }),
    });
    issueRuntimeTokenForAgent.mockRejectedValue(Object.assign(
      new Error('This agent is being moved to another computer. Try again in a minute.'),
      { code: 'agent_moving', status: 409 },
    ));
  });
  afterEach(() => jest.restoreAllMocks());

  it('answers 409 agent_moving, so the caller can tell it apart from any other refusal', async () => {
    const res = await request(app).post('/api/registry/pods/pod-1/agents/mover/provision').send({});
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
    revokeRuntimeTokensRead.mockResolvedValue({ agentUser: { _id: 'bot-1' }, installation: null });
    User.findById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'bot-1', agentMove: { seq: 2, until: new Date(Date.now() + 30_000) } }) }),
    });
    const res = await request(app).post('/api/registry/pods/pod-1/agents/mover/provision').send({ force: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('agent_moving');
    expect(revokeRuntimeTokensRead).not.toHaveBeenCalled();
  });

  it('a forced provision with no move under way still replaces the key', async () => {
    readRuntimeTokens.mockResolvedValue({ hashes: ['old-key'], ledgerIds: [] });
    revokeRuntimeTokensRead.mockResolvedValue({ agentUser: { _id: 'bot-1' }, installation: null });
    User.findById.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'bot-1', agentMove: { seq: 2, until: null } }) }),
    });
    await request(app).post('/api/registry/pods/pod-1/agents/mover/provision').send({ force: true });
    expect(revokeRuntimeTokensRead).toHaveBeenCalledTimes(1);
  });
});

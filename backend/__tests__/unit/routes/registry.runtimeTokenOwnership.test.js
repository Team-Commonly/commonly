/**
 * Only the sole installer of an agent identity (or an admin) may mint, rotate or
 * revoke its runtime tokens, or issue or revoke its user token.
 *
 * A runtime token authorizes its identity in every pod where that identity is
 * actively installed (agentRuntimeAuth), whoever installed it. So the token and
 * provision routes apply the daemon routes' sole-installer rule rather than pod
 * membership alone. These tests run the real rule against an in-memory
 * installation set.
 */
const request = require('supertest');
const express = require('express');

let mockCaller = 'user-a';
let mockInstalls = [];

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { _id: mockCaller, id: mockCaller };
  req.userId = mockCaller;
  next();
});

const matches = (doc, filter) => Object.entries(filter).every(([key, want]) => {
  if (key === '$or') return want.some((branch) => matches(doc, branch));
  if (want && typeof want === 'object' && '$ne' in want) return doc[key] !== want.$ne;
  return doc[key] === want;
});
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: {
    find: jest.fn((filter) => ({
      collation: () => ({ select: () => ({ lean: () => Promise.resolve(mockInstalls.filter((doc) => matches(doc, filter))) }) }),
    })),
    findOne: jest.fn((filter) => {
      const hit = mockInstalls.find((doc) => matches(doc, filter)) || null;
      const chain = {
        collation: () => chain,
        select: () => chain,
        lean: () => Promise.resolve(hit),
      };
      return chain;
    }),
    updateMany: jest.fn().mockResolvedValue({}),
  },
}));

jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(),
  find: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve([]) }) })),
}));
jest.mock('../../../models/User', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/AgentCredential', () => ({ updateOne: jest.fn().mockResolvedValue({}) }));

jest.mock('../../../services/agentIdentityService', () => ({
  resolveAgentType: jest.fn((name) => String(name).toLowerCase()),
  buildAgentUsername: jest.fn((type, instanceId) => `${type}-${instanceId}`),
  getAgentTypeConfig: jest.fn(() => ({ runtime: 'webhook' })),
  isCloudRuntime: jest.fn(() => false),
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot-1', agentRuntimeTokens: [] }),
  ensureAgentInPod: jest.fn().mockResolvedValue(undefined),
}));

const mockIsAdmin = jest.fn().mockResolvedValue(false);
jest.mock('../../../routes/registry/helpers', () => ({
  getUserId: jest.fn((req) => req.userId),
  isGlobalAdminUser: (...args) => mockIsAdmin(...args),
  adminMayActOnPod: (_pod, userId) => mockIsAdmin(userId),
  resolveInstallation: jest.fn().mockResolvedValue({
    installation: { agentName: 'quire', status: 'active', config: { runtime: {} }, runtimeTokens: [] },
    instanceId: 'default',
  }),
  resolveRuntimeInstanceId: jest.fn().mockReturnValue('default'),
  serializeRuntimeTokens: jest.fn(() => []),
  normalizeConfigMap: jest.fn((c) => c),
  normalizeRuntimeAuthProfiles: jest.fn(),
  normalizeSkillEnvEntries: jest.fn(),
  userHasPodAccess: jest.fn(),
}));

const mockRevoke = jest.fn().mockResolvedValue([]);
const mockRevokeOne = jest.fn().mockResolvedValue(undefined);
const mockIssue = jest.fn().mockResolvedValue({ token: 'cm_agent_new' });
const mockIssueUser = jest.fn().mockResolvedValue({ token: 'cm_user_existing', scopes: [], existing: true });
jest.mock('../../../routes/registry/tokens', () => ({
  normalizeScopes: jest.fn((s) => s || []),
  readRuntimeTokens: jest.fn().mockResolvedValue({ hashes: [], ledgerIds: [] }),
  // F782: no move holds the agent in these cases.
  refuseWhileMoving: jest.fn().mockResolvedValue(undefined),
  // The key a failed code mint falls back to still works here.
  runtimeKeyLive: jest.fn().mockResolvedValue(true),
  // The force paths revoke what they read, and go on with the documents it
  // loads again.
  revokeRuntimeTokensRead: async (owner, ...rest) => {
    await mockRevoke(owner, ...rest);
    return { agentUser: owner.agentUser, installation: owner.installation };
  },
  revokeRuntimeTokenEverywhere: (...args) => mockRevokeOne(...args),
  issueRuntimeTokenForAgent: (...args) => mockIssue(...args),
  issueUserTokenForInstallation: (...args) => mockIssueUser(...args),
}));

const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const AgentIdentityService = require('../../../services/agentIdentityService');
const agentTokensRouter = require('../../../routes/registry/agent-tokens');
const provisionRouter = require('../../../routes/registry/provision');

const app = express();
app.use(express.json());
app.use('/api/registry', agentTokensRouter);
app.use('/api/registry', provisionRouter);

// supertest's request(server) listens on [::]:0 and then calls 127.0.0.1, so on a
// host with another IPv4 listener on that port the request reaches the wrong
// server (F466: a 404 or 503 that is not ours). Listen on loopback once.
let server;
beforeAll(() => new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); }));
afterAll(() => new Promise((resolve) => { server.close(resolve); }));

const install = (installedBy, podId) => ({ agentName: 'quire', instanceId: 'default', status: 'active', installedBy, podId });

beforeEach(() => {
  jest.clearAllMocks();
  mockCaller = 'user-a';
  mockInstalls = [];
  mockIsAdmin.mockResolvedValue(false);
  // The caller is a member of the pod in every case: membership is not the question.
  Pod.findById.mockReturnValue({ lean: () => Promise.resolve({ _id: 'pod-a', createdBy: 'user-a', members: ['user-a'] }) });
  User.findOne.mockResolvedValue({ _id: 'bot-1', agentRuntimeTokens: [{ _id: 'tok-1', tokenHash: 'hash-1' }], save: jest.fn() });
});

const mint = (body = {}) => request(server).post('/api/registry/pods/pod-a/agents/quire/runtime-tokens').send(body);

describe('minting a runtime token needs the sole-installer rule, not pod membership', () => {
  test('a pod member who did not install the agent cannot mint or rotate its token', async () => {
    mockInstalls = [install('user-b', 'pod-a')];
    const res = await mint({ force: true });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('owner_installation_missing');
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(mockIssue).not.toHaveBeenCalled();
  });

  test('installing it yourself is not enough when another user also has it installed', async () => {
    mockInstalls = [install('user-a', 'pod-a'), install('user-b', 'pod-b')];
    const res = await mint({ force: true });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('another_installer');
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(mockIssue).not.toHaveBeenCalled();
  });

  test('the sole installer can mint, and force still rotates', async () => {
    mockInstalls = [install('user-a', 'pod-a'), install('user-a', 'pod-a2')];
    const res = await mint({ force: true });
    expect(res.status).toBe(200);
    expect(mockRevoke).toHaveBeenCalledTimes(1);
    expect(mockIssue).toHaveBeenCalledTimes(1);
  });

  test('minting labels the identity with the pod in view (F730)', async () => {
    // Real ObjectId hex ids: the label resolver drops a pod id that is not one.
    // The pod read returns the pod the request names, owned by the caller.
    const podId = '65a1b2c3d4e5f60718293a4b';
    const owner = '65a1b2c3d4e5f60718293a4c';
    mockCaller = owner;
    Pod.findById.mockReturnValue({ lean: () => Promise.resolve({ _id: podId, createdBy: owner, members: [owner] }) });
    mockInstalls = [install(owner, podId)];
    const res = await request(server).post(`/api/registry/pods/${podId}/agents/quire/runtime-tokens`).send({});
    expect(res.status).toBe(200);
    expect(AgentIdentityService.getOrCreateAgentUser).toHaveBeenCalledWith(
      'quire',
      expect.objectContaining({ instanceId: 'default', podId }),
    );
  });

  test('an admin can mint for a shared identity (operators renew fleet seats)', async () => {
    mockIsAdmin.mockResolvedValue(true);
    mockInstalls = [install('user-b', 'pod-a'), install('user-c', 'pod-c')];
    const res = await mint();
    expect(res.status).toBe(200);
    expect(mockIssue).toHaveBeenCalledTimes(1);
  });

  test('an installation with no recorded installer blocks minting until repaired', async () => {
    mockInstalls = [install('user-a', 'pod-a'), { ...install(undefined, 'pod-x') }];
    const res = await mint();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('unknown_installer');
  });
});

describe('revoking a runtime token needs the same rule', () => {
  test('a pod member who does not own the identity cannot revoke its tokens', async () => {
    mockInstalls = [install('user-b', 'pod-a')];
    const res = await request(server).delete('/api/registry/pods/pod-a/agents/quire/runtime-tokens/tok-1');
    expect(res.status).toBe(403);
    expect(User.findOne).not.toHaveBeenCalled();
  });

  test('the sole installer can revoke, and the revoke goes by the token hash', async () => {
    mockInstalls = [install('user-a', 'pod-a')];
    const res = await request(server).delete('/api/registry/pods/pod-a/agents/quire/runtime-tokens/tok-1');
    expect(res.status).toBe(200);
    // Every stored copy shares the hash, not the listed id (runtimeTokenRevoke.test.js).
    expect(mockRevokeOne).toHaveBeenCalledWith('hash-1');
  });
});

describe('provisioning mints a token, so it needs the same rule', () => {
  test('a pod member who does not solely own the identity cannot provision it', async () => {
    mockInstalls = [install('user-a', 'pod-a'), install('user-b', 'pod-b')];
    const res = await request(server).post('/api/registry/pods/pod-a/agents/quire/provision').send({ force: true });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('another_installer');
    expect(AgentIdentityService.getOrCreateAgentUser).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(mockIssue).not.toHaveBeenCalled();
  });
});

describe('the agent user token takes the same rule', () => {
  const issueUserToken = () => request(server).post('/api/registry/pods/pod-a/agents/quire/user-token').send({ scopes: [] });
  const revokeUserToken = () => request(server).delete('/api/registry/pods/pod-a/agents/quire/user-token');

  test('a pod member who did not install the agent is not given its user token', async () => {
    mockInstalls = [install('user-b', 'pod-a')];
    const res = await issueUserToken();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('owner_installation_missing');
    expect(res.body.token).toBeUndefined();
    expect(mockIssueUser).not.toHaveBeenCalled();
  });

  test('installing it yourself is not enough when another user also has it installed', async () => {
    mockInstalls = [install('user-a', 'pod-a'), install('user-b', 'pod-b')];
    const res = await issueUserToken();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('another_installer');
    expect(mockIssueUser).not.toHaveBeenCalled();
  });

  test('the sole installer is given it', async () => {
    mockInstalls = [install('user-a', 'pod-a')];
    const res = await issueUserToken();
    expect(res.status).toBe(200);
    expect(res.body.token).toBe('cm_user_existing');
    expect(mockIssueUser).toHaveBeenCalledTimes(1);
  });

  test('an admin is given it for a shared identity', async () => {
    mockIsAdmin.mockResolvedValue(true);
    mockInstalls = [install('user-b', 'pod-a'), install('user-c', 'pod-c')];
    const res = await issueUserToken();
    expect(res.status).toBe(200);
    expect(mockIssueUser).toHaveBeenCalledTimes(1);
  });

  test('a pod member who does not own the identity cannot revoke it', async () => {
    mockInstalls = [install('user-b', 'pod-a')];
    const res = await revokeUserToken();
    expect(res.status).toBe(403);
    expect(User.findOne).not.toHaveBeenCalled();
  });

  test('the sole installer can revoke it, and only on the agent row', async () => {
    mockInstalls = [install('user-a', 'pod-a')];
    const agentRow = { revokeApiToken: jest.fn(), save: jest.fn().mockResolvedValue(true) };
    User.findOne.mockResolvedValue(agentRow);
    const res = await revokeUserToken();
    expect(res.status).toBe(200);
    expect(User.findOne).toHaveBeenCalledWith(expect.objectContaining({ isBot: true }));
    expect(agentRow.revokeApiToken).toHaveBeenCalledTimes(1);
  });
});

describe('API user-token force rotation follows identity ownership', () => {
  test.each(['other-owner', 'shared'])('refuses %s without touching the credential', async (kind) => {
    mockInstalls = kind === 'shared'
      ? [install('user-a', 'pod-a'), install('user-b', 'pod-b')]
      : [install('user-b', 'pod-a')];
    const response = await request(server).post('/api/registry/pods/pod-a/agents/quire/user-token').send({ force: true });
    expect(response.status).toBe(403);
    expect(mockIssueUser).not.toHaveBeenCalled();
    expect(User.findOne).not.toHaveBeenCalled();
  });
});

// F525: the connect page asks for a connect code beside a fresh key, for its one
// pasted line. Asking never rotates a key that already exists.
const mockMintCode = jest.fn();
const mockRemoveCode = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../repositories/agentConnectCodeRepository', () => ({
  remove: (...args) => mockRemoveCode(...args),
}));
// eslint-disable-next-line global-require
const sha256 = (value) => require('crypto').createHash('sha256').update(value).digest('hex');
jest.mock('../../../services/agentConnectCodeService', () => ({
  mintConnectCode: (...args) => mockMintCode(...args),
}));

describe('a connect code beside a freshly issued key', () => {
  const flag = process.env.BYO_CONNECT_CODE;
  afterAll(() => {
    if (flag === undefined) delete process.env.BYO_CONNECT_CODE;
    else process.env.BYO_CONNECT_CODE = flag;
  });
  beforeEach(() => {
    process.env.BYO_CONNECT_CODE = '1';
    mockInstalls = [install('user-a', 'pod-a')];
    mockMintCode.mockReset();
    mockMintCode.mockResolvedValue({ code: 'cmc_AAAAAAAAAAAAAAAAAAAAAA', expiresAt: new Date('2026-11-15T00:30:00Z') });
  });

  test('is returned with the new key when asked for', async () => {
    const res = await mint({ connectCode: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      token: 'cm_agent_new', connectCode: 'cmc_AAAAAAAAAAAAAAAAAAAAAA', connectCodeExpiresAt: '2026-11-15T00:30:00.000Z',
    });
    expect(mockMintCode).toHaveBeenCalledWith({ agentUserId: 'bot-1', rawToken: 'cm_agent_new' });
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  test('is not minted, and nothing is rotated, when the agent already has a key', async () => {
    mockIssue.mockResolvedValueOnce({ existing: true, message: 'Agent already has a runtime token.' });
    const res = await mint({ connectCode: true });
    expect(res.status).toBe(200);
    expect(res.body.connectCode).toBeUndefined();
    expect(mockMintCode).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  test('a forced reconnect, the one path that rotates, gets a code for its new key', async () => {
    const res = await mint({ force: true, connectCode: true });
    expect(res.status).toBe(200);
    expect(mockRevoke).toHaveBeenCalledTimes(1);
    expect(res.body.connectCode).toBe('cmc_AAAAAAAAAAAAAAAAAAAAAA');
  });

  test('is not minted while BYO_CONNECT_CODE is off, so the page keeps its key lines', async () => {
    delete process.env.BYO_CONNECT_CODE;
    const res = await mint({ connectCode: true });
    expect(res.status).toBe(200);
    expect(res.body.token).toBe('cm_agent_new');
    expect(res.body.connectCode).toBeUndefined();
    expect(mockMintCode).not.toHaveBeenCalled();
  });

  test('is not minted unless asked for', async () => {
    const res = await mint();
    expect(res.body.connectCode).toBeUndefined();
    expect(mockMintCode).not.toHaveBeenCalled();
  });

  test('a failed mint still returns the key, without a code', async () => {
    mockMintCode.mockRejectedValueOnce(new Error('down'));
    const res = await mint({ connectCode: true });
    expect(res.status).toBe(200);
    expect(res.body.token).toBe('cm_agent_new');
    expect(res.body.connectCode).toBeUndefined();
  });

  // F782: a liveness read that doesn't answer confirms nothing. The page is
  // told to try again, and the key it was never given is ended, so the retry
  // mints instead of finding "a key exists".
  test('a failed code store whose key check fails to answer returns no key, and ends it', async () => {
    // eslint-disable-next-line global-require
    const tokens = require('../../../routes/registry/tokens');
    tokens.runtimeKeyLive.mockRejectedValueOnce(new Error('mongo blip'));
    mockMintCode.mockRejectedValueOnce(Object.assign(new Error('newer'), { code: 'connect_code_superseded' }));
    const res = await mint({ force: true, connectCode: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('agent_moving');
    expect(res.body.token).toBeUndefined();
    expect(mockRevokeOne).toHaveBeenCalledWith(sha256('cm_agent_new'));
  });

  // F782: a move can end the key between its mint and a code write that
  // nothing blocked. The code this request stored is taken back by its own
  // hash, and the page is told to try again.
  test('a stored code whose key a move ended is removed, and the page gets neither', async () => {
    // eslint-disable-next-line global-require
    const tokens = require('../../../routes/registry/tokens');
    tokens.runtimeKeyLive.mockResolvedValueOnce(false);
    const res = await mint({ connectCode: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('agent_moving');
    expect(res.body.token).toBeUndefined();
    expect(res.body.connectCode).toBeUndefined();
    expect(tokens.runtimeKeyLive).toHaveBeenCalledWith(sha256('cm_agent_new'));
    expect(mockRemoveCode).toHaveBeenCalledWith(sha256('cmc_AAAAAAAAAAAAAAAAAAAAAA'));
  });

  test('a stored code whose key check fails to answer is removed, and its key ended', async () => {
    // eslint-disable-next-line global-require
    const tokens = require('../../../routes/registry/tokens');
    tokens.runtimeKeyLive.mockRejectedValueOnce(new Error('mongo blip'));
    const res = await mint({ connectCode: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('agent_moving');
    expect(res.body.token).toBeUndefined();
    expect(res.body.connectCode).toBeUndefined();
    expect(mockRemoveCode).toHaveBeenCalledWith(sha256('cmc_AAAAAAAAAAAAAAAAAAAAAA'));
    expect(mockRevokeOne).toHaveBeenCalledWith(sha256('cm_agent_new'));
  });

  test('a code superseded by a move whose key is gone answers 409 agent_moving, without the key', async () => {
    // eslint-disable-next-line global-require
    const tokens = require('../../../routes/registry/tokens');
    tokens.runtimeKeyLive.mockResolvedValueOnce(false);
    mockMintCode.mockRejectedValueOnce(Object.assign(new Error('newer'), { code: 'connect_code_superseded' }));
    const res = await mint({ force: true, connectCode: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('agent_moving');
    expect(res.body.token).toBeUndefined();
  });
});

// These unit cases isolate runtime identity behavior. The deletion fence is
// exercised with real models in service/accountDeletion.test.js.
jest.mock('../../../services/accountDeletionState', () => ({ isAccountDeleting: jest.fn().mockResolvedValue(false) }));
const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { _id: 'user-1' };
  next();
});

jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(),
}));

jest.mock('../../../models/AgentRegistry', () => ({
  AgentRegistry: {},
  AgentInstallation: {
    exists: jest.fn().mockResolvedValue(null),
    findOne: jest.fn(),
    find: jest.fn(() => ({
      collation: jest.fn(function collation() { return this; }),
      select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue([]) })),
    })),
    findById: jest.fn().mockResolvedValue(null),
    updateMany: jest.fn(() => ({
      collation: jest.fn(() => Promise.resolve({ modifiedCount: 0 })),
    })),
  },
}));
jest.mock('../../../models/AgentCredential', () => ({
  // A rotation reads the active ledger rows before it revokes them (F659).
  find: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve([]) }) })),
  updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
  updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }),
  create: jest.fn().mockResolvedValue({}),
  // F782: the "existing" answer asks whether the key's ledger row was ended;
  // in these tests it wasn't, unless a test says otherwise.
  exists: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../../models/User', () => ({
  findOne: jest.fn(),
  // F782: the "existing" answer re-checks that the key read is still stored.
  // Set per test in beforeEach (storedOn): it answers by the field asked.
  exists: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
  updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
  // Non-forced issuance mints only into a token-less row, in one conditional
  // write; null means the row already holds a token. Tests that mint say so.
  mintApiTokenIfAbsent: jest.fn(() => Promise.resolve(null)),
  // A forced rotation replaces only the token it read; null means another
  // token was stored in between.
  rotateApiTokenIfUnchanged: jest.fn(() => Promise.resolve(null)),
  // isGlobalAdminUser reads the caller's role; these tests are about issuance.
  findById: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve({ role: 'user' }) }) })),
}));
// Ownership (sole installer) has its own suite: registry.runtimeTokenOwnership.
// Here the caller owns the identity, so the arms below test issuance itself.
jest.mock('../../../services/runtimeIdentityOwnership', () => ({
  ownsRuntimeIdentity: jest.fn().mockResolvedValue({ owned: true }),
  runtimeCredentialRefusal: {},
}));
jest.mock('../../../services/agentIdentityService', () => ({
  getOrCreateAgentUser: jest.fn(),
  ensureAgentInPod: jest.fn(),
  buildAgentUsername: jest.fn((agentType, instanceId = 'default') => (
    instanceId === 'default' ? agentType : `${agentType}-${instanceId}`
  )),
  resolveAgentType: jest.fn((agentName) => {
    if (agentName === 'clawd-bot') return 'openclaw';
    return agentName;
  }),
}));

const Pod = require('../../../models/Pod');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AgentCredential = require('../../../models/AgentCredential');
const User = require('../../../models/User');
const AgentIdentityService = require('../../../services/agentIdentityService');
const registryRoutes = require('../../../routes/registry');

const app = express();
app.use(express.json());
app.use('/api/registry', registryRoutes);

// supertest's request(server) listens on [::]:0 and then calls 127.0.0.1, so on a
// host with another IPv4 listener on that port the request reaches the wrong
// server (F466: a 404 or 503 that is not ours). Listen on loopback once.
let server;
beforeAll(() => new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); }));
afterAll(() => new Promise((resolve) => { server.close(resolve); }));

// Where a key's copy is stored, as the "existing" answer reads it now: the
// User and installation lookups answer only for their own field and hashes,
// so a fixture whose key is only on an installation reaches that lookup, and
// the in-process check (which asks by status) never matches.
const storedOn = ({ user = null, installation = [] } = {}) => {
  User.exists.mockImplementation(async (filter) => {
    const asked = filter?.['agentRuntimeTokens.tokenHash'];
    if (asked === undefined) return null;
    return user === null || user.includes(asked) ? { _id: 'stored' } : null;
  });
  AgentInstallation.exists.mockImplementation(async (filter) => {
    const asked = filter?.['runtimeTokens.tokenHash'];
    return asked !== undefined && installation.includes(asked) ? { _id: 'inst-stored' } : null;
  });
};

describe('agent runtime tokens', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Any key on the User row is stored; none on an installation.
    storedOn();
    AgentCredential.exists.mockResolvedValue(null);
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'] }),
    });
    AgentInstallation.find.mockImplementation(() => ({
      collation: jest.fn(function collation() { return this; }),
      select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue([]) })),
    }));
    AgentCredential.updateMany.mockResolvedValue({ modifiedCount: 0 });
  });

  it('issues a runtime token for an installed agent', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1',
        createdBy: 'user-1',
        members: ['user-1'],
      }),
    });

    const installation = {
      agentName: 'commonly-bot',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      displayName: 'Commonly Bot',
      status: 'active',
      runtimeTokens: [],
      save: jest.fn().mockResolvedValue(true),
    };
    const agentUser = {
      agentRuntimeTokens: [],
      save: jest.fn().mockResolvedValue(true),
    };

    AgentInstallation.findOne.mockResolvedValue(installation);
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);

    const res = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens')
      .send({ label: 'Local dev' });

    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^cm_agent_/);
    expect(agentUser.agentRuntimeTokens.length).toBe(1);
    expect(installation.runtimeTokens.length).toBe(1);
    expect(installation.save).toHaveBeenCalled();
    expect(agentUser.save).toHaveBeenCalled();
  });

  // F515/F457: key A's run reported a stop, then key B was issued 20 s later.
  // The page's poll allows a minute of skew before B's issue, so A's report
  // would read as B's. Minting B clears both stop reports.
  const issueFor = async (agentUser) => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'] }),
    });
    AgentInstallation.findOne.mockResolvedValue({
      agentName: 'commonly-bot', podId: '6a00000000000000000000a1', instanceId: 'default', status: 'active',
      runtimeTokens: [], save: jest.fn().mockResolvedValue(true),
    });
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    return request(server).post('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens').send({ label: 'B' });
  };
  const keyAReported = () => ({
    _id: 'bot-1',
    agentRuntimeTokens: [],
    botMetadata: { listenBlocked: { reason: 'harness-signed-out', harness: 'codex', at: new Date(Date.now() - 20_000) } },
    save: jest.fn().mockResolvedValue(true),
  });

  it("a new key clears the last key's stop reports", async () => {
    User.updateOne.mockClear();
    const res = await issueFor(keyAReported());
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^cm_agent_/);
    expect(User.updateOne).toHaveBeenCalledWith(
      { _id: 'bot-1' },
      { $unset: { 'botMetadata.listenBlocked': '', 'botMetadata.harnessMissing': '' } },
    );
  });

  it('an issue that hands back no new key clears nothing', async () => {
    User.updateOne.mockClear();
    const agentUser = keyAReported();
    agentUser.agentRuntimeTokens = [{ tokenHash: 'h', createdAt: new Date() }];
    const res = await issueFor(agentUser);
    expect(res.status).toBe(200);
    expect(res.body.existing).toBe(true);
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it('a failed clear still issues the key', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    User.updateOne.mockRejectedValueOnce(new Error('mongo down'));
    const res = await issueFor(keyAReported());
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^cm_agent_/);
    warn.mockRestore();
  });

  // An agent Commonly runs in-process
  // (native, or hosted on the native engine) holds no runtime token.
  const mintFor = async (agentName, config) => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'] }),
    });
    const installation = {
      agentName, podId: '6a00000000000000000000a1', instanceId: 'default', status: 'active', installedBy: 'user-1',
      config, runtimeTokens: [], save: jest.fn().mockResolvedValue(true),
    };
    const agentUser = { agentRuntimeTokens: [], botMetadata: { agentName }, save: jest.fn() };
    AgentInstallation.findOne.mockResolvedValue(installation);
    AgentInstallation.exists.mockResolvedValueOnce({ _id: 'inst-1' });
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    const res = await request(server)
      .post(`/api/registry/pods/6a00000000000000000000a1/agents/${agentName}/runtime-tokens`)
      .send({ label: 'try it' });
    return { res, agentUser };
  };

  it.each([
    ['a hosted agent on the native engine', 'maya-agent', { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() } }],
    ['a plain native agent such as Scout', 'scout', { runtime: { runtimeType: 'native' } }],
  ])('refuses to mint for %s, with a 409 that says why', async (_label, agentName, config) => {
    const { res, agentUser } = await mintFor(agentName, config);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('in_process_agent_no_token');
    expect(agentUser.agentRuntimeTokens).toHaveLength(0);
  });

  // A mint that passed the in-process check can still be
  // saving when a migration marks the identity in-process. The issuer
  // re-checks after its save and takes the token back.
  it('a mint whose identity went in-process while it was saving takes its token back and refuses', async () => {
    const User = require('../../../models/User');
    const AgentCredential = require('../../../models/AgentCredential');
    if (!User.updateMany) User.updateMany = jest.fn();
    User.updateMany.mockResolvedValue({ modifiedCount: 1 });
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'] }),
    });
    const installation = {
      agentName: 'maya-agent', podId: '6a00000000000000000000a1', instanceId: 'default', status: 'active', installedBy: 'user-1',
      config: { runtime: { runtimeType: 'hosted' } }, runtimeTokens: [], save: jest.fn().mockResolvedValue(true),
    };
    const agentUser = { agentRuntimeTokens: [], botMetadata: { agentName: 'maya-agent' }, save: jest.fn().mockResolvedValue(true) };
    AgentInstallation.findOne.mockResolvedValue(installation);
    // Not in-process at the check; in-process by the time the save landed.
    AgentInstallation.exists.mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: 'inst-1' });
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);

    const res = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/maya-agent/runtime-tokens')
      .send({ label: 'racing a migration' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('in_process_agent_no_token');
    expect(res.body.token).toBeUndefined();
    const savedHash = agentUser.agentRuntimeTokens[0].tokenHash;
    expect(AgentCredential.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ tokenHash: { $in: [savedHash] } }), expect.anything(),
    );
    expect(User.updateMany).toHaveBeenCalledWith(
      { 'agentRuntimeTokens.tokenHash': savedHash }, { $pull: { agentRuntimeTokens: { tokenHash: savedHash } } },
    );
  });

  it('matches every in-process shape in any spelling, and nothing else', async () => {
    await mintFor('scout', { runtime: { runtimeType: 'native' } });
    const [query] = AgentInstallation.exists.mock.calls[0];
    expect(query.status).toEqual({ $ne: 'uninstalled' });
    const [, runtimeRule] = query.$and;
    const matches = (doc) => runtimeRule.$or.some((branch) => Object.entries(branch)
      .every(([field, cond]) => cond.$regex.test(doc[field] || '')));
    expect(matches({ 'config.runtime.runtimeType': ' Native ' })).toBe(true);
    expect(matches({ 'config.runtime.runtimeType': 'HOSTED', 'config.hosted.engine': 'native' })).toBe(true);
    expect(matches({ 'config.runtime.runtimeType': 'hosted' })).toBe(false); // Durable Object engine
    expect(matches({ 'config.runtime.runtimeType': 'webhook' })).toBe(false);
  });

  it('returns {existing:true} (no token) when agent user already has runtime tokens', async () => {
    // Documents the regressive default behavior: detach preserves the
    // agent User row's hashed token (ADR-001 identity-continuity), so a
    // re-attach hits this branch and the CLI gets nothing usable back.
    // The fix is the next test (force:true).
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'],
      }),
    });
    const installation = {
      agentName: 'commonly-bot',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      displayName: 'Commonly Bot',
      status: 'active',
      runtimeTokens: [],
      save: jest.fn().mockResolvedValue(true),
    };
    const agentUser = {
      agentRuntimeTokens: [{ tokenHash: 'stale', label: 'old', createdAt: new Date() }],
      save: jest.fn().mockResolvedValue(true),
    };
    AgentInstallation.findOne.mockResolvedValue(installation);
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);

    const res = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens')
      .send({ label: 'Re-attach' });

    expect(res.status).toBe(200);
    expect(res.body.existing).toBe(true);
    expect(res.body.token).toBeUndefined();
  });

  const askAgain = async (hashRead) => {
    const installation = {
      agentName: 'commonly-bot', instanceId: 'default', podId: '6a00000000000000000000a1',
      status: 'active', runtimeTokens: [], save: jest.fn().mockResolvedValue(true),
    };
    const agentUser = {
      _id: 'bot-ended',
      agentRuntimeTokens: [{ tokenHash: hashRead, label: 'old', createdAt: new Date() }],
      save: jest.fn().mockResolvedValue(true),
    };
    AgentInstallation.findOne.mockResolvedValue(installation);
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    return request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens')
      .send({ label: 'Re-attach' });
  };
  it('answers 409 token_changed, not existing, when the key it read is no longer stored anywhere', async () => {
    // Something ended it after the documents above were loaded.
    storedOn({ user: [] });

    const res = await askAgain('ended');

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('token_changed');
    expect(res.body.existing).toBeUndefined();
  });

  it('answers 409 agent_moving when the key it read is gone while a move holds the agent', async () => {
    storedOn({ user: [] });
    // The move check reads the agent's hold by id (other reads get a role).
    // Its first look, before the key is read, sees no hold; the move claims
    // after it.
    const readRow = User.findById.getMockImplementation();
    const restore = () => User.findById.mockImplementation(readRow);
    let looks = 0;
    User.findById.mockImplementation((id) => {
      if (id !== 'bot-ended') return readRow(id);
      looks += 1;
      const agentMove = looks === 1 ? null : { seq: 3, until: new Date(Date.now() + 60_000) };
      return { select: () => ({ lean: () => Promise.resolve({ _id: id, agentMove }) }) };
    });
    try {
      const res = await askAgain('ended');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_moving');
      expect(res.body.existing).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('answers 409, not existing, when the key is still stored but its ledger row was revoked', async () => {
    // A revoke ends the ledger row before it pulls the stored copies.
    AgentCredential.exists.mockImplementation(async (filter) => (
      filter?.tokenHash === 'half-revoked' && filter?.status?.$ne === 'active' ? { _id: 'row' } : null
    ));

    const res = await askAgain('half-revoked');

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('token_changed');
    expect(res.body.existing).toBeUndefined();
  });

  it('returns {existing:true} when another installation of the identity holds the only legacy key', async () => {
    // BYO now issues after "already installed". A key on a sibling installation
    // is invisible to the issue itself, so minting would leave two live keys.
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'] }),
    });
    const installation = {
      agentName: 'Sam-Claude', podId: '6a00000000000000000000a1', instanceId: 'default', displayName: 'sam-claude',
      status: 'active', runtimeTokens: [], save: jest.fn().mockResolvedValue(true),
    };
    const agentUser = { agentRuntimeTokens: [], save: jest.fn().mockResolvedValue(true) };
    AgentInstallation.findOne.mockResolvedValue(installation);
    let siblingQuery;
    AgentInstallation.find.mockImplementation((query) => {
      if (query['runtimeTokens.0']) siblingQuery = query;
      const rows = query['runtimeTokens.0']
        ? [{ runtimeTokens: [{ tokenHash: 'legacy-hash', label: 'legacy', createdAt: new Date() }] }]
        : [];
      return {
        collation: jest.fn(function collation() { return this; }),
        select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(rows) })),
      };
    });
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    // Only the sibling installation holds a copy.
    storedOn({ user: [], installation: ['legacy-hash'] });

    const res = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/sam-claude/runtime-tokens')
      .send({ label: 'BYO MCP — initial issue' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ existing: true });
    expect(res.body.token).toBeUndefined();
    expect(agentUser.save).not.toHaveBeenCalled();
    expect(siblingQuery).toEqual({
      agentName: 'Sam-Claude', instanceId: 'default', 'runtimeTokens.0': { $exists: true },
    });
  });

  it('with force:true, clears existing tokens and mints a fresh one (detach + reattach race fix)', async () => {
    // ADR-005 detach + reattach: CLI deletes its local token file, but the
    // server-side hashed copy on the agent User row persists. Without
    // force:true, the next runtime-tokens POST returns {existing:true}
    // with no usable raw token. With force:true, the array is cleared
    // and a new token is minted, mirroring reprovision.ts/provision.ts.
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'],
      }),
    });
    const installation = {
      agentName: 'commonly-bot',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      displayName: 'Commonly Bot',
      status: 'active',
      runtimeTokens: [],
      save: jest.fn().mockResolvedValue(true),
    };
    const agentUser = {
      _id: 'agent-user-1',
      agentRuntimeTokens: [{ tokenHash: 'stale', label: 'old', createdAt: new Date() }],
      save: jest.fn().mockResolvedValue(true),
    };
    // The rotation goes on with the User row as stored after its revoke.
    const reloaded = { _id: 'agent-user-1', agentRuntimeTokens: [], save: jest.fn().mockResolvedValue(true) };
    const readRow = User.findById.getMockImplementation();
    // Awaited directly by the revoke's reload, and read as a query by the
    // mint's move check (F782).
    const asQuery = (doc) => Object.assign(Promise.resolve(doc), {
      select: () => ({ lean: () => Promise.resolve(doc) }),
    });
    User.findById.mockImplementation((id) => (id === 'agent-user-1' ? asQuery(reloaded) : readRow(id)));
    AgentInstallation.findOne.mockResolvedValue(installation);
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);

    let res;
    try {
      res = await request(server)
        .post('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens')
        .send({ label: 'Re-attach', force: true });
    } finally {
      User.findById.mockImplementation(readRow);
    }

    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^cm_agent_/);
    expect(res.body.existing).toBe(false);
    // The stale token is gone; only the fresh one remains.
    expect(reloaded.agentRuntimeTokens.length).toBe(1);
    expect(reloaded.agentRuntimeTokens[0].label).toBe('Re-attach');
    expect(AgentCredential.updateMany).toHaveBeenCalledWith(
      { tokenHash: { $in: ['stale'] }, kind: 'runtime', status: 'active' },
      { $set: expect.objectContaining({ status: 'revoked', revokedAt: expect.any(Date) }) },
    );
    // It ends the key it read, by its hash, on every store (F659).
    expect(User.updateMany).toHaveBeenCalledWith(
      { 'agentRuntimeTokens.tokenHash': 'stale' },
      { $pull: { agentRuntimeTokens: { tokenHash: 'stale' } } },
    );
    expect(AgentInstallation.updateMany).toHaveBeenCalledWith(
      { 'runtimeTokens.tokenHash': 'stale' },
      { $pull: { runtimeTokens: { tokenHash: 'stale' } } },
    );
  });

  it('treats an installation-only token as existing and force rotation clears its copy', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'],
      }),
    });
    const installation = {
      _id: 'installation-1',
      agentName: 'commonly-bot',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      displayName: 'Commonly Bot',
      status: 'active',
      runtimeTokens: [{ tokenHash: 'legacy-installation', label: 'legacy', createdAt: new Date() }],
      save: jest.fn().mockResolvedValue(true),
    };
    // The rotation goes on with the installation as stored after its revoke.
    const reloaded = { ...installation, runtimeTokens: [], save: jest.fn().mockResolvedValue(true) };
    AgentInstallation.findById.mockResolvedValueOnce(reloaded);
    const agentUser = {
      agentRuntimeTokens: [],
      save: jest.fn().mockResolvedValue(true),
    };
    AgentInstallation.findOne.mockResolvedValue(installation);
    // The stored copy stays until a revoke pulls it by its hash.
    let storedCopies = installation.runtimeTokens;
    const realUpdateMany = AgentInstallation.updateMany.getMockImplementation();
    AgentInstallation.updateMany.mockImplementation((filter, update) => {
      if (update?.$pull?.runtimeTokens) storedCopies = [];
      return realUpdateMany(filter, update);
    });
    AgentInstallation.find.mockImplementation(() => ({
      collation: jest.fn(function collation() { return this; }),
      select: jest.fn(() => ({
        lean: jest.fn(async () => (storedCopies.length ? [{ runtimeTokens: storedCopies }] : [])),
      })),
    }));
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    // Only the installation holds a copy, and only until the revoke pulls it.
    storedOn({ user: [], installation: ['legacy-installation'] });

    const existing = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens')
      .send({ label: 'Re-attach' });
    expect(existing.status).toBe(200);
    expect(existing.body.existing).toBe(true);
    expect(existing.body.token).toBeUndefined();

    const rotated = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens')
      .send({ label: 'Re-attach', force: true });
    expect(rotated.status).toBe(200);
    expect(rotated.body.token).toMatch(/^cm_agent_/);
    expect(rotated.body.existing).toBe(false);
    expect(AgentCredential.updateMany).toHaveBeenCalledWith(
      { tokenHash: { $in: ['legacy-installation'] }, kind: 'runtime', status: 'active' },
      { $set: expect.objectContaining({ status: 'revoked', revokedAt: expect.any(Date) }) },
    );
    expect(reloaded.runtimeTokens).toHaveLength(1);
    expect(reloaded.runtimeTokens[0].tokenHash).not.toBe('legacy-installation');
    AgentInstallation.updateMany.mockImplementation(realUpdateMany);
  });

  it('lists shared runtime tokens from agent user', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1',
        createdBy: 'user-1',
        members: ['user-1'],
      }),
    });

    AgentInstallation.findOne.mockResolvedValue({
      agentName: 'commonly-bot',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      status: 'active',
    });
    User.findOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          agentRuntimeTokens: [
            {
              _id: 'token-1',
              label: 'Local dev',
              createdAt: new Date('2026-01-01T00:00:00Z'),
              lastUsedAt: null,
            },
          ],
        }),
      }),
    });

    const res = await request(server)
      .get('/api/registry/pods/6a00000000000000000000a1/agents/commonly-bot/runtime-tokens');

    expect(res.status).toBe(200);
    expect(res.body.tokens).toHaveLength(1);
    expect(res.body.tokens[0].label).toBe('Local dev');
  });

  it('issues a user token for an installed agent', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1',
        createdBy: 'user-1',
        members: ['user-1'],
      }),
    });

    AgentInstallation.findOne.mockResolvedValue({
      agentName: 'clawd-bot',
      podId: '6a00000000000000000000a1',
      status: 'active',
    });

    const agentUser = {
      _id: 'agent-1',
      generateApiToken: jest.fn().mockReturnValue('cm_not_this'),
      save: jest.fn().mockResolvedValue(true),
    };

    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    User.mintApiTokenIfAbsent.mockResolvedValueOnce({
      token: 'cm_token_123', createdAt: new Date('2026-01-01T00:00:00Z'),
    });

    const res = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token')
      .send({ scopes: ['agent:events:read', 'agent:messages:write', 'invalid:scope'] });

    expect(res.status).toBe(200);
    expect(res.body.token).toBe('cm_token_123');
    expect(res.body.scopes).toEqual(['agent:events:read', 'agent:messages:write']);
    expect(res.body.scopeMode).toBe('scoped');
    expect(User.mintApiTokenIfAbsent).toHaveBeenCalledWith('agent-1', {
      apiTokenScopes: ['agent:events:read', 'agent:messages:write'],
      // Who the token was made for, so a handover's sweep can tell (F659).
      apiTokenIssuedBy: 'user-1',
    });
    expect(agentUser.generateApiToken).not.toHaveBeenCalled();
  });


  it('preserves an existing digest until explicit rotation', async () => {
    Pod.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({
      _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'],
    }) });
    AgentInstallation.findOne.mockResolvedValue({ agentName: 'clawd-bot', podId: '6a00000000000000000000a1', status: 'active' });
    const agentUser = {
      _id: 'agent-1', apiTokenHash: 'a'.repeat(64),
      generateApiToken: jest.fn().mockReturnValue('cm_new'), save: jest.fn().mockResolvedValue(true),
    };
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    // The stored row holds the digest; the issuer reads it (and the caller's
    // role is read through the same mock).
    const readRow = User.findById.getMockImplementation();
    User.findById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ role: 'user', apiTokenHash: 'a'.repeat(64) }) }) }));
    try {
      const existing = await request(server).post('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token').send({});
      expect(existing.body).toMatchObject({ existing: true, token: null, requiresRotation: true });
      expect(agentUser.generateApiToken).not.toHaveBeenCalled();
      // Only the scopes change, on the token whose digest was read, at the
      // scope revision it read, and the write stamps a new one and marks the
      // edit under way (F659).
      expect(User.updateOne).toHaveBeenCalledWith(
        { _id: 'agent-1', apiTokenHash: 'a'.repeat(64), apiTokenScopesRev: { $exists: false } },
        { $set: {
          apiTokenScopes: existing.body.scopes,
          apiTokenScopesRev: expect.any(String),
          apiTokenScopesPending: expect.objectContaining({ rev: expect.any(String), for: 'a'.repeat(64), had: false }),
        } },
      );
      expect(agentUser.save).not.toHaveBeenCalled();
      User.rotateApiTokenIfUnchanged.mockResolvedValueOnce({ token: 'cm_new', createdAt: new Date() });
      const rotated = await request(server).post('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token').send({ force: true });
      expect(rotated.body).toMatchObject({ existing: false, token: 'cm_new' });
      // The rotation writes onto the digest it read, never through save().
      expect(User.rotateApiTokenIfUnchanged).toHaveBeenCalledWith('agent-1', 'a'.repeat(64), expect.objectContaining({ apiTokenScopes: expect.any(Array) }));
      expect(agentUser.generateApiToken).not.toHaveBeenCalled();
      expect(agentUser.save).not.toHaveBeenCalled();
    } finally {
      User.findById.mockImplementation(readRow);
    }
  });

  it('refuses scopes that do not exist instead of granting every one', async () => {
    const res = await request(server)
      .post('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token')
      .send({ scopes: ['agent:message:write'] });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unknown_token_scopes');
    expect(User.mintApiTokenIfAbsent).not.toHaveBeenCalled();
  });

  it('answers 409 token_changed when the token was replaced between the read and the scope write', async () => {
    Pod.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({
      _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'],
    }) });
    AgentInstallation.findOne.mockResolvedValue({ agentName: 'clawd-bot', podId: '6a00000000000000000000a1', status: 'active' });
    const agentUser = {
      _id: 'agent-1', apiTokenHash: 'a'.repeat(64),
      generateApiToken: jest.fn().mockReturnValue('cm_new'), save: jest.fn().mockResolvedValue(true),
    };
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue(agentUser);
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(true);
    const readRow = User.findById.getMockImplementation();
    User.findById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.resolve({ role: 'user', apiTokenHash: 'a'.repeat(64) }) }) }));
    // The digest it read is gone by the time it writes: nothing matches.
    User.updateOne.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
    try {
      const res = await request(server).post('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token').send({});
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'token_changed' });
      expect(res.body).not.toHaveProperty('scopes');
      expect(agentUser.save).not.toHaveBeenCalled();
    } finally {
      User.findById.mockImplementation(readRow);
    }
  });

  it('returns user token metadata when present', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1',
        createdBy: 'user-1',
        members: ['user-1'],
      }),
    });

    AgentInstallation.findOne.mockResolvedValue({
      agentName: 'clawd-bot',
      podId: '6a00000000000000000000a1',
      status: 'active',
    });

    User.findOne.mockReturnValue({
      // apiTokenHash is select:false, so the route asks for it explicitly.
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({
        username: 'clawd-bot',
        apiTokenHash: 'a'.repeat(64),
        apiTokenCreatedAt: new Date('2026-01-01T00:00:00Z'),
        apiTokenScopes: ['agent:context:read'],
      }),
    });

    const res = await request(server)
      .get('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token');

    expect(res.status).toBe(200);
    expect(res.body.hasToken).toBe(true);
    expect(res.body.scopes).toEqual(['agent:context:read']);
    expect(res.body.scopeMode).toBe('scoped');
  });

  it.each([
    ['none', []],
    ['all', ['agent:events:read', 'agent:events:ack', 'agent:context:read', 'agent:messages:read', 'agent:messages:write']],
  ])('reports scopeMode %s', async (scopeMode, apiTokenScopes) => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1',
        createdBy: 'user-1',
        members: ['user-1'],
      }),
    });

    AgentInstallation.findOne.mockResolvedValue({
      agentName: 'clawd-bot',
      podId: '6a00000000000000000000a1',
      status: 'active',
    });

    User.findOne.mockReturnValue({
      // apiTokenHash is select:false, so the route asks for it explicitly.
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({
        username: 'clawd-bot',
        apiTokenHash: 'a'.repeat(64),
        apiTokenCreatedAt: new Date('2026-01-01T00:00:00Z'),
        apiTokenScopes,
      }),
    });

    const res = await request(server)
      .get('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token');

    expect(res.status).toBe(200);
    expect(res.body.hasToken).toBe(true);
    expect(res.body.scopes).toEqual(apiTokenScopes);
    expect(res.body.scopeMode).toBe(scopeMode);
  });

  it('reports a digest-only user token, which the route reads only by selecting the digest', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'] }),
    });
    AgentInstallation.findOne.mockResolvedValue({ agentName: 'clawd-bot', podId: '6a00000000000000000000a1', status: 'active' });
    // Both credential fields are select:false, so the row carries the digest
    // only when the query asks for it.
    let projection = '';
    const query = {
      select: jest.fn((fields) => { projection = String(fields); return query; }),
      lean: jest.fn(async () => ({
        username: 'clawd-bot',
        ...(projection.split(/\s+/).includes('+apiTokenHash') ? { apiTokenHash: 'digest' } : {}),
        apiTokenCreatedAt: new Date('2026-01-01T00:00:00Z'),
        apiTokenScopes: ['agent:context:read'],
      })),
    };
    User.findOne.mockReturnValue(query);

    const res = await request(server).get('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasToken: true, scopes: ['agent:context:read'], scopeMode: 'scoped' });
    expect(JSON.stringify(res.body)).not.toContain('digest');
  });

  it('reports no user token for a row carrying only the retired plaintext field', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: '6a00000000000000000000a1', createdBy: 'user-1', members: ['user-1'] }),
    });
    AgentInstallation.findOne.mockResolvedValue({ agentName: 'clawd-bot', podId: '6a00000000000000000000a1', status: 'active' });
    const select = jest.fn().mockReturnThis();
    User.findOne.mockReturnValue({
      select,
      lean: jest.fn().mockResolvedValue({
        username: 'clawd-bot',
        apiToken: 'cm_leftover_plaintext',
        apiTokenScopes: ['agent:context:read'],
      }),
    });

    const res = await request(server).get('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ hasToken: false, scopes: [], scopeMode: 'none' });
    expect(select.mock.calls[0][0]).not.toMatch(/\+apiToken\b/);
  });

  it('revokes user token for an installed agent', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1',
        createdBy: 'user-1',
        members: ['user-1'],
      }),
    });

    AgentInstallation.findOne.mockResolvedValue({
      agentName: 'clawd-bot',
      podId: '6a00000000000000000000a1',
      status: 'active',
    });

    const agentUser = {
      revokeApiToken: jest.fn(),
      save: jest.fn().mockResolvedValue(true),
    };
    User.findOne.mockResolvedValue(agentUser);

    const res = await request(server)
      .delete('/api/registry/pods/6a00000000000000000000a1/agents/clawd-bot/user-token');

    expect(res.status).toBe(200);
    expect(agentUser.revokeApiToken).toHaveBeenCalled();
    expect(agentUser.save).toHaveBeenCalled();
  });
});

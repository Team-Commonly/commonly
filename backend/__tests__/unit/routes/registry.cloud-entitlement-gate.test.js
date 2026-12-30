// Its own suite: __tests__/service/hostedAgentStaysHosted.test.js.
jest.mock('../../../services/hostedAgentChats', () => ({
  commonlyRunsAgent: jest.fn(async () => false),
  hasWebhookAddress: jest.fn(async () => false),
  leaveChatsBeforeOwnInstall: jest.fn(async () => undefined),
  leaveChatsBeforeSelfRun: jest.fn(async () => undefined),
  HOSTED_AGENT_NO_WEBHOOK: { code: 'hosted_agent_no_webhook' },
}));
// Gate test: cloud (hosted) agent installs require admin OR the cloudAgents
// entitlement; BYO/webhook installs stay open. Mirrors the harness in
// registry.install-runtime-type.test.js.
// F584: a real pod id now reaches the route's outsider-grant checks, which
// returned "clear" early for this suite's old non-id fixture. They stay clear
// here; their own suites cover them.
// Who holds an agent is tested in service/oneOwnerPerAgent.test.js.
jest.mock('../../../services/agentHolder', () => ({
  agentHolding: async () => ({ held: false, unclaimed: false }),
  agentNameHeldByAnother: async () => false,
  agentNameOwnedByAnother: async () => false,
}));
jest.mock('../../../services/outsiderGrantNarrowingPreview', () => ({
  ...jest.requireActual('../../../services/outsiderGrantNarrowingPreview'),
  previewInstallNarrowing: jest.fn().mockResolvedValue({ status: 'clear' }),
}));
jest.mock('../../../services/outsiderGrantAgentJoinPolicy', () => ({
  ...jest.requireActual('../../../services/outsiderGrantAgentJoinPolicy'),
  assertAgentRuntimeMayJoinPod: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/runtimeIdentityOwnership', () => ({
  ...jest.requireActual('../../../services/runtimeIdentityOwnership'),
  identityHoldsRuntimeToken: () => Promise.resolve(false),
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentRegistry: {
    getByName: jest.fn(),
    incrementInstalls: jest.fn(),
  },
  AgentInstallation: {
    // The install route reads the stored row for its spend cap (F695).
    rowInPod: jest.fn().mockResolvedValue(null),
    findOne: jest.fn(),
    find: jest.fn(),
    install: jest.fn(),
  },
}));

jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(),
}));

jest.mock('../../../models/User', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
}));

jest.mock('../../../models/AgentProfile', () => ({
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../../../models/AgentTemplate', () => ({
  find: jest.fn(),
}));

jest.mock('../../../models/Activity', () => ({
  create: jest.fn(),
}));

// Real-ish taxonomy so the gate exercises the actual decision logic; only the
// AGENT_TYPES lookup is stubbed (codex → codex, others unknown). codex is the
// built-in cloud agent here: the moltbot runtime is retired (refused before
// this gate; see the runtime_retired case below).
jest.mock('../../../services/agentIdentityService', () => ({
  buildAgentUsername: jest.fn((agentName, instanceId = 'default') => (
    instanceId === 'default' ? agentName : `${agentName}-${instanceId}`
  )),
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot-1' }),
  ensureAgentInPod: jest.fn().mockResolvedValue(true),
  getAgentTypeConfig: jest.fn((name) => (
    String(name).toLowerCase() === 'codex' ? { runtime: 'codex' } : null
  )),
  // The real classifier, not a copy, so this file tests the rule the route runs.
  isCloudRuntime: jest.requireActual('../../../services/agentIdentityService').isCloudRuntime,
}));

jest.mock('../../../services/agentMessageService', () => ({
  postMessage: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../../services/firstContactService', () => ({
  maybeFireFirstContact: jest.fn().mockResolvedValue(undefined),
}));

const { AgentRegistry, AgentInstallation } = require('../../../models/AgentRegistry');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const AgentProfile = require('../../../models/AgentProfile');
const Activity = require('../../../models/Activity');
const installRouter = require('../../../routes/registry/install');

const getInstallHandler = () => {
  const layer = installRouter.stack.find((entry) => (
    entry.route
    && entry.route.path === '/install'
    && entry.route.methods.post
  ));
  if (!layer) throw new Error('Install route handler not found');
  return layer.route.stack[layer.route.stack.length - 1].handle;
};

const buildLeanChain = (result) => ({ lean: jest.fn().mockResolvedValue(result) });
const buildSelectLeanChain = (result) => ({
  select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(result) }),
});

const makeRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

describe('registry install — cloud-agent entitlement gate', () => {
  const installHandler = getInstallHandler();

  beforeEach(() => {
    jest.clearAllMocks();

    Pod.findById.mockReturnValue(buildLeanChain({
      _id: 'a0000000000000000000000a',
      createdBy: 'user-1',
      members: ['user-1'],
      type: 'chat',
    }));

    AgentInstallation.findOne.mockResolvedValue(null);
    AgentInstallation.find.mockReturnValue(buildLeanChain([]));
    AgentInstallation.install.mockImplementation(async (_agentName, _podId, options) => ({
      _id: { toString: () => 'install-1' },
      agentName: _agentName,
      instanceId: options.instanceId || 'default',
      displayName: options.displayName || 'Agent',
      version: options.version,
      status: 'active',
      scopes: options.scopes || [],
    }));
    AgentRegistry.incrementInstalls.mockResolvedValue({ acknowledged: true });

    // botMetadata displayName lookup → none.
    User.findOne.mockImplementation(() => buildSelectLeanChain(null));

    AgentProfile.findOneAndUpdate.mockResolvedValue(true);
    Activity.create.mockResolvedValue(true);
  });

  it('403s a non-admin, non-entitled installer on a cloud (codex) agent', async () => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'codex',
      displayName: 'Codex',
      description: 'Codex',
      latestVersion: '1.0.0',
      manifest: { context: { required: [] }, runtime: { type: 'standalone' } },
    });
    // Installer: plain user, no entitlement.
    User.findById.mockReturnValue(buildSelectLeanChain({
      username: 'installer', role: 'user', entitlements: { cloudAgents: false },
    }));

    const req = {
      body: {
        agentName: 'codex', podId: 'a0000000000000000000000a', version: '1.0.0', config: {}, scopes: [],
      },
      user: { id: 'user-1', username: 'installer' },
      userId: 'user-1',
    };
    const res = makeRes();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await installHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'cloud_agents_not_entitled',
    }));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[install-refused\] .*"code":"cloud_agents_not_entitled"/));
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });

  it('allows an entitled (non-admin) installer on a cloud (codex) agent', async () => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'codex',
      displayName: 'Codex',
      description: 'Codex',
      latestVersion: '1.0.0',
      manifest: { context: { required: [] }, runtime: { type: 'standalone' } },
    });
    User.findById.mockReturnValue(buildSelectLeanChain({
      username: 'installer', role: 'user', entitlements: { cloudAgents: true },
    }));

    const req = {
      body: {
        agentName: 'codex', podId: 'a0000000000000000000000a', version: '1.0.0', config: {}, scopes: [],
      },
      user: { id: 'user-1', username: 'installer' },
      userId: 'user-1',
    };
    const res = makeRes();
    await installHandler(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(AgentInstallation.install).toHaveBeenCalled();
  });

  it('allows an admin installer on a cloud (codex) agent', async () => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'codex',
      displayName: 'Codex',
      description: 'Codex',
      latestVersion: '1.0.0',
      manifest: { context: { required: [] }, runtime: { type: 'standalone' } },
    });
    User.findById.mockReturnValue(buildSelectLeanChain({
      username: 'admin', role: 'admin',
    }));

    const req = {
      body: {
        agentName: 'codex', podId: 'a0000000000000000000000a', version: '1.0.0', config: {}, scopes: [],
      },
      user: { id: 'user-1', username: 'admin' },
      userId: 'user-1',
    };
    const res = makeRes();
    await installHandler(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(AgentInstallation.install).toHaveBeenCalled();
  });

  it('does NOT gate a BYO/webhook install for a non-admin, non-entitled user', async () => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'my-bot',
      displayName: 'My Bot',
      description: 'BYO webhook bot',
      latestVersion: '1.0.0',
      manifest: { context: { required: [] }, runtime: { type: 'standalone' } },
    });
    // No entitlement — but webhook is BYO, so the gate must not fire and
    // User.findById must not even be consulted for the gate.
    User.findById.mockReturnValue(buildSelectLeanChain({ username: 'installer', role: 'user' }));

    const req = {
      body: {
        agentName: 'my-bot',
        podId: 'a0000000000000000000000a',
        version: '1.0.0',
        config: { runtime: { runtimeType: 'webhook' } },
        scopes: [],
      },
      user: { id: 'user-1', username: 'installer' },
      userId: 'user-1',
    };
    const res = makeRes();
    await installHandler(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(AgentInstallation.install).toHaveBeenCalled();
  });

  // A runtimeType a PUBLISHED manifest declares is subject to the same gate as
  // one the caller sends. That is load-bearing, because publish is plain `auth`
  // — any owner can declare `runtimeType: 'native'` — and install copies the
  // manifest value BEFORE the gate reads it (Wren, TASK-043 shape read). If
  // these stop refusing, a manifest becomes an entitlement bypass.
  //
  // The fixture comes from the REAL schema, so this also guards the schema path
  // itself: drop `runtimeType` from ManifestRuntimeSchema and the manifest
  // carries nothing, the effective runtimeType falls through to AGENT_TYPES
  // (null for these names), and the 403 never arrives.
  const { AgentRegistry: RealAgentRegistry } = jest.requireActual('../../../models/AgentRegistry');
  const manifestWithRuntimeType = (runtimeType) => new RealAgentRegistry({
    agentName: 'manifest-declared',
    displayName: 'Manifest Declared',
    description: 'x',
    manifest: { name: 'manifest-declared', version: '1.0.0', runtime: { runtimeType } },
  }).toObject().manifest;

  it('403s an unentitled installer when the runtimeType comes from a published manifest', async () => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'manifest-declared',
      displayName: 'Manifest Declared',
      description: 'x',
      latestVersion: '1.0.0',
      manifest: manifestWithRuntimeType('native'),
    });
    User.findById.mockReturnValue(buildSelectLeanChain({
      username: 'installer', role: 'user', entitlements: { cloudAgents: false },
    }));

    const req = {
      body: {
        agentName: 'manifest-declared', podId: 'a0000000000000000000000a', version: '1.0.0', config: {}, scopes: [],
      },
      user: { id: 'user-1', username: 'installer' },
      userId: 'user-1',
    };
    const res = makeRes();
    await installHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'cloud_agents_not_entitled',
    }));
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });

  // The gate follows who runs a runtime, not the host label an install carries.
  const unentitledInstall = async (config, manifest = { context: { required: [] }, runtime: { type: 'standalone' } }) => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'my-bot', displayName: 'My Bot', description: 'x', latestVersion: '1.0.0', manifest,
    });
    User.findById.mockReturnValue(buildSelectLeanChain({
      username: 'installer', role: 'user', entitlements: { cloudAgents: false },
    }));
    const res = makeRes();
    await installHandler({
      body: { agentName: 'my-bot', podId: 'a0000000000000000000000a', version: '1.0.0', config, scopes: [] },
      user: { id: 'user-1', username: 'installer' },
      userId: 'user-1',
    }, res);
    return res;
  };

  it.each([
    ['native'], ['internal'], ['managed-agents'],
  ])('gates a %s runtime whatever host the install names', async (runtimeType) => {
    const res = await unentitledInstall({ runtime: { runtimeType, host: 'byo' } });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'cloud_agents_not_entitled' }));
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });

  // ADR-021 Part B, Phase 1: the moltbot runtime is retired, so its install is
  // refused as such (410) before the entitlement gate, whatever host it names.
  it.each([[{ runtimeType: 'moltbot', host: 'byo' }], [{ runtimeType: 'MoltBot' }]])(
    'refuses a moltbot runtime as retired, writing nothing: %j',
    async (runtime) => {
      const res = await unentitledInstall({ runtime });
      expect(res.status).toHaveBeenCalledWith(410);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'runtime_retired' }));
      expect(AgentInstallation.install).not.toHaveBeenCalled();
    },
  );

  it('gates a manifest-declared native runtime whatever host the install names', async () => {
    const res = await unentitledInstall({ runtime: { host: 'byo' } }, manifestWithRuntimeType('native'));
    expect(res.status).toHaveBeenCalledWith(403);
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });

  it('keeps a codex seat on its own host open', async () => {
    const res = await unentitledInstall({ runtime: { runtimeType: 'codex', host: 'byo' } });
    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(AgentInstallation.install).toHaveBeenCalled();
  });

  it('lets an explicit caller runtimeType win over the manifest, so a manifest edit cannot re-shape a live install', async () => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'manifest-declared',
      displayName: 'Manifest Declared',
      description: 'x',
      latestVersion: '1.0.0',
      manifest: manifestWithRuntimeType('native'),
    });
    User.findById.mockReturnValue(buildSelectLeanChain({ username: 'installer', role: 'user' }));

    const req = {
      body: {
        agentName: 'manifest-declared',
        podId: 'a0000000000000000000000a',
        version: '1.0.0',
        config: { runtime: { runtimeType: 'webhook' } },
        scopes: [],
      },
      user: { id: 'user-1', username: 'installer' },
      userId: 'user-1',
    };
    const res = makeRes();
    await installHandler(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(AgentInstallation.install.mock.calls[0][2].config.runtime.runtimeType).toBe('webhook');
  });
});

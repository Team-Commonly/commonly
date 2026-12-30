// Its own suite: __tests__/service/hostedAgentStaysHosted.test.js.
jest.mock('../../../services/hostedAgentChats', () => ({
  commonlyRunsAgent: jest.fn(async () => false),
  hasWebhookAddress: jest.fn(async () => false),
  leaveChatsBeforeOwnInstall: jest.fn(async () => undefined),
  leaveChatsBeforeSelfRun: jest.fn(async () => undefined),
  HOSTED_AGENT_NO_WEBHOOK: { code: 'hosted_agent_no_webhook' },
}));
// Self-serve installs (Bring your own runtime, Run it here, On my computer)
// create a new identity under a chosen name, so a built-in agent's name is
// refused for them (2026-10-14). Harness copied from
// registry.cloud-entitlement-gate.test.js.
// F584: a real pod id now reaches the route's outsider-grant checks, which
// returned "clear" early for this suite's old non-id fixture. They stay clear
// here; their own suites cover them.
// Whose agent a name is has its own suites (service/oneOwnerPerAgent, service/runAgentNamesOneOwner).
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
jest.mock('../../../models/AgentRegistry', () => ({
  AgentRegistry: {
    getByName: jest.fn(),
    incrementInstalls: jest.fn(),
  },
  AgentInstallation: {
    findOne: jest.fn(),
    find: jest.fn(),
    install: jest.fn(),
    rowInPod: jest.fn(),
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
// AGENT_TYPES lookup is stubbed with the real runtimes of three types; others unknown.
jest.mock('../../../services/agentIdentityService', () => ({
  buildAgentUsername: jest.fn((agentName, instanceId = 'default') => (
    instanceId === 'default' ? agentName : `${agentName}-${instanceId}`
  )),
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot-1' }),
  ensureAgentInPod: jest.fn().mockResolvedValue(true),
  // The runtimes AGENT_TYPES gives these types: openclaw runs on Commonly,
  // claude-code on the person's machine, codex either way (by host).
  getAgentTypeConfig: jest.fn((name) => {
    const runtime = { openclaw: 'moltbot', 'claude-code': 'claude-code', codex: 'codex' }[String(name).toLowerCase()];
    return runtime ? { runtime } : null;
  }),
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
const AgentIdentityService = require('../../../services/agentIdentityService');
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

const makeRes = () => ({
  statusCode: 200,
  locals: {},
  status: jest.fn(function status(code) { this.statusCode = code; return this; }),
  json: jest.fn(),
});


const officialRow = (agentName) => ({
  agentName,
  displayName: agentName,
  description: 'Built-in',
  latestVersion: '1.0.0',
  registry: 'commonly-official',
  manifest: { context: { required: [] }, runtime: { type: 'standalone' } },
});

const installAs = async ({
  role = 'user', agentName, runtimeType, host, recordRefusal = false,
}) => {
  User.findById.mockReturnValue(buildSelectLeanChain({ username: 'installer', role, entitlements: { cloudAgents: true } }));
  const runtime = { ...(runtimeType ? { runtimeType } : {}), ...(host ? { host } : {}) };
  const req = {
    body: {
      agentName,
      podId: 'a0000000000000000000000a',
      version: '1.0.0',
      config: Object.keys(runtime).length ? { runtime } : {},
      scopes: [],
    },
    user: { id: 'user-1', username: 'installer' },
    userId: 'user-1',
  };
  const res = makeRes();
  if (recordRefusal) {
    const layer = installRouter.stack.find((entry) => entry.route?.path === '/install');
    layer.route.stack[0].handle(req, res, () => {});
  }
  await installHandler(req, res);
  return res;
};

const reservedCalls = (res) => res.json.mock.calls.filter(([body]) => body && body.code === 'agent_name_reserved');

let installHandler;

describe('registry install — built-in names are reserved for self-serve installs', () => {
  beforeAll(() => { installHandler = getInstallHandler(); });

  beforeEach(() => {
    jest.clearAllMocks();
    Pod.findById.mockReturnValue(buildLeanChain({ _id: 'a0000000000000000000000a', createdBy: 'user-1', members: ['user-1'], type: 'chat' }));
    AgentInstallation.findOne.mockResolvedValue(null);
    AgentInstallation.find.mockReturnValue(buildLeanChain([]));
    AgentInstallation.rowInPod.mockResolvedValue(null);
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
    User.findOne.mockImplementation(() => buildSelectLeanChain(null));
    AgentProfile.findOneAndUpdate.mockResolvedValue(true);
    Activity.create.mockResolvedValue(true);
  });

  test.each([
    ['webhook', undefined, 'claude-code'],
    ['hosted', undefined, 'scout'],
    ['wrapper', undefined, 'openclaw'],
    ['claude-code', 'byo', 'claude-code'],
    ['codex', 'byo', 'codex'],
    ['opencode', 'byo', 'claude-code'],
    ['qwen', 'byo', 'scout'],
    ['qwen', undefined, 'scout'],
    [undefined, 'byo', 'scout'],
  ])('a %s (host=%s) install named after a built-in agent (%s) is refused, and nothing is installed', async (runtimeType, host, agentName) => {
    AgentRegistry.getByName.mockResolvedValue(officialRow(agentName));
    const res = await installAs({ agentName, runtimeType, host });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(reservedCalls(res)).toHaveLength(1);
    expect(AgentInstallation.install).not.toHaveBeenCalled();
    // Refused before any identity is bound or joined to the pod.
    expect(AgentIdentityService.getOrCreateAgentUser).not.toHaveBeenCalled();
    expect(AgentIdentityService.ensureAgentInPod).not.toHaveBeenCalled();
  });

  // codex with no host is a cloud install (isCloudRuntime), not a self-serve
  // seat: if the gate ever widens to every runtimeType, this row fails.
  test('a non-admin cloud codex install (no host) named after a built-in agent is not refused', async () => {
    AgentRegistry.getByName.mockResolvedValue(officialRow('scout'));
    const res = await installAs({ agentName: 'scout', runtimeType: 'codex' });
    expect(reservedCalls(res)).toHaveLength(0);
    // It installs: no error status at all, a success body, and the row written.
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(AgentInstallation.install).toHaveBeenCalledWith('scout', 'a0000000000000000000000a', expect.anything());
  });

  // The check reads the runtime the install runs on: the request's, else
  // the registry manifest's, else the agent type's. A row that runs outside
  // Commonly under a built-in's name binds that agent's identity.
  test.each([
    ['claude-code', undefined, undefined, null, 'the type runs on the person\'s machine'],
    ['codex', 'codex', 'byo', null, 'a BYO codex'],
    ['codex', undefined, 'byo', null, 'a BYO host with the type\'s runtime'],
    ['listen-bot', undefined, undefined, 'webhook', 'the manifest names a self-serve driver'],
    ['listen-bot', undefined, 'byo', null, 'a BYO host with no runtime anywhere'],
  ])('a non-admin %s install with runtimeType %s and host %s (manifest: %s) is refused: %s', async (agentName, runtimeType, host, manifestRuntime) => {
    const row = officialRow(agentName);
    if (manifestRuntime) row.manifest = { ...row.manifest, runtime: { type: 'standalone', runtimeType: manifestRuntime } };
    AgentRegistry.getByName.mockResolvedValue(row);
    const res = await installAs({ agentName, runtimeType, host });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(reservedCalls(res)).toHaveLength(1);
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });

  test.each([
    ['codex', undefined, undefined, null, 'a codex Commonly runs'],
    ['codex', 'codex', undefined, null, 'a codex Commonly runs, named'],
    ['pod-welcomer', undefined, undefined, 'native', 'a first-party native app'],
    ['listen-bot', undefined, undefined, null, 'no runtime anywhere installs the published agent itself'],
  ])('a non-admin %s install with runtimeType %s and host %s (manifest: %s) is not this gate: %s', async (agentName, runtimeType, host, manifestRuntime) => {
    const row = officialRow(agentName);
    if (manifestRuntime) row.manifest = { ...row.manifest, runtime: { type: 'standalone', runtimeType: manifestRuntime } };
    AgentRegistry.getByName.mockResolvedValue(row);
    const res = await installAs({ agentName, runtimeType, host });
    expect(reservedCalls(res)).toHaveLength(0);
  });

  test('an admin is not refused (operators place built-in agents)', async () => {
    AgentRegistry.getByName.mockResolvedValue(officialRow('claude-code'));
    const res = await installAs({ role: 'admin', agentName: 'claude-code', runtimeType: 'webhook' });
    expect(reservedCalls(res)).toHaveLength(0);
  });

  test('installing the built-in agent itself (not a self-serve seat) is not this gate', async () => {
    AgentRegistry.getByName.mockResolvedValue(officialRow('openclaw'));
    const res = await installAs({ agentName: 'openclaw' });
    expect(reservedCalls(res)).toHaveLength(0);
  });

  test('a community-published agent installed self-serve is not reserved', async () => {
    AgentRegistry.getByName.mockResolvedValue({ ...officialRow('standup-bot'), registry: 'commonly-community' });
    const res = await installAs({ agentName: 'standup-bot', runtimeType: 'webhook' });
    expect(reservedCalls(res)).toHaveLength(0);
  });

  test('the registry 404 emits one structured refusal line without credentials', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      AgentRegistry.getByName.mockResolvedValue(null);
      const res = await installAs({ agentName: 'new-agent', runtimeType: 'unsupported', recordRefusal: true });
      expect(res.statusCode).toBe(404);
      const lines = warn.mock.calls.filter(([prefix]) => prefix === '[agent-install-refused]');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0][1])).toEqual({
        route: '/api/registry/install',
        agentName: 'new-agent',
        instanceId: 'default',
        runtimeType: 'unknown',
        reason: 'agent_not_found_in_registry',
        userId: 'user-1',
      });
    } finally {
      warn.mockRestore();
    }
  });
});

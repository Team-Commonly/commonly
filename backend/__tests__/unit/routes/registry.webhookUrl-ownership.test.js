/**
 * Setting an agent's push webhook (`config.runtime.webhookUrl`) takes the
 * sole-installer rule the runtime-token routes apply. An admin has their own
 * (service/adminAgentKey.test.js).
 *
 * What the webhook returns with `outcome: 'posted'` is posted as the agent
 * identity, so the URL is a credential for that identity. Both writers are
 * covered: POST /install (supplying one at install time) and
 * PATCH /pods/:podId/agents/:name (setting or changing one later). The real
 * rule (services/runtimeIdentityOwnership) runs against an in-memory
 * installation set. The last block covers the https-only rule both writers
 * apply to a new or changed URL.
 */
const request = require('supertest');
const express = require('express');

let mockCaller = 'installer-1';
let mockInstalls = [];
let mockPrimary = null;

// Its own suite: __tests__/service/hostedAgentStaysHosted.test.js.
jest.mock('../../../services/hostedAgentChats', () => ({
  commonlyRunsAgent: jest.fn(async () => false),
  hasWebhookAddress: jest.fn(async () => false),
  leaveChatsBeforeOwnInstall: jest.fn(async () => undefined),
  leaveChatsBeforeSelfRun: jest.fn(async () => undefined),
  HOSTED_AGENT_NO_WEBHOOK: { code: 'hosted_agent_no_webhook' },
}));
// Who holds an agent is tested in service/oneOwnerPerAgent.test.js.
jest.mock('../../../services/agentHolder', () => ({
  agentHolding: async () => ({ held: false, unclaimed: false }),
  agentNameHeldByAnother: async () => false,
  agentNameOwnedByAnother: async () => false,
}));
jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { id: mockCaller };
  req.userId = mockCaller;
  next();
});
jest.mock('../../../middleware/adminAuth', () => (req, res, next) => next());

// The ownership rule queries with `installedBy` (and a collation chain); every
// other lookup in the two routes is answered by `mockPrimary`. The result is
// awaitable directly, as the routes use it, and as a chain, as the rule does.
const matches = (doc, filter) => Object.entries(filter).every(([key, want]) => {
  if (want && typeof want === 'object' && '$ne' in want) return doc[key] !== want.$ne;
  return doc[key] === want;
});
const queryResult = (value) => {
  const chain = {
    collation: () => chain,
    select: () => chain,
    sort: () => chain,
    lean: () => Promise.resolve(value),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
};
// The admin's rule counts paused rows too, so it filters like the settings
// route's own read of the rows it writes. Only the rule's has a collation.
const mockFindResult = (filter) => {
  if (filter.status === 'active') return queryResult(mockInstalls);
  const chain = queryResult([mockPrimary]);
  if (filter.status?.$ne) chain.collation = () => queryResult(mockInstalls);
  return chain;
};
jest.mock('../../../models/AgentRegistry', () => ({
  AgentRegistry: { getByName: jest.fn(), incrementInstalls: jest.fn() },
  AgentInstallation: {
    // The install route reads the stored row for its spend cap (F695).
    rowInPod: jest.fn().mockResolvedValue(null),
    findOne: jest.fn((filter) => queryResult(
      'installedBy' in filter ? (mockInstalls.find((doc) => matches(doc, filter)) || null) : mockPrimary,
    )),
    find: jest.fn((filter) => mockFindResult(filter)),
    install: jest.fn(),
  },
}));
jest.mock('../../../models/Pod', () => ({ findById: jest.fn(), find: jest.fn() }));
// These rows use a real-shaped pod id, so the outsider-grant join policy runs;
// no pod here holds an outsider grant (F566).
jest.mock('../../../services/outsiderGrantAgentJoinPolicy', () => ({ assertAgentRuntimeMayJoinPod: jest.fn(async () => undefined) }));
jest.mock('../../../models/User', () => ({
  findById: jest.fn(),
  findOne: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(null) }) })),
}));
jest.mock('../../../models/AgentProfile', () => require('../../utils/agentProfileFenceMock')
  .agentProfileModel({ findOneAndUpdate: jest.fn() }));
jest.mock('../../../models/AgentTemplate', () => ({ find: jest.fn() }));
jest.mock('../../../models/Activity', () => ({ create: jest.fn() }));
jest.mock('../../../services/agentNameReservation', () => ({ reservedAgentNameRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock('../../../services/agentIdentityService', () => ({
  DM_POD_TYPES_GUARD: new Set(['agent-room', 'agent-dm']),
  buildAgentUsername: jest.fn((agentName, instanceId = 'default') => (
    instanceId === 'default' ? agentName : `${agentName}-${instanceId}`
  )),
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot-1' }),
  ensureAgentInPod: jest.fn().mockResolvedValue(true),
  getAgentTypeConfig: jest.fn(() => null),
  isCloudRuntime: jest.fn(() => false),
}));
jest.mock('../../../services/agentMessageService', () => ({ postMessage: jest.fn().mockResolvedValue(true) }));
jest.mock('../../../services/firstContactService', () => ({ maybeFireFirstContact: jest.fn().mockResolvedValue(undefined) }));

const { AgentRegistry, AgentInstallation } = require('../../../models/AgentRegistry');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const AgentProfile = require('../../../models/AgentProfile');
const { setProfileDefaults, profileWrite } = require('../../utils/agentProfileFenceMock');
const AgentTemplate = require('../../../models/AgentTemplate');
const registryRoutes = require('../../../routes/registry');

const app = express();
app.use(express.json());
app.use('/api/registry', registryRoutes);

const INSTALLER = 'installer-1';
const OTHER = 'other-installer';
const MEMBER = 'member-1';
const ADMIN = 'admin-1';
const STORED_URL = 'https://hooks.example.test/stored';
const NEW_URL = 'https://hooks.example.test/new';

const activeInstall = (installedBy, podId) => ({
  agentName: 'relay', instanceId: 'default', status: 'active', installedBy, podId,
});

// `User.findById(...).select(...).lean()` serves both admin lookups.
const setCallerRole = (role) => {
  User.findById.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ _id: mockCaller, role }) }) });
};

const setPod = () => {
  Pod.findById.mockReturnValue({
    lean: () => Promise.resolve({
      _id: '6a00000000000000000000a1',
      createdBy: 'pod-owner',
      members: [{ userId: INSTALLER }, { userId: MEMBER }, { userId: ADMIN }],
    }),
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  setProfileDefaults(AgentProfile);
  mockCaller = INSTALLER;
  mockInstalls = [];
  mockPrimary = null;
  setCallerRole('user');
  setPod();
  Pod.find.mockReturnValue(queryResult([]));
});

describe('PATCH /pods/:podId/agents/:name — setting the webhook URL', () => {
  const row = () => ({
    agentName: 'relay',
    podId: '6a00000000000000000000a1',
    instanceId: 'default',
    status: 'active',
    installedBy: INSTALLER,
    config: new Map(Object.entries({ runtime: { runtimeType: 'webhook', webhookUrl: STORED_URL } })),
    save: jest.fn().mockResolvedValue(true),
  });
  const patch = (config) => request(app)
    .patch('/api/registry/pods/6a00000000000000000000a1/agents/relay')
    .send({ instanceId: 'default', config });
  const storedUrlOf = (installation) => installation.config.get('runtime').webhookUrl;

  test('the sole installer can change it', async () => {
    mockPrimary = row();
    mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1')];

    const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: NEW_URL } });

    expect(res.status).toBe(200);
    expect(mockPrimary.save).toHaveBeenCalledTimes(1);
    expect(storedUrlOf(mockPrimary)).toBe(NEW_URL);
  });

  test('this row\'s installer is refused when another user also has the agent installed, and nothing is written', async () => {
    mockPrimary = row();
    mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1'), activeInstall(OTHER, 'pod-9')];

    const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: NEW_URL } });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('another_installer');
    expect(mockPrimary.save).not.toHaveBeenCalled();
    expect(storedUrlOf(mockPrimary)).toBe(STORED_URL);
    expect(AgentProfile.updateMany).not.toHaveBeenCalled();
    expect(AgentProfile.updateOne).not.toHaveBeenCalled();
  });

  test('a pod member who did not install the agent is refused, and nothing is written', async () => {
    mockCaller = MEMBER;
    mockPrimary = row();
    mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1')];

    const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: NEW_URL } });

    // Refused by the installer gate (#1746) that runs ahead of this rule.
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('installer_only');
    expect(mockPrimary.save).not.toHaveBeenCalled();
    expect(storedUrlOf(mockPrimary)).toBe(STORED_URL);
  });

  test('an admin cannot change it on an agent somebody else has installed', async () => {
    mockCaller = ADMIN;
    setCallerRole('admin');
    mockPrimary = row();
    mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1')];

    const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: NEW_URL } });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('another_installer');
    expect(mockPrimary.save).not.toHaveBeenCalled();
    expect(storedUrlOf(mockPrimary)).toBe(STORED_URL);
  });

  test('an admin can still clear it there', async () => {
    mockCaller = ADMIN;
    setCallerRole('admin');
    mockPrimary = row();
    mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1')];

    const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: '' } });

    expect(res.status).toBe(200);
    expect(storedUrlOf(mockPrimary)).toBeFalsy();
  });

  test('resending the stored URL is not a change, so a shared agent\'s installer can still patch its config', async () => {
    mockPrimary = row();
    mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1'), activeInstall(OTHER, 'pod-9')];

    const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: STORED_URL }, note: 'renamed' });

    expect(res.status).toBe(200);
    expect(mockPrimary.save).toHaveBeenCalledTimes(1);
    expect(mockPrimary.config.get('note')).toBe('renamed');
  });
});

describe('POST /install — supplying a webhook URL', () => {
  const install = (config) => request(app).post('/api/registry/install').send({
    agentName: 'relay',
    podId: '6a00000000000000000000a1',
    instanceId: 'default',
    version: '1.0.0',
    scopes: [],
    config,
  });
  const webhookConfig = { runtime: { runtimeType: 'webhook', webhookUrl: NEW_URL } };

  beforeEach(() => {
    AgentRegistry.getByName.mockResolvedValue({
      agentName: 'relay',
      displayName: 'Relay',
      latestVersion: '1.0.0',
      manifest: { context: { required: [] }, runtime: { type: 'standalone' } },
    });
    AgentRegistry.incrementInstalls.mockResolvedValue({ acknowledged: true });
    AgentInstallation.find.mockImplementation(() => {
      let ownershipRead = false;
      const chain = {
        collation: () => { ownershipRead = true; return chain; },
        select: () => chain,
        lean: () => Promise.resolve(ownershipRead ? mockInstalls : []),
      };
      return chain;
    });
    AgentInstallation.install.mockImplementation(async (agentName, podId, options) => ({
      _id: { toString: () => 'install-1' },
      agentName,
      instanceId: options.instanceId,
      status: 'active',
      scopes: [],
      config: options.config,
    }));
    User.findOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(null) }) });
    AgentProfile.findOneAndUpdate.mockResolvedValue(true);
    AgentTemplate.find.mockReturnValue({ select: () => ({ lean: () => Promise.resolve([]) }) });
  });

  test('a first installer can supply one, and it is stored', async () => {
    mockInstalls = [];

    const res = await install(webhookConfig);

    expect(res.status).toBe(200);
    expect(AgentInstallation.install).toHaveBeenCalledTimes(1);
    expect(AgentInstallation.install.mock.calls[0][2].config.runtime.webhookUrl).toBe(NEW_URL);
  });

  test('a caller who already solely installs the agent elsewhere can supply one', async () => {
    mockInstalls = [activeInstall(INSTALLER, 'pod-7')];

    const res = await install(webhookConfig);

    expect(res.status).toBe(200);
    expect(AgentInstallation.install).toHaveBeenCalledTimes(1);
  });

  test('a member is refused while another user has the agent installed, and nothing is written', async () => {
    mockCaller = MEMBER;
    mockInstalls = [activeInstall(OTHER, 'pod-9')];

    const res = await install(webhookConfig);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('another_installer');
    expect(AgentInstallation.install).not.toHaveBeenCalled();
    expect(AgentProfile.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('the same member can install the same agent without a webhook URL', async () => {
    // The rule binds the webhook, not the install: the refusal above is about
    // the URL, and this is the control that shows the fixture reaches install.
    mockCaller = MEMBER;
    mockInstalls = [activeInstall(OTHER, 'pod-9')];

    const res = await install({ runtime: { runtimeType: 'webhook' } });

    expect(res.status).toBe(200);
    expect(AgentInstallation.install).toHaveBeenCalledTimes(1);
  });

  test('an admin cannot supply one while another user has the agent installed', async () => {
    mockCaller = ADMIN;
    setCallerRole('admin');
    mockInstalls = [activeInstall(OTHER, 'pod-9')];

    const res = await install(webhookConfig);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('another_installer');
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });
});

// TASK-303 F2: a new or changed webhook URL must be https. URLs already stored
// as http are left alone until the census of them is in.
describe('an http webhook URL at registration', () => {
  const HTTP_URL = 'http://hooks.example.test/new';
  const STORED_HTTP_URL = 'http://hooks.example.test/stored';
  const savedFlag = process.env.OUTBOUND_WEBHOOK_ALLOW_HTTP;
  beforeEach(() => { delete process.env.OUTBOUND_WEBHOOK_ALLOW_HTTP; });
  afterAll(() => {
    if (savedFlag === undefined) delete process.env.OUTBOUND_WEBHOOK_ALLOW_HTTP;
    else process.env.OUTBOUND_WEBHOOK_ALLOW_HTTP = savedFlag;
  });

  describe('PATCH', () => {
    // The POST /install block above replaces `find`, and clearAllMocks keeps a
    // replaced implementation, so put back the one the module mock declares.
    beforeEach(() => {
      AgentInstallation.find.mockImplementation(mockFindResult);
    });
    const row = (storedUrl) => ({
      agentName: 'relay',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      status: 'active',
      installedBy: INSTALLER,
      config: new Map(Object.entries({ runtime: { runtimeType: 'webhook', webhookUrl: storedUrl } })),
      save: jest.fn().mockResolvedValue(true),
    });
    const patch = (config) => request(app)
      .patch('/api/registry/pods/6a00000000000000000000a1/agents/relay')
      .send({ instanceId: 'default', config });
    const storedUrlOf = (installation) => installation.config.get('runtime').webhookUrl;

    test('changing to an http URL is refused, and nothing is written', async () => {
      mockPrimary = row(STORED_URL);
      mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1')];

      const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: HTTP_URL } });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('webhook_url_refused');
      expect(mockPrimary.save).not.toHaveBeenCalled();
      expect(storedUrlOf(mockPrimary)).toBe(STORED_URL);
    });

    test('an admin is refused too', async () => {
      mockCaller = ADMIN;
      setCallerRole('admin');
      mockPrimary = row(STORED_URL);
      mockInstalls = [activeInstall(ADMIN, '6a00000000000000000000a1')];

      const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: HTTP_URL } });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('webhook_url_refused');
      expect(mockPrimary.save).not.toHaveBeenCalled();
    });

    test('resending a stored http URL still patches the row', async () => {
      mockPrimary = row(STORED_HTTP_URL);
      mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1')];

      const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: STORED_HTTP_URL }, note: 'renamed' });

      expect(res.status).toBe(200);
      expect(mockPrimary.save).toHaveBeenCalledTimes(1);
      expect(mockPrimary.config.get('note')).toBe('renamed');
      expect(storedUrlOf(mockPrimary)).toBe(STORED_HTTP_URL);
    });

    // The PATCH also writes this identity's rows in the caller's other pods,
    // so resending this row's http URL is a change for a peer row holding an
    // https one (Otto 5678408988).
    describe('with a peer row in another pod', () => {
      const peerRow = (storedUrl) => ({ ...row(storedUrl), podId: 'pod-2' });
      const withPeer = (peer) => {
        AgentInstallation.find.mockImplementation((filter) => (
          filter.status === 'active' ? queryResult(mockInstalls) : queryResult([mockPrimary, peer])
        ));
        Pod.find.mockReturnValue(queryResult([
          { _id: '6a00000000000000000000a1', members: [{ userId: INSTALLER }] },
          { _id: 'pod-2', members: [{ userId: INSTALLER }] },
        ]));
        mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1'), activeInstall(INSTALLER, 'pod-2')];
      };

      test('resending this row\'s http URL is refused when a peer row holds an https one, and nothing is written', async () => {
        mockPrimary = row(STORED_HTTP_URL);
        const peer = peerRow(STORED_URL);
        withPeer(peer);

        const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: STORED_HTTP_URL } });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('webhook_url_refused');
        expect(mockPrimary.save).not.toHaveBeenCalled();
        expect(peer.save).not.toHaveBeenCalled();
        expect(storedUrlOf(peer)).toBe(STORED_URL);
      });

      test('resending an http URL both rows already hold still patches both', async () => {
        mockPrimary = row(STORED_HTTP_URL);
        const peer = peerRow(STORED_HTTP_URL);
        withPeer(peer);

        const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: STORED_HTTP_URL }, note: 'renamed' });

        expect(res.status).toBe(200);
        expect(mockPrimary.save).toHaveBeenCalledTimes(1);
        expect(peer.save).toHaveBeenCalledTimes(1);
        expect(peer.config.get('note')).toBe('renamed');
        expect(storedUrlOf(peer)).toBe(STORED_HTTP_URL);
      });
    });

    test('the operator flag lets an http URL through', async () => {
      process.env.OUTBOUND_WEBHOOK_ALLOW_HTTP = 'true';
      mockPrimary = row(STORED_URL);
      mockInstalls = [activeInstall(INSTALLER, '6a00000000000000000000a1')];

      const res = await patch({ runtime: { runtimeType: 'webhook', webhookUrl: HTTP_URL } });

      expect(res.status).toBe(200);
      expect(storedUrlOf(mockPrimary)).toBe(HTTP_URL);
    });
  });

  describe('POST /install', () => {
    const install = (config) => request(app).post('/api/registry/install').send({
      agentName: 'relay',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      version: '1.0.0',
      scopes: [],
      config,
    });

    beforeEach(() => {
      AgentRegistry.getByName.mockResolvedValue({
        agentName: 'relay',
        displayName: 'Relay',
        latestVersion: '1.0.0',
        manifest: { context: { required: [] }, runtime: { type: 'standalone' } },
      });
      AgentRegistry.incrementInstalls.mockResolvedValue({ acknowledged: true });
      AgentInstallation.find.mockImplementation(() => {
        const chain = { collation: () => chain, select: () => chain, lean: () => Promise.resolve([]) };
        return chain;
      });
      AgentInstallation.install.mockImplementation(async (agentName, podId, options) => ({
        _id: { toString: () => 'install-1' },
        agentName,
        instanceId: options.instanceId,
        status: 'active',
        scopes: [],
        config: options.config,
      }));
      User.findOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(null) }) });
      AgentProfile.findOneAndUpdate.mockResolvedValue(true);
      AgentTemplate.find.mockReturnValue({ select: () => ({ lean: () => Promise.resolve([]) }) });
    });

    test('an http URL is refused, and nothing is installed', async () => {
      const res = await install({ runtime: { runtimeType: 'webhook', webhookUrl: HTTP_URL } });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('webhook_url_refused');
      expect(AgentInstallation.install).not.toHaveBeenCalled();
      expect(AgentProfile.findOneAndUpdate).not.toHaveBeenCalled();
    });

    test('an admin is refused too', async () => {
      mockCaller = ADMIN;
      setCallerRole('admin');

      const res = await install({ runtime: { runtimeType: 'webhook', webhookUrl: HTTP_URL } });

      expect(res.status).toBe(400);
      expect(AgentInstallation.install).not.toHaveBeenCalled();
    });

    test('the same install over https goes through', async () => {
      const res = await install({ runtime: { runtimeType: 'webhook', webhookUrl: NEW_URL } });

      expect(res.status).toBe(200);
      expect(AgentInstallation.install).toHaveBeenCalledTimes(1);
    });

    test('the operator flag lets an http URL through', async () => {
      process.env.OUTBOUND_WEBHOOK_ALLOW_HTTP = 'true';

      const res = await install({ runtime: { runtimeType: 'webhook', webhookUrl: HTTP_URL } });

      expect(res.status).toBe(200);
      expect(AgentInstallation.install.mock.calls[0][2].config.runtime.webhookUrl).toBe(HTTP_URL);
    });
  });
});

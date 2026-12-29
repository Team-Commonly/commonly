jest.mock('../../models/AgentRegistry', () => ({
  AgentInstallation: {
    findOne: jest.fn(),
    find: jest.fn(),
    updateOne: jest.fn(),
  },
}));

jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
}));

const mockRecordListenerCheckIn = jest.fn();
jest.mock('../../services/agentListenerCheckIn', () => ({
  recordListenerCheckIn: (...args) => mockRecordListenerCheckIn(...args),
}));
const mockMarkByoConnectionAttempt = jest.fn();
jest.mock('../../services/onboardingMarks', () => ({
  markByoConnectionAttempt: (...args) => mockMarkByoConnectionAttempt(...args),
}));

const mockCompleteOnFirstListen = jest.fn();
jest.mock('../../services/installIntroOnListen', () => ({
  ...jest.requireActual('../../services/installIntroOnListen'),
  completeConnectTaskOnFirstListen: (...args) => mockCompleteOnFirstListen(...args),
  settleInstallIntroOnFirstListen: jest.fn().mockResolvedValue(undefined),
}));

// ADR-026 Phase 0: WS validation consults the credential ledger first.
// Default null = legacy token with no row (the fallback the older cases
// exercise); the revoked-credential case overrides per test.
jest.mock('../../models/AgentCredential', () => ({
  findOne: jest.fn().mockResolvedValue(null),
  findById: jest.fn().mockResolvedValue(null),
}));

// The ledger checks live in runtimeCredentialGate, shared with agentRuntimeAuth.
const mockIsAccountDeleting = jest.fn().mockResolvedValue(false);
jest.mock('../../services/accountDeletionState', () => ({
  isAccountDeleting: (...args) => mockIsAccountDeleting(...args),
}));
const mockMachineHasLiveAuthorization = jest.fn().mockResolvedValue(true);
jest.mock('../../services/machineService', () => ({
  machineHasLiveAuthorization: (...args) => mockMachineHasLiveAuthorization(...args),
}));

const { hash } = require('../../utils/secret');
let AgentInstallation = require('../../models/AgentRegistry').AgentInstallation;
let User = require('../../models/User');
let AgentCredential = require('../../models/AgentCredential');

describe('agentWebSocketService', () => {
  let agentWebSocketService;

  beforeEach(() => {
    jest.clearAllMocks();
    // Clear module cache to get fresh instance
    jest.resetModules();
    agentWebSocketService = require('../../services/agentWebSocketService');
    // Re-grab mock references after resetModules to avoid reference drift
    AgentInstallation = require('../../models/AgentRegistry').AgentInstallation;
    User = require('../../models/User');
    AgentCredential = require('../../models/AgentCredential');
    AgentCredential.findOne.mockResolvedValue(null);
    AgentCredential.findById.mockResolvedValue(null);
    mockMarkByoConnectionAttempt.mockReset();
    mockIsAccountDeleting.mockReset().mockResolvedValue(false);
    mockMachineHasLiveAuthorization.mockReset().mockResolvedValue(true);
  });

  describe('validateAgentToken', () => {
    it('rejects a token whose credential row is revoked (ledger gates WS too)', async () => {
      AgentCredential.findOne.mockResolvedValue({ _id: 'cred-1', kind: 'runtime', status: 'revoked' });
      const result = await agentWebSocketService.validateAgentToken('cm_agent_revokedtoken');
      expect(result).toBeNull();
      expect(User.findOne).not.toHaveBeenCalled();
    });

    it('rejects a child token whose issuing credential is revoked', async () => {
      AgentCredential.findOne.mockResolvedValue({ _id: 'cred-2', kind: 'runtime', status: 'active', parentId: 'daemon-1' });
      AgentCredential.findById.mockReturnValue({
        select: () => ({ lean: () => Promise.resolve({ status: 'revoked' }) }),
      });
      const result = await agentWebSocketService.validateAgentToken('cm_agent_childtoken');
      expect(result).toBeNull();
    });

    it('rejects a daemon credential before falling back to a legacy token list', async () => {
      AgentCredential.findOne.mockResolvedValue({ _id: 'daemon-cred', kind: 'daemon', status: 'active' });

      const result = await agentWebSocketService.validateAgentToken('cm_agent_poisoneddaemonhash');

      expect(result).toBeNull();
      expect(User.findOne).not.toHaveBeenCalled();
    });

    it('rejects a credential whose owner is being deleted', async () => {
      AgentCredential.findOne.mockResolvedValue({ _id: 'cred-3', kind: 'runtime', status: 'active', ownerUserId: 'owner-1' });
      mockIsAccountDeleting.mockResolvedValue(true);
      const result = await agentWebSocketService.validateAgentToken('cm_agent_deletingowner');
      expect(result).toBeNull();
      expect(mockIsAccountDeleting).toHaveBeenCalledWith('owner-1');
      expect(User.findOne).not.toHaveBeenCalled();
    });

    it('rejects a machine-bound credential once that machine is no longer authorized', async () => {
      AgentCredential.findOne.mockResolvedValue({
        _id: 'cred-4', kind: 'runtime', status: 'active', ownerUserId: 'owner-1', machineId: 'machine-1',
      });
      mockMachineHasLiveAuthorization.mockResolvedValue(false);
      const result = await agentWebSocketService.validateAgentToken('cm_agent_machinebound');
      expect(result).toBeNull();
      expect(mockMachineHasLiveAuthorization).toHaveBeenCalledWith('machine-1', 'owner-1');
      expect(User.findOne).not.toHaveBeenCalled();
    });

    it('rejects an expired token on the agent User row, and accepts one not yet expired', async () => {
      const token = 'cm_agent_embeddedexpiry';
      const agentUser = (expiresAt) => ({
        _id: 'user-1',
        isBot: true,
        botMetadata: { agentName: 'openclaw', instanceId: 'cuz' },
        agentRuntimeTokens: [{ tokenHash: hash(token), expiresAt, lastUsedAt: new Date() }],
      });
      User.updateOne.mockResolvedValue({});
      AgentInstallation.find.mockReturnValue({
        select: () => ({ lean: async () => [{ podId: 'pod-123' }] }),
      });

      User.findOne.mockResolvedValue(agentUser(new Date(Date.now() - 60_000)));
      expect(await agentWebSocketService.validateAgentToken(token)).toBeNull();
      expect(User.updateOne).not.toHaveBeenCalled();
      expect(AgentInstallation.findOne).not.toHaveBeenCalled();

      User.findOne.mockResolvedValue(agentUser(new Date(Date.now() + 60_000)));
      expect(await agentWebSocketService.validateAgentToken(token)).toEqual({
        agentName: 'openclaw', instanceId: 'cuz', agentUserId: 'user-1',
      });
    });

    it('validates cm_agent tokens using hashed runtime tokens', async () => {
      User.findOne.mockResolvedValue(null);
      AgentInstallation.findOne.mockResolvedValue({
        _id: 'install-1',
        agentName: 'openclaw',
        instanceId: 'default',
        podId: 'pod-123',
      });
      AgentInstallation.updateOne.mockResolvedValue({});

      const token = 'cm_agent_testtoken';
      const result = await agentWebSocketService.validateAgentToken(token);

      // A row marked stale is looked up too, so a quiet agent's key can wake it.
      expect(AgentInstallation.findOne).toHaveBeenCalledWith({
        'runtimeTokens.tokenHash': hash(token),
        status: { $in: ['active', 'stale'] },
      });
      expect(AgentInstallation.updateOne).toHaveBeenCalledWith(
        { _id: 'install-1', 'runtimeTokens.tokenHash': hash(token) },
        // An installation-bound token is stamped as a listener check-in too (TASK-721).
        {
          $set: {
            'runtimeTokens.$.lastUsedAt': expect.any(Date),
            'runtimeTokens.$.lastListenedAt': expect.any(Date),
          },
        },
      );
      expect(result).toEqual({
        agentName: 'openclaw',
        instanceId: 'default',
        podId: 'pod-123',
      });
    });

    it('validates cm_agent tokens using shared runtime tokens on bot users', async () => {
      User.findOne.mockResolvedValue({
        _id: 'user-1',
        isBot: true,
        username: 'openclaw',
        botMetadata: { agentName: 'openclaw', instanceId: 'cuz' },
      });
      User.updateOne.mockResolvedValue({});
      AgentInstallation.find.mockReturnValue({
        select: () => ({ lean: async () => [{ podId: 'pod-123' }] }),
      });

      const token = 'cm_agent_sharedtoken';
      const result = await agentWebSocketService.validateAgentToken(token);

      expect(User.findOne).toHaveBeenCalledWith({
        'agentRuntimeTokens.tokenHash': hash(token),
        isBot: true,
      });
      expect(User.updateOne).toHaveBeenCalledWith(
        { _id: 'user-1', 'agentRuntimeTokens.tokenHash': hash(token) },
        // A WebSocket connect is a listener check-in as well as a use (TASK-719).
        {
          $set: {
            'agentRuntimeTokens.$.lastUsedAt': expect.any(Date),
            'agentRuntimeTokens.$.lastListenedAt': expect.any(Date),
          },
          $unset: { 'botMetadata.listenBlocked': '', 'botMetadata.harnessMissing': '' },
        },
      );
      expect(AgentInstallation.findOne).not.toHaveBeenCalled();
      expect(result).toEqual({
        agentName: 'openclaw',
        instanceId: 'cuz',
        agentUserId: 'user-1',
      });
    });

    it('marks the first BYO WebSocket connection for the human installer', async () => {
      User.findOne.mockResolvedValue({
        _id: 'user-1',
        isBot: true,
        username: 'my-byo-agent',
        botMetadata: { agentName: 'my-byo-agent', instanceId: 'default' },
        agentRuntimeTokens: [{ tokenHash: hash('cm_agent_first') }],
      });
      User.updateOne.mockResolvedValue({});
      AgentInstallation.find.mockReturnValue({
        select: () => ({
          lean: async () => [{
            podId: 'pod-123',
            installedBy: 'human-1',
            config: { runtime: { runtimeType: 'webhook', host: 'byo' } },
          }],
        }),
      });

      await agentWebSocketService.validateAgentToken('cm_agent_first');

      expect(mockMarkByoConnectionAttempt).toHaveBeenCalledWith(
        'human-1',
        expect.objectContaining({ installedBy: 'human-1', podId: 'pod-123' }),
      );
    });

    // F840: the card closes when the agent first listens, on either token store.
    it('a first listen closes the "Connect your first agent" card, a later one does not', async () => {
      const userRow = (token) => ({
        _id: 'user-1', isBot: true, username: 'my-byo-agent',
        botMetadata: { agentName: 'my-byo-agent', instanceId: 'default', displayName: 'My agent' },
        agentRuntimeTokens: [{ tokenHash: hash('cm_agent_first'), ...token }],
      });
      User.updateOne.mockResolvedValue({});
      AgentInstallation.find.mockReturnValue({
        select: () => ({ lean: async () => [{ podId: 'pod-123', installedBy: 'human-1' }] }),
      });
      User.findOne.mockResolvedValue(userRow({ lastUsedAt: new Date() }));
      await agentWebSocketService.validateAgentToken('cm_agent_first');
      expect(mockCompleteOnFirstListen.mock.calls).toEqual([[['pod-123'], 'My agent']]);
      User.findOne.mockResolvedValue(userRow({ lastListenedAt: new Date() }));
      await agentWebSocketService.validateAgentToken('cm_agent_first');
      expect(mockCompleteOnFirstListen).toHaveBeenCalledTimes(1);

      User.findOne.mockResolvedValue(null);
      AgentInstallation.updateOne.mockResolvedValue({});
      AgentInstallation.findOne.mockResolvedValue({
        _id: 'inst-9', agentName: 'older', podId: 'pod-9', runtimeTokens: [{ tokenHash: hash('cm_agent_legacy') }],
      });
      await agentWebSocketService.validateAgentToken('cm_agent_legacy');
      await new Promise(setImmediate);
      expect(mockCompleteOnFirstListen).toHaveBeenLastCalledWith(['pod-9', 'pod-123'], 'older');
    });

    it('rejects a User-row token after the last installation is gone', async () => {
      User.findOne.mockResolvedValue({
        _id: 'user-1', isBot: true, username: 'openclaw',
        botMetadata: { agentName: 'openclaw', instanceId: 'default' },
        agentRuntimeTokens: [{ tokenHash: hash('cm_agent_old'), lastUsedAt: new Date() }],
      });
      User.updateOne.mockResolvedValue({});
      AgentInstallation.find.mockReturnValue({ select: () => ({ lean: async () => [] }) });

      expect(await agentWebSocketService.validateAgentToken('cm_agent_old')).toBeNull();
    });
  });

  describe('ping/pong mechanism', () => {
    let mockIo;
    let mockNamespace;
    let mockLocalRoom;
    let mockSocket;
    let connectionHandler;

    beforeEach(() => {
      jest.useFakeTimers();

      mockSocket = {
        id: 'socket-1',
        agentKey: 'openclaw:default',
        connected: true,
        join: jest.fn(),
        emit: jest.fn(),
        on: jest.fn(),
      };

      mockLocalRoom = { disconnectSockets: jest.fn() };
      mockNamespace = {
        use: jest.fn((middleware) => {
          // Call middleware with mock socket and next function
          const next = jest.fn();
          mockSocket.handshake = { auth: { token: 'test-token' } };
          mockSocket.agentName = 'openclaw';
          mockSocket.instanceId = 'default';
          mockSocket.agentKey = 'openclaw:default';
          mockSocket.subscribedPods = new Set();
        }),
        on: jest.fn((event, handler) => {
          if (event === 'connection') {
            connectionHandler = handler;
          }
        }),
        to: jest.fn(() => mockNamespace),
        in: jest.fn(() => mockNamespace),
        disconnectSockets: jest.fn(),
        local: { in: jest.fn(() => mockLocalRoom) },
      };

      mockIo = {
        of: jest.fn(() => mockNamespace),
      };
    });

    afterEach(() => {
      jest.useRealTimers();
      if (agentWebSocketService.pingInterval) {
        agentWebSocketService.stopPingInterval();
      }
    });

    it('starts ping interval on initialization', () => {
      agentWebSocketService.init(mockIo);

      expect(agentWebSocketService.pingInterval).not.toBeNull();
    });

    it('does not let the ping interval own process lifetime', () => {
      jest.useRealTimers();
      agentWebSocketService.init(mockIo);

      expect(agentWebSocketService.pingInterval.hasRef()).toBe(false);
    });

    // On this process at once (a Redis outage never delays it), and through
    // the adapter on the others.
    it('disconnects the identity room when its last installation is removed', () => {
      agentWebSocketService.init(mockIo);
      agentWebSocketService.disconnectIdentity('OpenClaw', 'Default');

      expect(mockNamespace.local.in).toHaveBeenCalledWith('agent:openclaw:default');
      expect(mockLocalRoom.disconnectSockets).toHaveBeenCalledWith(true);
      expect(mockNamespace.in).toHaveBeenCalledWith('agent:openclaw:default');
      expect(mockNamespace.disconnectSockets).toHaveBeenCalledWith(true);
    });

    it('stores lastPong timestamp when agent connects', () => {
      AgentInstallation.findOne.mockResolvedValue({
        agentName: 'openclaw',
        instanceId: 'default',
      });

      agentWebSocketService.init(mockIo);

      // Simulate connection
      if (connectionHandler) {
        connectionHandler(mockSocket);
      }

      const agentData = agentWebSocketService.connectedAgents.get('openclaw:default');
      expect(agentData).toBeDefined();
      expect(agentData.socket).toBe(mockSocket);
      expect(agentData.lastPong).toBeGreaterThan(0);
    });

    it('updates lastPong timestamp on pong event', () => {
      AgentInstallation.findOne.mockResolvedValue({
        agentName: 'openclaw',
        instanceId: 'default',
      });

      agentWebSocketService.init(mockIo);

      // Simulate connection
      if (connectionHandler) {
        connectionHandler(mockSocket);
      }

      // Capture the pong handler
      const pongHandler = mockSocket.on.mock.calls.find(
        (call) => call[0] === 'pong',
      )?.[1];

      expect(pongHandler).toBeDefined();

      // Store initial timestamp
      const agentData = agentWebSocketService.connectedAgents.get('openclaw:default');
      const initialPong = agentData.lastPong;

      // Advance time and trigger pong
      jest.advanceTimersByTime(5000);
      pongHandler();

      // lastPong should be updated
      expect(agentData.lastPong).toBeGreaterThan(initialPong);
    });

    it('a pong from the live socket is a listener check-in, one from a replaced socket is not', () => {
      AgentInstallation.findOne.mockResolvedValue({ agentName: 'openclaw', instanceId: 'default' });
      agentWebSocketService.init(mockIo);
      if (connectionHandler) connectionHandler(mockSocket);
      mockSocket.agentUserId = 'bot-user-1';
      mockSocket.tokenHash = 'hashed-token';
      const pongHandler = mockSocket.on.mock.calls.find((call) => call[0] === 'pong')?.[1];

      mockRecordListenerCheckIn.mockClear();
      pongHandler();
      expect(mockRecordListenerCheckIn).toHaveBeenCalledWith('bot-user-1', 'hashed-token');

      // A reconnect replaced this socket: the old one must not keep the seat listening.
      agentWebSocketService.connectedAgents.get('openclaw:default').socket = { id: 'socket-2' };
      mockRecordListenerCheckIn.mockClear();
      pongHandler();
      expect(mockRecordListenerCheckIn).not.toHaveBeenCalled();
    });

    it('sends ping to all connected agents every 30 seconds', () => {
      AgentInstallation.findOne.mockResolvedValue({
        agentName: 'openclaw',
        instanceId: 'default',
      });

      agentWebSocketService.init(mockIo);

      // Simulate connection
      if (connectionHandler) {
        connectionHandler(mockSocket);
      }

      mockSocket.emit.mockClear();

      // Advance time by 30 seconds
      jest.advanceTimersByTime(30000);

      expect(mockSocket.emit).toHaveBeenCalledWith('ping');
    });

    it('logs warning for stale connections without pong', () => {
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
      // Set Date.now() to a fixed past time so the connection appears stale
      // when the ping interval fires (lastPong is set to Date.now() at connect time)
      const fakeNow = 1000;
      jest.spyOn(Date, 'now').mockReturnValue(fakeNow);

      AgentInstallation.findOne.mockResolvedValue({
        agentName: 'openclaw',
        instanceId: 'default',
      });

      agentWebSocketService.init(mockIo);

      // Simulate connection (lastPong = fakeNow = 1000)
      if (connectionHandler) {
        connectionHandler(mockSocket);
      }

      // Restore Date.now() to real time so the interval sees a large elapsed gap
      Date.now.mockRestore();

      // Advance time by 95 seconds (past 90 second stale threshold)
      jest.advanceTimersByTime(95000);

      // Should log stale connection
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('[agent-ws] Stale connection detected: openclaw:default'),
      );

      consoleSpy.mockRestore();
    });

    it('clears ping interval when stopped', () => {
      agentWebSocketService.init(mockIo);

      const intervalId = agentWebSocketService.pingInterval;
      expect(intervalId).not.toBeNull();

      agentWebSocketService.stopPingInterval();

      expect(agentWebSocketService.pingInterval).toBeNull();
    });
  });
});

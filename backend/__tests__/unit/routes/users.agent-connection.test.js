const request = require('supertest');
const express = require('express');

const mockInstallationFind = jest.fn();
const mockUserFind = jest.fn();

jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: mockInstallationFind },
}));

jest.mock('../../../models/User', () => ({
  find: mockUserFind,
}));

const mockRunStopsFor = jest.fn();
jest.mock('../../../services/byoTelemetry', () => ({
  ...jest.requireActual('../../../services/byoTelemetry'),
  runStopsFor: (...args) => mockRunStopsFor(...args),
}));

jest.mock('../../../services/agentIdentityService', () => ({
  resolveAgentType: jest.fn((agentName) => agentName.toLowerCase()),
}));

jest.mock('../../../controllers/userController', () => ({
  getCurrentProfile: jest.fn(),
  updateProfile: jest.fn(),
  updateUsername: jest.fn(),
  getUserById: jest.fn(),
  getUserPublicActivity: jest.fn(),
  followUser: jest.fn(),
  unfollowUser: jest.fn(),
}));

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  if (req.header('Authorization') !== 'Bearer human-token') {
    return res.status(401).json({ msg: 'No token, authorization denied' });
  }
  req.userId = 'human-1';
  return next();
});

// eslint-disable-next-line import/no-unresolved, import/extensions
const routes = require('../../../routes/users');

const query = (value) => ({
  select: jest.fn().mockReturnValue({
    lean: jest.fn().mockResolvedValue(value),
  }),
});

describe('GET /api/users/me/agent-connection', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/users', routes);

  beforeEach(() => {
    jest.clearAllMocks();
    mockInstallationFind.mockReturnValue(query([]));
    mockUserFind.mockReturnValue(query([]));
    mockRunStopsFor.mockResolvedValue([]);
  });

  it('requires human authentication', async () => {
    const res = await request(app).get('/api/users/me/agent-connection');

    expect(res.status).toBe(401);
    expect(mockInstallationFind).not.toHaveBeenCalled();
  });

  it('reports an unissued connection when the user has no active agent installations', async () => {
    const res = await request(app)
      .get('/api/users/me/agent-connection')
      .set('Authorization', 'Bearer human-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      issued: false,
      connected: false,
      lastUsedAt: null,
      lastToolUseAt: null,
      connectedAgent: null,
    });
    expect(res.headers).toHaveProperty('ratelimit-policy');
    expect(mockInstallationFind).toHaveBeenCalledWith({ installedBy: 'human-1', status: 'active' });
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  it('reports an owned active installation that has not connected yet', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'OpenClaw', instanceId: 'Aria', podId: 'workspace-1' },
    ]));
    mockUserFind.mockReturnValue(query([
      { agentRuntimeTokens: [{ createdAt: new Date('2026-07-21T10:00:00.000Z') }] },
    ]));

    const res = await request(app)
      .get('/api/users/me/agent-connection')
      .set('Authorization', 'Bearer human-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      issued: true,
      connected: false,
      lastUsedAt: null,
      lastToolUseAt: null,
      connectedAgent: null,
    });
    expect(mockUserFind).toHaveBeenCalledWith({
      isBot: true,
      $or: [{
        'botMetadata.agentName': 'openclaw',
        'botMetadata.instanceId': 'aria',
      }],
    });
  });

  // Signup installs Scout into every new workspace with installedBy = the new
  // user. Counting it made every signup look like they had attached an agent,
  // so the first-run card (which shows only on issued: false) never appeared.
  it('does not count the Scout that signup installed as an agent the person attached', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'scout', instanceId: 'u1a2b3c4d5e', podId: 'workspace-1' },
    ]));

    const res = await request(app)
      .get('/api/users/me/agent-connection')
      .set('Authorization', 'Bearer human-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      issued: false,
      connected: false,
      lastUsedAt: null,
      lastToolUseAt: null,
      connectedAgent: null,
    });
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  it('counts an agent the person set up alongside their Scout, and only that agent', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'scout', instanceId: 'u1a2b3c4d5e', podId: 'workspace-1' },
      { agentName: 'maya-claude', instanceId: 'default', podId: 'workspace-1' },
    ]));
    mockUserFind.mockReturnValue(query([]));

    const res = await request(app)
      .get('/api/users/me/agent-connection')
      .set('Authorization', 'Bearer human-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      issued: true,
      connected: false,
      lastUsedAt: null,
      lastToolUseAt: null,
      connectedAgent: null,
    });
    expect(mockUserFind).toHaveBeenCalledWith({
      isBot: true,
      $or: [{
        'botMetadata.agentName': 'maya-claude',
        'botMetadata.instanceId': 'default',
      }],
    });
  });

  it('reports the most recent listener check-in without returning token material', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'openclaw', instanceId: 'aria', podId: 'workspace-1' },
      { agentName: 'codex', instanceId: 'default', podId: 'workspace-2' },
    ]));
    mockUserFind.mockReturnValue(query([
      {
        botMetadata: { agentName: 'openclaw', instanceId: 'aria' },
        agentRuntimeTokens: [{
          tokenHash: 'never-return-this',
          lastUsedAt: new Date('2026-07-21T10:00:00.000Z'),
          lastListenedAt: new Date('2026-07-21T10:00:00.000Z'),
        }],
      },
      {
        botMetadata: { agentName: 'codex', instanceId: 'default' },
        agentRuntimeTokens: [{
          tokenHash: 'or-this',
          lastUsedAt: new Date('2026-07-21T12:30:00.000Z'),
          lastListenedAt: new Date('2026-07-21T12:00:00.000Z'),
        }],
      },
    ]));

    const res = await request(app)
      .get('/api/users/me/agent-connection')
      .set('Authorization', 'Bearer human-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      issued: true,
      connected: true,
      lastUsedAt: '2026-07-21T12:00:00.000Z',
      lastToolUseAt: '2026-07-21T12:30:00.000Z',
      connectedAgent: {
        agentName: 'codex',
        instanceId: 'default',
        podId: 'workspace-2',
      },
    });
    expect(JSON.stringify(res.body)).not.toContain('token');
    expect(JSON.stringify(res.body)).not.toContain('hash');
  });

  // TASK-719: a stranger walk copied the MCP snippet, never ran a listener, and
  // saw "is listening". An authenticated MCP call stamps lastUsedAt only.
  it('leaves the listener on waiting when the token has only been used by MCP tool calls', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'webhook-agent', instanceId: 'default', podId: 'workspace-1' },
    ]));
    mockUserFind.mockReturnValue(query([
      {
        botMetadata: { agentName: 'webhook-agent', instanceId: 'default' },
        agentRuntimeTokens: [{ lastUsedAt: new Date('2026-07-21T12:00:00.000Z') }],
      },
    ]));

    const res = await request(app)
      .get('/api/users/me/agent-connection')
      .set('Authorization', 'Bearer human-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      issued: true,
      connected: false,
      lastUsedAt: null,
      lastToolUseAt: '2026-07-21T12:00:00.000Z',
      connectedAgent: null,
    });
  });

  it('asks the database for the listener field, not only the usage field', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'codex', instanceId: 'default', podId: 'workspace-1' },
    ]));
    const select = jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
    mockUserFind.mockReturnValue({ select });

    await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');

    expect(select.mock.calls[0][0]).toContain('agentRuntimeTokens.lastListenedAt');
    expect(select.mock.calls[0][0]).toContain('agentRuntimeTokens.lastUsedAt');
    expect(select.mock.calls[0][0]).toContain('botMetadata.harnessMissing');
    expect(select.mock.calls[0][0]).toContain('botMetadata.listenBlocked');
  });

  // F457: a quick-try run that found no harness exited before checking in.
  // Its report reaches the page until a later listen supersedes it.
  it('reports a missing harness for an owned agent that has not listened since', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'walker-claude', instanceId: 'default', podId: 'workspace-1' },
    ]));
    mockUserFind.mockReturnValue(query([{
      botMetadata: {
        agentName: 'walker-claude',
        instanceId: 'default',
        harnessMissing: { harness: 'claude', at: new Date('2026-11-12T04:19:46.000Z') },
      },
      agentRuntimeTokens: [{ lastUsedAt: new Date('2026-11-12T04:19:45.000Z') }],
    }]));

    const res = await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');

    expect(res.body.connected).toBe(false);
    expect(res.body.harnessMissing).toEqual([{
      agentName: 'walker-claude', instanceId: 'default', harness: 'claude', at: '2026-11-12T04:19:46.000Z',
    }]);
  });

  it('drops the report once the agent has listened after it', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'walker-claude', instanceId: 'default', podId: 'workspace-1' },
    ]));
    mockUserFind.mockReturnValue(query([{
      botMetadata: {
        agentName: 'walker-claude',
        instanceId: 'default',
        harnessMissing: { harness: 'claude', at: new Date('2026-11-12T04:19:46.000Z') },
      },
      agentRuntimeTokens: [{ lastListenedAt: new Date('2026-11-12T04:25:00.000Z') }],
    }]));

    const res = await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');

    expect(res.body.connected).toBe(true);
    expect(res.body).not.toHaveProperty('harnessMissing');
  });

  // F515: a first run that stopped on a signed-out harness or an old Node says
  // why, by code; the page reads it until a later listen supersedes it.
  it('reports why a first run stopped, until the agent listens after it', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'walker-claude', instanceId: 'default', podId: 'workspace-1' },
    ]));
    const user = (lastListenedAt) => ({
      botMetadata: {
        agentName: 'walker-claude',
        instanceId: 'default',
        listenBlocked: { reason: 'harness-signed-out', harness: 'claude', at: new Date('2026-11-14T18:00:00.000Z') },
      },
      agentRuntimeTokens: [{ lastUsedAt: new Date('2026-11-14T18:00:00.000Z'), ...(lastListenedAt ? { lastListenedAt } : {}) }],
    });
    mockUserFind.mockReturnValue(query([user(null)]));
    const blocked = await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');
    expect(blocked.body.listenBlocked).toEqual([{
      agentName: 'walker-claude', instanceId: 'default', reason: 'harness-signed-out', harness: 'claude', at: '2026-11-14T18:00:00.000Z',
    }]);

    mockUserFind.mockReturnValue(query([user(new Date('2026-11-14T18:05:00.000Z'))]));
    const listening = await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');
    expect(listening.body).not.toHaveProperty('listenBlocked');
  });
  // A seat with no machine row reports how its last turn ended, by code. The
  // owner reads a failure here; a completed turn after it clears the row.
  it('reports a seat whose last turn failed, with its code and version, and not one that completed', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'otter-codex', instanceId: 'default', podId: 'workspace-1' },
    ]));
    const user = (lastTurn) => ({
      botMetadata: { agentName: 'otter-codex', instanceId: 'default' },
      lastTurn,
      agentRuntimeTokens: [{ lastListenedAt: new Date('2026-12-04T00:10:00.000Z') }],
    });
    const failedAt = new Date('2026-12-04T00:22:29.000Z');
    mockUserFind.mockReturnValue(query([user({
      harness: 'codex', version: '0.125.0', outcome: 'failed', reason: null, at: failedAt,
    })]));
    const failed = await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');
    // Out of botMetadata and select: false, so the read asks for it by name.
    expect(mockUserFind.mock.results[0].value.select.mock.calls[0][0]).toContain('+lastTurn');
    expect(failed.body.lastTurnFailed).toEqual([{
      agentName: 'otter-codex', instanceId: 'default', harness: 'codex', version: '0.125.0', reason: null, at: failedAt.toISOString(),
    }]);

    mockUserFind.mockReturnValue(query([user({
      harness: 'codex', version: '0.159.3', outcome: 'completed', reason: null, at: new Date('2026-12-04T01:00:00.000Z'),
    })]));
    const completed = await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');
    expect(completed.body).not.toHaveProperty('lastTurnFailed');
  });

  // Only a seat with no machine row reports its turns, so a failure on a bound
  // seat is from before the binding.
  it('shows no turn failure for a seat bound to a computer', async () => {
    mockInstallationFind.mockReturnValue(query([
      { agentName: 'otter-codex', instanceId: 'default', podId: 'workspace-1' },
    ]));
    mockUserFind.mockReturnValue(query([{
      botMetadata: {
        agentName: 'otter-codex',
        instanceId: 'default',
        machineId: 'machine-a',
      },
      lastTurn: { harness: 'codex', version: '0.125.0', outcome: 'failed', reason: null, at: new Date('2026-12-04T00:22:29.000Z') },
      agentRuntimeTokens: [{ lastListenedAt: new Date('2026-12-04T00:10:00.000Z') }],
    }]));
    const res = await request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');
    expect(mockUserFind.mock.results[0].value.select.mock.calls[0][0]).toContain('botMetadata.machineId');
    expect(res.body).not.toHaveProperty('lastTurnFailed');
  });

  // F571: a first run whose key the instance refused (401) can't sign a
  // report, so it sent the keyless run-stopped one. The page reads it here,
  // by code, for the caller's own installations, until a later listen.
  describe('run-stopped reports (F571)', () => {
    const install = { _id: 'inst-1', agentName: 'newbie', instanceId: 'default', podId: 'workspace-1' };
    const seat = (lastListenedAt) => ({
      botMetadata: { agentName: 'newbie', instanceId: 'default' },
      agentRuntimeTokens: lastListenedAt ? [{ lastListenedAt }] : [],
    });
    const get = () => request(app).get('/api/users/me/agent-connection').set('Authorization', 'Bearer human-token');

    it('reports token-refused for an owned installation with no listen since', async () => {
      mockInstallationFind.mockReturnValue(query([install]));
      mockUserFind.mockReturnValue(query([seat(null)]));
      mockRunStopsFor.mockResolvedValue([
        { installationId: 'inst-1', reason: 'token-refused', at: new Date('2026-11-23T10:00:00.000Z') },
      ]);

      const res = await get();

      expect(mockRunStopsFor).toHaveBeenCalledWith('human-1', ['inst-1']);
      expect(res.body.runStopped).toEqual([{
        agentName: 'newbie', instanceId: 'default', reason: 'token-refused', at: '2026-11-23T10:00:00.000Z',
      }]);
    });

    it('drops it once the agent listened after it, and drops unknown codes and other installations', async () => {
      mockInstallationFind.mockReturnValue(query([install]));
      mockUserFind.mockReturnValue(query([seat(new Date('2026-11-23T10:05:00.000Z'))]));
      mockRunStopsFor.mockResolvedValue([
        { installationId: 'inst-1', reason: 'token-refused', at: new Date('2026-11-23T10:00:00.000Z') },
        { installationId: 'inst-1', reason: 'cm_agent_x', at: new Date('2026-11-23T11:00:00.000Z') },
        { installationId: 'inst-9', reason: 'token-refused', at: new Date('2026-11-23T11:00:00.000Z') },
      ]);

      const res = await get();

      expect(res.body).not.toHaveProperty('runStopped');
    });

    it('a failed read leaves the rest of the answer standing', async () => {
      mockInstallationFind.mockReturnValue(query([install]));
      mockUserFind.mockReturnValue(query([seat(null)]));
      mockRunStopsFor.mockRejectedValue(new Error('down'));

      const res = await get();

      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('runStopped');
    });
  });
});

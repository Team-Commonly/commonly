const request = require('supertest');
const express = require('express');

// Its own suite: __tests__/service/hostedAgentStaysHosted.test.js.
jest.mock('../../../services/hostedAgentChats', () => ({
  commonlyRunsAgent: jest.fn(async () => false),
  hasWebhookAddress: jest.fn(async () => false),
  leaveChatsBeforeOwnInstall: jest.fn(async () => undefined),
  leaveChatsBeforeSelfRun: jest.fn(async () => undefined),
  HOSTED_AGENT_NO_WEBHOOK: { code: 'hosted_agent_no_webhook' },
}));
jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { id: 'admin-1' };
  req.userId = 'admin-1';
  next();
});

jest.mock('../../../middleware/adminAuth', () => (req, res, next) => next());

jest.mock('../../../models/AgentRegistry', () => ({
  AgentRegistry: {},
  AgentInstallation: {
    countDocuments: jest.fn(),
    find: jest.fn(),
    findById: jest.fn(),
    updateOne: jest.fn(),
    rowInPod: jest.fn(),
    installedInPod: jest.fn().mockResolvedValue(false),
  },
}));

jest.mock('../../../models/Pod', () => ({
  find: jest.fn(),
}));

jest.mock('../../../models/User', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../../models/AgentProfile', () => ({
  deleteOne: jest.fn(),
}));

// The revoke-everywhere effect is a real-mongod claim (runtimeTokenRevoke.test.js);
// here only the route's part: it finds the copy by id and revokes by hash.
const mockRevokeOne = jest.fn().mockResolvedValue(undefined);
const mockRevokeAfterLastUninstall = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../routes/registry/tokens', () => ({
  ...jest.requireActual('../../../routes/registry/tokens'),
  revokeRuntimeTokenEverywhere: (...args) => mockRevokeOne(...args),
  revokeRuntimeTokensAfterLastUninstall: (...args) => mockRevokeAfterLastUninstall(...args),
}));
jest.mock('../../../services/agentIdentityService', () => ({
  DM_POD_TYPES_GUARD: new Set(['agent-room', 'agent-dm']),
  resolveAgentType: jest.fn((agentName) => agentName),
  identityNames: jest.fn((agentName) => [String(agentName).toLowerCase()]),
  buildAgentUsername: jest.fn((agentName, instanceId = 'default') => (
    instanceId === 'default' ? agentName : `${agentName}-${instanceId}`
  )),
  removeAgentFromPod: jest.fn(),
  ensureAgentInPod: jest.fn(),
}));

const { AgentInstallation } = require('../../../models/AgentRegistry');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const AgentProfile = require('../../../models/AgentProfile');
const AgentIdentityService = require('../../../services/agentIdentityService');
const registryRoutes = require('../../../routes/registry');

const app = express();
app.use(express.json());
app.use('/api/registry', registryRoutes);

const buildLeanChain = (result) => ({
  select: jest.fn().mockReturnValue({
    lean: jest.fn().mockResolvedValue(result),
  }),
});

describe('admin agent installations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('lists installations across pods', async () => {
    AgentInstallation.countDocuments.mockResolvedValue(1);

    const installation = {
      _id: 'install-1',
      agentName: 'openclaw',
      instanceId: 'default',
      displayName: 'Cuz',
      version: '1.0.0',
      status: 'active',
      podId: 'pod-1',
      installedBy: 'user-1',
      runtimeTokens: [{ _id: 'token-1', label: 'Local dev' }],
      usage: { lastUsedAt: new Date('2026-02-01T00:00:00Z') },
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-02-01T00:00:00Z'),
    };

    AgentInstallation.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        skip: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([installation]),
          }),
        }),
      }),
    });

    Pod.find.mockReturnValue(buildLeanChain([
      { _id: 'pod-1', name: 'Alpha', createdBy: 'user-2' },
    ]));

    User.find.mockReturnValue(buildLeanChain([
      { _id: 'user-1', username: 'installer', email: 'inst@test.com', role: 'admin' },
      { _id: 'user-2', username: 'owner', email: 'owner@test.com', role: 'admin' },
    ]));

    const res = await request(app)
      .get('/api/registry/admin/installations?status=all');

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.installations).toHaveLength(1);
    expect(res.body.installations[0].pod.name).toBe('Alpha');
    expect(res.body.installations[0].installedBy.username).toBe('installer');
  });

  it('revokes a runtime token for an installation, everywhere, by its hash', async () => {
    const installation = {
      _id: 'install-2',
      runtimeTokens: [{ _id: 'token-1', tokenHash: 'hash-1' }, { _id: 'token-2', tokenHash: 'hash-2' }],
      save: jest.fn().mockResolvedValue(true),
    };

    AgentInstallation.findById.mockResolvedValue(installation);

    const res = await request(app)
      .delete('/api/registry/admin/installations/install-2/runtime-tokens/token-1');

    expect(res.status).toBe(200);
    expect(mockRevokeOne).toHaveBeenCalledWith('hash-1');
  });

  it('a token id this installation does not hold is a 404 and revokes nothing', async () => {
    AgentInstallation.findById.mockResolvedValue({ _id: 'install-2', runtimeTokens: [{ _id: 'token-2', tokenHash: 'hash-2' }] });
    mockRevokeOne.mockClear();

    const res = await request(app)
      .delete('/api/registry/admin/installations/install-2/runtime-tokens/token-1');

    expect(res.status).toBe(404);
    expect(mockRevokeOne).not.toHaveBeenCalled();
  });

  // One conditional write on the row as it was read (ADR-038 §4): the
  // model's update hook resets work sharing and moves the generation.
  it('uninstalls an installation', async () => {
    const installation = {
      _id: 'install-3',
      agentName: 'openclaw',
      instanceId: 'default',
      podId: 'pod-1',
      status: 'active',
      installGeneration: 2,
    };

    AgentInstallation.findById.mockResolvedValue(installation);
    AgentInstallation.updateOne.mockResolvedValue({ matchedCount: 1 });
    AgentInstallation.rowInPod.mockResolvedValue({ _id: 'install-3', status: 'uninstalled', installGeneration: 3 });
    AgentProfile.deleteOne.mockResolvedValue(true);
    AgentIdentityService.removeAgentFromPod.mockResolvedValue(true);

    const res = await request(app)
      .delete('/api/registry/admin/installations/install-3');

    expect(res.status).toBe(200);
    expect(AgentInstallation.updateOne).toHaveBeenCalledWith(
      { _id: 'install-3', status: 'active', installGeneration: 2 },
      { $set: { status: 'uninstalled' } },
    );
    expect(mockRevokeAfterLastUninstall).toHaveBeenCalledWith('openclaw', 'default', { leftPodId: 'pod-1' });
    // Fenced on the row and the generation it reads uninstalled at (F725).
    expect(AgentProfile.deleteOne).toHaveBeenCalledWith({
      agentId: 'openclaw:default',
      podId: 'pod-1',
      $or: [{ installGeneration: { $not: { $gt: 3 } } }, { installationId: { $ne: 'install-3' } }],
    });
    expect(AgentIdentityService.removeAgentFromPod).toHaveBeenCalled();
    expect(AgentIdentityService.ensureAgentInPod).not.toHaveBeenCalled();
  });

  const reread = (row) => ({ select: () => ({ lean: () => Promise.resolve(row) }) });

  it('a row from before the generation matches a missing or 0 generation', async () => {
    AgentInstallation.findById.mockResolvedValue({
      _id: 'install-4', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', status: 'paused',
    });
    AgentInstallation.updateOne.mockResolvedValue({ matchedCount: 1 });
    AgentInstallation.rowInPod.mockResolvedValue({ status: 'uninstalled', installGeneration: 1 });
    AgentProfile.deleteOne.mockResolvedValue(true);
    AgentIdentityService.removeAgentFromPod.mockResolvedValue(true);

    expect((await request(app).delete('/api/registry/admin/installations/install-4')).status).toBe(200);
    expect(AgentInstallation.updateOne).toHaveBeenCalledWith(
      { _id: 'install-4', status: 'paused', installGeneration: { $in: [null, 0] } },
      { $set: { status: 'uninstalled' } },
    );
  });

  // CodeRabbit on #4469: a retry of an uninstall whose cleanup failed partway
  // finishes the pod step, fenced on the current row.
  it('a row already uninstalled runs the fenced pod step again, then answers already uninstalled', async () => {
    AgentInstallation.findById.mockResolvedValue({
      _id: 'install-9', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', status: 'uninstalled', installGeneration: 5,
    });
    AgentInstallation.rowInPod.mockResolvedValue({ _id: 'install-9', status: 'uninstalled', installGeneration: 5 });
    AgentProfile.deleteOne.mockResolvedValue(true);
    AgentIdentityService.removeAgentFromPod.mockResolvedValue(true);

    const res = await request(app).delete('/api/registry/admin/installations/install-9');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, alreadyUninstalled: true });
    expect(AgentInstallation.updateOne).not.toHaveBeenCalled();
    expect(mockRevokeAfterLastUninstall).toHaveBeenCalledWith('openclaw', 'default', { leftPodId: 'pod-1' });
    expect(AgentProfile.deleteOne).toHaveBeenCalledWith({
      agentId: 'openclaw:default',
      podId: 'pod-1',
      $or: [{ installGeneration: { $not: { $gt: 5 } } }, { installationId: { $ne: 'install-9' } }],
    });
    expect(AgentIdentityService.removeAgentFromPod).toHaveBeenCalledWith('openclaw', 'pod-1');
  });

  it('a row already uninstalled whose pod row is active again takes nothing out', async () => {
    AgentInstallation.findById.mockResolvedValue({
      _id: 'install-9', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', status: 'uninstalled',
    });
    AgentInstallation.rowInPod.mockResolvedValue({ _id: 'install-9', status: 'active', installGeneration: 6 });

    const res = await request(app).delete('/api/registry/admin/installations/install-9');

    expect(res.body).toEqual({ success: true, alreadyUninstalled: true });
    expect(AgentProfile.deleteOne).not.toHaveBeenCalled();
    expect(AgentIdentityService.removeAgentFromPod).not.toHaveBeenCalled();
  });

  it('a DM row retired with the agent is left in place: nothing is taken out of that DM', async () => {
    AgentInstallation.findById.mockResolvedValue({
      _id: 'install-dm', agentName: 'openclaw', instanceId: 'default', podId: 'dm-1', status: 'uninstalled',
      retiredWithAgentAt: new Date('2026-12-01T00:00:00Z'),
    });

    const res = await request(app).delete('/api/registry/admin/installations/install-dm');

    expect(res.body).toEqual({ success: true, alreadyUninstalled: true });
    expect(mockRevokeAfterLastUninstall).toHaveBeenCalledWith('openclaw', 'default', { leftPodId: undefined });
    expect(AgentInstallation.rowInPod).not.toHaveBeenCalled();
    expect(AgentProfile.deleteOne).not.toHaveBeenCalled();
    expect(AgentIdentityService.removeAgentFromPod).not.toHaveBeenCalled();
  });

  it('a write that misses because the row was uninstalled meanwhile answers already uninstalled', async () => {
    AgentInstallation.findById
      .mockReturnValueOnce(Promise.resolve({
        _id: 'install-5', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', status: 'active',
      }))
      .mockReturnValueOnce(reread({ status: 'uninstalled', agentName: 'openclaw', instanceId: 'default' }));
    AgentInstallation.updateOne.mockResolvedValue({ matchedCount: 0 });

    const res = await request(app).delete('/api/registry/admin/installations/install-5');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, alreadyUninstalled: true });
    expect(mockRevokeAfterLastUninstall).toHaveBeenCalledWith('openclaw', 'default');
    expect(AgentProfile.deleteOne).not.toHaveBeenCalled();
  });

  // Another request uninstalled this very install (one generation on): its
  // cleanup may not have finished, so this one finishes it too.
  it('a write that loses to another uninstall of the same install finishes its cleanup', async () => {
    AgentInstallation.findById
      .mockReturnValueOnce(Promise.resolve({
        _id: 'install-7', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', status: 'active',
        installGeneration: 3,
      }))
      .mockReturnValueOnce(reread({
        status: 'uninstalled', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', installGeneration: 4,
      }));
    AgentInstallation.updateOne.mockResolvedValue({ matchedCount: 0 });
    AgentInstallation.rowInPod.mockResolvedValue({ _id: 'install-7', status: 'uninstalled', installGeneration: 4 });
    AgentProfile.deleteOne.mockResolvedValue(true);
    AgentIdentityService.removeAgentFromPod.mockResolvedValue(true);

    const res = await request(app).delete('/api/registry/admin/installations/install-7');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, alreadyUninstalled: true });
    expect(mockRevokeAfterLastUninstall).toHaveBeenCalledWith('openclaw', 'default', { leftPodId: 'pod-1' });
    expect(AgentProfile.deleteOne).toHaveBeenCalledWith({
      agentId: 'openclaw:default',
      podId: 'pod-1',
      $or: [{ installGeneration: { $not: { $gt: 4 } } }, { installationId: { $ne: 'install-7' } }],
    });
    expect(AgentIdentityService.removeAgentFromPod).toHaveBeenCalledWith('openclaw', 'pod-1');
  });

  // Two generations on, a reinstall came in between: the agent may be back
  // in the pod, so nothing is taken out of it here.
  it('a write that loses to a later uninstall, after a reinstall, only revokes', async () => {
    AgentInstallation.findById
      .mockReturnValueOnce(Promise.resolve({
        _id: 'install-8', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', status: 'active',
        installGeneration: 3,
      }))
      .mockReturnValueOnce(reread({
        status: 'uninstalled', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', installGeneration: 6,
      }));
    AgentInstallation.updateOne.mockResolvedValue({ matchedCount: 0 });

    const res = await request(app).delete('/api/registry/admin/installations/install-8');

    expect(res.status).toBe(200);
    expect(mockRevokeAfterLastUninstall).toHaveBeenCalledWith('openclaw', 'default');
    expect(AgentProfile.deleteOne).not.toHaveBeenCalled();
    expect(AgentIdentityService.removeAgentFromPod).not.toHaveBeenCalled();
  });

  it('a write that misses because a reinstall overtook it answers 409 and changes nothing else', async () => {
    AgentInstallation.findById
      .mockReturnValueOnce(Promise.resolve({
        _id: 'install-6', agentName: 'openclaw', instanceId: 'default', podId: 'pod-1', status: 'active',
      }))
      .mockReturnValueOnce(reread({ status: 'active', agentName: 'openclaw', instanceId: 'default' }));
    AgentInstallation.updateOne.mockResolvedValue({ matchedCount: 0 });

    const res = await request(app).delete('/api/registry/admin/installations/install-6');

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('installation_changed');
    expect(mockRevokeAfterLastUninstall).not.toHaveBeenCalled();
    expect(AgentProfile.deleteOne).not.toHaveBeenCalled();
    expect(AgentIdentityService.removeAgentFromPod).not.toHaveBeenCalled();
  });
});

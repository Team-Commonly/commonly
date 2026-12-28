const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { id: 'user-1' };
  req.userId = 'user-1';
  next();
});

jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(),
  find: jest.fn(),
}));

jest.mock('../../../models/AgentRegistry', () => ({
  AgentRegistry: {},
  AgentInstallation: {
    findOne: jest.fn(),
    find: jest.fn(),
    countDocuments: jest.fn(),
  },
}));

jest.mock('../../../models/AgentProfile', () => require('../../utils/agentProfileFenceMock').agentProfileModel());

// The handler asks whether the caller is an instance admin on every PATCH, since
// the scope it computes is decided by the role and not by which row the caller
// installed (Wren 69565). These fixtures are installers and not admins.
jest.mock('../../../models/User', () => ({
  findById: jest.fn(() => ({
    select: jest.fn(() => ({
      lean: jest.fn().mockResolvedValue({ _id: 'user-1', role: 'user' }),
    })),
  })),
}));

const Pod = require('../../../models/Pod');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AgentProfile = require('../../../models/AgentProfile');
const { setProfileDefaults, setInstallationsUnchanged, profileWrite } = require('../../utils/agentProfileFenceMock');
const registryRoutes = require('../../../routes/registry');

const app = express();
app.use(express.json());
app.use('/api/registry', registryRoutes);

describe('registry tool policy update', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setProfileDefaults(AgentProfile);
    setInstallationsUnchanged(AgentInstallation);
  });

  it('updates tool policy on agent profile', async () => {
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: '6a00000000000000000000a1',
        createdBy: 'user-1',
        members: ['user-1'],
      }),
    });
    AgentInstallation.findOne.mockResolvedValue({
      agentName: 'openclaw',
      podId: '6a00000000000000000000a1',
      instanceId: 'default',
      status: 'active',
      // TASK-055: the PATCH is gated on the installation's installer, so the
      // fixture has to name one. Without it this suite exercises the gate
      // instead of the profile write it is about.
      installedBy: 'user-1',
      save: jest.fn().mockResolvedValue(true),
    });
    AgentInstallation.find.mockResolvedValue([
      {
        agentName: 'openclaw',
        podId: '6a00000000000000000000a1',
        instanceId: 'default',
        status: 'active',
        installedBy: 'user-1',
        save: jest.fn().mockResolvedValue(true),
      },
    ]);

    const res = await request(app)
      .patch('/api/registry/pods/6a00000000000000000000a1/agents/openclaw')
      .send({
        toolPolicy: {
          allowed: ['commonly', 'commonly_search'],
          blocked: ['commonly_write'],
          requireApproval: ['commonly_write'],
        },
      });

    expect(res.status).toBe(200);
    expect(AgentProfile.updateOne).toHaveBeenCalledTimes(1);
    expect(AgentProfile.updateMany).not.toHaveBeenCalled();
    expect(AgentProfile.updateOne).toHaveBeenCalledWith(
      ...profileWrite('openclaw:default', '6a00000000000000000000a1', {
      toolPolicy: {
        allowed: ['commonly', 'commonly_search'],
        blocked: ['commonly_write'],
        requireApproval: ['commonly_write'],
      },
    }));
  });
});

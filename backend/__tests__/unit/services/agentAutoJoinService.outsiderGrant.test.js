jest.mock('../../../models/Pod', () => ({ find: jest.fn() }));
jest.mock('../../../models/Activity', () => ({ create: jest.fn().mockResolvedValue({}) }));
jest.mock('../../../models/AgentRegistry', () => ({ AgentInstallation: {
  find: jest.fn(), isInstalled: jest.fn(), install: jest.fn(), exists: jest.fn(() => ({ collation: async () => null })),
} }));
jest.mock('../../../services/agentIdentityService', () => ({
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot-1', username: 'bot' }),
  ensureAgentInPod: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../../services/nativeOutsiderGrantPolicy', () => ({
  podHasOutsiderWritableGrant: jest.fn().mockResolvedValue(true),
}));

const Pod = require('../../../models/Pod');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const { podHasOutsiderWritableGrant } = require('../../../services/nativeOutsiderGrantPolicy');
const AgentAutoJoinService = require('../../../services/agentAutoJoinService');

const chain = (rows) => ({ select: () => ({ lean: async () => rows }) });

describe('auto-join into a pod holding an outsider-writable grant', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    podHasOutsiderWritableGrant.mockResolvedValue(true);
    Pod.find.mockReturnValue(chain([{ _id: 'target-pod' }]));
    AgentInstallation.isInstalled.mockResolvedValue(false);
    AgentInstallation.install.mockResolvedValue({});
  });

  it('skips a non-native source before installing or adding membership', async () => {
    AgentInstallation.find.mockReturnValue(chain([{
      agentName: 'seat', instanceId: 'default', podId: 'source-pod',
      config: new Map([['runtime', { runtimeType: 'opencode' }]]),
    }]));
    const result = await AgentAutoJoinService.runAutoJoinAgentOwnedPods();
    expect(result).toEqual(expect.objectContaining({ installed: 0, skipped: 1 }));
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });

  it('labels the identity with its source pod in view (F730)', async () => {
    // A real ObjectId hex: the label resolver drops a pod id that is not one.
    const sourcePod = '65a1b2c3d4e5f60718293a4c';
    AgentInstallation.find.mockReturnValue(chain([{
      agentName: 'native-agent', instanceId: 'default', displayName: 'Native', podId: sourcePod,
      config: new Map([['runtime', { runtimeType: 'native' }]]),
    }]));
    await AgentAutoJoinService.runAutoJoinAgentOwnedPods();
    const AgentIdentityService = require('../../../services/agentIdentityService');
    expect(AgentIdentityService.getOrCreateAgentUser).toHaveBeenCalledWith(
      'native-agent',
      expect.objectContaining({ instanceId: 'default', displayName: 'Native', podId: sourcePod }),
    );
  });

  it('copies a native Map declaration into the new installation', async () => {
    AgentInstallation.find.mockReturnValue(chain([{
      agentName: 'native-agent', instanceId: 'default', podId: 'source-pod',
      config: new Map([['runtime', { runtimeType: 'native' }]]),
    }]));
    const result = await AgentAutoJoinService.runAutoJoinAgentOwnedPods();
    expect(result).toEqual(expect.objectContaining({ installed: 1, skipped: 0 }));
    expect(AgentInstallation.install).toHaveBeenCalledWith(
      'native-agent', 'target-pod', expect.objectContaining({
        config: expect.objectContaining({ runtime: { runtimeType: 'native' } }),
      }),
    );
  });

  it('copies a hosted-native Map declaration but refuses a Durable Object source', async () => {
    const source = (engine) => ({
      agentName: 'hosted-agent', instanceId: 'default', podId: 'source-pod',
      config: new Map([['runtime', { runtimeType: 'hosted' }], ['hosted', { engine }]]),
    });
    AgentInstallation.find.mockReturnValueOnce(chain([source('native')]))
      .mockReturnValueOnce(chain([source('durable-object')]));
    expect(await AgentAutoJoinService.runAutoJoinAgentOwnedPods()).toEqual(expect.objectContaining({ installed: 1 }));
    expect(AgentInstallation.install).toHaveBeenCalledWith(
      'hosted-agent', 'target-pod', expect.objectContaining({
        config: expect.objectContaining({ hosted: { engine: 'native' } }),
      }),
    );
    AgentInstallation.install.mockClear();
    expect(await AgentAutoJoinService.runAutoJoinAgentOwnedPods()).toEqual(expect.objectContaining({ skipped: 1 }));
    expect(AgentInstallation.install).not.toHaveBeenCalled();
  });
});

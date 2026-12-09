// A revoke reaches every install of an identity, whatever its status and however
// its instance id is cased, so the same-identity check has to read the same rows.
// This is a real mongod because the claim is about which rows a query matches; a
// mocked model only reports the filter it was handed.
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

jest.mock('../../services/agentIdentityService', () => ({
  getAgentTypeConfig: jest.fn(() => ({ runtime: 'moltbot' })),
  identityNames: (name) => jest.requireActual('../../services/agentIdentityService').identityNames(name),
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'agent-user' }),
  ensureAgentInPod: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../services/outsiderGrantAgentJoinPolicy', () => ({
  assertAgentRuntimeMayJoinPod: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../services/hostedEngine', () => ({ hostedEngineInEffect: jest.fn(() => null) }));
jest.mock('../../services/agentProvisionerService', () => ({
  ...jest.requireActual('../../services/agentProvisionerService'),
  provisionAgentRuntime: jest.fn().mockResolvedValue({ accountId: 'a', restartRequired: false }),
  startAgentRuntime: jest.fn().mockResolvedValue({ started: true }),
  restartAgentRuntime: jest.fn().mockResolvedValue({ restarted: true }),
}));
jest.mock('../../routes/registry/tokens', () => ({
  revokeRuntimeTokensForAgent: jest.fn().mockResolvedValue([]),
  issueRuntimeTokenForAgent: jest.fn().mockResolvedValue({ token: 'new-token' }),
  issueUserTokenForInstallation: jest.fn().mockResolvedValue({ token: 'new-user-token' }),
}));

const { AgentInstallation } = require('../../models/AgentRegistry');
const { revokeRuntimeTokensForAgent } = require('../../routes/registry/tokens');
const { reprovisionInstallation } = require('../../routes/registry/reprovision');

const seed = (instanceId, runtime, status = 'active') => AgentInstallation.create({
  agentName: 'openclaw',
  instanceId,
  podId: new mongoose.Types.ObjectId(),
  installedBy: new mongoose.Types.ObjectId(),
  displayName: 'OpenClaw',
  version: '1.0.0',
  status,
  config: { runtime },
});

describe('reprovision and the rows a revoke reaches', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  afterEach(async () => {
    await clearMongoDb();
    jest.clearAllMocks();
  });

  it.each([
    ['in a different case', 'CTO', 'active'],
    ['that is paused', 'cto', 'paused'],
  ])('a gateway row spares a wrapper %s', async (_label, siblingInstanceId, status) => {
    const installation = await seed('cto', { runtimeType: 'moltbot' });
    await seed(siblingInstanceId, { runtimeType: 'claude-code', host: 'byo' }, status);
    const result = await reprovisionInstallation({ installation, force: true });
    expect(result).toMatchObject({ skipped: true, skipReason: 'shares_identity_with_external_seat' });
    expect(revokeRuntimeTokensForAgent).not.toHaveBeenCalled();
  });

  it('a gateway row with no outside sibling is past the sibling check, and skipped as retired', async () => {
    const installation = await seed('cto', { runtimeType: 'moltbot' });
    await seed('other', { runtimeType: 'claude-code', host: 'byo' });
    const result = await reprovisionInstallation({ installation, force: true });
    expect(result).toMatchObject({ skipped: true, skipReason: 'runtime_retired' });
    expect(revokeRuntimeTokensForAgent).not.toHaveBeenCalled();
  });
});

// F250: the revoke reaches the identity's User, which a legacy alias shares
// (commonly-summarizer is commonly-bot), and the row is provisioned by its
// type's runtime, whatever runtime the row itself stores.
describe('reprovision of an in-process row and the seats its revoke reaches', () => {
  const AgentIdentityService = require('../../services/agentIdentityService');
  const seedAs = (agentName, instanceId, runtime) => AgentInstallation.create({
    agentName,
    instanceId,
    podId: new mongoose.Types.ObjectId(),
    installedBy: new mongoose.Types.ObjectId(),
    displayName: agentName,
    version: '1.0.0',
    status: 'active',
    config: { runtime },
  });

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(() => {
    AgentIdentityService.getAgentTypeConfig.mockImplementation(() => ({ runtime: 'internal' }));
  });
  afterEach(async () => {
    await clearMongoDb();
    jest.clearAllMocks();
    AgentIdentityService.getAgentTypeConfig.mockImplementation(() => ({ runtime: 'moltbot' }));
  });

  it('with no outside seat on the identity, it rotates the token', async () => {
    const installation = await seedAs('commonly-bot', 'default', { runtimeType: 'internal' });
    await reprovisionInstallation({ installation, force: true });
    expect(revokeRuntimeTokensForAgent).toHaveBeenCalled();
  });

  it('labels the identity with the install\'s pod in view (F730)', async () => {
    // A community agent on a non-default instance, so no reserved label is in play.
    const installation = await seedAs('helper', 'laptop', { runtimeType: 'internal' });
    await reprovisionInstallation({ installation, force: true });
    expect(AgentIdentityService.getOrCreateAgentUser).toHaveBeenCalledWith(
      'helper',
      expect.objectContaining({ instanceId: 'laptop', podId: String(installation.podId) }),
    );
  });

  it('makes the user token for the row\'s installer, so a handover\'s sweep keeps the recipient\'s', async () => {
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const installation = await seedAs('commonly-bot', 'default', { runtimeType: 'internal' });
    await reprovisionInstallation({ installation, force: true });
    expect(issueUserTokenForInstallation).toHaveBeenCalledWith(expect.objectContaining({
      issuedBy: installation.installedBy,
    }));
    expect(installation.installedBy).toBeTruthy();
  });

  it('spares a wrapper seat that sits under the legacy alias name', async () => {
    const installation = await seedAs('commonly-bot', 'default', { runtimeType: 'internal' });
    await seedAs('commonly-summarizer', 'default', { runtimeType: 'claude-code', host: 'byo' });
    const result = await reprovisionInstallation({ installation, force: true });
    expect(result).toMatchObject({ skipped: true, skipReason: 'shares_identity_with_external_seat' });
    expect(revokeRuntimeTokensForAgent).not.toHaveBeenCalled();
  });

  it('spares a wrapper seat stored with no instance id, which the revoke reads as the default instance', async () => {
    const installation = await seedAs('commonly-bot', 'default', { runtimeType: 'internal' });
    await seedAs('commonly-bot', null, { runtimeType: 'claude-code', host: 'byo' });
    const result = await reprovisionInstallation({ installation, force: true });
    expect(result).toMatchObject({ skipped: true, skipReason: 'shares_identity_with_external_seat' });
    expect(revokeRuntimeTokensForAgent).not.toHaveBeenCalled();
  });

  it('spares a row whose type runs outside the provisioner, even when the row stores an in-process runtime', async () => {
    AgentIdentityService.getAgentTypeConfig.mockImplementation(() => ({ runtime: 'webhook' }));
    const installation = await seedAs('commonly-bot', 'default', { runtimeType: 'internal' });
    const result = await reprovisionInstallation({ installation, force: true });
    expect(result).toMatchObject({ skipped: true, skipReason: 'keeps_its_own_token' });
    expect(revokeRuntimeTokensForAgent).not.toHaveBeenCalled();
  });
});

// The runtime ownership read caches per identity for a minute. Clear it per
// test, so one test's answer can't stand in for another's fixture.
beforeEach(() => {
  // eslint-disable-next-line global-require
  require('../../services/cloudRuntimeOwnership').clearCloudRuntimeCache();
});

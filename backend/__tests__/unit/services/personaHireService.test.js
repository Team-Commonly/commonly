/**
 * Phase 2 — hirePersona, the Scout install block generalized (ADR-022 D1/D2).
 *
 * Seams: the service function's observable effects — the installation row,
 * the bot's pod membership, the intro post — and its refusals. Contract:
 *
 *  - per-user identity: instanceId is `u` + sha256(userId)[0:10] — D1's one
 *    colleague per user per persona, same convention as Scout's
 *  - the registry row's verified flag IS the hireable switch — the same
 *    curation boundary the catalog gate enforces (#1072); unverified → refuse
 *  - perUser manifests (Scout) are not hireable here — signup owns them
 *  - idempotent: re-hiring upserts the same (agentName, podId, instanceId),
 *    never a duplicate row (the #1086 bug class, guarded by construction)
 *  - it speaks first: the manifest's introMessage posts on placement
 */

jest.mock('../../../services/runtimeIdentityOwnership', () => ({
  ...jest.requireActual('../../../services/runtimeIdentityOwnership'),
  identityHoldsRuntimeToken: () => Promise.resolve(false),
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { findOneAndUpdate: jest.fn(), updateOne: jest.fn() },
  AgentRegistry: { findOne: jest.fn() },
}));

jest.mock('../../../models/Pod', () => ({
  updateOne: jest.fn(),
}));
// F722: every install path records its installer before the install write.
const mockRecordInstaller = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../repositories/agentInstallerRepository', () => ({
  recordInstaller: (...args) => mockRecordInstaller(...args),
}));

jest.mock('../../../services/agentIdentityService', () => ({
  getOrCreateAgentUser: jest.fn(),
}));

jest.mock('../../../services/agentMessageService', () => ({
  postMessage: jest.fn().mockResolvedValue({ success: true }),
}));

jest.mock('../../../scripts/seed-native-agents', () => ({
  buildInstallationConfig: jest.fn(() => ({ runtime: { runtimeType: 'native' } })),
}));

const { createHash } = require('crypto');
const { AgentInstallation, AgentRegistry } = require('../../../models/AgentRegistry');
const Pod = require('../../../models/Pod');
const AgentIdentityService = require('../../../services/agentIdentityService');
const AgentMessageService = require('../../../services/agentMessageService');
const { hirePersona } = require('../../../services/personaHireService');

const expectedInstanceId = (userId) => `u${createHash('sha256').update(String(userId)).digest('hex').slice(0, 10)}`;

describe('personaHireService.hirePersona', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    AgentRegistry.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ agentName: 'pod-welcomer', verified: true }),
    });
    AgentInstallation.findOneAndUpdate.mockResolvedValue({ _id: 'install-1' });
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue({ _id: 'bot-1' });
    Pod.updateOne.mockResolvedValue({});
  });

  it('records the hirer in the installer ledger before the install write', async () => {
    await hirePersona({ agentName: 'pod-welcomer', userId: 'user-42', podId: 'pod-9' });

    expect(mockRecordInstaller).toHaveBeenCalledWith('pod-welcomer', expectedInstanceId('user-42'), 'user-42', 'pod-9');
    expect(mockRecordInstaller.mock.invocationCallOrder[0])
      .toBeLessThan(AgentInstallation.findOneAndUpdate.mock.invocationCallOrder[0]);
  });

  it('a ledger write that fails stops the hire before any install', async () => {
    mockRecordInstaller.mockRejectedValueOnce(new Error('postgres is down'));

    await expect(hirePersona({ agentName: 'pod-welcomer', userId: 'user-42', podId: 'pod-9' }))
      .rejects.toThrow('postgres is down');

    expect(AgentInstallation.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('hires with the per-user identity and posts the intro', async () => {
    const result = await hirePersona({ agentName: 'pod-welcomer', userId: 'user-42', podId: 'pod-9' });

    const iid = expectedInstanceId('user-42');
    expect(result).toMatchObject({ agentName: 'pod-welcomer', instanceId: iid, podId: 'pod-9' });

    // Idempotent upsert on the full identity key — the #1086 dup class
    // cannot happen by construction.
    expect(AgentInstallation.findOneAndUpdate).toHaveBeenCalledWith(
      { agentName: 'pod-welcomer', podId: 'pod-9', instanceId: iid },
      expect.objectContaining({
        $setOnInsert: expect.objectContaining({ installedBy: 'user-42' }),
      }),
      expect.objectContaining({ upsert: true }),
    );

    // Membership + it-speaks-first.
    expect(Pod.updateOne).toHaveBeenCalled();
    expect(AgentMessageService.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'pod-welcomer',
        instanceId: iid,
        podId: 'pod-9',
        content: expect.stringContaining('Pod Welcomer'),
      }),
    );
  });

  it('stamps the person who re-hires onto a row left uninstalled', async () => {
    AgentInstallation.findOneAndUpdate.mockResolvedValue({ _id: 'install-1', status: 'uninstalled' });
    await hirePersona({ agentName: 'pod-welcomer', userId: 'user-42', podId: 'pod-9' });
    expect(AgentInstallation.updateOne).toHaveBeenCalledWith(
      { _id: 'install-1' }, { $set: { installedBy: 'user-42' } },
    );
  });

  it.each([
    ['a new row', null],
    ['an active row', { _id: 'install-1', status: 'active' }],
    ['a paused row', { _id: 'install-1', status: 'paused' }],
  ])('leaves the installer alone on %s', async (_label, previous) => {
    AgentInstallation.findOneAndUpdate.mockResolvedValue(previous);
    await hirePersona({ agentName: 'pod-welcomer', userId: 'user-42', podId: 'pod-9' });
    expect(AgentInstallation.updateOne).not.toHaveBeenCalled();
  });

  it('refuses an unverified persona — verified IS the hireable switch', async () => {
    AgentRegistry.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ agentName: 'pod-welcomer', verified: false }),
    });
    await expect(hirePersona({ agentName: 'pod-welcomer', userId: 'u', podId: 'p' }))
      .rejects.toMatchObject({ code: 'persona_not_available' });
    expect(AgentInstallation.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a hostile agentName at the taint boundary — nothing downstream sees it', async () => {
    // The route feeds req.params into this service; the slug gate is what
    // keeps user input out of the registry lookup, identity creation, and
    // the display-label regexes (CodeQL js/polynomial-redos dataflow).
    for (const hostile of ['(((((((((((', 'a/../b', 'x'.repeat(65), 'UPPER CASE']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(hirePersona({ agentName: hostile, userId: 'u', podId: 'p' }))
        .rejects.toMatchObject({ code: 'persona_not_found' });
    }
    expect(AgentRegistry.findOne).not.toHaveBeenCalled();
    expect(AgentIdentityService.getOrCreateAgentUser).not.toHaveBeenCalled();
  });

  it("refuses a persona that isn't open yet, even with a verified row", async () => {
    AgentRegistry.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ agentName: 'recorder', verified: true }),
    });
    await expect(hirePersona({ agentName: 'recorder', userId: 'u', podId: 'p' }))
      .rejects.toMatchObject({ code: 'persona_not_available' });
    expect(AgentIdentityService.getOrCreateAgentUser).not.toHaveBeenCalled();
    expect(AgentInstallation.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses an unknown persona', async () => {
    await expect(hirePersona({ agentName: 'nonexistent', userId: 'u', podId: 'p' }))
      .rejects.toMatchObject({ code: 'persona_not_found' });
  });

  it('refuses perUser manifests — signup owns Scout, not the hire path', async () => {
    AgentRegistry.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ agentName: 'scout', verified: true }),
    });
    await expect(hirePersona({ agentName: 'scout', userId: 'u', podId: 'p' }))
      .rejects.toMatchObject({ code: 'persona_not_available' });
  });

  it('a failed intro post does not fail the hire — the seat exists either way', async () => {
    AgentMessageService.postMessage.mockRejectedValue(new Error('pg down'));
    const result = await hirePersona({ agentName: 'pod-welcomer', userId: 'user-42', podId: 'pod-9' });
    expect(result.agentName).toBe('pod-welcomer');
  });
});

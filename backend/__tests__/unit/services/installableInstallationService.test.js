// @ts-nocheck

// testUtils imports jsonwebtoken, whose Node 26-incompatible SlowBuffer
// dependency is irrelevant to this Mongo-backed service suite.
jest.mock('jsonwebtoken', () => ({}));

const mongoose = require('mongoose');

const Installable = require('../../../models/Installable');
const InstallableInstallation = require('../../../models/InstallableInstallation');
const Integration = require('../../../models/Integration');
const Pod = require('../../../models/Pod');
const ConnectorSecret = require('../../../models/ConnectorSecret');
const RoomGrant = require('../../../models/RoomGrant');
const {
  install,
  uninstall,
  InstallLockLostError,
  InstallableAlreadyInstalledError,
  InstallableProjectionError,
  InstallationPausedError,
} = require('../../../services/installable/installableInstallationService');
const { sweep } = require('../../../services/installable/installableReconciler');
const { TELEGRAM_CONNECTOR, SLACK_CONNECTOR } = require('../../../scripts/seed-builtin-connectors');
const { put } = require('../../../services/connectorSecrets');
const {
  DISCORD_WEBHOOK_URL, HOSTED_MCP_ACCESS_TOKEN, HOSTED_MCP_DCR_CLIENT_SECRET, SLACK_BOT_TOKEN,
} = require('../../../services/connectorSecretKinds');
const HostedMcpDcrRegistration = require('../../../models/HostedMcpDcrRegistration');
const telegramService = require('../../../services/telegramService');
const { relayTelegramMessageToPod } = require('../../../services/telegramBridgeService');
const {
  setupMongoDb,
  closeMongoDb,
  clearMongoDb,
} = require('../../utils/testUtils');
const { projectorRegistry } = require('../../../services/installable/projectors');

const ids = () => ({
  userId: new mongoose.Types.ObjectId().toString(),
  podId: new mongoose.Types.ObjectId().toString(),
});

describe('installable connector projection', () => {
  const originalKeys = process.env.CONNECTOR_SECRET_KEYS;
  const originalActiveKey = process.env.CONNECTOR_SECRET_ACTIVE_KEY;

  beforeAll(async () => {
    await setupMongoDb();
    await InstallableInstallation.syncIndexes();
    await ConnectorSecret.syncIndexes();
  });

  afterAll(async () => {
    await closeMongoDb();
    process.env.CONNECTOR_SECRET_KEYS = originalKeys;
    process.env.CONNECTOR_SECRET_ACTIVE_KEY = originalActiveKey;
  });

  beforeEach(async () => {
    await clearMongoDb();
    await Installable.create({
      ...TELEGRAM_CONNECTOR,
      stats: { totalInstalls: 0, activeInstalls: 0, forkCount: 0 },
    });
    await Installable.create({
      ...SLACK_CONNECTOR,
      stats: { totalInstalls: 0, activeInstalls: 0, forkCount: 0 },
    });
    process.env.CONNECTOR_SECRET_KEYS = `k1:${Buffer.alloc(32, 1).toString('base64')}`;
    process.env.CONNECTOR_SECRET_ACTIVE_KEY = 'k1';
  });

  it('projects a fresh connector as user-scoped, mints last, and shares one Integration between components', async () => {
    const { userId, podId } = ids();

    const result = await install({ installableId: 'telegram', installedBy: userId, podId });

    expect(result.httpStatus).toBe(200);
    expect(result.installation.status).toBe('active');
    expect(result.installation.components).toHaveLength(2);
    expect(result.installation.components.every((component) => component.status === 'active')).toBe(true);

    const integration = await Integration.findOne({ installationId: String(result.installation._id) });
    expect(integration).toMatchObject({
      installationId: String(result.installation._id),
      type: 'telegram',
      isActive: true,
      podId: expect.objectContaining({ toString: expect.any(Function) }),
    });
    expect(String(integration.podId)).toBe(podId);
    expect(String(result.installation.boundPodId)).toBe(podId);
    expect(integration.createdBy.toString()).toBe(userId);
    expect(integration.scope).toBe('user');
    expect(integration.config.linkedUserId).toBe(userId);
    expect(integration.config.liveRelay).toBe(true);
    expect(integration.config.relayAllAgentMessages).toBe(true);
    expect(integration.config.gates.get(podId)).toMatchObject({ enabled: true, since: expect.any(Date) });
    expect(integration.config.connectCode).toMatch(/^[a-f0-9]{32}$/);
    expect(integration.config.connectCodeExpiresAt).toBeInstanceOf(Date);

    const projectedIds = result.installation.components.map((component) => (
      String(component.projectionIds.get('integrationId'))
    ));
    expect(new Set(projectedIds)).toEqual(new Set([String(integration._id)]));
  });

  it('returns the existing active install and only one parent during concurrent installs', async () => {
    const { userId, podId } = ids();
    const webhookProjector = projectorRegistry.get('webhook');
    const project = jest.spyOn(webhookProjector, 'project');
    const [first, second] = await Promise.all([
      install({ installableId: 'telegram', installedBy: userId, podId }),
      install({ installableId: 'telegram', installedBy: userId, podId }),
    ]);

    expect([first.httpStatus, second.httpStatus]).toEqual(expect.arrayContaining([200]));
    expect(await InstallableInstallation.countDocuments({ installableId: 'telegram' })).toBe(1);
    expect(await Integration.countDocuments({ type: 'telegram' })).toBe(1);
    expect(project).toHaveBeenCalledTimes(1);
    project.mockRestore();

    const retry = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(retry.httpStatus).toBe(200);
    expect(String(retry.installation._id)).toBe(String(first.installation._id));
  });

  it('refuses a different pod instead of reporting an existing install as a success', async () => {
    const { userId, podId } = ids();
    const otherPodId = new mongoose.Types.ObjectId().toString();
    await install({ installableId: 'telegram', installedBy: userId, podId });
    const before = await InstallableInstallation.findOne({ installableId: 'telegram' });

    await expect(install({ installableId: 'telegram', installedBy: userId, podId: otherPodId }))
      .rejects.toMatchObject({
        code: 'already_installed',
        boundPodId: podId,
      });
    await expect(install({ installableId: 'telegram', installedBy: userId, podId: otherPodId }))
      .rejects.toBeInstanceOf(InstallableAlreadyInstalledError);

    const integration = await Integration.findOne({ type: 'telegram' });
    expect(String(integration.podId)).toBe(podId);
    const after = await InstallableInstallation.findById(before._id);
    expect(after).toMatchObject({
      status: 'active',
      claimId: before.claimId,
      claimedAt: before.claimedAt,
    });
  });

  it('uses an existing active projection as the binding authority after parent completion recovers', async () => {
    const { userId, podId } = ids();
    const retryPodId = new mongoose.Types.ObjectId().toString();
    const first = await install({ installableId: 'telegram', installedBy: userId, podId });

    // A retry can update claim intent before boot reconciliation observes the
    // already-active projection and finishes the parent. The projection, not
    // that newer intent, decides where the live relay routes.
    await InstallableInstallation.updateOne(
      { _id: first.installation._id },
      { $set: { boundPodId: new mongoose.Types.ObjectId(retryPodId), status: 'active' } },
    );

    await expect(install({ installableId: 'telegram', installedBy: userId, podId: retryPodId }))
      .rejects.toMatchObject({
        code: 'already_installed',
        boundPodId: podId,
      });
    const integration = await Integration.findById(first.integration._id);
    expect(String(integration.podId)).toBe(podId);
  });

  it('reports a fresh claim in progress without re-targeting it', async () => {
    const { userId, podId } = ids();
    const otherPodId = new mongoose.Types.ObjectId().toString();
    const targetId = new mongoose.Types.ObjectId(userId);
    const parent = await InstallableInstallation.create({
      installableId: 'telegram',
      installableVersion: '1.0.0',
      targetType: 'user',
      targetId,
      scope: 'user',
      boundPodId: new mongoose.Types.ObjectId(podId),
      installedBy: targetId,
      installSource: 'direct',
      status: 'installing',
      claimId: 'owner-a',
      claimedAt: new Date(),
    });

    const waiting = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(waiting).toMatchObject({ httpStatus: 202, state: 'installing', boundPodId: podId });

    await expect(install({ installableId: 'telegram', installedBy: userId, podId: otherPodId }))
      .rejects.toMatchObject({ code: 'install_in_progress', boundPodId: podId });

    const after = await InstallableInstallation.findById(parent._id);
    expect(after).toMatchObject({
      status: 'installing',
      claimId: 'owner-a',
      claimedAt: parent.claimedAt,
      boundPodId: new mongoose.Types.ObjectId(podId),
    });
    expect(await Integration.countDocuments({ installationId: String(parent._id) })).toBe(0);
  });

  it('survives repeated component failures and claims the same projection on retry', async () => {
    const { userId, podId } = ids();
    await Installable.updateOne(
      { installableId: 'telegram' },
      { $set: { 'components.1.eventHandler': 'internal:missing' } },
    );

    await expect(install({ installableId: 'telegram', installedBy: userId, podId }))
      .rejects.toBeInstanceOf(InstallableProjectionError);

    const failed = await InstallableInstallation.findOne({ installableId: 'telegram' });
    const inactive = await Integration.findOne({ installationId: String(failed._id) });
    expect(failed.status).toBe('error');
    // `markProjectionFailure` stores the projector's own exception text verbatim
    // — stack-adjacent detail like `connect ECONNREFUSED <addr>:443` — so it is
    // the writer that must say `false`. The catalog row renders this field only
    // when the flag is true, and the row belongs to the installer, not to us
    // (TASK-131).
    expect(failed.errorMessageUserFacing).toBe(false);
    expect(inactive.isActive).toBe(false);
    expect(inactive.config.connectCode).toBeUndefined();

    await expect(install({ installableId: 'telegram', installedBy: userId, podId }))
      .rejects.toBeInstanceOf(InstallableProjectionError);
    const failedTwice = await InstallableInstallation.findById(failed._id);
    expect(failedTwice.status).toBe('error');
    expect(await Integration.countDocuments({ installationId: String(failed._id) })).toBe(1);

    await Installable.updateOne(
      { installableId: 'telegram' },
      { $set: { 'components.1.eventHandler': 'internal:telegram.relay' } },
    );
    const retryPodId = new mongoose.Types.ObjectId().toString();
    const retried = await install({ installableId: 'telegram', installedBy: userId, podId: retryPodId });
    expect(String(retried.installation._id)).toBe(String(failed._id));
    expect(retried.integration.config.connectCode).toMatch(/^[a-f0-9]{32}$/);
    expect(String(retried.integration.podId)).toBe(retryPodId);
    expect(await Integration.countDocuments({ installationId: String(failed._id) })).toBe(1);
  });

  it('returns 202 for a fresh claim and takes over the same parent after its lease expires', async () => {
    const { userId, podId } = ids();
    const targetId = new mongoose.Types.ObjectId(userId);
    const fresh = await InstallableInstallation.create({
      installableId: 'telegram',
      installableVersion: '1.0.0',
      targetType: 'user',
      targetId,
      scope: 'user',
      installedBy: targetId,
      installSource: 'direct',
      status: 'installing',
      claimId: 'owner-a',
      claimedAt: new Date(),
    });

    const waiting = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(waiting.httpStatus).toBe(202);
    expect(String(waiting.installation._id)).toBe(String(fresh._id));

    fresh.claimedAt = new Date(Date.now() - 61_000);
    await fresh.save();
    const takenOver = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(takenOver.httpStatus).toBe(200);
    expect(String(takenOver.installation._id)).toBe(String(fresh._id));
    expect(takenOver.installation.claimId).not.toBe('owner-a');
    expect(takenOver.integration.config.connectCode).toMatch(/^[a-f0-9]{32}$/);
  });

  it('resumes a stale activating generation without re-projecting or re-minting its code', async () => {
    const { userId, podId } = ids();
    const first = await install({ installableId: 'telegram', installedBy: userId, podId });
    const installation = await InstallableInstallation.findById(first.installation._id);
    const integration = await Integration.findById(first.integration._id);
    const originalCode = integration.config.connectCode;

    installation.status = 'activating';
    installation.claimedAt = new Date(Date.now() - 61_000);
    await installation.save();

    const resumed = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(resumed.httpStatus).toBe(200);
    expect(String(resumed.installation._id)).toBe(String(first.installation._id));
    expect(resumed.integration.config.connectCode).toBe(originalCode);
    expect(await Integration.countDocuments({ installationId: String(first.installation._id) })).toBe(1);
  });

  it('returns 202 for a fresh activating split, then takes it over and mints once after the lease', async () => {
    const { userId, podId } = ids();
    const targetId = new mongoose.Types.ObjectId(userId);
    const parent = await InstallableInstallation.create({
      installableId: 'telegram',
      installableVersion: '1.0.0',
      targetType: 'user',
      targetId,
      scope: 'user',
      installedBy: targetId,
      installSource: 'direct',
      status: 'activating',
      claimId: 'owner-a',
      claimedAt: new Date(),
    });
    await Integration.create({
      installationId: String(parent._id),
      installationClaimId: 'owner-a',
      podId,
      type: 'telegram',
      status: 'pending',
      createdBy: targetId,
      isActive: false,
      config: { liveRelay: true, linkedUserId: userId },
    });

    const waiting = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(waiting.httpStatus).toBe(202);
    expect(waiting.state).toBe('activating');

    parent.claimedAt = new Date(Date.now() - 61_000);
    await parent.save();
    const retryPodId = new mongoose.Types.ObjectId().toString();
    const recovered = await install({ installableId: 'telegram', installedBy: userId, podId: retryPodId });
    expect(recovered.httpStatus).toBe(200);
    expect(recovered.integration.config.connectCode).toMatch(/^[a-f0-9]{32}$/);
    expect(String(recovered.integration.podId)).toBe(retryPodId);
    expect(await Integration.countDocuments({ installationId: String(parent._id) })).toBe(1);
  });

  it('returns a typed lock loss when an activating parent has no projection', async () => {
    const { userId, podId } = ids();
    const targetId = new mongoose.Types.ObjectId(userId);
    await InstallableInstallation.create({
      installableId: 'telegram',
      installableVersion: '1.0.0',
      targetType: 'user',
      targetId,
      scope: 'user',
      installedBy: targetId,
      installSource: 'direct',
      status: 'activating',
      claimId: 'missing-projection-owner',
      claimedAt: new Date(Date.now() - 61_000),
    });

    await expect(install({ installableId: 'telegram', installedBy: userId, podId }))
      .rejects.toBeInstanceOf(InstallLockLostError);
    expect(await Integration.countDocuments({ type: 'telegram' })).toBe(0);
  });

  it('refuses a revived stale owner without changing the winner code or unprojecting', async () => {
    const { userId, podId } = ids();
    const originalFindOneAndUpdate = Integration.findOneAndUpdate.bind(Integration);
    let releaseOwner;
    let reachedOwnerActivation;
    const ownerActivationReached = new Promise((resolve) => { reachedOwnerActivation = resolve; });
    const ownerMayContinue = new Promise((resolve) => { releaseOwner = resolve; });
    let firstActivation = true;
    const findOneAndUpdate = jest.spyOn(Integration, 'findOneAndUpdate').mockImplementation(async (filter, ...args) => {
      if (firstActivation && filter?.isActive === false && filter?.revokedAt?.$exists === false) {
        firstActivation = false;
        reachedOwnerActivation();
        await ownerMayContinue;
      }
      return originalFindOneAndUpdate(filter, ...args);
    });
    const webhookProjector = projectorRegistry.get('webhook');
    const unproject = jest.spyOn(webhookProjector, 'unproject');

    try {
      const ownerA = install({ installableId: 'telegram', installedBy: userId, podId });
      await ownerActivationReached;
      const parent = await InstallableInstallation.findOne({ installableId: 'telegram' });
      parent.claimedAt = new Date(Date.now() - 61_000);
      await parent.save();

      const ownerB = await install({ installableId: 'telegram', installedBy: userId, podId });
      const winnerCode = ownerB.integration.config.connectCode;
      releaseOwner(null);

      await expect(ownerA).rejects.toBeInstanceOf(InstallLockLostError);
      const finalParent = await InstallableInstallation.findById(parent._id);
      const finalIntegration = await Integration.findOne({ installationId: String(parent._id) });
      expect(finalParent.status).toBe('active');
      expect(finalIntegration.config.connectCode).toBe(winnerCode);
      expect(await Integration.countDocuments({ installationId: String(parent._id) })).toBe(1);
      expect(unproject).not.toHaveBeenCalled();
    } finally {
      findOneAndUpdate.mockRestore();
      unproject.mockRestore();
    }
  });

  it('uninstalls by identity, clears the code, and creates a new projection on re-install', async () => {
    const { userId, podId } = ids();
    const first = await install({ installableId: 'telegram', installedBy: userId, podId });
    const integration = await Integration.findById(first.integration._id);
    integration.config.relayMap = [{ tgMessageId: '7', agentUsername: 'kai' }];
    await integration.save();

    const removed = await uninstall({ installableId: 'telegram', installedBy: userId });
    const inactive = await Integration.findById(first.integration._id);
    expect(removed.status).toBe('uninstalled');
    expect(inactive.isActive).toBe(false);
    expect(inactive.config.connectCode).toBeUndefined();
    expect(inactive.config.relayMap).toHaveLength(1);
    expect(inactive.revokedAt).toBeInstanceOf(Date);

    const replacement = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(String(replacement.installation._id)).not.toBe(String(first.installation._id));
    expect(String(replacement.integration._id)).not.toBe(String(first.integration._id));
    const duplicateAfterHistoricalUninstall = await install({
      installableId: 'telegram', installedBy: userId, podId,
    });
    expect(duplicateAfterHistoricalUninstall.httpStatus).toBe(200);
    expect(String(duplicateAfterHistoricalUninstall.installation._id)).toBe(
      String(replacement.installation._id),
    );

    await uninstall({ installableId: 'telegram', installedBy: userId });
    const replacementAfterSecondUninstall = await Integration.findById(replacement.integration._id);
    expect(replacementAfterSecondUninstall.isActive).toBe(false);
  });

  it('revokes the connection\'s grants when the installation is uninstalled (TASK-145)', async () => {
    const { userId, podId } = ids();
    const RoomGrant = require('../../../models/RoomGrant');
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    const grant = await RoomGrant.create({
      grantId: new mongoose.Types.ObjectId().toString(),
      connectionId: String(installed.integration._id),
      installationId: String(installed.installation._id),
      target: { kind: 'pod', id: podId },
      tools: ['telegram.send_message'],
      writeMode: 'read',
      audience: [userId],
      expiresAt: new Date(Date.now() + 3_600_000),
      brokerId: 'telegram',
    });

    await uninstall({ installableId: 'telegram', installedBy: userId });

    const row = await RoomGrant.findOne({ grantId: grant.grantId }).lean();
    expect(row.revokedAt).toBeInstanceOf(Date);
    expect(row.revokedBy).toBe(userId);
  });

  it('revokes the grants on the retired-manifest tombstone path too (TASK-145)', async () => {
    const { userId, podId } = ids();
    const RoomGrant = require('../../../models/RoomGrant');
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    const grant = await RoomGrant.create({
      grantId: new mongoose.Types.ObjectId().toString(),
      connectionId: String(installed.integration._id),
      installationId: String(installed.installation._id),
      target: { kind: 'pod', id: podId },
      tools: ['telegram.send_message'],
      writeMode: 'read',
      audience: [userId],
      expiresAt: new Date(Date.now() + 3_600_000),
      brokerId: 'telegram',
    });
    // A retired manifest leaves `installable` null, which is the branch that
    // tombstones the connection instead of unprojecting it.
    await Installable.deleteMany({ installableId: 'telegram' });

    await uninstall({ installableId: 'telegram', installedBy: userId });

    const row = await RoomGrant.findOne({ grantId: grant.grantId }).lean();
    expect(row.revokedAt).toBeInstanceOf(Date);
    expect(row.revokedBy).toBe(userId);
  });

  it('refuses install and uninstall while an administrator has paused the parent without writing either row', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    const pausedAt = new Date();
    await InstallableInstallation.updateOne(
      { _id: installed.installation._id },
      {
        $set: {
          status: 'paused',
          errorMessage: 'Safety review in progress.',
          adminPause: { reason: 'Safety review in progress.', at: pausedAt, adminId: 'admin' },
        },
      },
    );
    await Integration.updateOne(
      { _id: installed.integration._id },
      { $set: { 'config.adminPause': { reason: 'Safety review in progress.', at: pausedAt, adminId: 'admin' } } },
    );
    const beforeParent = await InstallableInstallation.findById(installed.installation._id).lean();
    const beforeIntegration = await Integration.findById(installed.integration._id).lean();

    await expect(install({ installableId: 'telegram', installedBy: userId, podId }))
      .rejects.toMatchObject({ code: 'installation_paused', reason: 'Safety review in progress.' });
    await expect(uninstall({ installableId: 'telegram', installedBy: userId }))
      .rejects.toBeInstanceOf(InstallationPausedError);

    expect(await InstallableInstallation.countDocuments({ installableId: 'telegram', targetId: userId })).toBe(1);
    expect(await Integration.countDocuments({ installationId: String(installed.installation._id) })).toBe(1);
    expect(await InstallableInstallation.findById(installed.installation._id).lean()).toMatchObject({
      status: beforeParent.status,
      claimId: beforeParent.claimId,
      claimedAt: beforeParent.claimedAt,
      errorMessage: beforeParent.errorMessage,
    });
    expect(await Integration.findById(installed.integration._id).lean()).toMatchObject({
      isActive: beforeIntegration.isActive,
      config: expect.objectContaining({ adminPause: beforeIntegration.config.adminPause }),
    });
  });

  it('keeps a paused parent in the live unique set', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    await InstallableInstallation.updateOne(
      { _id: installed.installation._id },
      { $set: { status: 'paused', errorMessage: 'Paused.' } },
    );

    await expect(InstallableInstallation.create({
      installableId: 'telegram', installableVersion: '1.0.0', targetType: 'user',
      targetId: new mongoose.Types.ObjectId(userId), scope: 'user',
      installedBy: new mongoose.Types.ObjectId(userId), installSource: 'direct', status: 'paused',
    })).rejects.toMatchObject({ code: 11000 });
  });

  it('revokes Slack’s envelope secret when the installation is uninstalled', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'slack', installedBy: userId, podId });
    const ref = await put(String(installed.integration._id), SLACK_BOT_TOKEN, 'xoxb-secret');
    await Integration.updateOne(
      { _id: installed.integration._id },
      { $set: { 'config.botTokenRef': ref } },
    );

    await uninstall({ installableId: 'slack', installedBy: userId });

    expect(await ConnectorSecret.findById(ref)).toBeNull();
    expect((await Integration.findById(installed.integration._id)).config.botTokenRef).toBeUndefined();
  });

  it('finishes a stale revocation before re-installing a new parent and projection', async () => {
    const { userId, podId } = ids();
    const first = await install({ installableId: 'telegram', installedBy: userId, podId });
    const oldIntegration = await Integration.findById(first.integration._id);
    const oldCode = oldIntegration.config.connectCode;
    const stale = await InstallableInstallation.findById(first.installation._id);
    stale.status = 'uninstalling';
    stale.claimId = 'dead-uninstall-owner';
    stale.claimedAt = new Date(Date.now() - 61_000);
    await stale.save();

    const replacement = await install({ installableId: 'telegram', installedBy: userId, podId });
    const retired = await InstallableInstallation.findById(first.installation._id);
    const deactivated = await Integration.findById(first.integration._id);

    expect(replacement.httpStatus).toBe(200);
    expect(String(replacement.installation._id)).not.toBe(String(first.installation._id));
    expect(String(replacement.integration._id)).not.toBe(String(first.integration._id));
    expect(retired.status).toBe('uninstalled');
    expect(deactivated.isActive).toBe(false);
    expect(deactivated.config.connectCode).toBeUndefined();
    expect(deactivated.revokedAt).toBeInstanceOf(Date);
    expect(replacement.integration.isActive).toBe(true);
    expect(replacement.integration.config.connectCode).toMatch(/^[a-f0-9]{32}$/);
    expect(replacement.integration.config.connectCode).not.toBe(oldCode);
  });

  it('keeps a failed revocation recoverable until its projection is inactive', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    const originalEventProjector = projectorRegistry.get('event-handler');
    projectorRegistry.set('event-handler', {
      ...originalEventProjector,
      unproject: jest.fn().mockRejectedValue(new Error('projection unavailable')),
    });

    try {
      await expect(uninstall({ installableId: 'telegram', installedBy: userId }))
        .rejects.toThrow('projection unavailable');
    } finally {
      projectorRegistry.set('event-handler', originalEventProjector);
    }

    const pending = await InstallableInstallation.findById(installed.installation._id);
    const inactive = await Integration.findById(installed.integration._id);
    expect(pending.status).toBe('uninstalling');
    expect(inactive.isActive).toBe(false);
    expect(inactive.config.connectCode).toBeUndefined();
    expect(inactive.revokedAt).toBeInstanceOf(Date);
    const staleActivation = await Integration.findOneAndUpdate(
      {
        _id: inactive._id,
        isActive: false,
        revokedAt: { $exists: false },
      },
      { $set: { isActive: true } },
      { returnDocument: 'after' },
    );
    expect(staleActivation).toBeNull();

    pending.claimedAt = new Date(Date.now() - 61_000);
    await pending.save();
    const reconciled = await sweep(new Date());
    expect(reconciled.uninstallsCompleted).toBe(1);
    expect((await InstallableInstallation.findById(pending._id)).status).toBe('uninstalled');
  });

  it('sweeps a crashed revocation by deactivating before it finalizes the parent', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    const parent = await InstallableInstallation.findById(installed.installation._id);
    parent.status = 'uninstalling';
    parent.claimId = 'revocation-generation';
    parent.claimedAt = new Date(Date.now() - 61_000);
    await parent.save();

    const reconciled = await sweep(new Date());
    const finished = await InstallableInstallation.findById(parent._id);
    const integration = await Integration.findById(installed.integration._id);
    expect(reconciled.uninstallsCompleted).toBe(1);
    expect(finished.status).toBe('uninstalled');
    expect(integration.isActive).toBe(false);
    expect(integration.config.connectCode).toBeUndefined();
    expect(integration.installationClaimId).toBe(installed.installation.claimId);
    expect(integration.revokedAt).toBeInstanceOf(Date);
  });

  it('sweeps stale installing and inactive activating rows to error', async () => {
    const { userId, podId } = ids();
    const targetId = new mongoose.Types.ObjectId(userId);
    const installing = await InstallableInstallation.create({
      installableId: 'telegram', installableVersion: '1.0.0', targetType: 'user', targetId,
      scope: 'user', installedBy: targetId, installSource: 'direct', status: 'installing',
      claimId: 'installing-a', claimedAt: new Date(Date.now() - 61_000),
    });
    const activating = await InstallableInstallation.create({
      installableId: 'telegram-inactive', installableVersion: '1.0.0', targetType: 'user',
      targetId: new mongoose.Types.ObjectId(), scope: 'user', installedBy: targetId,
      installSource: 'direct', status: 'activating', claimId: 'activating-a',
      claimedAt: new Date(Date.now() - 61_000),
    });
    await Integration.create({
      installationId: String(activating._id), installationClaimId: 'activating-a', podId,
      type: 'telegram', status: 'pending', createdBy: targetId, isActive: false,
      config: { liveRelay: true, linkedUserId: userId },
    });

    const reconciled = await sweep(new Date());
    expect(reconciled.errored).toBe(2);
    const expiring = await InstallableInstallation.findById(installing._id);
    const expired = await InstallableInstallation.findById(activating._id);
    expect(expiring.status).toBe('error');
    expect(expired.status).toBe('error');
    // Both reasons are our own constants, written for the person reading the
    // Connectors page, so the writer states that beside the message. Without it
    // the catalog row falls back to the generic sentence and the operator loses
    // the only sentence that says what to do (TASK-131).
    expect(expiring.errorMessageUserFacing).toBe(true);
    expect(expired.errorMessageUserFacing).toBe(true);
    // The copy itself is pinned here: these two strings are the whole set of
    // reasons the catalogue will ever print verbatim, so a writer that changes
    // one has to change this line too.
    expect(expiring.errorMessage).toBe('Setup was interrupted before it finished. Try again.');
  });

  it('makes a missing active projection a retriable parent error', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    await Integration.deleteOne({ _id: installed.integration._id });

    const reconciled = await sweep(new Date());
    const parent = await InstallableInstallation.findById(installed.installation._id);
    expect(reconciled.staleComponents).toBe(1);
    expect(parent.status).toBe('error');
    expect(parent.errorMessage).toBe("This connector's channel is gone. Retry to rebuild it.");
    // The reconciler's own constant: a message written for a person, so it
    // carries the flag the page requires before rendering (TASK-131).
    expect(parent.errorMessageUserFacing).toBe(true);
    expect(parent.components.every((component) => component.status === 'stale')).toBe(true);

    const retried = await install({ installableId: 'telegram', installedBy: userId, podId });
    expect(String(retried.installation._id)).toBe(String(installed.installation._id));
    expect(retried.state).toBe('active');
    expect(await Integration.findById(retried.integration._id)).not.toBeNull();
  });

  it('reconciles pause projections and prunes gates when the owner leaves a pod', async () => {
    const { userId, podId } = ids();
    // The owner is LISTED: this arm is about the stale pod's gate, and a pod
    // created-but-unlisted is a different cell with its own arm below (TASK-161).
    await Pod.create({
      _id: podId, name: 'Current pod', type: 'team', createdBy: new mongoose.Types.ObjectId(), members: [userId],
    });
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    const stalePodId = new mongoose.Types.ObjectId().toString();
    const pausedAt = new Date();
    await InstallableInstallation.updateOne(
      { _id: installed.installation._id },
      { $set: { status: 'paused', errorMessage: 'Reviewing', adminPause: { reason: 'Reviewing', at: pausedAt, adminId: 'admin' } } },
    );
    await Integration.updateOne(
      { _id: installed.integration._id },
      {
        $unset: { 'config.adminPause': 1 },
        $set: { [`config.gates.${stalePodId}`]: { enabled: true, since: new Date() } },
      },
    );

    const pausedSweep = await sweep(new Date());
    const pausedProjection = await Integration.findById(installed.integration._id);
    expect(pausedSweep.restampedPauses).toBe(1);
    expect(pausedSweep.prunedGates).toBe(1);
    expect(pausedProjection.config.adminPause).toMatchObject({ reason: 'Reviewing', adminId: 'admin' });
    expect(pausedProjection.config.gates.get(stalePodId)).toBeUndefined();

    await InstallableInstallation.updateOne(
      { _id: installed.installation._id },
      { $set: { status: 'active' }, $unset: { adminPause: 1 } },
    );
    const resumedSweep = await sweep(new Date());
    expect(resumedSweep.clearedPauseProjections).toBe(1);
    expect((await Integration.findById(installed.integration._id)).config.adminPause).toBeUndefined();
  });

  it('prunes a NON-ACTIVE gate for a pod the owner created and then left', async () => {
    // TASK-161. The connecting gate is not the active pod:
    // only `sweepOrphanedGates` prunes a secondary gate, so this cell cannot be
    // satisfied by the active-pod sweep — which is why the first draft of this
    // arm survived the reconciler being reverted. A pod the owner CREATED and
    // left still names them in `createdBy`, which the permissive predicate read
    // as membership, leaving the ON switch the Connectors page shows for a pod
    // whose relay now refuses every message.
    //
    // Two halves make this site strict, and the mutation that witnesses it has to
    // restore BOTH: the predicate, and the `.select('members')` beside it. Put the
    // permissive predicate back on its own and it reads `pod.createdBy` off a
    // query that no longer selects it, so the clause is inert and this arm stays
    // green — measured, which is why the ledger's M6 is a two-edit mutation.
    const { userId, podId } = ids();
    await Pod.create({
      _id: podId, name: 'Active pod', type: 'team', createdBy: new mongoose.Types.ObjectId(), members: [userId],
    });
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    await Integration.updateOne(
      { _id: installed.integration._id },
      { $set: { 'config.chatId': 'chat-1', 'config.chatType': 'private' } },
    );
    const leftPodId = new mongoose.Types.ObjectId().toString();
    await Pod.create({
      _id: leftPodId, name: 'Created then left', type: 'team', createdBy: userId, members: [userId],
    });
    await Integration.updateOne(
      { _id: installed.integration._id },
      { $set: { [`config.gates.${leftPodId}`]: { enabled: true, since: new Date() } } },
    );
    await Pod.updateOne({ _id: leftPodId }, { $pull: { members: userId } });
    expect(String((await Pod.findById(leftPodId).lean()).createdBy)).toBe(String(userId));

    const reconciled = await sweep(new Date());
    const projection = await Integration.findById(installed.integration._id).lean();

    expect(reconciled.prunedGates).toBe(1);
    expect(projection.config.gates?.[leftPodId]).toBeUndefined();
    // The active pod's own gate stays: its owner is still listed there.
    expect(projection.config.gates?.[podId]).toBeDefined();
  });

  it('clears the active pod with its orphaned gate and tells the linked chat why', async () => {
    const { userId, podId } = ids();
    await Pod.create({
      _id: podId,
      name: 'Departed pod',
      type: 'team',
      createdBy: new mongoose.Types.ObjectId(),
      members: [userId],
    });
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    await Integration.updateOne(
      { _id: installed.integration._id },
      { $set: { 'config.chatId': 'chat-1', 'config.chatType': 'private' } },
    );
    await Pod.updateOne({ _id: podId }, { $pull: { members: userId } });

    const reconciled = await sweep(new Date());
    const projection = await Integration.findById(installed.integration._id).lean();
    expect(reconciled.prunedGates).toBe(1);
    expect(projection.config.gates?.[podId]).toBeUndefined();
    expect(projection.podId).toBeUndefined();

    const previousToken = process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token';
    const send = jest.spyOn(telegramService, 'sendMessage').mockResolvedValue({ messageId: 'reply-1' });
    try {
      await expect(relayTelegramMessageToPod({
        integration: projection,
        telegramMessage: { text: 'where did the pod go?' },
      })).resolves.toEqual({ relayed: false });
      expect(send).toHaveBeenCalledWith(
        'bot-token', 'chat-1', 'This connector has no active pod. Choose one in Commonly first.',
      );
    } finally {
      send.mockRestore();
      if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = previousToken;
    }
  });

  it('expires a pending Slack bind, revokes its encrypted token, and leaves a retryable active card', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'slack', installedBy: userId, podId });
    const ref = await put(String(installed.integration._id), SLACK_BOT_TOKEN, 'xoxb-secret');
    await Integration.updateOne(
      { _id: installed.integration._id },
      {
        $set: {
          'config.pendingBind': {
            teamId: 'T1', slackUserId: 'U1', chatId: 'D1', botTokenRef: ref,
            expiresAt: new Date(Date.now() - 1),
          },
        },
      },
    );

    const reconciled = await sweep(new Date());
    const integration = await Integration.findById(installed.integration._id);
    const parent = await InstallableInstallation.findById(installed.installation._id);

    expect(reconciled.expiredSlackBinds).toBe(1);
    expect(integration.isActive).toBe(true);
    expect(integration.status).toBe('pending');
    expect(integration.config.pendingBind?.botTokenRef).toBeUndefined();
    expect(await ConnectorSecret.findById(ref)).toBeNull();
    expect(parent.components.every((component) => component.status === 'active')).toBe(true);
  });

  it('does not sweep a freshly written orphaned secret before a callback can commit its bind', async () => {
    const ref = await put(new mongoose.Types.ObjectId().toString(), SLACK_BOT_TOKEN, 'xoxb-secret');
    const now = new Date();

    const fresh = await sweep(now);
    expect(fresh.orphanedSecrets).toBe(0);
    expect(await ConnectorSecret.findById(ref)).not.toBeNull();

    await ConnectorSecret.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(ref) },
      { $set: { createdAt: new Date(now.getTime() - (10 * 60_000) - 1) } },
    );
    const expired = await sweep(now);
    expect(expired.orphanedSecrets).toBe(1);
    expect(await ConnectorSecret.findById(ref)).toBeNull();
  });

  // F477: the orphan sweep keeps a half-removed hosted row's token (the row
  // stays isActive), so the reconciler finishes the removal itself.
  it('finishes a hosted removal that stopped part-way, sweeping the token the orphan sweep keeps', async () => {
    const row = await Integration.create({
      type: 'hosted-mcp',
      scope: 'user',
      status: 'disconnected',
      createdBy: new mongoose.Types.ObjectId(),
      revokedAt: new Date(Date.now() - (16 * 60000)),
      config: { entryId: 'atlassian', clientId: 'commonly-client', authGeneration: 1 },
    });
    const credentialRef = await put(String(row._id), HOSTED_MCP_ACCESS_TOKEN, 'access-token');
    await Integration.updateOne({ _id: row._id }, { $set: { 'config.credentialRef': credentialRef } });
    await ConnectorSecret.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(credentialRef) },
      { $set: { createdAt: new Date(Date.now() - (60 * 60000)) } },
    );

    const swept = await sweep(new Date());

    expect(swept.orphanedSecrets).toBe(0);
    expect(swept.finishedRemovals).toBe(1);
    expect(await Integration.findById(row._id)).toBeNull();
    expect(await ConnectorSecret.findById(credentialRef)).toBeNull();
  });

  // F477, end to end on the real models: the reconciler's sweep, the real
  // grant revoke, the real secret store. Only the clock is chosen.
  const hostedRowWithGrant = async ({ status, revokedAt }) => {
    const owner = new mongoose.Types.ObjectId();
    const row = await Integration.create({
      type: 'hosted-mcp',
      scope: 'user',
      status,
      createdBy: owner,
      ...(revokedAt ? { revokedAt } : {}),
      config: { entryId: 'atlassian', clientId: 'commonly-client', authGeneration: 1 },
    });
    const credentialRef = await put(String(row._id), HOSTED_MCP_ACCESS_TOKEN, 'access-token');
    await Integration.updateOne({ _id: row._id }, { $set: { 'config.credentialRef': credentialRef } });
    const grantId = new mongoose.Types.ObjectId().toString();
    await RoomGrant.create({
      grantId,
      connectionId: String(row._id),
      installationId: `hosted-${String(row._id)}`,
      target: { kind: 'pod', id: new mongoose.Types.ObjectId().toString() },
      tools: ['atlassian.search'],
      writeMode: 'read',
      audience: [String(owner)],
      expiresAt: new Date(Date.now() + (60 * 60000)),
      brokerId: 'hosted-mcp',
      ownerId: String(owner),
    });
    return { row, credentialRef, grantId };
  };

  it('finishes a stopped hosted removal on real queries: its grant ends and its token is swept', async () => {
    const { row, credentialRef, grantId } = await hostedRowWithGrant({
      status: 'disconnected', revokedAt: new Date(Date.now() - (16 * 60000)),
    });

    const swept = await sweep(new Date());

    expect(swept.finishedRemovals).toBe(1);
    expect((await RoomGrant.findOne({ grantId }).lean()).revokedAt).not.toBeNull();
    expect(await ConnectorSecret.findById(credentialRef)).toBeNull();
    expect(await Integration.findById(row._id)).toBeNull();
  });

  it('leaves a row reconnected before the pass whole: its new grant and token survive', async () => {
    const { row, credentialRef, grantId } = await hostedRowWithGrant({
      status: 'disconnected', revokedAt: new Date(Date.now() - (16 * 60000)),
    });
    // The owner reconnects before the pass runs: the publish writes connected
    // and clears revokedAt (routes/hostedMcpConnect.ts), and a new grant is minted.
    await Integration.updateOne(
      { _id: row._id },
      { $set: { status: 'connected' }, $unset: { revokedAt: 1 }, $inc: { 'config.authGeneration': 1 } },
    );

    const swept = await sweep(new Date());

    expect(swept.finishedRemovals).toBe(0);
    expect((await RoomGrant.findOne({ grantId }).lean()).revokedAt).toBeNull();
    expect(await ConnectorSecret.findById(credentialRef)).not.toBeNull();
    const after = await Integration.findById(row._id).lean();
    expect(after.status).toBe('connected');
    expect(after.config.authGeneration).toBe(2);
  });

  it('keeps a Slack projection visible but error-gated when its secret key disappears from the ring', async () => {
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'slack', installedBy: userId, podId });
    const ref = await put(String(installed.integration._id), SLACK_BOT_TOKEN, 'xoxb-secret');
    await Integration.updateOne(
      { _id: installed.integration._id },
      {
        $set: {
          'config.botTokenRef': ref,
          'config.teamId': 'T1',
          'config.chatId': 'D1',
          'config.chatType': 'im',
        },
      },
    );
    process.env.CONNECTOR_SECRET_KEYS = `k2:${Buffer.alloc(32, 2).toString('base64')}`;
    process.env.CONNECTOR_SECRET_ACTIVE_KEY = 'k2';

    const reconciled = await sweep(new Date());
    const integration = await Integration.findById(installed.integration._id);
    const parent = await InstallableInstallation.findById(installed.installation._id);

    expect(reconciled.unavailableConnectorSecretKeys).toBe(1);
    expect(integration.isActive).toBe(true);
    expect(integration.status).toBe('error');
    expect(integration.errorMessage).toMatch(/secret key/i);
    expect(parent.components.every((component) => component.status === 'active')).toBe(true);
  });

  const seedDiscordConnectorWithSecret = async () => {
    const integration = await Integration.create({
      podId: new mongoose.Types.ObjectId(),
      type: 'discord',
      status: 'connected',
      isActive: true,
      createdBy: new mongoose.Types.ObjectId(),
      config: { serverId: 'srv', channelId: 'chan' },
    });
    const ref = await put(
      String(integration._id),
      DISCORD_WEBHOOK_URL,
      'https://discord.com/api/webhooks/1/token',
    );
    await Integration.updateOne(
      { _id: integration._id },
      { $set: { 'config.webhookUrlRef': ref } },
    );
    return { integrationId: integration._id, ref };
  };

  const backdateSecret = async (ref) => {
    const now = new Date();
    await ConnectorSecret.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(ref) },
      { $set: { createdAt: new Date(now.getTime() - (10 * 60_000) - 1) } },
    );
    return now;
  };

  it('keeps a Discord webhook secret past the grace window while its row still points at it', async () => {
    // Blocker 1: the keep-condition was a literal `botTokenRef`
    // pair, so this secret matched neither path, the sweep revoked it ten
    // minutes after the write, and the connector's webhook stopped resolving.
    const { ref } = await seedDiscordConnectorWithSecret();
    const now = await backdateSecret(ref);

    const swept = await sweep(now);

    expect(swept.orphanedSecrets).toBe(0);
    expect(await ConnectorSecret.findById(ref)).not.toBeNull();
  });

  it('names the Discord webhook, not a Slack key, when a Discord secret is unreadable', async () => {
    // Blocker 2: the reason string is written through
    // `userFacingError` and rendered verbatim on the Connectors page, so a
    // Slack-named sentence reached Discord owners.
    const { integrationId, ref } = await seedDiscordConnectorWithSecret();
    process.env.CONNECTOR_SECRET_KEYS = `k2:${Buffer.alloc(32, 2).toString('base64')}`;
    process.env.CONNECTOR_SECRET_ACTIVE_KEY = 'k2';

    const reconciled = await sweep(new Date());
    const integration = await Integration.findById(integrationId);

    expect(reconciled.unavailableConnectorSecretKeys).toBe(1);
    expect(await ConnectorSecret.findById(ref)).not.toBeNull();
    expect(integration.status).toBe('error');
    expect(integration.errorMessage).toBe('Discord connector webhook is unavailable');
    expect(integration.errorMessageUserFacing).toBe(true);
  });

  // TASK-248: a confidential hosted-MCP client's secret is owned by its
  // registration, not by an Integration row. Read only through the Integration
  // paths, the sweep would delete it ten minutes after registration, and every
  // connection that client minted would fail its next refresh.
  const seedDcrRegistrationWithSecret = async (overrides = {}) => {
    const registrationId = new mongoose.Types.ObjectId();
    const ref = await put(String(registrationId), HOSTED_MCP_DCR_CLIENT_SECRET, 'client-secret');
    await HostedMcpDcrRegistration.create({
      _id: registrationId,
      entryId: 'gitlab',
      issuer: 'https://gitlab.com',
      clientId: `client-${registrationId}`,
      redirectUri: 'https://api.example.test/callback',
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretRef: ref,
      current: true,
      ...overrides,
    });
    return { registrationId, ref };
  };

  it('keeps a hosted-MCP client secret past the grace window while its registration names it, retired or not', async () => {
    const current = await seedDcrRegistrationWithSecret();
    const retired = await seedDcrRegistrationWithSecret({ current: false, retiredAt: new Date() });
    await backdateSecret(current.ref);
    const now = await backdateSecret(retired.ref);

    const swept = await sweep(now);

    expect(swept.orphanedSecrets).toBe(0);
    expect(await ConnectorSecret.findById(current.ref)).not.toBeNull();
    expect(await ConnectorSecret.findById(retired.ref)).not.toBeNull();
  });

  it('revokes a hosted-MCP client secret once its registration is refused, gone, or names another', async () => {
    const refused = await seedDcrRegistrationWithSecret({ current: false, refusedAt: new Date() });
    const orphan = await put(new mongoose.Types.ObjectId().toString(), HOSTED_MCP_DCR_CLIENT_SECRET, 'lost');
    const repointed = await seedDcrRegistrationWithSecret({ current: false });
    await HostedMcpDcrRegistration.updateOne({ _id: repointed.registrationId }, { $set: { clientSecretRef: 'other' } });
    await backdateSecret(refused.ref);
    await backdateSecret(orphan);
    const now = await backdateSecret(repointed.ref);

    const swept = await sweep(now);

    expect(swept.orphanedSecrets).toBe(3);
    expect(await ConnectorSecret.findById(refused.ref)).toBeNull();
    expect(await ConnectorSecret.findById(orphan)).toBeNull();
    expect(await ConnectorSecret.findById(repointed.ref)).toBeNull();
  });

  it('keeps a secret whose kind it cannot place instead of deleting the ref it never looked for', async () => {
    // Fail-closed on an unrecognized kind: this build does not know where that
    // ref lives, and "the sweep found no reference" is not evidence that none
    // exists — the reasoning that produced blocker 1 in the first place.
    const integration = await Integration.create({
      podId: new mongoose.Types.ObjectId(),
      type: 'discord',
      status: 'connected',
      isActive: true,
      createdBy: new mongoose.Types.ObjectId(),
      config: { serverId: 'srv', channelId: 'chan' },
    });
    const ref = await put(
      String(integration._id),
      { kind: 'future-credential', provider: 'future' },
      'material',
    );
    const now = await backdateSecret(ref);

    const swept = await sweep(now);

    expect(swept.orphanedSecrets).toBe(0);
    expect(await ConnectorSecret.findById(ref)).not.toBeNull();
  });

  it('completes a stale activating row with its already-active, same-generation projection', async () => {
    const { userId, podId } = ids();
    const result = await install({ installableId: 'telegram', installedBy: userId, podId });
    const installation = await InstallableInstallation.findById(result.installation._id);
    const integration = await Integration.findById(result.integration._id);
    const originalCode = integration.config.connectCode;

    installation.status = 'activating';
    installation.claimId = 'takeover-b';
    installation.claimedAt = new Date(Date.now() - 61_000);
    await installation.save();
    integration.installationClaimId = 'owner-a';
    await integration.save();

    const reconciled = await sweep(new Date());
    const completed = await InstallableInstallation.findById(installation._id);
    const unchanged = await Integration.findById(integration._id);
    expect(reconciled.completed).toBe(1);
    expect(completed.status).toBe('active');
    expect(unchanged.config.connectCode).toBe(originalCode);
  });

  it('does not mistake a hosted-MCP row for the integration an installation owns', async () => {
    // TASK-172 §10 step 6b: the reconciler looks an active installation's own
    // integration up by `installationId` (`:94`), and a hosted-MCP row carries
    // none — the connect route writes type/scope/status/createdBy/config and
    // nothing else. So the row cannot stand in for a connector the installation
    // is missing. That matters because the branch it would take is `continue`:
    // an installation whose channel record vanished would stay `active` with a
    // dead relay, and the sweep would never report it.
    const { userId, podId } = ids();
    const installed = await install({ installableId: 'telegram', installedBy: userId, podId });
    const installationId = String(installed.installation._id);
    await Integration.deleteMany({ _id: installed.integration._id });
    const hosted = await Integration.create({
      type: 'hosted-mcp',
      scope: 'user',
      status: 'connected',
      createdBy: userId,
      config: { entryId: 'notion', intake: 'oauth', credentialRef: 'secret-access-1' },
    });

    const reconciled = await sweep(new Date());

    // The installation IS reported: the lookup did not accept the hosted row.
    const after = await InstallableInstallation.findById(installationId);
    expect(reconciled.staleComponents).toBeGreaterThanOrEqual(1);
    expect(after.status).toBe('error');
    expect(after.errorMessageUserFacing).toBe(true);
    expect(after.components.every((component) => component.status === 'stale')).toBe(true);
    // …and the hosted row is untouched, read raw: not marked, not deactivated,
    // still holding the material a later removal needs.
    const raw = await Integration.collection.findOne({ _id: hosted._id });
    expect(raw.status).toBe('connected');
    expect(raw.config.entryId).toBe('notion');
    expect(raw.config.credentialRef).toBe('secret-access-1');
    // Neither of the two things this sweep can write reaches it: the pause
    // restamp (`config.adminPause`) and the stale-projection clear are both
    // keyed on `installationId`. A raw config is not deep-equal here — the
    // record carries schema defaults — so the absence is asserted by key.
    expect('adminPause' in raw.config).toBe(false);
    expect('providerRevokedAt' in raw.config).toBe(false);
  });
});
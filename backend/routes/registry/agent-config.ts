// Agent configuration update route — extracted from registry.js (GH#112)
// Handles: PATCH /pods/:podId/agents/:name
const express = require('express');
const { logAdminPodAccess, logAdminTokenIssue } = require('../../services/auditService');
const { randomUUID } = require('crypto');
const { isDeepStrictEqual } = require('util');
const auth = require('../../middleware/auth');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentProfile = require('../../models/AgentProfile');
const AgentIdentityService = require('../../services/agentIdentityService');
const Pod = require('../../models/Pod');
const {
  getUserId,
  adminRoleReachesPod,
  isGlobalAdminUser,
  normalizeInstanceId,
  normalizeConfigMap,
  normalizeRuntimeAuthProfiles,
  normalizeSkillEnvEntries,
  userHasPodAccess,
  buildAgentProfileId,
  declaresEnvironment,
  writeMayHaveLanded,
  onlySafeControls,
} = require('./helpers');
const {
  normalizeToolPolicy,
  normalizeContextPolicy,
} = require('./tokens');
const { validateEnvironmentMcpEntries } = require('../../utils/environmentSpecValidation');
const {
  adminKeyCheck,
  adminKeyRefusal,
  goneInstallers,
  heldTokenOnRowRefusal,
  identityHoldsRuntimeToken,
  ownsIdentityCountingPaused,
  ownsRuntimeIdentity,
  relabelIdentityDmRows,
  setIdentityDmRowsStatus,
  setIdentityOlderRowsStatus,
  takeBackInstallation,
  webhookUrlRefusal,
} = require('../../services/runtimeIdentityOwnership');
const { ownershipRefusal } = require('../../services/ownershipRefusal');
const { webhookUrlRegistrationRefusal } = require('../../services/outboundUrlGuard');
const { configWriteRefusal, keepingJoinSource, runtimeKeepingType } = require('../../services/configWriteGuard');

// F355: a request's `config.runtime` names the fields it changes, not the whole
// block. Rebuilding runtime from the request alone let Settings' harness switch
// (`{ runtime: { adapter } }`) erase the seat's webhookUrl, authProfiles,
// skillEnv and reportedCli. The stored block is the base; `null` still deletes
// authProfiles and skillEnv below. An admin moving the seat to another
// runtimeType replaces the block, so it keeps nothing of the old runtime; an
// admin echoing the stored type merges like anyone else.
const typeName = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const requestedRuntimeOver = (requested: any, existingConfig: any, isInstanceAdmin: boolean) => {
  const stored = existingConfig?.runtime;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return requested;
  if (isInstanceAdmin && 'runtimeType' in requested
    && typeName(requested.runtimeType) !== typeName(stored.runtimeType)) return requested;
  return { ...stored, ...requested };
};
const { assertAgentRuntimeMayJoinPod } = require('../../services/outsiderGrantAgentJoinPolicy');
const { withSuppliers } = require('../../services/runtimeSettingSuppliers');
const { runtimeControlRefusal } = require('../../services/runtimeControlValidation');
const { configRunsHere, configRunsInProcess, hostedEngineInEffect, readHostedConfig } = require('../../services/hostedEngine');
const {
  commonlyRunsAgent, HOSTED_AGENT_NO_WEBHOOK, leaveChatsBeforeSelfRun,
} = require('../../services/hostedAgentChats');
const { logInstallRefusal } = require('../../services/installRefusalLog');
const { isHostedInstallation, resumeCapRefusal } = require('../../services/hostedRuntimeService');
const { endKeysOthersMade, podsAgentIsIn } = require('../../services/quietInstallationService');

/** A profile this request was to write changed since it read it (writeProfiles). */
class ProfileChanged extends Error {}

const agentConfigRouter = express.Router();

/**
 * Every field this handler writes, and so every field the installer gate below
 * covers. The gate is deliberately the whole PATCH, not just `config`: the same
 * membership-gated handler writes the AgentProfile (`displayName`, `status`,
 * `instructions`, `persona`, `toolPolicy`, `contextPolicy`, `modelPreferences`)
 * and stores `config.skillSync`. A narrower gate leaves those open.
 */
const HOSTED_ABOUT_MAX = 160;

const INSTALLER_GATED_FIELDS = [
  'about',
  'config',
  'scopes',
  'status',
  'displayName',
  'modelPreferences',
  'instructions',
  'persona',
  'toolPolicy',
  'contextPolicy',
];

/**
 * PATCH /api/registry/pods/:podId/agents/:name
 * Update agent configuration in a pod
 */
agentConfigRouter.patch('/pods/:podId/agents/:name', auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const {
      config,
      scopes,
      status,
      modelPreferences,
      instanceId,
      displayName,
      instructions,
      persona,
      toolPolicy,
      contextPolicy,
      about,
    } = req.body;
    const normalizedToolPolicy = normalizeToolPolicy(toolPolicy);
    const normalizedContextPolicy = normalizeContextPolicy(contextPolicy);
    const normalizedInstanceId = normalizeInstanceId(instanceId);
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const pod = await Pod.findById(podId).lean();
    if (!pod) {
      return res.status(404).json({ error: 'Pod not found' });
    }

    const isCreator = pod.createdBy?.toString() === userId.toString();
    const membership = pod.members?.find((m: any) => {
      if (!m) return false;
      const memberId = m.userId?.toString?.() || m.toString?.();
      return memberId && memberId === userId.toString();
    });

    // On a personal pod the role counts only for a member.
    const isInstanceAdmin = (req.user?.role === 'admin' || await isGlobalAdminUser(userId))
      && adminRoleReachesPod(pod, userId);
    if (!membership && !isCreator && !isInstanceAdmin) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (!membership && !isCreator) await logAdminPodAccess(userId, pod);

    // F659: a profile whose install couldn't take the agent's handover marks
    // stays locked (install.ts, podController, podCurationService). It takes
    // them here, with the same settle an install runs, before this request
    // reads the profiles. A settle that fails leaves it locked, and the check
    // before the first write refuses while this request would write it.
    if (await AgentProfile.exists({ agentId: buildAgentProfileId(name, normalizedInstanceId), handoverBirthLock: true })) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { settleNewAgentProfiles } = require('../../services/ownershipTransferService');
        await settleNewAgentProfiles(undefined, name, normalizedInstanceId);
      } catch (settleError: unknown) {
        console.warn('[agent-config] settling a locked agent profile failed:', (settleError as Error).message);
      }
    }

    // F659: each profile's write time, read before the installer check below.
    // This request writes a profile only while its time is still the one read
    // here and no handover has it marked (writeProfiles). A handover marks
    // every profile, moving its time, before it rewrites who installed the
    // rows, and clears the mark after, moving the time again. So a request
    // that passed the check before that rewrite writes no profile after it,
    // whenever it read, and one that reads after the clear fails the check.
    const profileTimes = new Map<string, number>((await AgentProfile.find(
      { agentId: buildAgentProfileId(name, normalizedInstanceId) },
    ).select('podId updatedAt').lean() as Array<{ podId: unknown; updatedAt?: Date }>)
      .map((profile) => [String(profile.podId), profile.updatedAt ? new Date(profile.updatedAt).getTime() : 0]));

    // F659: the agent's owner and ownership fence, read with the profiles'
    // write times and so before the installer check. A rename lands only
    // while both are still these (renameAgentDisplayName): a handover that
    // finishes between the check and the rename moves the fence and refuses it.
    const identityAsAuthorized = displayName === undefined ? undefined
      : await AgentIdentityService.readIdentityOwnership(name, normalizedInstanceId);
    // The same for the card's sentence, read the way its write finds the agent
    // (setAgentDescription): a handover that finishes between the check and
    // that write keeps the new owner's sentence.
    const descriptionAsAuthorized = about === undefined ? undefined
      : await AgentIdentityService.readDescriptionOwnership(name, normalizedInstanceId);

    const profileAgentId = buildAgentProfileId(name, normalizedInstanceId);
    // Writes these pods' profiles one at a time, each only while its write
    // time is still the one read above (or the one this request's own earlier
    // write left), and stops at the first that changed (ProfileChanged). The
    // profiles written before that stay: they were written while the time
    // still held, so before any handover's rewrite reached them.
    const writeProfiles = async (podIds: unknown[], set: Record<string, unknown>): Promise<void> => {
      for (const id of podIds) {
        const key = String(id);
        const read = profileTimes.get(key);
        if (read === undefined) {
          // No profile when the request read: one made since is another write's.
          // eslint-disable-next-line no-await-in-loop
          if (await AgentProfile.exists({ agentId: profileAgentId, podId: id })) throw new ProfileChanged();
          // eslint-disable-next-line no-continue
          continue;
        }
        const stamp = Math.max(Date.now(), read + 1);
        // eslint-disable-next-line no-await-in-loop
        const written = await AgentProfile.updateOne(
          {
            agentId: profileAgentId,
            podId: id,
            updatedAt: read ? new Date(read) : { $in: [null] },
            $expr: { $lte: [{ $ifNull: ['$handoverMarkedThrough', 0] }, { $ifNull: ['$handoverClearedThrough', 0] }] },
            // Not marked by a handover that hasn't cleared it, and not a new
            // profile that hasn't yet taken the agent's marks (ownershipTransferService).
            handoverBirthLock: { $ne: true },
          },
          { $set: { ...set, updatedAt: new Date(stamp) } },
          { runValidators: true, timestamps: false },
        );
        if (!written.matchedCount) throw new ProfileChanged();
        profileTimes.set(key, stamp);
      }
    };

    const installation = await AgentInstallation.findOne({
      agentName: name.toLowerCase(),
      podId,
      instanceId: normalizedInstanceId,
    });

    // An ended row comes back only through an install, which asks what else
    // stands (its keys, its address, who runs it) and starts it clean.
    if (!installation || installation.status === 'uninstalled') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    // For a non-admin, pod membership is a precondition, not an authority. Changing an installed
    // agent is the installer's or an instance admin's call, because `config`
    // reaches the owner's machine: agentBinding projects `config.environment`
    // to the owner's daemon as the seat's declared spec, so a member who can
    // write it can make that daemon run a declared stdio command and mail the
    // seat's runtime token to a host of their choosing. Measured on 23e00668:
    // a non-owner member PATCHed `config.environment` and got 200.
    const isInstaller = installation.installedBy?.toString?.() === userId.toString();
    // `req.user.role` is only populated on the API-token auth path, so fall
    // back to the stored user. Computed even when the caller IS the installer:
    // the scope below is decided by the ROLE, not by which row they happen to
    // have installed, and deriving it only on the non-installer path would
    // scope the same admin's PATCH differently depending on how they
    // authenticated.
    if (!isInstaller && !isInstanceAdmin) {
      return res.status(403).json({
        error: 'Only the agent installer or an instance admin can change an installed agent',
        code: 'installer_only',
        fields: INSTALLER_GATED_FIELDS.filter((field) => field in req.body),
      });
    }

    if (displayName !== undefined && (typeof displayName !== 'string'
      || !displayName.trim() || displayName.trim().length > 80)) {
      return res.status(400).json({ error: 'Display name must be 1–80 characters' });
    }
    // TASK-780: a hosted agent's description is config.hosted.about, the
    // persona line its system prompt carries. Normalized the way install
    // normalizes it, but refused rather than cut when too long, so the owner
    // never saves a sentence that loses its end.
    const requestedAbout = about === undefined ? undefined
      : typeof about === 'string' ? about.trim().replace(/\s+/g, ' ') : null;
    if (requestedAbout === null || (requestedAbout && requestedAbout.length > HOSTED_ABOUT_MAX)) {
      return res.status(400).json({ code: 'invalid_about',
        error: `Description must be text of at most ${HOSTED_ABOUT_MAX} characters` });
    }
    // Only the native engine reads `about` (hostedNativeRunConfig); a row still
    // on the Durable Object would take the text and never use it, and its
    // migration rewrites config.hosted from the card.
    if (requestedAbout !== undefined && (!isHostedInstallation(installation)
      || hostedEngineInEffect(installation) !== 'native')) {
      return res.status(400).json({ code: 'about_hosted_only',
        error: 'Only a hosted agent on the native engine takes a description here' });
    }
    if (normalizedContextPolicy) {
      const numbers = ['maxTokens', 'compactionThreshold', 'summaryHours'];
      if (numbers.some((key) => normalizedContextPolicy[key] !== undefined
        && (!Number.isInteger(normalizedContextPolicy[key]) || normalizedContextPolicy[key] < 1))
        || (normalizedContextPolicy.maxTokens !== undefined
          && normalizedContextPolicy.compactionThreshold !== undefined
          && normalizedContextPolicy.compactionThreshold > normalizedContextPolicy.maxTokens)
        || ['includeMemory', 'includeSkills', 'includeSummaries'].some((key) => (
          normalizedContextPolicy[key] !== undefined && typeof normalizedContextPolicy[key] !== 'boolean'
        ))) {
        return res.status(400).json({ error: 'Invalid context policy' });
      }
    }
    const requestedSandboxMode = config?.environment?.sandbox?.mode;
    if (requestedSandboxMode !== undefined && !['none', 'workspace', 'read-only', 'bwrap',
      'firejail', 'container', 'managed'].includes(requestedSandboxMode)) {
      return res.status(400).json({ error: 'Invalid sandbox mode' });
    }

    // WRITE-TIME SHAPE CHECK (TASK-071). This route is one of
    // TWO backend writers of `config.environment` (the other is
    // POST /api/registry/install, which checks the same thing), and that field
    // is projected to the owner's daemon as the seat's declared spec — so an
    // entry whose fields contradict its own transport is a stored instruction
    // whose every reader answers differently. Refused here, before any write, rather than
    // reconciled on the read path: a record that says two things is not a
    // record a reader should have to arbitrate.
    //
    // Deliberately only what THIS BODY declares. The merged result is not
    // checked, so a row that already holds a malformed entry stays patchable
    // for its other fields — refusing old records is not this rule's job.
    if (config && typeof config === 'object' && config.environment !== undefined) {
      const environmentErrors = validateEnvironmentMcpEntries(config.environment);
      if (environmentErrors.length) {
        return res.status(400).json({
          error: 'Invalid environment spec',
          code: 'invalid_environment_spec',
          fields: environmentErrors,
        });
      }
    }

    const savedConfig = normalizeConfigMap(installation.config) || {};
    const controlRefusal = await runtimeControlRefusal({ agentName: name.toLowerCase(),
      instanceId: normalizedInstanceId, ownerUserId: String(installation.installedBy),
      config, effectiveHarness: savedConfig.runtime?.adapter });
    if (controlRefusal) return res.status(422).json({ code: 'unsupported_runtime_control', error: controlRefusal });

    // Being this row's installer is not enough to point its push webhook
    // somewhere new. The webhook's replies are posted as the agent identity, so
    // setting or changing `config.runtime.webhookUrl` takes the sole-installer
    // rule the runtime-token routes apply (services/runtimeIdentityOwnership),
    // and an admin theirs, asked below once the rows the write reaches are
    // known. Clearing it, or resending the stored value to the same rows, does not.
    const requestedWebhookUrl = config?.runtime?.webhookUrl;
    // Commonly runs it: its events go nowhere else, whoever asks.
    if (requestedWebhookUrl && await commonlyRunsAgent(name.toLowerCase(), normalizedInstanceId)) {
      return res.status(409).json(HOSTED_AGENT_NO_WEBHOOK);
    }
    const storedWebhookUrl = normalizeConfigMap(installation.config)?.runtime?.webhookUrl;
    if (requestedWebhookUrl && requestedWebhookUrl !== storedWebhookUrl && !isInstanceAdmin) {
      const ownership = await ownsRuntimeIdentity(userId, name.toLowerCase(), normalizedInstanceId);
      if (!ownership.owned) {
        return res.status(403).json(await ownershipRefusal(ownership.failure, webhookUrlRefusal, name, userId));
      }
    }

    const applyInstallationSettings = (targetInstallation: any) => {
      if (!targetInstallation) return;
      if (config) {
        const existingConfig = normalizeConfigMap(targetInstallation.config) || {};
        const nextConfig = keepingJoinSource({ ...existingConfig, ...config }, existingConfig);
        // Preserve MCP, workspace and sandbox values when the Settings model
        // editor changes a model/effort/adapter control.
        const environmentControls = config.environment;
        if (onlySafeControls(environmentControls)) {
          nextConfig.environment = { ...(existingConfig.environment || {}), ...environmentControls,
            ...(environmentControls.sandbox ? { sandbox: {
              ...(existingConfig.environment?.sandbox || {}), ...environmentControls.sandbox,
            } } : {}) };
        }
        if (config.runtime && typeof config.runtime === 'object') {
          nextConfig.runtime = runtimeKeepingType(requestedRuntimeOver(config.runtime, existingConfig, isInstanceAdmin),
            existingConfig, { mayChangeType: isInstanceAdmin });
        }
        if (nextConfig.runtime && typeof nextConfig.runtime === 'object') {
          const runtimeConfig = { ...nextConfig.runtime };
          const normalizedAuthProfiles = normalizeRuntimeAuthProfiles(runtimeConfig.authProfiles);
          if (normalizedAuthProfiles) {
            runtimeConfig.authProfiles = normalizedAuthProfiles;
          } else if (runtimeConfig.authProfiles === null) {
            delete runtimeConfig.authProfiles;
          }
          const normalizedSkillEnv = normalizeSkillEnvEntries(runtimeConfig.skillEnv);
          if (normalizedSkillEnv) {
            runtimeConfig.skillEnv = normalizedSkillEnv;
          } else if (runtimeConfig.skillEnv === null) {
            delete runtimeConfig.skillEnv;
          }
          nextConfig.runtime = runtimeConfig;
        }
        targetInstallation.config = new Map(Object.entries(withSuppliers(existingConfig, nextConfig, userId)));
      }
      if (scopes) {
        targetInstallation.scopes = scopes;
      }
      if (status && ['active', 'paused'].includes(status)) {
        targetInstallation.status = status;
      }
      if (displayName) {
        targetInstallation.displayName = displayName;
      }
      // Written past configWriteRefusal, which keeps a client's `config.hosted`
      // out: only `about` changes, and the engine record stays as stored.
      if (requestedAbout !== undefined) {
        const { about: _previous, ...hosted } = readHostedConfig(targetInstallation);
        const existing = normalizeConfigMap(targetInstallation.config) || {};
        targetInstallation.config = new Map(Object.entries({
          ...existing, hosted: { ...hosted, ...(requestedAbout ? { about: requestedAbout } : {}) },
        }));
      }
    };

    const peerInstallations = await AgentInstallation.find({
      agentName: name.toLowerCase(),
      instanceId: normalizedInstanceId,
      status: { $ne: 'uninstalled' },
    });
    // A display name belongs to the portable User principal. Check every
    // installed projection, including paused ones: runtime-token ownership
    // intentionally looks only at active rows and would reject a paused seat
    // even when this caller is its sole installer. A DM's row isn't an
    // installation here either (services/runtimeIdentityOwnership).
    if (displayName !== undefined && !isInstanceAdmin) {
      const ownership = await ownsIdentityCountingPaused(userId, name.toLowerCase(), normalizedInstanceId);
      if (!ownership.owned) {
        return res.status(403).json({
          code: ownership.failure,
          error: 'Only the sole installer or an instance admin can rename this agent identity',
        });
      }
    }

    const peerByPod = new Map(
      peerInstallations.map((entry: any) => [entry.podId?.toString?.() || '', entry]),
    );
    if (!peerByPod.has(podId.toString())) {
      peerByPod.set(podId.toString(), installation);
    }

    let accessiblePodIds = [podId.toString()];
    const dmPeerPodIds = new Set<string>();
    let podsByRole: any[] = [];
    if (peerByPod.size > 1) {
      const peerPodIds = Array.from(peerByPod.keys()).filter(Boolean);
      const peerPods = await Pod.find({ _id: { $in: peerPodIds } })
        .select('_id members createdBy type publicRead')
        .lean();
      peerPods.filter((entry: any) => AgentIdentityService.DM_POD_TYPES_GUARD?.has(String(entry.type)))
        .forEach((entry: any) => dmPeerPodIds.add(entry._id.toString()));
      podsByRole = isInstanceAdmin ? peerPods.filter((entry: any) => !userHasPodAccess(entry, userId)) : [];
      accessiblePodIds = peerPods
        // The fan-out reaches a personal pod only for a member.
        .filter((entry: any) => (isInstanceAdmin && adminRoleReachesPod(entry, userId))
          || userHasPodAccess(entry, userId))
        .map((entry: any) => entry._id.toString());
      if (!accessiblePodIds.includes(podId.toString())) {
        accessiblePodIds.push(podId.toString());
      }
    }

    const accessiblePodSet = new Set(accessiblePodIds);
    const accessibleInstallations: any[] = Array.from(peerByPod.entries())
      .filter(([entryPodId]: any[]) => accessiblePodSet.has(entryPodId))
      .map(([, entry]: any[]) => entry);

    // The fan-out reaches this agent's installations in OTHER pods, and those
    // rows have their own installers. Installing the seat here is not authority
    // over someone else's row there, so an installer who is not an admin only
    // writes the rows they installed — while an INSTANCE ADMIN keeps the
    // instance-wide reach whether or not they are also this row's installer:
    // authority is a role, not a coincidence of which row they created.
    const ownsInstallation = (entry: any) => entry?.installedBy?.toString?.() === userId.toString();
    const installationsToUpdate: any[] = isInstanceAdmin
      ? accessibleInstallations
      : accessibleInstallations.filter(ownsInstallation);
    // A new or changed URL must be https, admins included. A row already
    // holding this exact URL is exempt so one registered over http stays
    // patchable until TASK-303's census decides those rows. Checked against
    // every row the write reaches, not only this pod's: resending this row's
    // http URL would otherwise copy it onto a peer row that holds an https one.
    const webhookUrlChangesARow = requestedWebhookUrl && installationsToUpdate.some(
      (entry: any) => normalizeConfigMap(entry.config)?.runtime?.webhookUrl !== requestedWebhookUrl,
    );
    // What a declared environment runs on the owner's machine can read the
    // agent's key there, so an admin needs the key rule to write one as well.
    // Asked of every row the write reaches: this row's own value would
    // otherwise be copied onto somebody else's row unasked.
    const environmentChangesARow = declaresEnvironment(config?.environment) && installationsToUpdate.some(
      (entry: any) => !isDeepStrictEqual(normalizeConfigMap(entry.config)?.environment, config.environment),
    );
    const asksKeyRule = isInstanceAdmin && (webhookUrlChangesARow || environmentChangesARow);
    let keyNotTheirs = false;
    if (asksKeyRule) {
      const check = await adminKeyCheck(userId, name.toLowerCase(), normalizedInstanceId);
      if (!check.allowed) return res.status(403).json({ code: check.failure, error: adminKeyRefusal[check.failure] });
      keyNotTheirs = !check.owner;
    }
    if (webhookUrlChangesARow) {
      const schemeRefusal = webhookUrlRegistrationRefusal(requestedWebhookUrl);
      if (schemeRefusal) return res.status(400).json({ code: 'webhook_url_refused', error: schemeRefusal });
    }
    // The runtime a row would have once saved (applyInstallationSettings).
    const runtimeAfter = (entry: any) => {
      const stored = normalizeConfigMap(entry.config) || {};
      return { runtime: runtimeKeepingType(requestedRuntimeOver(config.runtime, stored, isInstanceAdmin), stored,
        { mayChangeType: isInstanceAdmin }) };
    };
    // Nor does one this write would have Commonly run take an address with it.
    if (requestedWebhookUrl && installationsToUpdate.some((entry: any) => configRunsHere(runtimeAfter(entry)))) {
      return res.status(409).json(HOSTED_AGENT_NO_WEBHOOK);
    }
    // A rename changes the portable User label seen in every pod. Refuse it
    // unless the same request will update every non-uninstalled projection. A
    // DM's row is its opener's, so only its label moves, once this write goes
    // through (relabelIdentityDmRows).
    const renameLeavesARow = Array.from(peerByPod.entries()).some(
      ([entryPodId, entry]: any[]) => !dmPeerPodIds.has(entryPodId) && !installationsToUpdate.includes(entry),
    );
    if (displayName !== undefined && renameLeavesARow) {
      return res.status(409).json({
        code: 'identity_rename_scope_incomplete',
        error: 'This identity has installations outside your writable pods',
      });
    }
    const writablePodIds = Array.from(new Set(
      installationsToUpdate
        .map((entry: any) => entry.podId?.toString?.() || '')
        .filter(Boolean),
    ));

    // The runtime type, what Commonly's compute does for an agent it runs, and
    // the kernel's own records are not this route's to change
    // (services/configWriteGuard.ts). Checked against every row the write
    // would reach, before any of them is saved.
    const writeRefusal = configWriteRefusal({
      requested: config,
      targets: installationsToUpdate.map((entry: any) => entry.config),
      isInstanceAdmin,
    });
    if (writeRefusal) {
      const { status: refusalStatus, ...refusalBody } = writeRefusal;
      return res.status(refusalStatus).json(refusalBody);
    }
    // Every row the description reaches must take it, decided before any is
    // saved: a row that skipped it while the shared card changed would leave
    // the card and that agent's prompt saying different things.
    const takesAbout = (entry: any) => isHostedInstallation(entry) && hostedEngineInEffect(entry) === 'native';
    if (requestedAbout !== undefined && !installationsToUpdate.every(takesAbout)) {
      return res.status(400).json({ code: 'about_hosted_only',
        error: 'Every installation this write reaches must be a hosted agent on the native engine' });
    }
    // An installation can show a different label from its bot User, and a pod
    // lists every installer's card side by side. Guard every active card in
    // each pod the rename reaches, whoever installed it, plus every card the
    // affected installers hold elsewhere, before renaming the shared identity.
    if (displayName !== undefined) {
      const requestedName = displayName.trim().toLowerCase();
      const installerIds = Array.from(new Set(installationsToUpdate
        .map((entry: any) => entry.installedBy?.toString?.())
        .filter(Boolean)));
      const ownerInstallations = await AgentInstallation.find({
        $or: [{ podId: { $in: [...writablePodIds, ...dmPeerPodIds] } }, { installedBy: { $in: installerIds } }],
        status: 'active',
      });
      const nameTaken = ownerInstallations.some((entry: any) => (
        !(entry.agentName === name.toLowerCase()
          && (entry.instanceId || 'default') === normalizedInstanceId)
        && String(entry.displayName || entry.agentName || '').trim().toLowerCase() === requestedName
      ));
      if (nameTaken) {
        return res.status(409).json({
          code: 'agent_display_name_taken',
          error: 'Another agent already uses this name',
        });
      }
    }
    // The other private pods this change reaches by the admin role alone.
    const reached = new Set(installationsToUpdate.map((entry: any) => String(entry.podId)));
    await Promise.all(podsByRole.filter((entry: any) => reached.has(String(entry._id)))
      .map((entry: any) => logAdminPodAccess(userId, entry)));
    // Decide for every fan-out target before saving any row. A runtime object
    // without runtimeType also removes an existing native declaration here.
    if (config?.runtime !== undefined || status === 'active') {
      try {
        for (const targetInstallation of installationsToUpdate) {
          const stored = normalizeConfigMap(targetInstallation.config) || {};
          const runtime = config?.runtime !== undefined ? config.runtime : stored.runtime;
          // eslint-disable-next-line no-await-in-loop
          await assertAgentRuntimeMayJoinPod(
            targetInstallation.podId, runtime?.runtimeType,
            hostedEngineInEffect({ config: stored }),
          );
        }
      } catch (joinError: any) {
        if (joinError?.code === 'outsider_grant_non_native_agent_join') {
          return res.status(403).json({ code: joinError.code, message: joinError.message });
        }
        throw joinError;
      }
    }

    // One runtime per agent identity (services/runtimeIdentityOwnership), asked
    // for each row this write puts in service in process, and again once saved.
    const entersInProcess = (entry: any) => {
      const stored = normalizeConfigMap(entry.config) || {};
      const requested = config?.runtime;
      const runtime = requested && typeof requested === 'object'
        ? runtimeKeepingType(requestedRuntimeOver(requested, stored, isInstanceAdmin), stored,
          { mayChangeType: isInstanceAdmin })
        : (requested === undefined ? stored.runtime : requested);
      if (!configRunsInProcess({ ...stored, runtime })) return false;
      return !configRunsInProcess(stored) || (status === 'active' && entry.status !== 'active');
    };
    const rowsEntering = installationsToUpdate.filter(entersInProcess);
    const holdsToken = () => identityHoldsRuntimeToken(name.toLowerCase(), normalizedInstanceId);
    const refuseTokenHeld = async () => {
      const agentName = name.toLowerCase();
      const mayRevoke = isInstanceAdmin
        || (await ownsIdentityCountingPaused(userId, agentName, normalizedInstanceId)).owned;
      return res.status(409).json(heldTokenOnRowRefusal({
        podId: String(podId), agentName, instanceId: normalizedInstanceId, mayRevoke,
      }));
    };
    if (rowsEntering.length && await holdsToken()) {
      return refuseTokenHeld();
    }
    // F659: an undo lands only on a row still as this write left it: the same
    // installer, ownership fence and install generation. A handover's cutover
    // (which moves the fence and the installer) or a reinstall since stands.
    const asThisWriteLeftIt = (previous: any) => ({
      installedBy: { $eq: previous.installedBy },
      ownershipFence: previous.ownershipFence ?? { $in: [null] },
      installGeneration: previous.installGeneration ? previous.installGeneration : { $in: [null, 0] },
    });
    // Each undo also keeps what a later write changed since this one saved
    // the row (the saved row is `asLeft`), unless that would leave the row
    // running in process beside a key (takeBackInstallation).
    const takeBack = (rows: any[]) => Promise.all(rows.map(({ key, previous, entry }: any) => (
      takeBackInstallation(key, previous, asThisWriteLeftIt(previous), entry.toObject()))));
    const rowsToRestore = rowsEntering.map((entry: any) => ({
      key: { agentName: entry.agentName, podId: entry.podId, instanceId: entry.instanceId },
      previous: entry.toObject(),
      entry,
    }));
    const rowsUnderKeyRule = !asksKeyRule ? [] : installationsToUpdate.map((entry: any) => ({
      key: { agentName: entry.agentName, podId: entry.podId, instanceId: entry.instanceId },
      previous: entry.toObject(),
      entry,
    }));
    // The key rule again, as the key routes ask it once a key is made:
    // somebody else can have taken the agent up since the first check. Every
    // row goes back, also when the question can't be answered.
    const takeBackUnlessTheirs = async () => {
      const stillTheirs = await adminKeyCheck(userId, name.toLowerCase(), normalizedInstanceId)
        .catch((error: unknown) => ({ allowed: false as const, error }));
      if (stillTheirs.allowed) return null;
      await takeBack(rowsUnderKeyRule);
      return stillTheirs;
    };
    const rowsAsked = status !== 'active' ? [] : installationsToUpdate
      .filter((entry: any) => entry.status !== 'active')
      .map((entry: any) => ({
        key: { agentName: entry.agentName, podId: entry.podId, instanceId: entry.instanceId },
        previous: entry.toObject(),
      }));
    // A row whose installer is gone stays paused. The key rule skips such a
    // row (runtimeIdentityOwnership), so the owner may hold the agent's key
    // by now, and a resume would put that pod in the key's reach.
    const goneOf = async (rows: any[]) => {
      if (!rows.length) return [];
      const gone = await goneInstallers(rows.map(({ previous }: any) => previous.installedBy));
      return rows.filter(({ previous }: any) => gone.has(String(previous.installedBy)));
    };
    // Puts a resumed row back to the status it had, and touches nothing else:
    // another write may have changed its settings since this one saved, and
    // that write stands. Only while the row is still active and as this write
    // left it, so a reinstall since (even by the same installer) isn't paused,
    // and only while it still carries this request's resumeOp (set by the save
    // below), so a resume another request saved since stands. It waits for
    // every put-back to settle before it rejects, so no error goes out while a
    // put-back is still in flight. It rejects with the first failure, which
    // its caller logs, and logs every other failure here.
    const resumeOp = randomUUID();
    const pauseAgain = async (rows: any[]) => {
      const settled = await Promise.allSettled(rows.map(({ previous }: any) => AgentInstallation.updateOne(
        { _id: { $eq: previous._id }, status: 'active', resumeOp: { $eq: resumeOp }, ...asThisWriteLeftIt(previous) },
        { $set: { status: previous.status } },
      )));
      const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      failures.slice(1).forEach((result) => {
        console.error('[agent-config] another put-back of a resumed row failed:', (result.reason as Error)?.message);
      });
      if (failures.length) throw failures[0].reason;
    };
    const installerGone = {
      code: 'installer_gone',
      error: 'The person who added this agent to this pod has deleted their account or is deleting it, so it can\'t be resumed here.',
    };
    // Refused when it is this pod's own row. Another pod's row that an admin's
    // write reaches keeps its status and takes the rest of the write, so
    // resuming the agent here isn't blocked by a pod whose installer left.
    const goneBefore = await goneOf(rowsAsked);
    if (goneBefore.some(({ previous }: any) => String(previous.podId) === String(podId))) {
      return res.status(409).json(installerGone);
    }
    // A quiet row in another pod keeps its status too once a person has taken
    // the agent out of that pod: resuming the agent here must not put it back.
    const quietElsewhere = !status ? [] : installationsToUpdate.filter((entry: any) => (
      entry.status === 'stale' && String(entry.podId) !== String(podId)));
    const stillIn = quietElsewhere.length
      ? await podsAgentIsIn(name.toLowerCase(), normalizedInstanceId, quietElsewhere.map((entry: any) => entry.podId))
      : new Set<string>();
    const rowsKept = [
      ...goneBefore.map(({ previous }: any) => previous),
      ...quietElsewhere.filter((entry: any) => !stillIn.has(String(entry.podId))),
    ];
    const keptPaused = new Set(rowsKept.map((row: any) => String(row._id)));
    const keptPausedPodIds = new Set(rowsKept.map((row: any) => String(row.podId)));
    const rowsResuming = rowsAsked.filter(({ previous }: any) => !keptPaused.has(String(previous._id)));
    const resumingIds = new Set<string>(rowsResuming.map(({ previous }: any) => String(previous._id)));
    // The hosted cap counts only the rows that will resume: a row kept paused
    // above (its installer is gone) can't fill a cap that holds this pod back.
    if (status === 'active') {
      const installers = new Set<string>(installationsToUpdate
        .filter((entry: any) => isHostedInstallation(entry) && entry.status !== 'active'
          && !keptPaused.has(String(entry._id)))
        .map((entry: any) => String(entry.installedBy)));
      for (const installer of installers) {
        // eslint-disable-next-line no-await-in-loop
        const refusal = await resumeCapRefusal(installer, name.toLowerCase(), normalizedInstanceId);
        if (refusal) {
          logInstallRefusal('registry.resume', 'hosted_cap_reached', {
            userId: installer, agentName: name.toLowerCase(), instanceId: normalizedInstanceId, used: refusal.used, cap: refusal.cap,
          });
          return res.status(403).json(refusal);
        }
      }
    }

    // F659: a request that writes profiles asks, before it writes anything,
    // whether every profile it read is still as it read it and not marked by
    // a handover under way (writeProfiles' own condition). A handover that
    // has rewritten who installed the rows but not yet cleared the mark lets
    // the new installer pass the installer check; this refuses them here, with
    // nothing saved, rather than at the profile writes after the rows are
    // saved. Retrying once the handover clears the mark goes through.
    const writesProfiles = Boolean(status || modelPreferences) || displayName !== undefined
      || instructions !== undefined || persona !== undefined
      || normalizedToolPolicy !== null || normalizedContextPolicy !== null;
    // Only the profiles this request can write: its writable pods', and the
    // identity's DMs' when it renames or pauses or resumes the agent. Another
    // installer's pod, or one this caller can't reach, never holds it up.
    const writesDmProfiles = displayName !== undefined || status === 'active' || status === 'paused';
    const dmProfilePods = writesDmProfiles && profileTimes.size
      ? new Set((await Pod.find({
        _id: { $in: [...profileTimes.keys()] }, type: { $in: [...(AgentIdentityService.DM_POD_TYPES_GUARD || [])] },
      }).select('_id').lean()).map((entry: any) => String(entry._id)))
      : new Set<string>();
    const writablePods = new Set(writablePodIds.map(String));
    // A pod whose row keeps its status (its installer is gone) has its profile
    // written only when the request writes more than the status, so a resume
    // alone neither checks nor waits on it.
    const writesMoreThanStatus = Boolean(modelPreferences) || displayName !== undefined
      || instructions !== undefined || persona !== undefined
      || normalizedToolPolicy !== null || normalizedContextPolicy !== null;
    const checkedProfiles = [...profileTimes].filter(([pod]) => dmProfilePods.has(pod)
      || (writablePods.has(pod) && (writesMoreThanStatus || !keptPausedPodIds.has(pod))));
    if (writesProfiles && checkedProfiles.length) {
      const asRead = await AgentProfile.countDocuments({
        agentId: profileAgentId,
        $or: checkedProfiles.map(([pod, time]) => ({ podId: pod, updatedAt: time ? new Date(time) : { $in: [null] } })),
        $expr: { $lte: [{ $ifNull: ['$handoverMarkedThrough', 0] }, { $ifNull: ['$handoverClearedThrough', 0] }] },
        handoverBirthLock: { $ne: true },
      });
      if (asRead !== checkedProfiles.length) {
        return res.status(409).json({
          code: 'installation_changed',
          error: 'This agent changed hands or its settings changed while saving. Reload and try again.',
        });
      }
    }

    // The User row is the name source for chat and the pod roster. An explicit
    // rename must update that portable identity, not only per-pod projections.
    let renamedIdentity;
    try {
      renamedIdentity = displayName === undefined ? undefined
        : await AgentIdentityService.renameAgentDisplayName(name, normalizedInstanceId, displayName.trim(), identityAsAuthorized);
    } catch (renameError: any) {
      if (renameError?.code === 'agent_display_name_taken') {
        return res.status(409).json({ code: renameError.code, error: renameError.message });
      }
      if (renameError?.code === 'agent_identity_changed') {
        return res.status(409).json({
          code: 'installation_changed',
          error: 'This agent changed hands while saving. Reload and try again.',
        });
      }
      throw renameError;
    }
    if (renamedIdentity === null) {
      return res.status(404).json({ error: 'Agent identity not found' });
    }
    // An agent Commonly ran that this write hands to a runtime or an address of
    // its owner's first leaves the direct chats its owner isn't in. If that
    // fails no row is saved. Asked after the rename, so a save refused for its
    // name ends no chat.
    const leavesOurRuntime = (entry: any) => (
      configRunsHere(normalizeConfigMap(entry.config) || {}) && !configRunsHere(runtimeAfter(entry))
    );
    if (webhookUrlChangesARow || (config?.runtime && installationsToUpdate.some(leavesOurRuntime))) {
      await leaveChatsBeforeSelfRun(name.toLowerCase(), normalizedInstanceId, installation.installedBy);
    }
    const effectiveDisplayName = renamedIdentity?.displayName;
    // Before the rows are active, so no call reaches them with a key that ends here.
    // Pausing a quiet row counts too: a resume or an install later finds it paused
    // and can't tell that it was quiet.
    const quietInstallers = new Set<string>(!['active', 'paused'].includes(status) ? [] : installationsToUpdate
      .filter((entry: any) => entry.status === 'stale' && !keptPaused.has(String(entry._id)))
      .map((entry: any) => String(entry.installedBy)));
    for (const installer of quietInstallers) {
      // eslint-disable-next-line no-await-in-loop
      await endKeysOthersMade(name.toLowerCase(), normalizedInstanceId, installer);
    }
    try {
      // A save that fails partway puts back every row this request resumed
      // before the error goes on: those rows skipped the late installer check
      // below, and a retry sees them paused and asks again. That includes a
      // save that applied but lost its answer, so it goes by resumeOp, not by
      // which saves answered: a row this request never stamped can't match,
      // and a resume another request saved since carries that request's id
      // and stands. The rows that entered in process go back only once saved.
      const savedIds = new Set<string>();
      let answerLost = false;
      try {
        for (const targetInstallation of installationsToUpdate) {
          const statusBefore = targetInstallation.status;
          // F659: the save lands only on the row as it was read. A handover's
          // cutover moves the row's ownership fence in the same write that
          // clears the last owner's runtime settings, and then who installed
          // it, so a settings save read before it can't put those settings
          // back. The new installer's edits read the row after it. A save by
          // the last owner that reads the row between the two still lands,
          // and the installer rewrite clears its settings again. The install
          // generation too: an uninstall and reinstall since (even by the
          // same installer) is a new row, and the undo writes below match
          // only the generation read, so a save that landed on it could
          // never be taken back.
          // A resume lands only on a row still paused as read. Two resumes of
          // one row would otherwise both save it, the second overwriting the
          // first's resumeOp, and the first's undo would then put back its
          // older rows but not this one. The second answers 409 instead, and
          // the first request's id stays on every row it resumed.
          targetInstallation.$where = {
            ...(targetInstallation.$where || {}),
            ...asThisWriteLeftIt(targetInstallation),
            ...(resumingIds.has(String(targetInstallation._id)) ? { status: { $eq: statusBefore } } : {}),
          };
          applyInstallationSettings(targetInstallation);
          if (keptPaused.has(String(targetInstallation._id))) targetInstallation.status = statusBefore;
          // A row this request resumes carries its id, saved with the status.
          if (resumingIds.has(String(targetInstallation._id))) targetInstallation.resumeOp = resumeOp;
          if (effectiveDisplayName) targetInstallation.displayName = effectiveDisplayName;
          // eslint-disable-next-line no-await-in-loop
          await targetInstallation.save();
          savedIds.add(String(targetInstallation._id));
        }
      } catch (saveError: any) {
        // The rows this request saved into process go back too: the token
        // question is asked again only once every row has saved, so a row
        // saved before the failure would otherwise stay in process beside a
        // key minted since. Each undo lands only on a row as this write left it.
        const enteredHere = rowsToRestore.filter(({ previous }: any) => savedIds.has(String(previous._id)));
        await Promise.allSettled([takeBack(enteredHere), pauseAgain(rowsResuming)]).then((settled) => settled.forEach((result) => {
          if (result.status === 'rejected') {
            console.error('[agent-config] putting rows back after a failed save failed:', (result.reason as Error)?.message);
          }
        }));
        answerLost = writeMayHaveLanded(saveError);
        // Rows this request saved, or may have, are under the key rule all the
        // same. The save's own error goes on.
        if (asksKeyRule && (savedIds.size || answerLost)) {
          await takeBackUnlessTheirs().catch((undoError: unknown) => {
            console.error('[agent-config] putting back settings under the key rule failed:', (undoError as Error)?.message);
          });
        }
        // Mongoose reports a save whose filter no longer matches as either name.
        if (['DocumentNotFoundError', 'VersionError'].includes(saveError?.name)) {
          return res.status(409).json({
            code: 'installation_changed',
            error: 'This agent was changed elsewhere while saving. Reload and try again.',
          });
        }
        throw saveError;
      } finally {
        // Logged once a row holds the change, or may: a save can apply and
        // lose its answer.
        if (keyNotTheirs && (savedIds.size || answerLost)) await logAdminTokenIssue(userId, name.toLowerCase(), normalizedInstanceId);
      }
      if (asksKeyRule) {
        const refused = await takeBackUnlessTheirs();
        if (refused) {
          if ('error' in refused) throw refused.error;
          return res.status(409).json({
            code: 'mint_authority_lost', error: 'This agent changed hands while its settings were being saved. Reload and try again.',
          });
        }
      }
      // When the token question can't be answered once saved, the rows that
      // entered in process go back as they were, and every row this request
      // resumed goes back to how it stood, before the error goes on: the row
      // wasn't shown to be allowed in process, and the late installer check
      // below never ran.
      let heldAfterSave = false;
      if (rowsToRestore.length) {
        try {
          heldAfterSave = await holdsToken();
        } catch (lookupError) {
          // Both run whatever the other does, and the lookup's error is the one that goes on.
          await Promise.allSettled([
            takeBack(rowsToRestore),
            pauseAgain(rowsResuming),
          ]).then((settled) => settled.forEach((result) => {
            if (result.status === 'rejected') {
              console.error('[agent-config] could not put rows back after the token check failed:', (result.reason as Error)?.message);
            }
          }));
          throw lookupError;
        }
      }
      if (heldAfterSave) {
        await takeBack(rowsToRestore);
        return refuseTokenHeld();
      }
      // Asked again once saved: a resume already under way when the
      // installer's deletion became final is taken back. When the question
      // can't be answered, every row this request resumed goes back to how it
      // stood before the error goes on, so a failed lookup never leaves a gone
      // installer's row active (a retry sees it paused and asks again).
      let late;
      try {
        late = await goneOf(rowsResuming);
      } catch (lookupError) {
        // A put-back that fails is logged, and the lookup's error is the one that goes on.
        await pauseAgain(rowsResuming).catch((pauseError: Error) => {
          console.error('[agent-config] could not pause resumed rows after the installer check failed:', pauseError?.message);
        });
        throw lookupError;
      }
      if (late.length) {
        await pauseAgain(late);
        return res.status(409).json(installerGone);
      }
      // The rows above are read by the exact id, so an older row of this agent
      // in the same pod would stay active and keep answering there. The older
      // rows follow their pod's own row: a resume leaves out a pod whose own
      // row stayed paused because its installer left. In the pods it reaches,
      // an older row whose own installer is gone stays paused too (rowMayResume).
      if (status === 'active' || status === 'paused') {
        const olderRowPodIds = status === 'active'
          ? writablePodIds.filter((id) => !keptPausedPodIds.has(String(id)))
          : writablePodIds;
        try {
          await setIdentityOlderRowsStatus(name.toLowerCase(), normalizedInstanceId, status, olderRowPodIds,
            isInstanceAdmin ? undefined : userId);
        } catch (olderRowsError) {
          // A resume whose older rows can't be settled goes back as a whole:
          // the older rows it moved are paused again by then, and the rows
          // this request resumed follow, before the error goes on. Left
          // running alone, the agent's own row would decide its pod's
          // settings, work-sharing consent among them, in place of an older
          // row holding the owner's latest choice. Only statuses go back, as
          // for the late installer check above: the saved settings, a rename
          // and rows that entered in process stay as saved.
          if (status === 'active') {
            await pauseAgain(rowsResuming).catch((pauseError: Error) => {
              console.error('[agent-config] could not pause resumed rows after the older rows failed:', pauseError?.message);
            });
          }
          throw olderRowsError;
        }
      }
      if (effectiveDisplayName) {
        const dmPodIds = await relabelIdentityDmRows(name.toLowerCase(), normalizedInstanceId, effectiveDisplayName);
        if (dmPodIds.length) {
          await writeProfiles(dmPodIds, { name: effectiveDisplayName });
        }
      }
      // A DM's row is its opener's, so the save above skipped it, and pausing an
      // agent means everywhere. Only whoever owns the agent can say that.
      if (status === 'active' || status === 'paused') {
        const ownership = isInstanceAdmin
          ? { owned: true }
          : await ownsIdentityCountingPaused(userId, name.toLowerCase(), normalizedInstanceId);
        // One of several owners can't speak for the agent, but a room on their
        // line is theirs to pay for: their pause or resume reaches those rooms
        // and no others (someone who put the platform's own agent in their pod
        // included), or a paused owner keeps paying and a resumed room
        // never wakes.
        const coOwner = ['another_installer', 'held_before', 'platform_agent'].includes(ownership.failure as string)
          && installationsToUpdate.length > 0;
        let dmPodIds: unknown[] = [];
        if (ownership.owned) {
          dmPodIds = await setIdentityDmRowsStatus(name.toLowerCase(), normalizedInstanceId, status);
        } else if (coOwner) {
          dmPodIds = await setIdentityDmRowsStatus(name.toLowerCase(), normalizedInstanceId, status, userId);
        }
        if (dmPodIds.length) {
          await writeProfiles(dmPodIds, { status });
        }
      }
      // The card's sentence is the shared User's, so it follows only when this
      // write reached every installation of the identity, as a rename must.
      if (requestedAbout !== undefined && installationsToUpdate.length === peerByPod.size) {
        try {
          await AgentIdentityService.setAgentDescription(name, normalizedInstanceId, requestedAbout, descriptionAsAuthorized);
        } catch (aboutError: any) {
          if (aboutError?.code !== 'agent_identity_changed') throw aboutError;
          return res.status(409).json({
            code: 'installation_changed',
            error: 'This agent changed hands while saving. Reload and try again.',
          });
        }
      }

      if (
        status
        || modelPreferences
        || displayName
        || instructions !== undefined
        || persona !== undefined
        || normalizedToolPolicy !== null
        || normalizedContextPolicy !== null
      ) {
        const updates: any = {};
        if (status) updates.status = status;
        if (modelPreferences) updates.modelPreferences = modelPreferences;
        if (effectiveDisplayName) updates.name = effectiveDisplayName;
        if (instructions !== undefined) updates.instructions = instructions;
        if (persona !== undefined) updates.persona = persona;
        if (normalizedToolPolicy !== null) updates.toolPolicy = normalizedToolPolicy;
        if (normalizedContextPolicy !== null) updates.contextPolicy = normalizedContextPolicy;
        // F659: the profiles are another collection, so the save's filter
        // doesn't reach them. Asked again just before they're written: a
        // handover that moved a row this request saved (its installer or
        // fence), or a reinstall since, leaves the profiles to whoever holds
        // the rows now. The race between this read and the writes below is
        // closed by writeProfiles: the handover's mark and clear around its
        // rewrite (docs/architecture/ownership-transfer.md).
        if (installationsToUpdate.length) {
          const unchanged = await AgentInstallation.countDocuments({
            $or: installationsToUpdate.map((entry: any) => ({ _id: { $eq: entry._id }, ...asThisWriteLeftIt(entry) })),
          });
          if (unchanged !== installationsToUpdate.length) {
            return res.status(409).json({
              code: 'installation_changed',
              error: 'This agent changed hands or was reinstalled while saving. Reload and try again.',
            });
          }
        }
        // A pod whose row kept its status gets the rest of the write.
        const { status: statusUpdate, ...otherUpdates } = updates;
        const statusPodIds = statusUpdate === undefined ? writablePodIds
          : writablePodIds.filter((id) => !keptPausedPodIds.has(String(id)));
        await writeProfiles(statusPodIds, updates);
        const keptPodIds = writablePodIds.filter((id) => !statusPodIds.includes(id));
        if (keptPodIds.length && Object.keys(otherUpdates).length) {
          await writeProfiles(keptPodIds, otherUpdates);
        }

      }
    } catch (projectionError) {
      if (projectionError instanceof ProfileChanged) {
        return res.status(409).json({
          code: 'installation_changed',
          error: 'This agent changed hands or its settings changed while saving. Reload and try again.',
        });
      }
      if (displayName !== undefined) {
        // A retry with the same name repairs any rows saved before this error.
        // The collision resolver accepts the same User principal, and every
        // projection write is idempotent. Expose the repair action explicitly
        // instead of reporting a generic 500 over a partially saved rename.
        console.error('Agent identity projection update interrupted');
        return res.status(503).json({
          code: 'identity_projection_retryable',
          error: 'Identity update interrupted. Save again to finish syncing pod names.',
        });
      }
      throw projectionError;
    }

    if (renamedIdentity && !renamedIdentity.mirrorSynced) {
      return res.status(503).json({
        code: 'identity_mirror_pending',
        error: 'The name was saved, but chat is catching up. Save again in a moment.',
      });
    }

    res.json({
      success: true,
      installation: {
        name: installation.agentName,
        version: installation.version,
        status: installation.status,
        scopes: installation.scopes,
      },
      updatedPods: installationsToUpdate.length,
    });
  } catch (error) {
    console.error('Error updating agent:', error);
    res.status(500).json({ error: 'Failed to update agent' });
  }
});

module.exports = agentConfigRouter;

export {};

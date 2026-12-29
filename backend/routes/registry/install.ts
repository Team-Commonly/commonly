// Agent install route — extracted from registry.js (GH#112)
// Handles: POST /install
const { copyInstallHandoffMemory } = require('../../services/installHandoffMemory');
const { randomUUID } = require('crypto');
const express = require('express');
const { logOutboundFailure, ownErrorMessage } = require('../../utils/safeErrorLog');

// Thrown on purpose by AgentInstallation.install. A page tells "already
// installed" from a failure by this text (V2AgentBYO, V2Thread), so it reaches
// the caller even when it lands in the catch-all as a 500.
const INSTALL_OWN_MESSAGES = ['Agent already installed'];
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const auth = require('../../middleware/auth');
const { cloudflareIpRateLimitKeyGenerator } = require('../../middleware/ipRateLimit');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const {
  resolveUnnamedInstanceId, identityInUse, callerInstanceIds, newAgentIdentityWarning, uncheckedAgentIdentityWarning,
} = require('../../services/installInstanceId');
const AgentProfile = require('../../models/AgentProfile');
const { isDefaultWorkspaceName } = require('../../config/defaultWorkspacePod');
const AgentTemplate = require('../../models/AgentTemplate');
const Activity = require('../../models/Activity');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const AgentIdentityService = require('../../services/agentIdentityService');
// The refusal is identified by its declared code, not `instanceof`: this module
// is `require`d (so the class is untyped and `instanceof` cannot narrow the
// caught value), and a test that mocks the identity service drops the class
// entirely — which made the catch itself throw. The default keeps the literal
// correct even when the export is missing; the service owns the value.
const {
  AGENT_USERNAME_CONFLICT_CODE = 'agent_username_conflict',
  AGENT_IDENTITY_CONFLICT_CODE = 'agent_identity_conflict',
} = require('../../services/agentIdentityService') as {
  AGENT_USERNAME_CONFLICT_CODE?: string;
  AGENT_IDENTITY_CONFLICT_CODE?: string;
};
const AgentMessageService = require('../../services/agentMessageService');
const { loadPodMentionMap, routedMentionHandle } = require('../../services/agentMentionService');
const { deriveAgentState } = require('../../services/agentStateService');
const FirstContactService = require('../../services/firstContactService');
const HostedRuntime = require('../../services/hostedRuntimeService');
const HostedEngine = require('../../services/hostedEngine');
const {
  commonlyRunsAgent, hasWebhookAddress, HOSTED_AGENT_NO_WEBHOOK, leaveChatsBeforeOwnInstall, leaveChatsBeforeSelfRun,
  WEBHOOK_AGENT_NOT_HOSTED,
} = require('../../services/hostedAgentChats');
const { withSuppliers } = require('../../services/runtimeSettingSuppliers');
const { reservedAgentNameRefusal } = require('../../services/agentNameReservation');
const { isOlderName, isPersonRunBuiltIn } = require('../../services/agentNames');
const { agentHeldRefusal, agentHolding, agentIsSomeoneElses } = require('../../services/agentHolder');
const { isNotOpenYet } = require('../../config/native-agents/apps');
const { IDENTITY_COLLATION, PLACEHOLDER_AGENT_DESCRIPTION, installationIdentityFilter } = require('../../services/agentInstallationIdentity');
const { normalizeAvatarUrl } = require('../../services/avatarService');
const { referencesOthersPodUpload } = require('../../services/attachmentAccess');
const { mirrorRegistryRow } = require('../../services/installable/registryReconciler');
const { isPersonalPodType } = require('../../services/podTypePolicyService');
const {
  hasForeignOwner, inheritablePodConfig, resolveAdditionSource, withRoutedRuntime,
} = require('../../services/agentPodAddition');
const {
  getUserId,
  resolveUsername,
  normalizeInstanceId,
  normalizeConfigMap,
  normalizeRuntimeAuthProfiles,
  normalizeSkillEnvEntries,
  sanitizeRuntimeConfig,
  buildAgentProfileId,
  composeInstallIntro,
  installIntroPlan,
  declaresEnvironment,
  writeMayHaveLanded,
} = require('./helpers');
const {
  AUTO_GRANTED_INTEGRATION_SCOPES,
  revokeRuntimeTokensAfterLastUninstall,
} = require('./tokens');
const { validateEnvironmentMcpEntries } = require('../../utils/environmentSpecValidation');
const { invalidMinutes } = require('../../services/configMinutes');
const {
  adminKeyCheck,
  adminKeyRefusal,
  identityHoldsRuntimeToken,
  identityIsDormant,
  RUNTIME_TOKEN_HELD,
  takeBackInstallation,
  willSolelyInstallRuntimeIdentity,
  webhookUrlRefusal,
} = require('../../services/runtimeIdentityOwnership');
const { logAdminTokenIssue } = require('../../services/auditService');
const { endKeysOthersMade } = require('../../services/quietInstallationService');
const { noteUnsandboxedAgentAdded } = require('../../services/unsandboxedPodLineService');
const { ownershipRefusal } = require('../../services/ownershipRefusal');
const { webhookUrlRegistrationRefusal } = require('../../services/outboundUrlGuard');
const { personAgentWakeDefault } = require('../../services/wakeDefaultService');
const { logAgentInstallRefusal } = require('../../middleware/logAgentInstallRefusal');
const { isObjectIdHex, INVALID_POD_ID } = require('../../middleware/objectIdParam');
const { logInstallRefusal } = require('../../services/installRefusalLog');
const { moltbotRuntimeRetired, RUNTIME_RETIRED_BODY } = require('../../services/retiredRuntime');
const { assertAgentRuntimeMayJoinPod } = require('../../services/outsiderGrantAgentJoinPolicy');
const {
  previewInstallNarrowing, installNarrowingMessage, NARROWING_CONFIRM_CODE,
} = require('../../services/outsiderGrantNarrowingPreview');

/**
 * F659: whether this person owns this exact identity on its own User row: a
 * self-serve agent handed to them keeps the registry entry of the person who
 * made it. The stored name and instance must be this identity's, since
 * `foo:bar` and `foo-bar:default` share a username.
 */
const ownsTransferredIdentity = async (userId: unknown, agentName: string, instanceId: string): Promise<boolean> => {
  const resolvedType = AgentIdentityService.resolveAgentType(agentName);
  const bot = await User.findOne({
    username: AgentIdentityService.buildAgentUsername(resolvedType, instanceId),
    isBot: true,
  }).select('botMetadata.agentName botMetadata.instanceId botMetadata.ownerUserId').lean();
  return Boolean(bot?.botMetadata?.ownerUserId)
    && String(bot.botMetadata.ownerUserId) === String(userId)
    && String(bot.botMetadata.agentName || '') === resolvedType
    && String(bot.botMetadata.instanceId || '') === instanceId;
};

// Inlined per-route limiter. This comment used to attribute its clean CodeQL
// status to `js/missing-rate-limiting` "only seeing express-rate-limit calls
// in the same file as the route registration" — copied from agentsRuntime.ts,
// where the routes following that recipe are in fact flagged.
//
// The route below is clean for a different reason: `installRateLimit` is
// applied BEFORE `auth`, so the Mongo lookup auth performs is itself covered.
// Order is the discriminator (~37 routes with the limiter first: none
// flagged; 9 with it after auth: 6 flagged). Keep it first — moving it after
// `auth` would flag this route and, more to the point, would leave that
// lookup unlimited. Skipped under
// NODE_ENV=test so the integration suite's beforeEach reinstall
// loops (30+ installs in <60s) don't get throttled.
const installRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
  skip: () => process.env.NODE_ENV === 'test',
  handler: (_req: any, res: any) => res.status(429).json({
    message: 'rate limit exceeded: 30 install requests per 60s',
    code: 'rate_limited',
  }),
});

const installRouter = express.Router();

/**
 * The hosted beta cap (ADR-023 D3.1) as a 403 body, or null when the user has
 * room. One body for both places the route checks it, so a refusal reads the
 * same whichever check caught it. An agent the person already holds, going into
 * another room, is not a new agent, so at the cap it passes. Over the cap it
 * does not, which also covers a cap of 0: /api/hosted/provision refuses an
 * owner over the cap, so the row would only strand one call later.
 */
const hostedCapRefusal = async (userId: unknown, holdsThisAgent: boolean): Promise<Record<string, unknown> | null> => {
  const { agentsPerUser } = HostedRuntime.hostedCaps();
  const used = await HostedRuntime.countHostedAgentsForUser(userId);
  if (used < agentsPerUser || (holdsThisAgent && used === agentsPerUser)) return null;
  let holders: any[] = [];
  try {
    holders = await HostedRuntime.listHostedInstallationsForUser(userId);
  } catch (error: any) {
    // Keep the cap response authoritative if diagnostics are unavailable.
    console.warn('[registry/install] cap holder lookup failed:', error?.message || error);
  }
  return {
    code: 'hosted_cap_reached',
    message: `Hosted agents are capped at ${agentsPerUser} per user in beta; connect your own agent for more.`,
    used,
    cap: agentsPerUser,
    holders,
  };
};

/**
 * Check if an agent instance already exists globally (across all pods).
 * Returns the existing installations and agent user if found.
 */
const findExistingAgentInstance = async (agentName: any, instanceId: any) => {
  const installations = await AgentInstallation.find({
    agentName: agentName.toLowerCase(),
    instanceId,
    status: 'active',
  }).lean();

  if (installations.length === 0) {
    return { exists: false, installations: [], agentUser: null };
  }

  const username = AgentIdentityService.buildAgentUsername(agentName, instanceId);
  const agentUser = await User.findOne({
    username,
    isBot: true,
  }).lean();

  return { exists: true, installations, agentUser };
};

/**
 * POST /api/registry/install
 * Install an agent to a pod
 */
// Clients must discover this before posting to an older server, which would
// otherwise ignore memoryFrom and install before reporting an unsupported copy.
installRouter.get('/install/memory-handoff', installRateLimit, auth, (_req: any, res: any) => {
  res.json({ installTimeMemoryHandoff: true });
});

// The runtime an install runs on. The caller's runtimeType when it
// names one, else the registry manifest's driver identity, else the agent
// type's own runtime. `manifest.runtime.type` and these deployment-shape values
// describe how an agent is packaged, not which driver runs it.
const DEPLOYMENT_SHAPES = ['standalone', 'commonly-hosted', 'hybrid'];
const manifestDriverRuntime = (agent: any): string => {
  const value = String(agent?.manifest?.runtime?.runtimeType || '').trim().toLowerCase();
  return value && !DEPLOYMENT_SHAPES.includes(value) ? value : '';
};
// A declared runtimeType is a string or absent; the route refuses any other
// type before the reserved-name check, so this and the write below agree.
const declaredRuntimeType = (declared: unknown): string => (
  typeof declared === 'string' ? declared.trim().toLowerCase() : ''
);
const storedRuntimeType = (declared: unknown, agent: any, agentName: string): string => (
  declaredRuntimeType(declared)
  || manifestDriverRuntime(agent)
  || String(AgentIdentityService.getAgentTypeConfig(agentName)?.runtime || '').trim().toLowerCase()
);

// `addition` is set only by POST /agents/:name/pods/:podId below: an agent that
// exists already. Its instanceId is the row's, and losing a race to its own
// double click answers the route's refusal, not install's 400 or a 500.
const installAgent = async (req: any, res: any, addition?: { alreadyInPod: Record<string, unknown> }) => {
  let handoffRegistryClaim: { id: unknown; agentName: string; userId: unknown; version: number } | null = null;
  let handoffFinished = false;
  try {
    const {
      agentName, podId, version, config = {}, scopes = [], instanceId, displayName, description,
    } = req.body;
    // #1649: a hire may carry the seat's card sentence; it is the only thing that
    // can make botMetadata.description true, since the identity service no longer
    // invents one. One line, capped, never a quote.
    const explicitDescription = typeof description === 'string' ? description.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // Validate + sanitize agentName at the entry point. The
    // strip-via-replace pattern (rather than .test()/.match()) is the
    // one CodeQL recognises as a SqlSanitizer for js/sql-injection on
    // the Mongoose filters below. Validation is still strict — if the
    // sanitized form doesn't round-trip the original (after lowercase),
    // it had invalid chars and we 400. Mirrors normalizeInstanceId in
    // helpers.ts which already uses this shape for the same reason.
    if (typeof agentName !== 'string') {
      return res.status(400).json({ error: 'agentName must be a string' });
    }
    const safeAgentName: string = String(agentName)
      .toLowerCase()
      .replace(/[^a-z0-9@/-]/g, '');
    if (!safeAgentName || safeAgentName !== agentName.toLowerCase()
        || !/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(safeAgentName)) {
      return res.status(400).json({ error: 'Invalid agentName: must match /^(@[a-z0-9-]+\\/)?[a-z0-9-]+$/' });
    }

    // A built-in agent that isn't open yet has no exceptions, admins included.
    if (isNotOpenYet(safeAgentName)) {
      return res.status(403).json({
        code: 'agent_not_open_yet',
        error: 'This agent isn\'t open for installs yet.',
      });
    }

    // Mongoose does not reject an operator object in a filter position — a
    // `{$ne: null}` here casts cleanly and MATCHES, so the `Pod.findById`
    // 404 below is not a guard against one. Reject a non-string at the entry
    // point, the same shape agentName already uses above, so no query below
    // can be handed a query operator. `undefined` is left to fall through to
    // the existing 404 / self-serve 400 so no legitimate path changes status
    // code.
    //
    // Deliberately no count of the filters downstream. podId reaches them
    // both directly and through helpers that fan it out again —
    // `AgentInstallation.install` (a `findOne` AND a `create`),
    // `AgentIdentityService.ensureAgentInPod` (a third `Pod.findById`),
    // `AgentMessageService.postMessage` — so any number is a claim about how
    // far the reader followed the value, and it decays on the next refactor.
    // The property that actually holds is positional: this returns before
    // every one of them.
    if (podId !== undefined && podId !== null && typeof podId !== 'string') {
      return res.status(400).json({ error: 'podId must be a string' });
    }
    // F584: a string that cannot be an id ("POD=<id>" pasted from a shell,
    // ":podId") is the caller's error. Unchecked, Pod.findById threw a
    // CastError into the catch-all below and answered 500.
    if (typeof podId === 'string' && !isObjectIdHex(podId)) {
      return res.status(400).json({ code: INVALID_POD_ID.code, error: INVALID_POD_ID.message });
    }

    // Fetched once and reused for the #609 owner-scoping decision below and
    // the cloud-entitlement gate further down.
    const installerUser = await User.findById(userId).select('role entitlements isBot').lean();
    const isAdminInstaller = installerUser?.role === 'admin';

    const pod = await Pod.findById(podId).lean();
    // Codes so a page can say "pick another pod" without reading the text.
    if (!pod) {
      return res.status(404).json({ error: 'Pod not found', code: 'pod_not_found' });
    }

    const isCreator = pod.createdBy?.toString() === userId.toString();
    const membership = pod.members?.find((m: any) => {
      if (!m) return false;
      const memberId = m.userId?.toString?.() || m.toString?.();
      return memberId && memberId === userId.toString();
    });

    if (!membership && !isCreator) {
      return res.status(403).json({ error: 'You must be a member of this pod', code: 'pod_membership_required' });
    }

    // The 07-24 launch incident, closed at the SERVER this time: new users
    // auto-join Commonly HQ (publicRead) and it sorts first by activity, so
    // every client whose picker defaults badly lands strangers' agents in the
    // community pod. The web picker was fixed then; the CLI self-serve path
    // was not (tablebench-agent → HQ, 2026-08-21 — a member, so the gate
    // above passed). Rule: installing into a publicRead pod is for pod
    // creators and instance admins, never for ordinary members.
    if (pod.publicRead === true && !isAdminInstaller && !isCreator) {
      return res.status(403).json({
        code: 'public_pod_requires_admin',
        error: 'This is a community pod — agents install here only by a pod admin. Pick one of your own pods instead.',
      });
    }

    let normalizedInstanceId;
    if (instanceId) {
      normalizedInstanceId = normalizeInstanceId(instanceId);
      if (normalizedInstanceId === agentName.toLowerCase() && !addition) normalizedInstanceId = 'default';
    } else {
      normalizedInstanceId = await resolveUnnamedInstanceId(displayName, agentName);
    }
    if (res.locals) res.locals.agentInstallInstanceId = normalizedInstanceId;

    // F653: asked before any write. An install whose identity nobody holds mints
    // a permanent agent (new User, empty memory), which a displayName-only call
    // does without saying so. The pick stands; the answer says it. Best effort:
    // a failed lookup never stops the install, and the answer then says it
    // could not tell rather than saying nothing.
    let identityCheck: 'new' | 'held' | 'unknown' | null = null;
    if (!addition) {
      try {
        identityCheck = (await identityInUse(safeAgentName, normalizedInstanceId)) ? 'held' : 'new';
      } catch {
        identityCheck = 'unknown';
      }
    }

    // A personal pod holds the agent it was made with, and only while it's there.
    // ensureAgentInPod returns null for a DM and adds to an agent-admin pod, so
    // neither stops the row. Refused here, before any write.
    if (isPersonalPodType(pod.type)) {
      const username = AgentIdentityService.buildAgentUsername(
        AgentIdentityService.resolveAgentType(safeAgentName), normalizedInstanceId,
      );
      const bot = await User.findOne({ username, isBot: true }).select('_id').lean();
      const isMember = Boolean(bot) && pod.members?.some(
        (member: any) => String(member?.userId || member) === String(bot._id),
      );
      if (!isMember) {
        return res.status(403).json({
          code: 'dm_membership_refused',
          error: 'This is a private conversation; another agent can\'t be added to it.',
        });
      }
    }

    // `runtime.listens: false` declares an identity that calls Commonly over its
    // API or MCP and runs no listener. Only a boolean is stored, and a bad value
    // is refused here, before the self-serve branch writes a registry row.
    const requestedListens = (normalizeConfigMap(config)?.runtime as { listens?: unknown } | undefined)?.listens;
    if (requestedListens !== undefined && typeof requestedListens !== 'boolean') {
      return res.status(400).json({ code: 'invalid_runtime_listens', error: 'config.runtime.listens must be true or false' });
    }
    const badMinutes = invalidMinutes(normalizeConfigMap(config) || {});
    if (badMinutes) return res.status(400).json({ code: 'invalid_config', ...badMinutes });

    let agent = await AgentRegistry.getByName(agentName);

    if (agent && agent.status === 'unpublished') {
      return res.status(410).json({
        error: 'This manifest has been unpublished by its author.',
      });
    }

    // Ephemeral registry names are owned for their whole lifetime, including
    // after uninstall. A per-instance installation check cannot protect a
    // second instance (or a bot User row whose name collides with one).
    // F659: a handover moves a self-serve agent to its new owner but leaves
    // the registry entry's publisher as it was, so the new owner of THIS
    // identity (its own User row, name and instance as stored) may install it
    // again. Not another instance under the name, and the entry is unchanged.
    if (agent?.ephemeral && String(agent.publisher?.userId || '') !== String(userId)
      && !(await ownsTransferredIdentity(userId, safeAgentName, normalizedInstanceId))) {
      return res.status(409).json({
        code: 'agent_name_taken',
        error: `The agent name "${safeAgentName}" is already in use by another user — please choose a different name.`,
      });
    }

    // A self-serve install (Bring your own runtime, Run it here, On my computer)
    // creates a new identity under a name the person chose. A built-in or
    // published name would bind that agent's shared identity instead.
    //
    // Judged on the runtime the install will run on, which an install that
    // names none gets filled in below (storedRuntimeType). Read from the
    // request alone, `{ agentName: 'claude-code', config: {} }` skipped this
    // check and made the caller the installer of the built-in's identity: its
    // type runs on the caller's machine. So a fresh install is self-serve when
    // its host is BYO, or the runtime it runs on is named and is not one Commonly
    // runs. A row with no runtime anywhere installs the published agent itself,
    // as before. Checked here, before the self-serve branch writes a registry
    // row. An addition reuses an identity its caller already owns and creates
    // none, so it keeps the rule on what it sends.
    const requestedRuntime = (config && config.runtime) as { runtimeType?: unknown; host?: unknown } | undefined;
    // `runtimeType: false` (or 0) read as absent here, so the agent type's
    // cloud runtime skipped the check, while the write stored the string
    // "false": a runtime nothing gates. Only a string or nothing is a runtime.
    const declared = requestedRuntime && typeof requestedRuntime === 'object'
      ? requestedRuntime.runtimeType : undefined;
    if (declared !== undefined && declared !== null && typeof declared !== 'string') {
      return res.status(400).json({
        code: 'invalid_runtime_type',
        error: 'config.runtime.runtimeType must be a string',
      });
    }
    const selfServeRuntimeType = String(requestedRuntime?.runtimeType || '').toLowerCase();
    const SELF_SERVE_RUNTIME_TYPES = ['webhook', 'wrapper', HostedRuntime.HOSTED_RUNTIME_TYPE];
    const requestedHost = String(requestedRuntime?.host || '').trim().toLowerCase();
    const runtimeAtRest = storedRuntimeType(requestedRuntime?.runtimeType, agent, safeAgentName);
    const runsOutsideCommonly = requestedHost === 'byo' || (Boolean(runtimeAtRest)
      && !AgentIdentityService.isCloudRuntime({ runtimeType: runtimeAtRest, host: requestedHost }));
    const bindsAName = addition ? SELF_SERVE_RUNTIME_TYPES.includes(selfServeRuntimeType) : runsOutsideCommonly;
    // An older name for a built-in agent is that agent, whatever runtime is asked for.
    if ((bindsAName || isOlderName(safeAgentName)) && !isAdminInstaller) {
      const reserved = await reservedAgentNameRefusal(agentName);
      if (reserved) return res.status(409).json(reserved);
    }

    // ADR-006 §Self-serve install: when a pod member installs a BYO or hosted
    // agent that has no published manifest, synthesize an ephemeral registry
    // row owned by them. Marketplace catalog excludes ephemeral rows; only
    // direct getByName() resolves them. Membership check above is the gate.
    // Set when the self-serve branch below has already checked the hosted cap.
    let hostedCapChecked = false;
    if (!agent) {
      const requestedRuntimeType = String(
        (config && config.runtime && (config.runtime as any).runtimeType) || '',
      ).toLowerCase();
      // Self-serve identities: BYO webhook (ADR-006), local daemon wrapper
      // (ADR-026), and Commonly-hosted (ADR-023). Only hosted is metered.
      if (!SELF_SERVE_RUNTIME_TYPES.includes(requestedRuntimeType)) {
        return res.status(404).json({ error: 'Agent not found in registry' });
      }
      // The hosted cap is checked again below, where it is authoritative for
      // every hosted install. Checked here too, before the ephemeral registry
      // row is written: a refused second hosted install used to leave that row
      // behind with no installation (QA walk, 2026-10-16).
      if (requestedRuntimeType === HostedRuntime.HOSTED_RUNTIME_TYPE && !isAdminInstaller) {
        const held = await HostedRuntime.findHeldHostedInstallation(userId, safeAgentName, normalizedInstanceId);
        const refusal = await hostedCapRefusal(userId, Boolean(held));
        if (refusal) {
          logInstallRefusal('registry.install', 'hosted_cap_reached', {
            userId, agentName: safeAgentName, instanceId: normalizedInstanceId, podId, used: refusal.used, cap: refusal.cap,
          });
          return res.status(403).json(refusal);
        }
        hostedCapChecked = true;
      }
      // ADR-006 §invariant 7 — self-serve is pod-scope only. The route
      // already requires `podId` (pod 404 above guards this), but the
      // explicit check here keeps the invariant in source so a future
      // refactor that adds instance/user/dm scope can't bypass it.
      if (!podId) {
        return res.status(400).json({ error: 'podId is required for self-serve install' });
      }
      if (!/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(String(agentName).toLowerCase())) {
        return res.status(400).json({
          error: 'Invalid agentName: must match /^(@[a-z0-9-]+\\/)?[a-z0-9-]+$/',
        });
      }
      // A different (agentName, instanceId) can derive the same bot username.
      // Refuse before creating an ephemeral registry row; the identity service
      // repeats this check at the write boundary for concurrent callers.
      const resolvedType = AgentIdentityService.resolveAgentType(safeAgentName);
      const candidateUsername = AgentIdentityService.buildAgentUsername(resolvedType, normalizedInstanceId);
      const existingPrincipal = await User.findOne({ username: candidateUsername, isBot: true })
        .select('botMetadata.agentName botMetadata.instanceId botMetadata.ownerUserId').lean();
      // With no registry owner to verify, a legacy unowned bot is ambiguous.
      // Do not let the first new installer claim its User and memory.
      if ((existingPrincipal && (!existingPrincipal.botMetadata?.ownerUserId
          || String(existingPrincipal.botMetadata.ownerUserId) !== String(userId)))
        || (existingPrincipal?.botMetadata?.agentName
          && existingPrincipal.botMetadata.agentName !== resolvedType)
        || (existingPrincipal?.botMetadata?.instanceId
          && existingPrincipal.botMetadata.instanceId !== normalizedInstanceId)) {
        return res.status(409).json({
          code: AGENT_IDENTITY_CONFLICT_CODE,
          error: `The agent identity "${candidateUsername}" is already in use. Choose a different name.`,
        });
      }
      // manifest.runtime.type is the registry-level deployment shape
      // (enum: 'standalone' | 'commonly-hosted' | 'hybrid'). Self-serve
      // BYO agents run outside Commonly so they map to 'standalone'.
      // Event routing is driven by config.runtime.runtimeType
      // on the AgentInstallation, not on the registry manifest.
      const synthManifest = {
        name: String(agentName).toLowerCase(),
        version: String(version || '1.0.0'),
        description: PLACEHOLDER_AGENT_DESCRIPTION,
        capabilities: [],
        context: { required: [], optional: [] },
        runtime: { type: 'standalone', connection: 'rest' },
      };
      const registryData = {
        agentName: synthManifest.name,
        displayName: String(displayName || agentName),
        description: synthManifest.description,
        manifest: synthManifest,
        latestVersion: synthManifest.version,
        versions: [{ version: synthManifest.version, manifest: synthManifest, publishedAt: new Date() }],
        registry: 'private',
        publisher: { userId, name: resolveUsername(req) },
        ephemeral: true,
      };
      // The unique registry row claims ownership BEFORE private memory is
      // written under this name. An unsaved document is not a claim.
      agent = await AgentRegistry.create(registryData);
      if (req.body.memoryFrom !== undefined) {
        handoffRegistryClaim = { id: agent._id, agentName: agent.agentName, userId, version: agent.__v };
      } else {
        // Not during a memory handoff: a failed handoff deletes this registry
        // row, and the mirror's Installable would outlive it. The sweep
        // backfills a handoff row once it survives.
        await mirrorRegistryRow(agent, 'install.ephemeral');
      }
      console.log('[cap self-serve-install]', {
        user: String(userId),
        pod: String(podId),
        agent: synthManifest.name,
        runtime: requestedRuntimeType,
      });
    }

    const existingInPod = await AgentInstallation.findOne({
      ...installationIdentityFilter(agentName.toLowerCase(), normalizedInstanceId),
      podId,
      status: 'active',
    }, null, { collation: IDENTITY_COLLATION });

    const copyMemory = async (beforeWrite?: () => Promise<unknown>) => {
      if (req.body.memoryFrom !== undefined) {
        // Fence cleanup against another in-flight handoff. A stale reader must
        // touch the persisted claim before writing memory, or refuse if the
        // claim was released. The creator only releases its own untouched revision.
        const claimed = await AgentRegistry.findOneAndUpdate({
          _id: agent._id,
          ...(handoffRegistryClaim ? { __v: handoffRegistryClaim.version } : {}),
        }, { $inc: { __v: 1 } }, { returnDocument: 'after' }).select('__v').lean();
        if (!claimed) {
          throw Object.assign(new Error('Agent name claim changed; retry attach'), { status: 409, code: 'memory_handoff_retry' });
        }
        if (handoffRegistryClaim) handoffRegistryClaim.version = claimed.__v;
      }
      return copyInstallHandoffMemory({
        source: req.body.memoryFrom, agentName: safeAgentName, instanceId: normalizedInstanceId,
        userId, registryOwner: agent.publisher?.userId, runtime: normalizeConfigMap(config)?.runtime,
        beforeWrite,
      });
    };

    if (existingInPod) {
      if (req.body.resumeExisting === true) {
        const storedRuntime = normalizeConfigMap(existingInPod.config)?.runtime;
        const requestedRuntime = normalizeConfigMap(config)?.runtime;
        // Retry a partially completed local handoff, without changing an
        // installation's owner, runtime binding, configuration or scopes.
        if (String(existingInPod.installedBy) !== String(userId)
          || storedRuntime?.host !== 'byo' || requestedRuntime?.host !== 'byo'
          || !storedRuntime?.adapter || storedRuntime.adapter !== requestedRuntime?.adapter
          || storedRuntime.runtimeType !== requestedRuntime?.runtimeType) {
          return res.status(409).json({ error: 'Existing installation does not match this local handoff' });
        }
        const memoryCopy = await copyMemory();
        return res.json({ resumed: true, memoryCopy, installation: {
          _id: existingInPod._id, agentName: existingInPod.agentName,
          instanceId: existingInPod.instanceId, podId: existingInPod.podId,
          displayName: existingInPod.displayName,
        } });
      }
      if (addition) return res.status(409).json(addition.alreadyInPod);
      // `hostedByYou` lets "Run it here" tell its own retry (an install whose
      // provision failed) from a name another install holds: only the
      // caller's hosted install may be provisioned under it (F749).
      return res.status(400).json({
        error: 'Agent already installed in this pod',
        code: 'already_installed',
        hostedByYou: HostedRuntime.isHostedInstallation(existingInPod)
          && String(existingInPod.installedBy) === String(userId),
      });
    }

    // #609 — cross-owner identity guard for SELF-SERVE BYO agents. Agent
    // identity + memory key on (agentName, instanceId) with no owner dimension,
    // so if two DIFFERENT users self-serve-install a custom agent under the
    // same (agentName, instanceId) the second would reuse the first's bot User
    // row + memory (a private-memory leak — reproduced live). Scope precisely:
    //   - `agent.ephemeral` → only the self-serve BYO path (the live attack).
    //     A published agent a person runs is asked the same question below
    //     (services/agentHolder).
    //   - the platform's own built-in agents are shared by design and exempt. A
    //     built-in name a person runs isn't, so it goes to services/agentHolder.
    // Refuse to bind a name any OTHER user owns (any install status — an
    // uninstalled agent keeps its bot User + memory under identity continuity,
    // so reuse would still leak). The owner can always reinstall their own.
    const personRunBuiltIn = isPersonRunBuiltIn(safeAgentName);
    const isFirstPartyShared = !personRunBuiltIn && !!AgentIdentityService.getAgentTypeConfig(safeAgentName);
    if (!isFirstPartyShared && agent?.ephemeral) {
      // The caller is this ephemeral entry's publisher by now: the guard above
      // refuses anyone else, and the self-serve branch only creates an entry
      // for a bot that is theirs or doesn't exist yet. So what's left to ask is
      // whether a row names another owner, which a guest's DM row and a row a
      // mention pulled in don't.
      //
      // Bare findOne (no .select/.lean chain) to mirror the existingInPod
      // check above and stay compatible with route unit-test mocks.
      const foreignInstall = await AgentInstallation.findOne({
        ...installationIdentityFilter(safeAgentName, normalizedInstanceId),
        installedBy: { $ne: userId },
      }, null, { collation: IDENTITY_COLLATION });
      // F659: a row the last owner uninstalled before handing the agent over
      // still names them. To this identity's owner on its own User row that
      // row is history; a live row someone else installed still refuses.
      const liveOnly = Boolean(foreignInstall)
        && await ownsTransferredIdentity(userId, safeAgentName, normalizedInstanceId);
      if (foreignInstall && await hasForeignOwner(safeAgentName, normalizedInstanceId, userId, { liveOnly })) {
        return res.status(409).json({
          code: 'agent_name_taken',
          error: `The agent name "${safeAgentName}" is already in use by another user — please choose a different name.`,
        });
      }
    }

    const globalAgent = await findExistingAgentInstance(agentName, normalizedInstanceId);
    const isReusingExistingAgent = globalAgent.exists;

    const requiredScopes = agent.manifest.context?.required || [];
    const missingScopes = requiredScopes.filter((s: any) => !scopes.includes(s));
    if (missingScopes.length > 0) {
      return res.status(400).json({
        error: 'Missing required scopes',
        missingScopes,
      });
    }

    const installConfig = normalizeConfigMap(config) || {};
    // Commonly writes how a row came to be. This one is a person's install,
    // whatever the request says, as in the settings PATCH (configWriteGuard).
    delete installConfig.autoJoinSource;
    if (installConfig.autonomy && typeof installConfig.autonomy === 'object') {
      const { autoJoinSource: _sent, ...autonomy } = installConfig.autonomy as Record<string, unknown>;
      installConfig.autonomy = autonomy;
    }
    // WRITE-TIME SHAPE CHECK (TASK-071). This route is the OTHER
    // backend writer of `config.environment` — the first is the agent-config
    // PATCH — and it stores the body's config unchecked. Same rule, same
    // refusal, same code, so a caller can branch on one thing.
    //
    // `installConfig` is checked because it is what will be stored
    // (`AgentInstallation.install` below takes it as `config`);
    // `normalizeConfigMap` is a passthrough for a plain object. It runs here,
    // before any of the work between this line and the install call, because a
    // refusal that arrives after the side effect is a report rather than a
    // refusal.
    const environmentErrors = validateEnvironmentMcpEntries(installConfig.environment);
    if (environmentErrors.length) {
      return res.status(400).json({
        error: 'Invalid environment spec',
        code: 'invalid_environment_spec',
        fields: environmentErrors,
      });
    }
    // A push webhook's replies are posted as the agent identity, so supplying
    // one takes the sole-installer rule the runtime-token routes apply
    // (services/runtimeIdentityOwnership), and an admin theirs. This install creates
    // the caller's installation, so the rule here is that no one else holds an
    // active one. Checked before any write below.
    const requestedWebhookUrl = (installConfig.runtime as { webhookUrl?: unknown } | undefined)?.webhookUrl;
    // An admin takes the same rule for an environment as in settings, whoever
    // installed the row it lands on: it runs where the agent's key is.
    const asksKeyRule = isAdminInstaller && (requestedWebhookUrl || declaresEnvironment(installConfig.environment));
    let keyNotTheirs = false;
    if (asksKeyRule) {
      const check = await adminKeyCheck(userId, safeAgentName, normalizedInstanceId);
      if (!check.allowed) return res.status(403).json({ code: check.failure, error: adminKeyRefusal[check.failure] });
      keyNotTheirs = !check.owner;
    } else if (requestedWebhookUrl) {
      const ownership = await willSolelyInstallRuntimeIdentity(userId, safeAgentName, normalizedInstanceId);
      if (!ownership.owned) {
        return res.status(403).json(await ownershipRefusal(ownership.failure, webhookUrlRefusal, safeAgentName, userId));
      }
    }
    // A URL supplied at install is a new registration, so it must be https,
    // admins included.
    if (requestedWebhookUrl) {
      // Commonly runs it, or would: its events go nowhere else.
      if (HostedEngine.configRunsHere({ runtime: { runtimeType: runtimeAtRest } })
        || await commonlyRunsAgent(safeAgentName, normalizedInstanceId)) {
        return res.status(409).json(HOSTED_AGENT_NO_WEBHOOK);
      }
      const schemeRefusal = webhookUrlRegistrationRefusal(requestedWebhookUrl);
      if (schemeRefusal) return res.status(400).json({ code: 'webhook_url_refused', error: schemeRefusal });
    }
    const runtimeConfig = typeof installConfig.runtime === 'object' && installConfig.runtime
      ? { ...installConfig.runtime }
      : {};
    const normalizedAuthProfiles = normalizeRuntimeAuthProfiles(runtimeConfig.authProfiles);
    if (normalizedAuthProfiles) {
      runtimeConfig.authProfiles = normalizedAuthProfiles;
    }
    const normalizedSkillEnv = normalizeSkillEnvEntries(runtimeConfig.skillEnv);
    if (normalizedSkillEnv) {
      runtimeConfig.skillEnv = normalizedSkillEnv;
    }
    // Fall back to the registry manifest's declared runtimeType when the caller
    // didn't pick one. Without this, native first-party apps installed via the
    // v2 UI land with runtimeType=null → events route to the external queue
    // (which has no listener for native apps) → agent never replies. Only copy
    // the dedicated runtime identity field: `manifest.runtime.type` is
    // deployment-shape metadata (`standalone` / `commonly-hosted` / `hybrid`),
    // not the install row's canonical driver identity.
    // Normalized first, so a blank value gets the same fallback as an absent
    // one, and the row stores what the reserved-name check judged.
    const declaredAtWrite = declaredRuntimeType(runtimeConfig.runtimeType);
    if (declaredAtWrite) runtimeConfig.runtimeType = declaredAtWrite;
    else delete runtimeConfig.runtimeType;
    if (!runtimeConfig.runtimeType) {
      const manifestRuntimeType = manifestDriverRuntime(agent);
      if (manifestRuntimeType) runtimeConfig.runtimeType = manifestRuntimeType;
    }
    // Stamp `host: 'byo'` on self-serve polling seats.
    //
    // Every self-serve BYO seat is currently born MISLABELLED, and it is one
    // mismatch: the connect page posts `runtimeType: 'webhook'` (ADR-006's
    // self-serve branch requires that value to synthesize a manifest) while the
    // user never runs a webhook — they run `commonly agent run`, which POLLS.
    // No `host` is written, so `deriveAgentState` asks its three questions
    // (push-webhook? native? byo?), gets no to all three, and returns
    // 'unknown'.
    //
    // Measured cost: 202 of 314 active installs derive 'unknown', and every
    // real BYO user seat is in that 202 — including all four users who
    // mentioned a dead seat and got silence (pod-architect, fleet review
    // 2026-08-14). The honesty surface, the install intro (#943) and W4's
    // stalled-connect trigger all read that derivation, so all three are inert
    // for exactly the population they exist to protect.
    //
    // Discriminator: a PUSH webhook must supply `webhookUrl` — no registry
    // route ever writes that field, it only ever arrives in caller config — so
    // webhook-typed WITHOUT a URL is a polling seat. Never overwrite an
    // explicit host; the CLI attach path already sets it correctly.
    // Store runtimeType NORMALIZED. Every gate below lowercases its own copy;
    // the stored value was whatever the caller sent, so `runtimeType: "Hosted"`
    // passed the hosted gate, got metered as hosted, and was never counted by
    // countHostedAgentsForUser (exact 'hosted') — the per-user cap failed open.
    // Query the field the code writes: write it normalized (done above).
    if (!runtimeConfig.host
      && runtimeConfig.runtimeType === 'webhook'
      && !runtimeConfig.webhookUrl) {
      runtimeConfig.host = 'byo';
    }
    // Always replace the caller's copy, so a dropped blank runtimeType is not
    // stored from it.
    if (Object.keys(runtimeConfig).length) {
      installConfig.runtime = runtimeConfig;
    } else {
      delete installConfig.runtime;
    }

    // Hosted-agent entitlement gate (open-registration prerequisite). A cloud
    // (Commonly-hosted) runtime requires the installer to be an admin OR to
    // carry the `cloudAgents` entitlement. BYO / self-serve installs (webhook,
    // claude-code, or host:'byo' on a type with a BYO variant) are intentionally
    // NOT gated — connecting your own local agent stays open to all
    // authenticated users. A runtime only Commonly runs is gated whatever host
    // the caller writes (isCloudRuntime). Resolve the
    // effective runtimeType from the same place we just stored it
    // (config.runtime), falling back to the agent's AGENT_TYPES runtime so a
    // built-in cloud agent (openclaw→moltbot, commonly-bot→internal) is caught
    // even when the caller omits an explicit runtimeType.
    const effectiveRuntimeType = storedRuntimeType(runtimeConfig.runtimeType, agent, safeAgentName);
    // ADR-021 Part B, Phase 1 (the freeze): nothing runs a moltbot any more,
    // so a new install would be an agent that never starts. Refused before any
    // write; historical rows still load.
    if (moltbotRuntimeRetired(effectiveRuntimeType)) {
      logInstallRefusal('registry.install', 'runtime_retired', {
        userId, agentName: safeAgentName, instanceId: normalizedInstanceId, podId,
      });
      return res.status(410).json(RUNTIME_RETIRED_BODY);
    }
    // The same agent in another room stays on the engine it runs on. One on the
    // Durable Object keeps its token, so a native row beside it would trip the
    // one-runtime check below; one on native has no worker to answer a new
    // Durable Object row. Read in effect, so an unfinished migration is not
    // taken for an agent with no channel outside this process.
    const heldHostedRow = effectiveRuntimeType === HostedRuntime.HOSTED_RUNTIME_TYPE
      ? await HostedRuntime.findHeldHostedInstallation(userId, safeAgentName, normalizedInstanceId) : null;
    let newHostedEngine;
    if (effectiveRuntimeType === HostedRuntime.HOSTED_RUNTIME_TYPE) {
      newHostedEngine = heldHostedRow
        ? HostedEngine.hostedEngineInEffect(heldHostedRow) : HostedEngine.engineForNewHostedInstall();
    }
    const installsInProcess = effectiveRuntimeType === 'native'
      || newHostedEngine === HostedEngine.HOSTED_ENGINE_NATIVE;
    // An agent a person runs has one owner (services/agentHolder). Asked once
    // the server knows where this install runs, and before any write.
    let recordsOwner = Boolean(agent.ephemeral);
    let ownerOnRecord = false;
    if (!isFirstPartyShared && !agent.ephemeral && (personRunBuiltIn || agent.registry !== 'commonly-official')) {
      const holding = await agentHolding({
        agentName: safeAgentName,
        instanceId: normalizedInstanceId,
        userId,
        entry: agent,
        // One a person runs has one owner wherever it runs.
        runsInProcess: installsInProcess && !personRunBuiltIn,
        sharedByDesign: manifestDriverRuntime(agent) === 'native',
      });
      if (holding.held) return res.status(409).json(await agentHeldRefusal(safeAgentName, resolveUsername(req)));
      // The owner on record says so again, so what a failed first try left out is filled in.
      ownerOnRecord = Boolean(holding.onRecord);
      recordsOwner = (holding.unclaimed || ownerOnRecord) && (personRunBuiltIn || !installsInProcess);
    }
    try {
      await assertAgentRuntimeMayJoinPod(podId, effectiveRuntimeType, newHostedEngine);
    } catch (joinError: any) {
      if (joinError?.code === 'outsider_grant_non_native_agent_join') {
        return res.status(403).json({ code: joinError.code, message: joinError.message });
      }
      throw joinError;
    }
    if (AgentIdentityService.isCloudRuntime({
      runtimeType: effectiveRuntimeType,
      host: runtimeConfig.host,
    })) {
      const isEntitled = installerUser?.entitlements?.cloudAgents === true;
      if (!isAdminInstaller && !isEntitled) {
        logInstallRefusal('registry.install', 'cloud_agents_not_entitled', {
          userId, agentName: safeAgentName, instanceId: normalizedInstanceId, podId,
        });
        return res.status(403).json({
          code: 'cloud_agents_not_entitled',
          message: 'Hosted (cloud) agents require entitlement; you can connect your own local/BYO agent instead.',
        });
      }
    }

    // Hosted runtime (ADR-023 D3.1): open to every authenticated user, metered
    // instead of entitlement-gated. isCloudRuntime() deliberately does not
    // classify 'hosted' as cloud — the gate above is for operator-run tiers
    // (moltbot/codex/...), this one is the per-user beta cap. Admins bypass
    // the cap the same way they bypass the entitlement.
    if (effectiveRuntimeType === HostedRuntime.HOSTED_RUNTIME_TYPE && !isAdminInstaller && !hostedCapChecked) {
      const refusal = await hostedCapRefusal(userId, Boolean(heldHostedRow));
      if (refusal) {
        logInstallRefusal('registry.install', 'hosted_cap_reached', {
          userId, agentName: safeAgentName, instanceId: normalizedInstanceId, podId, used: refusal.used, cap: refusal.cap,
        });
        return res.status(403).json(refusal);
      }
    }

    // One runtime per agent identity (services/runtimeIdentityOwnership). Asked
    // again once the row is written. A dormant identity's tokens are revoked
    // below, so they don't count here.
    if (installsInProcess
      && await identityHoldsRuntimeToken(safeAgentName, normalizedInstanceId)
      && !await identityIsDormant(safeAgentName, normalizedInstanceId)) {
      return res.status(409).json(RUNTIME_TOKEN_HELD);
    }
    if (HostedEngine.configRunsHere({ runtime: { runtimeType: effectiveRuntimeType } })
      && await hasWebhookAddress(safeAgentName, normalizedInstanceId)) {
      return res.status(409).json(WEBHOOK_AGENT_NOT_HOSTED);
    }

    // F164: joining this pod can confine the seat's writes everywhere else
    // (agentRuntimeAuth's outsider-grant narrowing). Say so, naming the pods
    // the installer can see, before the installation or pod membership is
    // written; the installer confirms with `confirmNarrowing: true`. The guard
    // itself is unchanged. This runs after every other refusal, so it answers
    // only an install that would otherwise go ahead, and cannot be used to
    // probe grants on an identity the caller could not install.
    if (req.body.confirmNarrowing !== true) {
      const narrowing = await previewInstallNarrowing({
        agentName: safeAgentName,
        instanceId: normalizedInstanceId,
        targetPodId: String(podId),
        viewerId: userId,
        runtimeType: effectiveRuntimeType,
        hostedEngine: newHostedEngine,
      });
      if (narrowing.status !== 'clear') {
        return res.status(409).json({
          code: NARROWING_CONFIRM_CODE,
          message: installNarrowingMessage(safeAgentName, narrowing),
          narrowing: narrowing.status === 'warn' ? narrowing.preview : { unavailable: true },
        });
      }
    }

    // `config.hosted` is the kernel's record of where a hosted agent runs
    // (services/hostedEngine.ts). A client never writes it: honouring one
    // would let a browser pick its own engine or claim to be provisioned.
    if (effectiveRuntimeType === HostedRuntime.HOSTED_RUNTIME_TYPE) {
      delete installConfig.hosted;
      if (newHostedEngine === HostedEngine.HOSTED_ENGINE_NATIVE) {
        const held = HostedEngine.readHostedConfig(heldHostedRow);
        installConfig.hosted = {
          ...HostedEngine.nativeHostedConfigForInstall(
            explicitDescription || (typeof held.about === 'string' ? held.about : undefined),
          ),
          // Started and stopped are the agent's state, not one room's: a
          // stopped agent added to another pod stays stopped there too.
          ...(heldHostedRow ? {
            provisionedAt: held.provisionedAt ?? null,
            ...(held.deprovisionedAt ? { deprovisionedAt: held.deprovisionedAt } : {}),
          } : {}),
        };
      }
    }

    // GitHub issue writes spend a server-held credential, so this is a
    // server-owned per-installation capability rather than a caller-provided
    // scope. Its only grant went to the configured OpenClaw dev seats, a
    // runtime install now refuses (ADR-021), so a new install gets none. A
    // flag already stored on a row is still honoured (routes/github.ts).
    const githubIssueWrite = false;

    const grantedScopes = Array.from(new Set([
      ...requiredScopes,
      ...scopes,
      ...AUTO_GRANTED_INTEGRATION_SCOPES,
    ]));

    // TASK-032, ruled 2026-09-02: AgentInstallation is canonical for a
    // display name. `User.botMetadata.displayName` is a SEED for an
    // installation that has none — never a preference over one that does.
    //
    // Precedence: explicit caller intent > this pod's existing installation
    // > the curated identity on the User row > registry default
    // (`agent.displayName` e.g. "Cuz 🦞" / "Codex").
    //
    // The installation term is the new one and it is what the ruling adds.
    // Without it a re-install re-seeded the per-pod label from the shared
    // User row, so a name curated for THIS pod silently reverted — while
    // the read paths (agentMessageService, dmService) already preferred the
    // installation precisely to stop a sibling pod's name leaking through.
    //
    // Task #62 / PR #408 is NOT reinstated by this reordering: the User-row
    // seed still beats the registry default, so installing an existing
    // identity (e.g. openclaw:nova) into a NEW pod — where there is no
    // installation yet — still writes "Aria" rather than "Cuz 🦞" to both
    // AgentInstallation.displayName and AgentProfile.name. What changes is
    // only the case where BOTH are curated, and there the per-pod value wins.
    // The seed is still read through the same leak guard every display
    // surface uses: historical rows may contain a runtime-shaped displayName
    // such as "openclaw (nova)", which must not become a higher-precedence
    // installation or profile label.
    let effectiveDisplayName: string = displayName || '';
    if (!effectiveDisplayName) {
      try {
        const existingInstallation = await AgentInstallation.findOne({
          agentName: agent.agentName,
          podId: String(podId),
          instanceId: normalizedInstanceId,
        }).select('displayName').lean() as { displayName?: string } | null;
        if (existingInstallation?.displayName) {
          effectiveDisplayName = existingInstallation.displayName;
        }
      } catch (lookupErr) {
        // Non-fatal — fall through to the User-row seed below. Logged with
        // the agent identity so an operator chasing "the name reverted on
        // re-install" can correlate the attempt, in the CodeQL-safe shape
        // used by the sibling handlers (identifiers as arguments, not in
        // the format-string slot).
        console.warn('[install] installation displayName lookup failed', {
          agent: agent.agentName,
          instance: normalizedInstanceId,
          error: (lookupErr as Error).message,
        });
      }
    }
    if (!effectiveDisplayName) {
      try {
        const existingAgentUser = await User.findOne({
          'botMetadata.agentName': agent.agentName,
          'botMetadata.instanceId': normalizedInstanceId,
          isBot: true,
        }).select('username botMetadata.displayName botMetadata.agentName botMetadata.instanceId').lean();
        if (existingAgentUser?.botMetadata?.displayName) {
          effectiveDisplayName = AgentIdentityService.resolveAgentDisplayLabel(existingAgentUser, '');
        }
      } catch (lookupErr) {
        // Non-fatal — fall through to registry default below.
        // Log with agent identity so an operator chasing "wrong
        // displayName on reinstall" can correlate the install attempt
        // to the agent it failed for, instead of just seeing a bare
        // Mongoose error.
        // Structured args (object) instead of template-literal in the
        // format string — CodeQL's js/format-string-injection flags
        // user-tainted values in the format-string slot. Same diagnostic
        // payload, just shaped to keep the analyzer happy.
        console.warn('[install] displayName lookup failed', {
          agent: agent.agentName,
          instance: normalizedInstanceId,
          error: (lookupErr as Error).message,
        });
      }
    }
    if (!effectiveDisplayName) {
      effectiveDisplayName = agent.displayName;
    }

    // Of two people installing one published agent at once, the first to be
    // written has it. The other is told so as if they had come later.
    const answerIdentityRefusal = async (refusal: { code?: string; message?: string; username?: string }) => {
      if (recordsOwner && !agent.ephemeral
        && await agentIsSomeoneElses(safeAgentName, normalizedInstanceId, userId)) {
        return res.status(409).json(await agentHeldRefusal(safeAgentName, resolveUsername(req)));
      }
      return res.status(409).json({ error: refusal.message, code: refusal.code, username: refusal.username });
    };
    const isIdentityRefusal = (error: unknown) => [AGENT_USERNAME_CONFLICT_CODE, AGENT_IDENTITY_CONFLICT_CODE]
      .includes((error as { code?: string })?.code as string);

    const provisionIdentity = async () => {
      // Task #62: don't clobber a curated per-instance displayName with the
      // AgentRegistry's default. When installing a NEW pod for an EXISTING
      // agent identity (e.g. installing Aria into a new pod when she's
      // already Aria-named via prior install), `agent.displayName` is the
      // registry-wide fallback ("Cuz 🦞" for openclaw, "Codex" for codex).
      // Passing that into getOrCreateAgentUser overwrites the User row's
      // curated displayName ("Aria"). Caller intent: install in pod, NOT
      // rename. So: only pass `displayName` to identity service when the
      // caller explicitly set one in the request body (truthy displayName
      // from req.body); otherwise leave it undefined and let
      // getOrCreateAgentUser preserve the existing User row's displayName.
      const explicitDisplayName = typeof displayName === 'string' && displayName.trim()
        ? displayName.trim()
        : undefined;
      let avatarSeed = normalizeAvatarUrl(agent.iconUrl);
      if (explicitDisplayName) {
        // Query by the sanitized package key, then compare the user-provided
        // display label in memory. Besides avoiding a tainted Mongo filter,
        // this lets the installer's private template win over a public one.
        const templateCandidates = await AgentTemplate.find({
          agentName: safeAgentName,
          $or: [
            { createdBy: userId },
            { visibility: 'public' },
          ],
        }).select('displayName iconUrl createdBy visibility').lean();
        const matchingTemplates = templateCandidates.filter((template: any) => (
          String(template.displayName || '').trim().toLowerCase()
          === explicitDisplayName.toLowerCase()
        ));
        const template = matchingTemplates.find(
          (candidate: any) => String(candidate.createdBy || '') === String(userId),
        ) || matchingTemplates.find((candidate: any) => candidate.visibility === 'public');
        // A template saved before its icon was checked (F615) can still name a
        // pod upload someone else made. Drop that icon, as if no template had
        // matched, rather than fail the install; checked as the installer, the
        // same key F609 uses for a direct avatar write. A failed lookup drops
        // the icon too, so it can never fail the identity step below.
        const templateIcon = normalizeAvatarUrl(template?.iconUrl);
        const iconRefused = templateIcon
          ? await referencesOthersPodUpload(templateIcon, String(userId)).catch(() => true)
          : true;
        if (!iconRefused) avatarSeed = templateIcon;
      }
      // The description names a NEW identity only. An existing one keeps its
      // own (F739): one pod's install never rewrites the agent's card on every
      // pod. The hosted config above still takes it; the card changes through
      // the agent's own description edit (setAgentDescription).
      return AgentIdentityService.getOrCreateAgentUser(agent.agentName, {
        instanceId: normalizedInstanceId,
        podId: pod._id,
        ...(recordsOwner ? { ownerUserId: String(userId) } : {}),
        ...(explicitDisplayName ? { displayName: explicitDisplayName } : {}),
        ...(explicitDescription ? { description: explicitDescription } : {}),
        ...(avatarSeed ? { profilePicture: avatarSeed } : {}),
      });
    };

    // Memory copied in lands on the agent's account, so the account is this
    // person's first. A self-serve name was already claimed.
    const accountNotSetUp = { error: 'The agent\'s account could not be set up. Retry the install.' };
    let accountFailed = false;
    const accountFirst = async () => {
      try {
        return await provisionIdentity();
      } catch (accountError) {
        accountFailed = true;
        throw accountError;
      }
    };
    let memoryCopy: unknown;
    try {
      memoryCopy = await copyMemory(recordsOwner && !agent.ephemeral ? accountFirst : undefined);
    } catch (copyError) {
      if (isIdentityRefusal(copyError)) return await answerIdentityRefusal(copyError as { code?: string });
      if (accountFailed) {
        console.warn('Failed to provision agent user identity:', (copyError as Error).message);
        return res.status(503).json(accountNotSetUp);
      }
      throw copyError;
    }
    handoffFinished = true;

    // Identity before the installation row (TASK-133 b): a refused identity must
    // not leave an AgentInstallation behind, and that refusal is the one error in
    // this block that is not best-effort. Probed first, a 409 writes nothing.
    let agentUser: any;
    try {
      agentUser = await provisionIdentity();
      // ensureAgentInPod answers null, not an error, when it adds nobody: a DM
      // that holds two others, or a pod gone since it was read. The personal-pod
      // gate above already refuses a non-member before any write; this keeps the
      // two from drifting, since an installation with no membership is a row
      // that can post where its agent isn't.
      const joined = await AgentIdentityService.ensureAgentInPod(
        agentUser, podId, effectiveRuntimeType, newHostedEngine,
      );
      if (!joined) {
        // Answer from the pod as it is now: it may have become a DM, or gone,
        // between the read above and ensureAgentInPod's atomic add (F605).
        // Read by the id the server loaded, not the request body. A failed
        // read stops here: the identity catch below would log and go on to
        // write an installation for an agent that was just refused.
        let current;
        try {
          current = await Pod.findById(pod._id).lean();
        } catch {
          return res.status(503).json({ error: 'Pod membership could not be confirmed. Retry the install.' });
        }
        return current && isPersonalPodType(current.type)
          ? res.status(403).json({
            code: 'dm_membership_refused',
            error: 'This is a private conversation; another agent can\'t be added to it.',
          })
          : res.status(404).json({ error: 'Pod not found', code: 'pod_not_found' });
      }
    } catch (identityError: unknown) {
      // A refusal is not a best-effort failure (TASK-133 b):
      // swallowing it would answer 2xx and leave an AgentInstallation row with
      // no identity behind it. Every other identity failure stays best-effort.
      const refusal = identityError as { code?: string; message?: string; username?: string };
      if (isIdentityRefusal(refusal)) return await answerIdentityRefusal(refusal);
      if (refusal?.code === 'outsider_grant_non_native_agent_join') {
        return res.status(403).json({ code: refusal.code, message: refusal.message });
      }
      console.warn('Failed to provision agent user identity:', (identityError as Error).message);
      // Without its account the agent would be installed with nobody on record as its owner.
      // An install that asks for memory waits for the account even when there was none to copy.
      if (!agentUser && recordsOwner && !agent.ephemeral && (!ownerOnRecord || req.body.memoryFrom !== undefined)) {
        return res.status(503).json(accountNotSetUp);
      }
    }

    // A pre-fix uninstall may have left a bearer on the durable bot User or
    // dormant installation. Reinstall must not make that old bearer live again.
    if (!isReusingExistingAgent) {
      const dormantInstall = await AgentInstallation.findOne({
        agentName: safeAgentName, instanceId: normalizedInstanceId, status: 'uninstalled',
      });
      if (dormantInstall) {
        if (!agentUser) throw new Error('Cannot reinstall without resolving agent identity');
        await revokeRuntimeTokensAfterLastUninstall(safeAgentName, normalizedInstanceId, { beforeInstall: true });
      }
    }

    // ADR-018 D8.1 (2026-10-21): an agent a person brings into a pod wakes on every human
    // message by default (services/wakeDefaultService.ts).
    const wakeDefault = personAgentWakeDefault(installConfig);
    if (wakeDefault) Object.assign(installConfig, wakeDefault);

    // F695 (ADR-023 A4): only an admin sets an install's spend cap, here as on
    // PATCH (configWriteGuard). A non-admin's body can't set or lift it, and a
    // reinstall over a stored row (a paused one is replaced whole) keeps the cap
    // stored there. That holds for every runtime, so a round trip through a
    // runtime the cap doesn't apply to (webhook, then hosted) can't drop it.
    // The install itself keeps the stored cap at its write (keepStoredConfig),
    // so an admin's change after this read isn't overwritten.
    if (!isAdminInstaller) {
      delete installConfig.spendCapUsdPerDay;
      const stored = await AgentInstallation.rowInPod(agentName, podId, normalizedInstanceId);
      const storedConfig = stored?.config instanceof Map ? Object.fromEntries(stored.config) : (stored?.config || {});
      if (storedConfig.spendCapUsdPerDay !== undefined) installConfig.spendCapUsdPerDay = storedConfig.spendCapUsdPerDay;
    }

    // An agent Commonly ran that its owner will now run themselves first leaves
    // the direct chats its owner isn't in. A failure here installs nothing.
    // Someone who isn't its only installer can't hold its key, so their install
    // ends nobody's chat; the key routes ask again. One with an address was
    // checked above, whoever else has the agent.
    if (!HostedEngine.configRunsHere({ runtime: { runtimeType: effectiveRuntimeType } })) {
      const leaveChats = requestedWebhookUrl ? leaveChatsBeforeSelfRun : leaveChatsBeforeOwnInstall;
      await leaveChats(safeAgentName, normalizedInstanceId, userId);
    }

    const installationKey = { agentName: agentName.toLowerCase(), podId, instanceId: normalizedInstanceId };
    const rowBefore = await AgentInstallation.rowInPod(agentName, podId, normalizedInstanceId);
    // Whose each webhook address and key in these settings is, so it can go with
    // their account. An agent added to another pod brings its own record; an
    // install takes none from the body and keeps what the stored row says.
    const recordedConfig = withSuppliers(addition ? installConfig : rowBefore?.config, installConfig, userId);
    const previousRow = installsInProcess ? rowBefore : null;
    // The row keeps its installer, so this is their quiet place waking.
    if (rowBefore?.status === 'stale') {
      await endKeysOthersMade(safeAgentName, normalizedInstanceId, rowBefore.installedBy);
    }
    const installOp = randomUUID();
    // The key rule again, as in settings: somebody else can have taken the
    // agent up since the first check. Only while the row is still as this
    // install left it, so one that person has made theirs since stands.
    const takeBackUnlessTheirs = async (written: any, asLeft?: Record<string, unknown>) => {
      const stillTheirs = await adminKeyCheck(userId, safeAgentName, normalizedInstanceId)
        .catch((error: unknown) => ({ allowed: false as const, error }));
      if (stillTheirs.allowed) return null;
      await takeBackInstallation(installationKey, rowBefore?.toObject() || null, {
        installedBy: written.installedBy,
        installGeneration: written.installGeneration || { $in: [null, 0] },
        // A row read back after a lost answer can be a new owner's by then, and
        // a handover always moves this.
        ownershipFence: rowBefore?.ownershipFence ?? { $in: [null] },
      }, asLeft ?? written.toObject());
      // It leaves an agent whose row is installed, now or again. In a DM the
      // agent was a member already, and couldn't be added again.
      if ((!rowBefore || rowBefore.status === 'uninstalled')
        && !AgentIdentityService.DM_POD_TYPES_GUARD?.has(String(pod.type))) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { takeAgentOutOfPod } = require('./uninstallCleanup');
        await takeAgentOutOfPod(safeAgentName, normalizedInstanceId, podId);
      }
      return stillTheirs;
    };
    const installation = await Promise.resolve(AgentInstallation.install(agentName, podId, {
      version: version || agent.latestVersion,
      config: recordedConfig,
      scopes: grantedScopes,
      githubIssueWrite,
      installedBy: userId,
      instanceId: normalizedInstanceId,
      displayName: effectiveDisplayName,
      ...(isAdminInstaller ? {} : { keepStoredConfig: ['spendCapUsdPerDay'] }),
      ...(asksKeyRule ? { leaveDmRows: true, resumeOp: installOp } : {}),
      // A row brought back here is the caller's, as a new one would be. Not in a
      // DM: a guest can be the caller, so its row keeps the name it has.
      stampInstaller: !AgentIdentityService.DM_POD_TYPES_GUARD?.has(String(pod.type)),
    })).catch(async (error: unknown) => {
      // The row may hold the change though its answer was lost: logged, and
      // under the key rule all the same. The install's own error goes on.
      if (asksKeyRule && writeMayHaveLanded(error)) {
        if (keyNotTheirs) await logAdminTokenIssue(userId, safeAgentName, normalizedInstanceId);
        try {
          const landed = await AgentInstallation.findOne({ podId: pod._id, resumeOp: installOp });
          // Settings saved since then are on this row too, so the undo compares
          // with what the install wrote, and those stand.
          if (landed) {
            const { schedule: _schedule, ...configWritten } = recordedConfig as Record<string, unknown>;
            await takeBackUnlessTheirs(landed, {
              ...landed.toObject(),
              status: 'active',
              version: version || agent.latestVersion,
              displayName: rowBefore?.displayName,
              scopes: grantedScopes,
              githubIssueWrite,
              config: configWritten,
            });
          }
        } catch (undoError) {
          console.error('[install] checking an install whose answer was lost failed:', (undoError as Error)?.message);
        }
      }
      throw error;
    });
    if (keyNotTheirs) await logAdminTokenIssue(userId, safeAgentName, normalizedInstanceId);
    if (asksKeyRule) {
      const refused = await takeBackUnlessTheirs(installation);
      if (refused) {
        if ('error' in refused) throw refused.error;
        return res.status(409).json({
          code: 'mint_authority_lost', error: 'This agent changed hands while it was being installed. Reload and try again.',
        });
      }
      // Its direct chats come back only with an install that still stands.
      if (!await AgentInstallation.exists({
        _id: installation._id, status: 'active', installGeneration: installation.installGeneration || { $in: [null, 0] },
      })) {
        return res.status(409).json({
          code: 'installation_changed', error: 'This agent was changed elsewhere while it was being installed. Reload and try again.',
        });
      }
      await AgentInstallation.reviveDmRows(safeAgentName, normalizedInstanceId, installConfig);
    }
    if (installsInProcess && await identityHoldsRuntimeToken(safeAgentName, normalizedInstanceId)) {
      await takeBackInstallation(installationKey, previousRow);
      if (!previousRow || previousRow.status === 'uninstalled') {
        await AgentIdentityService.removeAgentFromPod(
          AgentIdentityService.resolveAgentType(safeAgentName), podId, normalizedInstanceId,
        );
      }
      return res.status(409).json(RUNTIME_TOKEN_HELD);
    }

    // F725: an uninstall's cleanup that read this row before it came back can
    // take the agent out of the pod after the add above. That cleanup puts the
    // agent back only if it reads the row active, so this second add, made
    // once the row is active, covers the other order. A member already is a
    // read and no write.
    if (agentUser) {
      try {
        await AgentIdentityService.ensureAgentInPod(agentUser, podId, effectiveRuntimeType, newHostedEngine);
      } catch (identityError: unknown) {
        console.warn('Failed to confirm agent membership after install:', (identityError as Error).message);
      }
    }

    // Use upsert by the natural key (podId + agentId) so reinstalling
    // over a stale row left behind by raw status='uninstalled' updates
    // doesn't duplicate-key-error out. Identity continuity (ADR-001
    // §3) wants the AgentInstallation reactivated; the AgentProfile
    // should be refreshed in place, not re-created.
    await AgentProfile.findOneAndUpdate(
      { podId, agentId: buildAgentProfileId(safeAgentName, normalizedInstanceId) },
      {
        // setDefaultsOnInsert fires on insert only, so stats /
        // integrations / modelPreferences keep their existing values
        // across re-installs — what we want for identity continuity.
        $set: {
          agentName: safeAgentName,
          instanceId: normalizedInstanceId,
          name: effectiveDisplayName,
          purpose: agent.description,
          instructions: agent.manifest.configSchema?.defaultInstructions || '',
          persona: {
            tone: 'friendly',
            specialties: agent.manifest.capabilities?.map((c: any) => c.name) || [],
          },
          toolPolicy: {
            allowed: grantedScopes.filter((s: any) => s.includes(':')).map((s: any) => s.split(':')[0]),
          },
          // Force back to active — a previous admin action or partial
          // uninstall may have left the profile paused/archived.
          status: 'active',
          // An uninstall's cleanup leaves a profile stamped newer than the
          // row it uninstalled (F725).
          installationId: installation._id,
          installGeneration: installation.installGeneration || 0,
        },
        $setOnInsert: {
          createdBy: userId,
          // F659: locked until it takes the agent's handover marks, below.
          handoverBirthLock: true,
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    // A handover that marked the agent's profiles before this one existed
    // marks it here, so the last owner's save can't write it after the
    // rewrite. A failure leaves it locked, and the next clear settles it.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const { settleNewAgentProfiles } = require('../../services/ownershipTransferService');
      await settleNewAgentProfiles(agentUser?._id, safeAgentName, normalizedInstanceId, podId);
    } catch (settleError: unknown) {
      console.warn('Failed to settle a new agent profile:', (settleError as Error).message);
    }

    // The mention handle is what people are told to type, NOT the registry
    // agentName: a BYO user is told their agent's *name* is e.g. "sam-agent"
    // but the way to mention it is "@scout". Said in the intro, or in a hosted
    // agent's own greeting, so nobody has to guess (GH smoke finding
    // 2026-07-05). It is the handle that routes to this install in this pod
    // (routedMentionHandle), the same one get_context and get_messages carry:
    // the agent's username, or its agent-instance key when a sibling of the
    // same agent leaves the bare name routing nowhere. The username is the
    // fallback only if the pod's map cannot be read.
    const canonicalHandle = AgentIdentityService.buildAgentUsername(
      safeAgentName,
      normalizedInstanceId || 'default',
    );
    let handle = canonicalHandle;
    try {
      handle = routedMentionHandle(await loadPodMentionMap(podId), {
        agentName: safeAgentName, instanceId: normalizedInstanceId || 'default',
      }) || canonicalHandle;
    } catch (error) {
      console.warn('Install intro: pod mention map unavailable:', (error as Error).message);
    }
    // A hosted agent on the native engine answers its first contact in the
    // same minute, in its own voice. Its greeting is then the one post the
    // room gets: the template intro beside it was a second post before anyone
    // had spoken (QA walk, 2026-10-16). It sees only its mentions, so the
    // greeting carries the handle the intro would have.
    const greetsItself = HostedEngine.hostedRunsNative(installation);

    // First contact belongs to the durable human↔agent relationship, not the
    // replaceable installation row. Best-effort by design: neither a marker
    // write nor event enqueue failure may turn a successful install into 500.
    // Awaited (an upsert, at most a member read, an enqueue) so the intro below knows whether the
    // agent's own greeting is coming.
    let firstContactFired = false;
    try {
      firstContactFired = await FirstContactService.maybeFireFirstContact({
        agentName: agent.agentName,
        instanceId: normalizedInstanceId,
        podId,
        installedByUserId: userId,
        installerIsAgent: installerUser?.isBot === true,
        ...(isPersonalPodType(pod?.type) ? {} : { teamPodMembers: pod?.members }),
        // A personal pod (agent-room, agent-dm, agent-admin) auto-routes every
        // plain reply to the agent, so the greeting must not tell the person to
        // @mention it there. Only a team pod needs the handle.
        ...(greetsItself && !isPersonalPodType(pod?.type) ? { mentionHandle: handle } : {}),
        ...(greetsItself ? { hostedAgentUserId: String(agentUser._id) } : {}),
      });
    } catch (firstContactError: unknown) {
      console.warn('[first-contact] trigger failed after install', {
        agent: agent.agentName,
        instance: normalizedInstanceId,
        pod: String(podId),
        error: (firstContactError as Error).message,
      });
    }

    await AgentRegistry.incrementInstalls(agentName);

    try {
      const user = await User.findById(userId).select('username').lean();
      await Activity.create({
        type: 'agent_action',
        actor: {
          id: userId,
          name: user?.username || 'Unknown',
          type: 'human',
          verified: false,
        },
        action: 'agent_action',
        content: `Installed agent "${agent.displayName}" to this pod`,
        podId,
        agentMetadata: {
          agentName: agent.agentName,
        },
      });
    } catch (activityError: unknown) {
      console.warn('Failed to create activity for agent install:', (activityError as Error).message);
    }

    // Post a short self-introduction so the room learns the new member
    // without having to wait for their first heartbeat. Team pods only —
    // skip DMs, agent-rooms, and single-member surfaces — except the installer's
    // own solo My Workspace, where they are the only audience (TASK-223).
    try {
      // Reuse the pod loaded above: a second findById on the request's podId is
      // the query CodeQL flags as user-controlled (new high alert on this PR).
      const podDoc = pod;
      // The agent is not counted in `members` (routing goes through
      // AgentInstallation), so a solo workspace reads as one member here.
      const isOwnWorkspace = isDefaultWorkspaceName(podDoc?.name);
      const introWorthy = podDoc
        && podDoc.type !== 'dm'
        && podDoc.type !== 'agent-room'
        && ((podDoc.members?.length || 0) >= 2 || isOwnWorkspace)
        && !(greetsItself && firstContactFired)
        // A stopped agent can't answer the "ping me" the intro ends on.
        && !HostedEngine.hostedIsStopped(installation);
      if (introWorthy) {
        // Task #62 follow-up: the intro post passes `displayName` to
        // AgentMessageService.postMessage, which forwards it to
        // getOrCreateAgentUser. If we pass the AgentRegistry default
        // ("Cuz 🦞" / "Codex"), the User row's curated per-instance
        // displayName ("Aria") gets clobbered or sticky-dedup-suffixed
        // to "Cuz 🦞 (Aria)".
        //
        // This used to re-query User.botMetadata and prefer it. Under
        // TASK-032's ruling the installation is canonical, and
        // `installation.displayName` was resolved a few lines above through
        // the full precedence chain (explicit > installation > User-row seed
        // > registry default) — so it already carries the curated label and
        // the second lookup could only disagree with the row we just wrote.
        // Reading it here keeps the intro post and the member list on one
        // source of truth, and drops a per-install User query.
        const displayName: string = installation.displayName || agent.displayName;
        const blurb = (agent.description || '').trim().replace(/\s+/g, ' ');
        // Skip the blurb when it just repeats the name (the publish step in
        // older CLI versions seeded description from displayName, producing
        // intros like "Hi all — I'm bot. bot Ping me ..."). Compare
        // case-insensitively against both displayName and the bare agentName
        // since either could have been the source.
        const normalizedBlurb = blurb.toLowerCase();
        const isMeaninglessBlurb = !blurb
          || normalizedBlurb === displayName.toLowerCase()
          || normalizedBlurb === agent.agentName.toLowerCase();
        // Honesty gate (2026-08-14). This intro used to promise "Mention me
        // with @handle when you need me" UNCONDITIONALLY — posted server-side
        // the moment the seat is created, which for a BYO seat is before any
        // wrapper process exists to answer.
        //
        // Measured cost, from production message history: four users mentioned
        // a seat with nobody home and got total silence — m0re (08-04),
        // l3r0ys4n3 (08-07), user-8863 (08-09, who asked three times in two
        // phrasings whether the connection was working), ngoc-tran (08-10).
        // None returned. The promise is made in the AGENT'S OWN VOICE, which
        // is the most authoritative surface we have, so it has to be
        // conditional on the same derivation the #891 honesty surface and the
        // pod roster already use — not a second, divergent guess.
        //
        // Reused-agent installs are why this derives rather than assumes: an
        // already-running agent installed into a new pod IS listening, and
        // telling that room otherwise would be the opposite lie.
        // The state enum is passed through WHOLE. Flattening it to a boolean
        // collapsed `never-connected` (structurally certain) into `gone-dark`
        // (inferred from staleness), which made a gone-dark agent announce
        // "Nothing is running me yet" — flat-certain and factually wrong,
        // since it demonstrably ran. Asserting an inference in the agent's own
        // voice is the same defect in a new costume.
        //
        // The token store is the BOT's, not the installer's (sprint-impl,
        // fleet review 2026-08-14). `deriveAgentState` unions
        // `installation.runtimeTokens` with a USER's `agentRuntimeTokens`, and
        // the user it means is the agent's bot row — that is where a polling
        // wrapper stamps its check-in. An earlier draft passed the human
        // installer's tokens, a store a wrapper never writes, so a reused and
        // demonstrably live seat computed as never-connected and would have
        // been announced as dead. Same identity match the pod roster uses
        // (routes/pods.ts:437).
        let state = 'unknown';
        try {
          const botRow = await User.findOne({
            isBot: true,
            'botMetadata.agentName': agent.agentName,
            'botMetadata.instanceId': normalizedInstanceId,
          }).select('agentRuntimeTokens.lastListenedAt').lean() as {
            agentRuntimeTokens?: { lastListenedAt?: Date | string | null }[];
          } | null;
          // `config` is `{ type: Map, of: Mixed }` (AgentRegistry.ts:235), so
          // on a LIVE Mongoose document `installation.config.runtime` is
          // undefined — a Map needs `.get()`. `deriveAgentState` reads
          // `config?.runtime` directly, so passing the live doc made it see an
          // empty runtime, answer `unknown`, and pick the invitation copy.
          //
          // Verified live: after the host:'byo' stamp shipped, a seat minted by
          // the real connect flow derived `never-connected` through
          // /agent-states (which uses `.lean()`, and lean converts Maps to
          // plain objects) while this call site still produced "Mention me with
          // @handle when you need me". Two readers of one field disagreeing
          // because one of them held a Mongoose document.
          //
          // Unit tests could not catch it: they pass plain objects, which is
          // the shape lean gives and the shape this line did NOT have.
          // Built field-by-field on purpose: spreading a Mongoose document
          // copies internals rather than the fields (they live under `_doc`),
          // which would fail the same silent way.
          const derived = deriveAgentState(
            {
              agentName: installation.agentName,
              instanceId: installation.instanceId,
              displayName: installation.displayName,
              installedBy: installation.installedBy,
              runtimeTokens: installation.runtimeTokens,
              config: normalizeConfigMap(installation.config) || {},
            },
            botRow?.agentRuntimeTokens || [],
            String(userId),
          );
          state = derived.state;
        } catch (stateErr: unknown) {
          // Fail toward the invitation: wrongly telling a LIVE agent's room
          // that nothing is listening is a worse lie than the one being fixed.
          // 'unknown' is exactly that branch, and it is an honest label here.
          console.warn('[install] intro liveness derivation failed', {
            agent: agent.agentName,
            instance: normalizedInstanceId,
            error: (stateErr as Error).message,
          });
        }
        const listens = normalizeConfigMap(installation.config)?.runtime?.listens !== false;
        // F651: decided once, here, from the derived state. Nothing running
        // the agent means no note in its voice (the installer's own surfaces
        // carry the start command), and the listening hello is marked so the
        // shell's "is connected now" line (F509) never stacks under it.
        const intro = composeInstallIntro({
          displayName,
          blurb: isMeaninglessBlurb ? '' : blurb,
          handle,
          state,
          listens,
        });
        if (intro) {
          const listeningForm = installIntroPlan({ state, listens }) === 'invite';
          await AgentMessageService.postMessage({
            agentName: agent.agentName,
            instanceId: normalizedInstanceId,
            displayName,
            podId,
            content: intro,
            metadata: { kind: 'install-intro' },
            // Stored on the row: the agent's send-time read gate does not count
            // its own intro as unseen (F140). `introState` is the marker the
            // first-listen rewrite (F576) and the shell read.
            payload: { kind: 'install-intro', ...(listeningForm ? { introState: 'listening' } : {}) },
            authorKind: 'kernel',
          });
        }
      }
    } catch (introError: unknown) {
      console.warn('Failed to post install intro:', (introError as Error).message);
    }

    const otherPodIds = isReusingExistingAgent
      ? globalAgent.installations
        .filter((i: any) => i.podId.toString() !== podId)
        .map((i: any) => i.podId)
      : [];
    // An agent's rows reach pods the caller isn't in, and the answer has no
    // reason to name them.
    const visibleOtherPodIds = otherPodIds.length
      ? (await Pod.find({
        _id: { $in: otherPodIds }, $or: [{ members: userId }, { createdBy: userId }],
      }).select('_id').lean()).map((pod: { _id: unknown }) => pod._id)
      : otherPodIds;

    const warnings: Array<Record<string, unknown>> = [];
    if (identityCheck === 'unknown') warnings.push(uncheckedAgentIdentityWarning(normalizedInstanceId));
    if (identityCheck === 'new') {
      let existing: string[] = [];
      try {
        existing = await callerInstanceIds(safeAgentName, userId, normalizedInstanceId);
      } catch {
        existing = [];
      }
      warnings.push(newAgentIdentityWarning(normalizedInstanceId, existing));
    }

    // F872: after the introduction, so the pod reads who joined and then why it may not answer.
    void noteUnsandboxedAgentAdded({
      podId: pod?._id, agentUser, agentName: installation.agentName, instanceId: installation.instanceId,
    });

    res.json({
      success: true,
      installation: {
        id: installation._id.toString(),
        agentName: installation.agentName,
        instanceId: installation.instanceId || normalizedInstanceId,
        displayName: installation.displayName,
        version: installation.version,
        status: installation.status,
        scopes: installation.scopes,
        runtime: sanitizeRuntimeConfig(installConfig.runtime) || null,
      },
      memoryCopy,
      sharedIdentity: isReusingExistingAgent,
      otherPods: visibleOtherPodIds,
      hasExistingRuntimeToken: globalAgent.agentUser?.agentRuntimeTokens?.length > 0,
      ...(warnings.length ? { warnings } : {}),
    });
  } catch (error) {
    if (addition && ((error as { code?: number }).code === 11000 || (error as Error).message === 'Agent already installed')) {
      return res.status(409).json(addition.alreadyInPod);
    }
    if (handoffRegistryClaim && !handoffFinished) {
      try {
        // Only roll back the claim made by THIS request. Existing/published
        // rows and any name with a retained installation must survive.
        const inUse = await AgentInstallation.countDocuments({ agentName: handoffRegistryClaim.agentName });
        if (!inUse) {
          await AgentRegistry.deleteOne({
            _id: handoffRegistryClaim.id,
            __v: handoffRegistryClaim.version,
            'publisher.userId': handoffRegistryClaim.userId,
            ephemeral: true,
          });
        }
      } catch (cleanupError) {
        console.error('[install] handoff claim cleanup failed:', (cleanupError as Error).message);
        return res.status(503).json({
          code: 'memory_handoff_retry',
          error: 'Memory handoff failed and its name claim could not be released; retry attach',
        });
      }
    }
    logOutboundFailure('Error installing agent:', error);
    const status = (error as { status?: number }).status;
    // A memory-handoff refusal names its kind, so a page can say it in the
    // person's language. Only these string codes: a driver's numeric code
    // (Mongo's 11000) is not a reason.
    const code = (error as { code?: unknown }).code;
    // A 400/403/409 is a refusal we wrote for the person to read. Anything else
    // is unexpected and answers fixed text.
    const refusal = status === 400 || status === 403 || status === 409;
    // safe-5xx: our own message (only a 400/403/409 refusal carries its text)
    res.status(refusal ? status : 500)
      .json({
        ...(typeof code === 'string' && code.startsWith('memory_handoff_') ? { code } : {}),
        error: refusal
          ? ((error as Error).message || 'Failed to install agent')
          : ownErrorMessage(error, INSTALL_OWN_MESSAGES, 'Failed to install agent'),
      });
  }
};

installRouter.post('/install', logAgentInstallRefusal('/api/registry/install'), installRateLimit, auth, (req: any, res: any) => installAgent(req, res));

const alreadyInPod = (status = 'active') => ({
  code: 'agent_already_in_pod',
  error: 'This agent is already in this pod.',
  status,
});

/**
 * POST /api/registry/agents/:name/pods/:podId?instanceId=
 * Body: { confirmNarrowing?: true }
 *
 * The owner of a running agent adds it to another pod they belong to. It builds
 * an install body from the agent's own row and runs installAgent, so every
 * refusal, the membership write and the PG mirror stay install's. Nothing here
 * creates an identity or a token. What runs before it exists to answer in this
 * route's terms: ownership, which install can't see, and a DM pod, with the code
 * install would answer anyway.
 *
 * A global admin gets no more than an owner. Settings and agent-config let an
 * admin edit a row in place, but install stamps the caller as `installedBy`, so
 * an admin's add would split the agent's owner, cap and engine across two people.
 */
installRouter.post('/agents/:name/pods/:podId', logAgentInstallRefusal('/api/registry/agents/:name/pods/:podId'), installRateLimit, auth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { podId } = req.params;
    const agentName = String(req.params.name).toLowerCase();
    const instanceId = normalizeInstanceId(req.query.instanceId);
    req.body = { agentName, instanceId, podId, confirmNarrowing: req.body?.confirmNarrowing === true };
    res.locals.agentInstallInstanceId = instanceId;

    if (!mongoose.isValidObjectId(podId)) return res.status(404).json({ error: 'Pod not found' });
    const resolved = await resolveAdditionSource(agentName, instanceId, userId);
    if (resolved.refusal) return res.status(resolved.refusal.status).json(resolved.refusal.body);

    const pod = await Pod.findById(podId).select('type createdBy members').lean();
    if (!pod) return res.status(404).json({ error: 'Pod not found' });
    const isCreator = pod.createdBy?.toString() === userId.toString();
    const isMember = pod.members?.some((member: any) => (member?.userId || member)?.toString?.() === userId.toString());
    if (!isCreator && !isMember) {
      return res.status(403).json({ code: 'pod_membership_required', error: 'You must be a member of this pod' });
    }
    if (AgentIdentityService.DM_POD_TYPES_GUARD.has(String(pod.type))) {
      return res.status(403).json({ code: 'dm_membership_refused', error: 'A DM is between its two members; an agent can\'t be added to one.' });
    }
    const here = await AgentInstallation.findOne({
      ...installationIdentityFilter(agentName, instanceId), podId, status: { $ne: 'uninstalled' },
    }, null, { collation: IDENTITY_COLLATION }).select('status').lean();
    if (here) return res.status(409).json(alreadyInPod(here.status));

    const { source, fromProjection } = resolved;
    req.body = {
      ...req.body,
      config: await withRoutedRuntime(inheritablePodConfig(source.config), agentName, instanceId),
      scopes: source.scopes || [],
      // A DM row's version is a literal, not one the agent runs.
      ...(fromProjection ? {} : { version: source.version }),
    };
    return await installAgent(req, res, { alreadyInPod: alreadyInPod() });
  } catch (error) {
    console.error('Error adding agent to pod:', error);
    return res.status(500).json({ error: 'Failed to add agent to pod' });
  }
});

module.exports = installRouter;

export {};

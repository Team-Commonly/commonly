/**
 * /api/hosted — the "Run it here" surface (ADR-023 W2).
 *
 * A user installs an agent with `config.runtime.runtimeType: 'hosted'` through
 * the ordinary registry install (which is where the per-user agent cap is
 * enforced), then calls POST /provision here. This route mints the agent's
 * runtime token server-side and hands it to the hosted runtime with the
 * operator's admin bearer — the browser never sees either secret, and the
 * terminal step a stranger would otherwise hit simply is not there.
 *
 * Ownership is the sole-installer predicate: the caller must be the
 * `installedBy` of an active installation for that identity. A DM's row names
 * the agent's owner, so a person DMing someone else's agent is a guest here.
 * Admins get no bypass; provisioning someone else's agent is not an ops action.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';
import { createHash } from 'crypto';
import { logOutboundFailure } from '../utils/safeErrorLog';

const auth = require('../middleware/auth');
const { AgentInstallation } = require('../models/AgentRegistry');
const User = require('../models/User');
const AgentIdentityService = require('../services/agentIdentityService');
const { completeConnectAgentStarterTask } = require('../services/starterTaskService');
const hostedRuntime = require('../services/hostedRuntimeService');
const { installationIdentityFilter } = require('../services/agentInstallationIdentity');
const { hostedEngineAvailable, isNativeRuntimeAvailable } = require('../services/nativeRuntimeService');
const {
  HOSTED_ENGINE_NATIVE,
  engineForNewHostedInstall,
  hostedEngineOf,
  readHostedConfig,
} = require('../services/hostedEngine');
const { markByoOpened, markWelcomeHostedStart, markWelcomeHostedClick } = require('../services/onboardingMarks');
const { usageAllowed } = require('../services/usageEvents');
const { resolveWelcomeHostedStart } = require('../services/welcomeHostedStart');
const { agentIsSomeoneElses } = require('../services/agentHolder');
const { isPersonRunBuiltIn } = require('../services/agentNames');
const { othersStillHold, recordFailure, runtimeCredentialRefusal } = require('../services/runtimeIdentityOwnership');
const { logInstallRefusal } = require('../services/installRefusalLog');
const {
  revokeRuntimeTokensForAgent,
  issueRuntimeTokenForAgent,
  readRuntimeTokens,
  revokeRuntimeTokensRead,
} = require('./registry/tokens');

const router = express.Router();

const hostedRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: { get?: (header: string) => string | undefined; ip?: string }) => {
    const authHeader = req.get?.('authorization');
    if (authHeader) {
      return `tok:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
    }
    return cloudflareIpRateLimitKeyGenerator(req as never);
  },
  handler: (_req: unknown, res: express.Response) => {
    res.status(429).json({ message: 'rate limit exceeded: 30 hosted-runtime requests per 60s' });
  },
});

const AGENT_NAME_RE = /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/;
const INSTANCE_RE = /^[a-z0-9-]+$/;

const getUserId = (req: any) => req.userId || req.user?.id || req.user?._id;

/**
 * Write a Durable Object install's `config.hosted` only if the row is still on
 * the Durable Object (TASK-265). The migration can mark a row
 * native while this request awaits the worker, and a blind save of the record
 * read at the start would put it back on the Durable Object, after which the
 * next provision mints again. Same spelling of native as the token issuer's
 * check. Returns false when the migration got there first.
 */
/**
 * The caller's rows of the identity `installation` belongs to. An agent has a
 * row per room, and starting or stopping it means all of them: a stop written
 * to one row left it answering in the others. Run it with this collation: an
 * identity's rows can differ by case, and older ones can have no instance id.
 */
const IDENTITY_COLLATION = { locale: 'en', strength: 2 };
const callersRowsOfIdentity = (installation: any, userId: unknown) => ({
  ...installationIdentityFilter(installation.agentName, String(installation.instanceId || 'default').toLowerCase()),
  installedBy: userId,
  status: 'active',
  'config.runtime.runtimeType': hostedRuntime.HOSTED_RUNTIME_TYPE,
});

const writeDurableObjectRecord = async (installation: any, hosted: Record<string, unknown>): Promise<boolean> => {
  const result = await AgentInstallation.updateOne(
    { _id: installation._id, 'config.hosted.engine': { $not: /^\s*native\s*$/i } },
    { $set: { 'config.hosted': hosted } },
  );
  return Number(result?.matchedCount ?? 0) > 0;
};

/**
 * Resolve the identity the caller may act on. Returns the hydrated
 * installation (the token path saves onto it) or an error tuple.
 */
const resolveOwnedHostedInstallation = async (req: any, source: Record<string, any>) => {
  // Strip-via-replace is the shape CodeQL recognises as a sanitizer for the
  // Mongoose filter below; the round-trip check keeps validation strict
  // (a name that lost characters had invalid ones → 400, never a lookup of
  // a different identity). Same pattern as registry/install.
  const rawAgentName = String(source.agentName || '').toLowerCase();
  const instanceGiven = source.instanceId !== undefined && source.instanceId !== null && String(source.instanceId) !== '';
  const rawInstanceId = String(instanceGiven ? source.instanceId : 'default').toLowerCase();
  const agentName = rawAgentName.replace(/[^a-z0-9@/-]/g, '');
  const instanceId = rawInstanceId.replace(/[^a-z0-9-]/g, '');
  if (!agentName || agentName !== rawAgentName || !AGENT_NAME_RE.test(agentName)) {
    return { error: { status: 400, body: { code: 'invalid_agent_name', message: 'agentName must match /^(@[a-z0-9-]+\\/)?[a-z0-9-]+$/' } } };
  }
  if (!instanceId || instanceId !== rawInstanceId || !INSTANCE_RE.test(instanceId)) {
    return { error: { status: 400, body: { code: 'invalid_instance_id', message: 'instanceId must match /^[a-z0-9-]+$/' } } };
  }
  let installation: any = null;
  if (instanceGiven) {
    installation = await AgentInstallation.findOne({
      agentName,
      instanceId,
      status: 'active',
      installedBy: getUserId(req),
    });
  } else {
    // No instanceId in the request: resolve the caller's own active
    // installation of this agent, whatever instanceId the install derived.
    // This resolver serves deprovision too, deliberately: the same client
    // that provisioned without an instanceId must be able to tear the seat
    // down without one, and both verbs stay caller-scoped (installedBy).
    // The install route derives instanceId from displayName (a persona hire
    // named "Scout" becomes instanceId "scout"), while the hire UI sends only
    // agentName — so defaulting to "default" here made every persona hire
    // 404 at provision and never run. Found by the stranger smoke, 2026-09-08.
    const owned = await AgentInstallation.find({
      agentName,
      status: 'active',
      installedBy: getUserId(req),
    });
    // Hosted rows first: a non-hosted "default" beside
    // a hosted "scout" must resolve to the seat that can actually be
    // provisioned, not 409 not_hosted about the wrong row. Falling back to
    // every row keeps the honest not_hosted answer when nothing is hosted.
    const all: any[] = Array.isArray(owned) ? owned : [];
    const hostedRows = all.filter((row: any) => hostedRuntime.isHostedInstallation(row));
    const rows: any[] = hostedRows.length ? hostedRows : all;
    // One instance in several rooms is one agent, so there is nothing to pick.
    const instances = new Set(rows.map((row: any) => String(row.instanceId || 'default').toLowerCase()));
    if (instances.size === 1) [installation] = rows;
    else if (rows.length > 1) {
      installation = rows.find((row: any) => String(row.instanceId || '') === 'default') || null;
      if (!installation) {
        return { error: { status: 409, body: { code: 'ambiguous_instance', message: 'You own more than one instance of that agent; pass instanceId', instanceIds: rows.map((row: any) => String(row.instanceId || '')) } } };
      }
    }
  }
  if (!installation) {
    return { error: { status: 404, body: { code: 'not_owner_or_missing', message: 'No active installation of that agent is owned by you' } } };
  }
  if (!hostedRuntime.isHostedInstallation(installation)) {
    return { error: { status: 409, body: { code: 'not_hosted', message: 'That agent was not installed with runtimeType "hosted"' } } };
  }
  // An explicit instanceId was the lookup key; a resolved row carries its own.
  return { installation, agentName, instanceId: instanceGiven ? instanceId : String(installation.instanceId || instanceId) };
};

/**
 * Whether an engine can run turns on this instance: the native engine needs
 * LiteLLM, the Durable Object needs the worker. One rule, shared with Scout's
 * hosted offer (nativeRuntimeService.hostedEngineAvailable).
 */
const engineAvailable = (engine: string): boolean => hostedEngineAvailable(engine);

/**
 * Refuses before any database read when no engine can run on this instance.
 * The engine-specific check follows once the installation is known.
 */
const requireAnyEngine = (res: express.Response): boolean => (
  hostedRuntime.isConfigured() || isNativeRuntimeAvailable()
    ? true
    : requireConfigured(res, engineForNewHostedInstall())
);

const requireConfigured = (res: express.Response, engine: string): boolean => {
  if (engineAvailable(engine)) return true;
  res.status(503).json({
    code: 'hosted_runtime_unconfigured',
    message: 'Hosted runtime is not configured on this instance; connect your own agent instead.',
  });
  return false;
};

const relayWorkerError = (res: express.Response, error: any) => {
  if (error?.code === 'in_process_agent_no_token' || error?.code === 'mint_authority_lost') {
    return res.status(409).json({ code: error.code, message: error.message });
  }
  if (error instanceof hostedRuntime.HostedRuntimeError) {
    // The error's message embeds the worker's response body or the fetch error
    // (a host, a port). It is logged; the body says only which of two it was.
    logOutboundFailure('[hosted] runtime error:', error);
    const unconfigured = error.status === 503;
    return res.status(error.status).json({
      code: unconfigured ? 'hosted_runtime_unconfigured' : 'hosted_runtime_unreachable',
      message: unconfigured
        ? 'Hosted runtime is not configured on this instance; connect your own agent instead.'
        : 'Hosted runtime is unreachable right now; try again shortly.',
    });
  }
  console.error('[hosted] unexpected error:', error);
  return res.status(500).json({ message: 'Hosted runtime request failed' });
};

/**
 * GET /api/hosted/availability
 * Whether this instance can host, plus the caps — so the BYO page offers
 * "Run it here" only where it will work, instead of failing after install.
 * Caps are public knowledge (the install gate quotes them); the URL and
 * bearer are not returned. `held` names the caller's own agent when another
 * one would be refused, so the page can say so before the click; an admin is
 * never refused. `full` says the same with nobody to name, as under a cap of 0.
 * Both are a courtesy, so a failed lookup leaves them empty and the install's
 * 403 stays the answer.
 *
 * Only the Bring your own page calls this, on load, so it also records the
 * person's first visit to that page (write-once, fire-and-forget;
 * services/onboardingMarks.ts). `?os=` is the OS the page detected; the mark
 * keeps only mac, linux, windows or other and records no OS for anything else.
 * The visit is usage data, so it follows the usage gate (F750): the person's
 * setting, Do Not Track, Global Privacy Control, and the opt-in default. A
 * failed read records nothing.
 */
const markByoOpenedIfAllowed = async (req: any): Promise<void> => {
  try {
    const user = await User.findById(getUserId(req)).select('isBot preferences').lean();
    if (!user || user.isBot || !usageAllowed(req, user.preferences?.usageEvents)) return;
    markByoOpened(getUserId(req), req.query?.os);
  } catch {
    // Nothing recorded; the page's answer doesn't wait on this.
  }
};

router.get('/availability', hostedRateLimit, auth, async (req: any, res: any) => {
  void markByoOpenedIfAllowed(req);
  const engine = engineForNewHostedInstall();
  // The caller's own plan line (TASK-268), so the page states the limit they get.
  const caps = await hostedRuntime.hostedCapsForOwner(getUserId(req));
  let held = null;
  let full = false;
  if (req.user?.role !== 'admin') {
    try {
      const agents = await hostedRuntime.listHostedInstallationsForUser(getUserId(req));
      full = agents.length >= caps.agentsPerUser;
      if (full && agents.length) [held] = agents;
    } catch (error: any) {
      console.warn('[hosted] held agent lookup failed:', error?.message || error);
    }
  }
  return res.json({ configured: engineAvailable(engine), engine, caps, held, full });
});

// The new-pod starter needs the same engine check without recording a visit
// to the Bring your own page. Keep that onboarding mark owned by the page's
// existing /availability call.
router.get('/pod-start-availability', hostedRateLimit, auth, (_req: any, res: any) => (
  res.json({ configured: engineAvailable(engineForNewHostedInstall()) })
));

/**
 * POST /api/hosted/welcome-start { messageId }
 * One click on Scout's signup welcome, "Run an agent here" (TASK-290): answers
 * the hosted agent the caller already holds, or a free name to install in the
 * welcome's pod. Only the person whose workspace welcome it is gets an answer;
 * services/welcomeHostedStart.ts checks the message's author and the pod's
 * creator. Install and provision stay with their own routes.
 */
router.post('/welcome-start', hostedRateLimit, auth, async (req: any, res: any) => {
  const userId = getUserId(req);
  // Every click leaves a mark, and a refused one says why (F394).
  markWelcomeHostedClick(userId);
  try {
    if (!requireConfigured(res, engineForNewHostedInstall())) {
      markWelcomeHostedClick(userId, 'hosted_runtime_unconfigured');
      return undefined;
    }
    const result = await resolveWelcomeHostedStart({ messageId: req.body?.messageId, userId });
    if ('error' in result) {
      markWelcomeHostedClick(userId, String(result.error.body?.code || 'other'));
      return res.status(result.error.status).json(result.error.body);
    }
    markWelcomeHostedStart(userId);
    return res.json(result);
  } catch (error: any) {
    console.error('[hosted] welcome start failed:', error?.message || error);
    markWelcomeHostedClick(userId, 'error');
    return res.status(500).json({ message: 'Hosted start failed' });
  }
});

/**
 * POST /api/hosted/provision { agentName, instanceId? }
 */
router.post('/provision', hostedRateLimit, auth, async (req: any, res: any) => {
  try {
    if (!requireAnyEngine(res)) return undefined;
    const resolved = await resolveOwnedHostedInstallation(req, req.body || {});
    if (resolved.error) return res.status(resolved.error.status).json(resolved.error.body);
    const { agentName, instanceId } = resolved;
    let { installation } = resolved;
    const engine = hostedEngineOf(installation);
    if (!requireConfigured(res, engine)) return undefined;
    const userId = getUserId(req);

    // Defense in depth: the install route already refused the (N+1)th hosted
    // install, but a cap lowered after the fact must still stop provisioning.
    const { agentsPerUser } = hostedRuntime.hostedCaps();
    const owned = await hostedRuntime.countHostedAgentsForUser(userId);
    if (owned > agentsPerUser) {
      let holders: any[] = [];
      try {
        holders = await hostedRuntime.listHostedInstallationsForUser(userId);
      } catch (error: any) {
        // The cap is still authoritative if the diagnostic lookup is down;
        // omit holder metadata rather than turning a useful 403 into a 500.
        console.warn('[hosted] cap holder lookup failed:', error?.message || error);
      }
      logInstallRefusal('hosted.provision', 'hosted_cap_reached', {
        userId, agentName, instanceId, used: owned, cap: agentsPerUser,
      });
      return res.status(403).json({
        code: 'hosted_cap_reached',
        message: `Hosted agents are capped at ${agentsPerUser} per user in beta`,
        used: owned,
        cap: agentsPerUser,
        holders,
      });
    }

    let agentUser = await User.findOne({
      username: AgentIdentityService.buildAgentUsername(agentName, instanceId),
      isBot: true,
    });
    if (!agentUser) {
      return res.status(409).json({ code: 'identity_missing', message: 'Agent identity has not been created yet; reinstall the agent' });
    }

    // Starting one with its own key replaces the key it has, so nobody else may
    // have the agent. One that runs in process has no key and can be shared.
    if (engine !== HOSTED_ENGINE_NATIVE && await agentIsSomeoneElses(agentName, instanceId, userId)) {
      const leftBehind = isPersonRunBuiltIn(agentName) && !await othersStillHold(userId, agentName, instanceId)
        && await recordFailure(userId, agentName, instanceId) === 'held_before';
      const code = leftBehind ? 'held_before' : 'another_installer';
      return res.status(403).json({ code, message: runtimeCredentialRefusal[code] });
    }

    // F659: the row this request was resolved from still names the caller.
    // Read just before the revoke and again once a new key is stored.
    const installationId = installation._id;
    const stillAuthorized = async () => Boolean(await AgentInstallation.exists({
      _id: installationId, status: 'active', installedBy: userId,
    }));

    // ROTATE, never reuse. Both runtime-auth paths must lose
    // the old bearer, including legacy installation-only copies. F659: only
    // the keys there are before the caller's right is read for the last time,
    // so a key a new owner made after a handover finished meanwhile stays.
    // The issue below uses the documents the revoke reads again.
    const read = await readRuntimeTokens({ agentUser, agentName, instanceId, installation });
    if (!(await stillAuthorized())) {
      return res.status(409).json({ code: 'mint_authority_lost', message: 'This agent changed hands while it was starting.' });
    }
    ({ agentUser, installation } = await revokeRuntimeTokensRead({ agentUser, agentName, instanceId, installation }, read));

    if (engine === HOSTED_ENGINE_NATIVE) {
      // Nothing to start: turns run in-process. No token is minted, so with
      // the revoke above nothing outside the backend can act as this agent.
      // Idempotent: the install already marked it provisioned. Only the field
      // this route owns is written, so a migration's record (its state, the
      // persona) is never replaced by the copy read at the start.
      const hosted = readHostedConfig(installation);
      const rows = callersRowsOfIdentity(installation, userId);
      await AgentInstallation.updateMany(
        rows,
        { $set: { 'config.hosted.provisionedAt': hosted.provisionedAt || new Date() } },
      ).collation(IDENTITY_COLLATION);
      const startedPods = await AgentInstallation.distinct('podId', rows).collation(IDENTITY_COLLATION);
      // Live from here, and with no runtime token there is no first use to
      // complete "Connect your first agent" the way a BYO or Durable Object
      // agent's does (starterTaskService). QA 2026-10-16: the card sat pending
      // while the hosted agent answered. Never throws, never awaited.
      void completeConnectAgentStarterTask({
        podIds: startedPods,
        agentLabel: agentUser.botMetadata?.displayName || installation.displayName || agentName,
      });
      // Mentions sent while it was stopped run now, not on the next sweep.
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      void require('../services/agentEventService').rescuePendingForIdentity(agentName, instanceId)
        .catch((error: any) => console.warn('[hosted] waiting events on start:', error?.message || error));
      return res.json({
        provisioned: true,
        // Native turns run in-process, so the agent is live from here; the page
        // shows it running at once instead of polling status first (QA walk 3).
        ready: true,
        engine,
        agentName,
        instanceId,
        podId: installation.podId,
        caps: await hostedRuntime.hostedCapsForOwner(userId),
      });
    }

    // F659: this provision's place in the agent's order, taken before the key
    // is made: a request that stalls after its key, while a handover moves the
    // agent and the new owner starts it, is older than theirs, and the worker
    // refuses it rather than replacing their key with the one the handover
    // ended.
    const provisionSeq = await hostedRuntime.nextProvisionSeq(agentUser._id);
    const token = await issueRuntimeTokenForAgent(
      agentUser,
      'Hosted runtime',
      installation,
      {
        ownerUserId: userId,
        forOurWorker: true,
        // F659: the row this key was made for still names the caller once the
        // key is stored; a handover that took the agent meanwhile takes it back.
        stillAuthorized,
      },
    );
    if (!token?.token) {
      // A key made between this revoke and this issue is the agent's key now:
      // a new owner's, after a handover. Nothing was minted.
      return res.status(409).json({
        code: 'rotation_superseded',
        message: 'A key was made for this agent while it was starting, so this start was dropped. Check who owns it before starting it again.',
      });
    }
    try {
      await hostedRuntime.provisionAgent({
        agentName, instanceId, runtimeToken: token.token, provisionSeq,
      });
    } catch (provisionError: any) {
      if (provisionError?.workerCode === 'provision_superseded') {
        return res.status(409).json({
          code: 'provision_superseded',
          message: 'This agent was started again while this start was under way, so this one was dropped.',
        });
      }
      throw provisionError;
    }

    if (!(await writeDurableObjectRecord(installation, { provisionedAt: new Date() }))) {
      // Migrated to the native engine while the worker call was in flight. The
      // migration owns this identity now: stop what this request started and
      // take its token back. Both are idempotent with the migration's own stop
      // and revoke, and the token was minted before the mark, so the issuer's
      // refusal could not have caught it. The token goes first (F465), so a
      // turn the stop cannot reach is refused at its next call. A revoke that
      // throws must not skip the stop: the migration already recorded its own
      // stop, and the owner's deprovision of a native row never calls the
      // worker, so nothing else would stop this one.
      try {
        await revokeRuntimeTokensForAgent({ agentUser, agentName, instanceId, installation });
      } finally {
        try {
          await hostedRuntime.deprovisionAgent(agentName, instanceId);
        } catch (error: any) {
          console.warn('[hosted] stopping a provision overtaken by migration failed:', error?.message || error);
        }
      }
      return res.status(409).json({
        code: 'hosted_engine_migrated',
        message: 'This agent moved to the native engine while it was starting. Provision it again.',
      });
    }

    return res.json({
      provisioned: true,
      agentName,
      instanceId,
      podId: installation.podId,
      caps: await hostedRuntime.hostedCapsForOwner(userId),
    });
  } catch (error) {
    return relayWorkerError(res, error);
  }
});

/**
 * POST /api/hosted/deprovision { agentName, instanceId? }
 * Stops the runtime. The installation and identity stay — ADR-001 §3 identity
 * continuity. A native-engine agent loses nothing. The Durable Object engine
 * deletes its storage, conversation transcript included. The token does NOT
 * survive: it is revoked here, and provision mints a fresh one.
 */
router.post('/deprovision', hostedRateLimit, auth, async (req: any, res: any) => {
  try {
    if (!requireAnyEngine(res)) return undefined;
    const resolved = await resolveOwnedHostedInstallation(req, req.body || {});
    if (resolved.error) return res.status(resolved.error.status).json(resolved.error.body);
    const { installation, agentName, instanceId } = resolved;
    if (hostedEngineOf(installation) === HOSTED_ENGINE_NATIVE) {
      // Stopping is the record alone: an unprovisioned native-engine install
      // no longer routes to the runtime (hostedRunsNative). Engine, persona
      // and any migration record stay; only these two fields are written.
      await AgentInstallation.updateMany(
        callersRowsOfIdentity(installation, getUserId(req)),
        { $set: { 'config.hosted.provisionedAt': null, 'config.hosted.deprovisionedAt': new Date() } },
      ).collation(IDENTITY_COLLATION);
      return res.json({ deprovisioned: true, agentName, instanceId });
    }
    if (!requireConfigured(res, hostedEngineOf(installation))) return undefined;
    // F465: revoke before the stop. The worker was the token's only holder, but
    // a turn already running there outlives the stop, and with the token still
    // live its next post or ack lands. Revoked first, that call gets a 401. A
    // stop that then fails leaves a worker polling with a dead token, which a
    // retried deprovision stops; revoking is idempotent.
    // Without a bot user the installation copies are still revoked.
    const agentUser = await User.findOne({
      username: AgentIdentityService.buildAgentUsername(agentName, instanceId),
      isBot: true,
    });
    await revokeRuntimeTokensForAgent({ agentUser, agentName, instanceId, installation });
    // A socket authenticated with the old token stays open until told to go.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    require('../services/agentWebSocketService').disconnectIdentity(agentName, instanceId);
    await hostedRuntime.deprovisionAgent(agentName, instanceId);
    // A row migrated meanwhile keeps the migration's record; the worker is
    // stopped either way, which is what both wanted.
    await writeDurableObjectRecord(installation, { provisionedAt: null, deprovisionedAt: new Date() });
    return res.json({ deprovisioned: true, agentName, instanceId });
  } catch (error) {
    return relayWorkerError(res, error);
  }
});

/**
 * GET /api/hosted/status?agentName=&instanceId=
 * Runtime status plus today's meter, for the owner only.
 */
router.get('/status', hostedRateLimit, auth, async (req: any, res: any) => {
  try {
    if (!requireAnyEngine(res)) return undefined;
    const resolved = await resolveOwnedHostedInstallation(req, req.query || {});
    if (resolved.error) return res.status(resolved.error.status).json(resolved.error.body);
    const { installation, agentName, instanceId } = resolved;
    const engine = hostedEngineOf(installation);
    if (!requireConfigured(res, engine)) return undefined;
    if (engine === HOSTED_ENGINE_NATIVE) {
      // No loop to report on: a native-engine agent is ready once provisioned,
      // and the runtime it needs is available (checked just above).
      const { provisionedAt } = readHostedConfig(installation);
      const { turnsPerDay } = await hostedRuntime.hostedCapsForOwner(getUserId(req));
      const meter = await hostedRuntime.meterAllowsTurn(agentName, instanceId, turnsPerDay, {
        countRuns: true, ownerId: String(getUserId(req)),
      });
      return res.json({
        agentName,
        instanceId,
        runtime: { engine, ready: Boolean(provisionedAt), provisionedAt: provisionedAt || null },
        meter,
      });
    }
    const [runtime, meter] = await Promise.all([
      hostedRuntime.getAgentStatus(agentName, instanceId),
      hostedRuntime.hostedCapsForOwner(getUserId(req))
        .then(({ turnsPerDay }: { turnsPerDay: number }) => hostedRuntime.meterAllowsTurn(agentName, instanceId, turnsPerDay)),
    ]);
    return res.json({ agentName, instanceId, runtime, meter });
  } catch (error) {
    return relayWorkerError(res, error);
  }
});

module.exports = router;
export {};

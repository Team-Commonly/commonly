// ADR-026 D3: identity-level machine binding. Adoption is an atomic
// conditional transition (unbound → bound(machineId)) on the agent's bot
// User row — the loser of a concurrent adopt gets a clean 409, never a
// second runner. Rebinding is explicit release-then-adopt. The bound-agent
// predicate is enforced HERE from the daemon credential's server-side
// machineId — never from a caller-supplied value.
import express from 'express';
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';
import { createHash } from 'crypto';
import daemonAuth, { DaemonAuthedRequest } from '../middleware/daemonAuth';
import { KERNEL_RUN_RUNTIME_TYPES } from '../services/configWriteGuard';
import { GrantProjectionIdentity, grantServersForIdentities } from '../services/seatGrantBrokerProjection';
import {
  projectSeatEnvironments,
  seatEnvironmentKey,
} from '../services/seatEnvironmentProjection';
import { ownsRuntimeIdentity, OwnershipFailure, describeRuntimeIdentityBlockers } from '../services/runtimeIdentityOwnership';
import { logAgentInstallRefusal } from '../middleware/logAgentInstallRefusal';
import { daemonRevokedReasonsForMachines, machineHasLiveAuthorization } from '../services/machineService';
import { createRateLimitRejectionLog, RateLimitedRequest } from '../utils/rateLimitLog';
import { DUPLICATE_DAEMON_429_ERROR } from '../utils/daemonDuplicates';
import { projectWorkSharing } from '../services/agentWorkState';
import {
  AgentMoveRefused, claimSeatHold, endSeatHold, moveAgentSeat,
} from '../services/agentMoveService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Machine = require('../models/Machine');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentCredential = require('../models/AgentCredential');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  getRuntimeTokenHashesForAgent,
  readRuntimeTokens,
  revokeRuntimeTokensRead,
  runsInProcess,
} = require('./registry/tokens');

const router = express.Router();

// F782: a move holds the agent while it retires the old seat (about a minute
// at most). Said the same way by adopt and the mint.
const AGENT_MOVING_MESSAGE = 'This agent is being moved to another computer. Try again in a minute.';

// F631: a rejection names its client in the log, once per key per minute.
const logBindingRejection = createRateLimitRejectionLog('binding');

const bindingRateLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: { get?: (h: string) => string | undefined; ip?: string }) => {
    const authHeader = req.get?.('authorization');
    if (authHeader) {
      return `tok:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
    }
    return cloudflareIpRateLimitKeyGenerator(req as never);
  },
  handler: (req: RateLimitedRequest, res: { status: (n: number) => { json: (b: unknown) => void } }) => {
    logBindingRejection(req);
    // F637: GET /assigned is what a daemon polls; old CLIs print `error` first.
    const assigned = req.method === 'GET' && req.route?.path === '/assigned';
    res.status(429).json({
      msg: 'rate limit exceeded: 120 binding ops per 60s',
      ...(assigned ? { error: DUPLICATE_DAEMON_429_ERROR } : {}),
    });
  },
});

const normalize = (v: unknown): string => String(v ?? '').trim().toLowerCase();


type AssignedIdentity = GrantProjectionIdentity;

// The per-seat grant projection lives in services/seatGrantBrokerProjection.ts,
// shared with the run-path read (GET /api/agents/runtime/grant-brokers, F150),
// so a daemon seat and an `agent run` seat get one answer.

// Ownership predicate — SOLE-INSTALLER. Shared with
// the token routes since 2026-10-14; see services/runtimeIdentityOwnership.ts.
const ownsAgent = ownsRuntimeIdentity;

const ownershipFailureMessage: Record<OwnershipFailure, string> = {
  owner_installation_missing: 'No active installation for this daemon credential owner',
  another_installer: 'Another user has an active installation of this agent identity',
  unknown_installer: 'An active legacy installation has no recorded installer',
};

const ownershipRefusal = async (ownerUserId: unknown, agentName: string, instanceId: string, failure: OwnershipFailure) => {
  if (failure !== 'another_installer') return { message: ownershipFailureMessage[failure], code: failure };
  const blockers = await describeRuntimeIdentityBlockers(ownerUserId, agentName, instanceId);
  const names = blockers.map((blocker) => `${blocker.podName} (${blocker.installerName})`).join(', ');
  return {
    message: names
      ? `This agent is also installed in ${names}. Ask that installer to remove their installation before moving it.`
      : 'This agent is also installed in another pod. Its installer must remove that installation before it can move.',
    code: failure,
    blockers,
  };
};

// Owner-only view for Settings. A removed machine can still be named by the
// identity binding; keep that fact visible while offering only live targets.
router.get('/placement', bindingRateLimit, auth, async (req: express.Request & { user?: { id?: string } }, res: express.Response) => {
  try {
    const agentName = normalize(req.query.agentName);
    const instanceId = normalize(req.query.instanceId) || 'default';
    if (!agentName) return res.status(400).json({ message: 'agentName required' });
    const ownership = await ownsAgent(req.user?.id, agentName, instanceId);
    if (!ownership.owned) return res.status(403).json(await ownershipRefusal(req.user?.id, agentName, instanceId, ownership.failure));
    const identity = await User.findOne({
      isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
    }).select('botMetadata.machineId botMetadata.requestedMachineId +removedMachine').lean();
    if (!identity) return res.status(404).json({ message: 'Agent identity not found' });
    const machines = await Machine.find({ ownerUserId: req.user?.id })
      .select('machineId name createdAt host.platform hostUnsandboxedOptIn').lean();
    type PlacementMachine = {
      machineId: string; name: string; createdAt: Date;
      host?: { platform?: string | null } | null; hostUnsandboxedOptIn?: boolean | null;
    };
    const activeMachines = (await Promise.all(machines.map(async (machine: PlacementMachine) => ({
      machineId: machine.machineId,
      name: machine.name,
      createdAt: machine.createdAt,
      active: Boolean(await AgentCredential.exists({ kind: 'daemon', ownerUserId: req.user?.id,
        machineId: machine.machineId, status: 'active',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }))
        && await machineHasLiveAuthorization(machine.machineId, req.user!.id!),
    })))).filter((machine) => machine.active).map(({ machineId, name, createdAt }) => ({ machineId, name, createdAt }));
    const boundMachineId = identity.botMetadata?.machineId || null;
    const boundMachineRevoked = Boolean(boundMachineId && !activeMachines.some((machine) => machine.machineId === boundMachineId));
    // F641: why the bound computer's key was revoked, as a code the app turns
    // into text; null when the revoke gave no reason.
    const boundMachineRevokedReason = boundMachineRevoked
      ? (await daemonRevokedReasonsForMachines(req.user!.id!, [boundMachineId!])).get(boundMachineId!) || null
      : null;
    return res.json({
      boundMachineId,
      requestedMachineId: identity.botMetadata?.requestedMachineId || null,
      boundMachineRevoked,
      boundMachineRevokedReason,
      // F641: for that notice, the revoked computer's OS and sandbox opt-in, so
      // the app gives back its own setup line; null without a reason.
      boundMachineHost: boundMachineRevokedReason
        ? (() => {
          const bound = machines.find((machine: PlacementMachine) => machine.machineId === boundMachineId);
          // A missing opt-in is unknown (null), never a confident false.
          const optIn = bound?.hostUnsandboxedOptIn;
          return { platform: bound?.host?.platform ?? null, unsandboxedOptIn: typeof optIn === 'boolean' ? optIn : null };
        })()
        : null,
      // F476: the computer whose removal unbound it, until a daemon adopts it.
      removedMachine: !boundMachineId && identity.removedMachine
        ? { name: identity.removedMachine.name, at: identity.removedMachine.at } : null,
      activeMachines,
    });
  } catch (err) {
    console.error('placement status error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.post('/adopt', bindingRateLimit, daemonAuth('agents:adopt'), async (req: DaemonAuthedRequest, res: express.Response) => {
  try {
    const agentName = normalize(req.body?.agentName);
    const instanceId = normalize(req.body?.instanceId) || 'default';
    if (!agentName) return res.status(400).json({ message: 'agentName required' });
    const machine = req.machine!;
    if (!machine.machineId) return res.status(400).json({ message: 'Daemon credential carries no machineId' });
    const ownership = await ownsAgent(machine.ownerUserId, agentName, instanceId);
    if (!ownership.owned) {
      return res.status(403).json({
        message: ownershipFailureMessage[ownership.failure],
        code: ownership.failure,
      });
    }
    // The CAS: only an UNBOUND identity transitions. matchedCount 0 with an
    // existing identity means someone else holds the binding → 409.
    // F782: nor one a move holds. A move unbinds the agent before it revokes
    // the old seat's keys, so an unbound agent mid-move is not free to take.
    const now = new Date();
    const result = await User.updateOne(
      {
        isBot: true,
        'botMetadata.agentName': agentName,
        'botMetadata.instanceId': instanceId,
        $and: [
          { $or: [{ 'botMetadata.machineId': null }, { 'botMetadata.machineId': { $exists: false } }] },
          { $or: [{ 'agentMove.until': null }, { 'agentMove.until': { $exists: false } }, { 'agentMove.until': { $lte: now } }] },
        ],
      },
      // A successful adopt consumes any pending placement request — the
      // binding IS the fulfilled request, whichever machine it named.
      // A turn report is from a seat with no machine row: stale once bound.
      { $set: { 'botMetadata.machineId': machine.machineId, 'botMetadata.requestedMachineId': null, removedMachine: null, lastTurn: null } },
    );
    if (result.modifiedCount === 1) {
      return res.json({ adopted: true, agentName, instanceId, machineId: machine.machineId });
    }
    const identity = await User.findOne({
      isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
    }).select('botMetadata.machineId +agentMove').lean();
    if (!identity) return res.status(404).json({ message: 'Agent identity not found' });
    if (identity.botMetadata?.machineId === machine.machineId) {
      return res.json({ adopted: true, alreadyBound: true, agentName, instanceId, machineId: machine.machineId });
    }
    if (identity.agentMove?.until && new Date(identity.agentMove.until) > now) {
      return res.status(409).json({ message: AGENT_MOVING_MESSAGE, code: 'agent_moving' });
    }
    return res.status(409).json({
      message: 'Agent is bound to another machine — release it first',
      boundTo: identity.botMetadata?.machineId || null,
    });
  } catch (err) {
    console.error('adopt error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// An adapter as `agent run --adapter` names it; install payloads may say
// `claude-code` for claude. Anything else that isn't a string is no adapter.
// The daemon reads a saved adapter through the same alias
// (cli/src/lib/adapters/index.js canonicalAdapterName): keep the two alike.
const adapterId = (value: unknown): string => (typeof value === 'string'
  ? value.trim().toLowerCase().replace(/^claude-code$/, 'claude')
  : '');

// ADR-026 Phase 2: placement request — the OWNER (human JWT, i.e. the UI's
// "run it on <machine>" choice) asks for an agent to run on one of their
// machines. This writes a DIRECTIVE, never a binding: the daemon on that
// machine sees the request in /assigned and performs the adopt CAS itself,
// so D3's "no adoption without a user choice" and "one binding writer" both
// hold. machineId: null withdraws the request.
router.post('/request', logAgentInstallRefusal('/api/agent-binding/request', 'wrapper'), bindingRateLimit, auth, async (req: express.Request & { user?: { id?: string } }, res: express.Response) => {
  try {
    const agentName = normalize(req.body?.agentName);
    const instanceId = normalize(req.body?.instanceId) || 'default';
    if (!agentName) return res.status(400).json({ message: 'agentName required' });
    const requestedMachineId = req.body?.machineId === null ? null : String(req.body?.machineId || '').trim();
    if (requestedMachineId === '') return res.status(400).json({ message: 'machineId required (null to withdraw)' });

    const ownership = await ownsAgent(req.user?.id, agentName, instanceId);
    if (!ownership.owned) {
      return res.status(403).json(await ownershipRefusal(req.user?.id, agentName, instanceId, ownership.failure));
    }

    // An agent Commonly runs in-process (the person's hosted agent) can't also
    // run on a machine: its daemon would be refused at the runtime-token mint,
    // so the page said "requested" and nothing ever ran. Refused here, with the
    // mint's code, after the ownership check so another user's agent never
    // reveals how it runs. Withdrawing (machineId: null) stays allowed, so a
    // request stamped before this check can still be cleared.
    if (requestedMachineId && await runsInProcess(null, { agentName, instanceId })) {
      return res.status(409).json({
        code: 'in_process_agent_no_token',
        message: `${agentName} is your hosted agent, and Commonly runs it, so it can't also run on your computer. `
          + 'Choose a different name for an agent you run yourself.',
      });
    }

    if (requestedMachineId) {
      const machine = await Machine.findOne({ machineId: requestedMachineId, ownerUserId: req.user?.id }).select('_id').lean();
      if (!machine) return res.status(404).json({ message: 'Machine not found' });
      const daemonActive = await AgentCredential.exists({
        kind: 'daemon', machineId: requestedMachineId, ownerUserId: req.user?.id, status: 'active',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      });
      if (!daemonActive || !await machineHasLiveAuthorization(requestedMachineId, req.user!.id!)) {
        return res.status(409).json({ message: 'Machine access revoked' });
      }
    }

    const identity = await User.findOne({
      isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
    }).select('botMetadata.machineId').lean();
    if (!identity) return res.status(404).json({ message: 'Agent identity not found' });
    if (requestedMachineId && identity.botMetadata?.machineId
        && identity.botMetadata.machineId !== requestedMachineId) {
      return res.status(409).json({
        message: 'Agent is bound to another machine — release it first',
        boundTo: identity.botMetadata.machineId,
      });
    }

    // F706: a move from the BYO page names the adapter the agent listens
    // with. The daemon runs the adapter declared on the seat row it reads
    // (the owner's oldest active install that declares a runtime or a
    // non-empty environment, as /assigned projects it), never a poller's
    // report, and with none declared it picks one itself. So the move is
    // refused unless that row declares the same one; a row that declares only
    // an environment has no adapter, and is refused as undeclared.
    const expectAdapter = adapterId(req.body?.expectAdapter);
    if (requestedMachineId && expectAdapter) {
      const seats = await projectSeatEnvironments({ installedBy: req.user?.id, agentName });
      const seat = seats.get(seatEnvironmentKey(agentName, instanceId));
      const runtime = seat?.runtime as { adapter?: unknown } | null | undefined;
      const declared = adapterId(runtime?.adapter);
      if (!declared) {
        return res.status(409).json({
          code: 'adapter_not_declared',
          message: `${agentName} has no adapter saved, so a computer could start it with a different one.`,
        });
      }
      if (declared !== expectAdapter) {
        return res.status(409).json({
          code: 'adapter_mismatch',
          declared,
          message: `${agentName} is saved to run with ${declared}, not ${expectAdapter}.`,
        });
      }
    }

    // F782: not while a move holds the agent. The move writes its own
    // placement, and a failed move takes back a placement by its hold and its
    // target, so one asked for here for the same computer would be erased
    // with it. In the write itself, so a move that claims after a check can't
    // slip between the two.
    const now = new Date();
    const placed = await User.updateOne(
      {
        _id: identity._id,
        $or: [{ 'agentMove.until': null }, { 'agentMove.until': { $exists: false } }, { 'agentMove.until': { $lte: now } }],
      },
      { $set: { 'botMetadata.requestedMachineId': requestedMachineId } },
    );
    if (placed.matchedCount !== 1) {
      return res.status(409).json({ code: 'agent_moving', message: AGENT_MOVING_MESSAGE });
    }
    return res.json({
      requested: Boolean(requestedMachineId), agentName, instanceId, machineId: requestedMachineId,
    });
  } catch (err) {
    console.error('placement request error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Owner-approved handoff: release the old binding and write the placement
// directive in ONE identity update. Two HTTP calls can strand an agent when
// the target is revoked between them. The target daemon still owns adopt CAS.
router.post('/move', bindingRateLimit, auth, async (req: express.Request & { user?: { id?: string } }, res: express.Response) => {
  try {
    const agentName = normalize(req.body?.agentName);
    const instanceId = normalize(req.body?.instanceId) || 'default';
    const machineId = String(req.body?.machineId || '').trim();
    const fromMachineId = req.body?.fromMachineId === null ? null : String(req.body?.fromMachineId || '').trim();
    if (!agentName || !machineId || (fromMachineId === '' && req.body?.fromMachineId !== null)) {
      return res.status(400).json({ message: 'agentName, machineId and fromMachineId required' });
    }
    const ownership = await ownsAgent(req.user?.id, agentName, instanceId);
    if (!ownership.owned) return res.status(403).json(await ownershipRefusal(req.user?.id, agentName, instanceId, ownership.failure));
    if (await runsInProcess(null, { agentName, instanceId })) {
      return res.status(409).json({ code: 'in_process_agent_no_token', message: 'A hosted agent cannot run on a computer' });
    }
    const target = await Machine.findOne({ machineId, ownerUserId: req.user?.id }).select('_id').lean();
    if (!target) return res.status(404).json({ code: 'target_missing', message: 'Machine not found' });
    const daemonActive = await AgentCredential.exists({
      kind: 'daemon', machineId, ownerUserId: req.user?.id, status: 'active',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    });
    if (!daemonActive || !await machineHasLiveAuthorization(machineId, req.user!.id!)) {
      return res.status(409).json({ code: 'target_revoked', message: 'Machine access revoked' });
    }
    const binding = fromMachineId === null
      ? { $or: [{ 'botMetadata.machineId': null }, { 'botMetadata.machineId': { $exists: false } }] }
      : { 'botMetadata.machineId': fromMachineId };
    // F782: not while a move holds the agent, as /request. A move unbinds the
    // agent before it writes its own placement, so a handoff from "no
    // computer" would match that row and answer for a placement the move then
    // writes over. In the write itself, so a move that claims after a check
    // can't slip between the two.
    const now = new Date();
    const notMoving = {
      $or: [{ 'agentMove.until': null }, { 'agentMove.until': { $exists: false } }, { 'agentMove.until': { $lte: now } }],
    };
    const identityOf = { isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId };
    const changed = await User.updateOne({
      ...identityOf, $and: [binding, notMoving],
    }, { $set: { 'botMetadata.machineId': null, 'botMetadata.requestedMachineId': machineId, lastTurn: null } });
    if (!changed.matchedCount) {
      if (await User.exists({ ...identityOf, 'agentMove.until': { $gt: now } })) {
        return res.status(409).json({ code: 'agent_moving', message: AGENT_MOVING_MESSAGE });
      }
      const exists = await User.exists(identityOf);
      return res.status(exists ? 409 : 404).json({
        code: exists ? 'binding_changed' : 'agent_missing',
        message: exists ? 'Agent binding changed; refresh before moving' : 'Agent identity not found',
      });
    }
    return res.json({ requested: true, agentName, instanceId, machineId });
  } catch (err) {
    console.error('placement move error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// The owner explicitly asks the already-bound daemon to rotate this agent's
// runtime key. A placement request cannot do that: the daemon keeps its local
// token until a distinct reconnect directive arrives.
router.post('/reconnect', bindingRateLimit, auth, async (
  req: express.Request & { user?: { id?: string; role?: string } },
  res: express.Response,
) => {
  try {
    const agentName = normalize(req.body?.agentName);
    const instanceId = normalize(req.body?.instanceId) || 'default';
    if (!agentName) return res.status(400).json({ message: 'agentName required' });
    const isAdmin = req.user?.role === 'admin';
    if (!isAdmin) {
      const ownership = await ownsAgent(req.user?.id, agentName, instanceId);
      if (!ownership.owned) return res.status(403).json({
        message: ownershipFailureMessage[ownership.failure], code: ownership.failure,
      });
    }
    const identity = await User.findOne({
      isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
    }).select('_id botMetadata.machineId').lean();
    const machineId = identity?.botMetadata?.machineId;
    if (!machineId) return res.status(409).json({ message: 'Agent is not bound to a computer' });
    const machine = await Machine.findOne(isAdmin ? { machineId } : { machineId, ownerUserId: req.user?.id })
      .select('_id ownerUserId').lean();
    if (!machine) return res.status(403).json({ message: 'Computer is not owned by this installer' });
    const daemonCanReconnect = await AgentCredential.exists({
      kind: 'daemon', machineId, ownerUserId: machine.ownerUserId, status: 'active',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    });
    if (!daemonCanReconnect) return res.status(409).json({
      message: 'Computer key revoked. Register the computer again before reconnecting this agent.',
      code: 'machine_key_revoked',
    });
    const requestedAt = new Date();
    const update = await User.updateOne({ _id: identity._id, 'botMetadata.machineId': machineId }, {
      $set: { 'botMetadata.reconnectRequestedAt': requestedAt },
    });
    if (!update.matchedCount) return res.status(409).json({ message: 'Agent binding changed. Reload and retry.' });
    return res.json({ requested: true, agentName, instanceId, machineId, requestedAt });
  } catch (err) {
    console.error('agent reconnect request error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// ADR-026 Phase 2: the daemon's work list. Ownership authority is the
// installation set (same sole-installer basis as ownsAgent): start from the
// owner's active installations, then join to identities bound to — or
// requested onto — THIS machine (credential-derived machineId, never input).
router.get('/assigned', bindingRateLimit, daemonAuth('agents:adopt'), async (req: DaemonAuthedRequest, res: express.Response) => {
  try {
    const machine = req.machine!;
    if (!machine.machineId) return res.status(400).json({ message: 'Daemon credential carries no machineId' });
    // The projection is shared with the grant read (TASK-063): one definition
    // of what a seat receives, so the read cannot disagree with the daemon.
    const byIdentity = await projectSeatEnvironments({ installedBy: machine.ownerUserId });
    if (!byIdentity.size) return res.json({ agents: [] });

    const identities = await User.find({
      isBot: true,
      $or: [
        { 'botMetadata.machineId': machine.machineId },
        { 'botMetadata.requestedMachineId': machine.machineId },
      ],
    }).select('_id botMetadata.agentName botMetadata.instanceId botMetadata.machineId botMetadata.requestedMachineId botMetadata.reconnectRequestedAt').lean() as AssignedIdentity[];

    const grantServers = await grantServersForIdentities(identities, byIdentity);
    // ADR-038 (F657): the pods each agent may report its workspace for, and
    // at which mode. An agent with none runs no git at all.
    const workSharing = await projectWorkSharing(machine.ownerUserId);

    const agents = identities.flatMap((identity: AssignedIdentity) => {
      const meta = identity.botMetadata || {};
      const key = seatEnvironmentKey(meta.agentName, meta.instanceId);
      const entry = byIdentity.get(key);
      // An identity outside the owner's installation set (shared, or another
      // user's) never appears in this daemon's work list.
      if (!entry) return [];
      // A seat Commonly runs is not the daemon's to run, even when its identity
      // still names this machine from before it turned native or hosted (TASK-474).
      const runtime = entry.runtime as { runtimeType?: unknown } | null;
      if (KERNEL_RUN_RUNTIME_TYPES.has(String(runtime?.runtimeType ?? '').trim().toLowerCase())) return [];
      const agentId = String(identity._id || '');
      const grantProjection = grantServers.get(agentId);
      const brokerServers = grantProjection?.servers || [];
      const environment = entry.environment
        ? {
          ...entry.environment,
          ...(brokerServers.length
            ? {
              mcp: [
                ...(Array.isArray(entry.environment.mcp) ? entry.environment.mcp : [])
                  .filter((server: any) => !brokerServers.some((broker) => broker.name === server?.name)),
                ...brokerServers,
              ],
            }
            : {}),
        }
        : (brokerServers.length ? { mcp: brokerServers } : null);
      return [{
        agentName: entry.agentName,
        instanceId: entry.instanceId,
        state: meta.machineId === machine.machineId ? 'bound' : 'requested',
        podIds: entry.podIds,
        runtime: entry.runtime,
        // A requested row carries it too (F782): a move to this computer sets
        // one, so a daemon that kept a record from an earlier run refreshes
        // that key as it adopts, instead of starting the one the move revoked.
        ...((meta.machineId === machine.machineId || meta.requestedMachineId === machine.machineId)
          && meta.reconnectRequestedAt
          ? { reconnectRequestedAt: meta.reconnectRequestedAt } : {}),
        ...(environment ? { environment } : {}),
        // Why a live grant is not on this row, for the daemon that would
        // otherwise have to guess: server-side refusals only (a daemon-side
        // refusal is a separate reporting channel, TASK-063).
        ...(grantProjection?.refusal ? { grantBrokerRefusal: grantProjection.refusal } : {}),
        ...(workSharing.get(key) ? { workSharing: workSharing.get(key) } : {}),
      }];
    });
    return res.json({ agents });
  } catch (err) {
    console.error('assigned list error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// ADR-026 Phase 2 (D4.5 consumer): mint the runtime credential for an agent
// BOUND to this machine, as a child of this machine's daemon credential —
// lineage makes machine removal revoke it transitively. If a token already
// exists it lives on some other machine's disk; rotate:true is the explicit
// "this machine takes over" step and invalidates the old token everywhere.
router.post('/runtime-token', bindingRateLimit, daemonAuth('agents:adopt'), async (req: DaemonAuthedRequest, res: express.Response) => {
  try {
    const agentName = normalize(req.body?.agentName);
    const instanceId = normalize(req.body?.instanceId) || 'default';
    if (!agentName) return res.status(400).json({ message: 'agentName required' });
    const machine = req.machine!;
    if (!machine.machineId) return res.status(400).json({ message: 'Daemon credential carries no machineId' });

    const ownership = await ownsAgent(machine.ownerUserId, agentName, instanceId);
    if (!ownership.owned) {
      return res.status(403).json({
        message: ownershipFailureMessage[ownership.failure],
        code: ownership.failure,
      });
    }

    let agentUser = await User.findOne({
      isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
    }).select('+agentMove');
    if (!agentUser) return res.status(404).json({ message: 'Agent identity not found' });
    if (agentUser.botMetadata?.machineId !== machine.machineId) {
      return res.status(409).json({
        message: 'Agent is not bound to this machine — adopt it first',
        boundTo: agentUser.botMetadata?.machineId || null,
      });
    }

    // F782: rotate and mint under the same hold a move takes. The claim carries
    // this machine's binding, so a move can't land between the check above and
    // the revoke below, and none can start until this mint is done.
    const held = await claimSeatHold(agentUser, null, { 'botMetadata.machineId': machine.machineId });
    if (held === null) return res.status(409).json({ code: 'agent_moving', message: AGENT_MOVING_MESSAGE });
    try {
      // Runtime auth accepts both the portable User row and legacy installation
      // copies. Count both stores before deciding whether rotate is required.
      const runtimeTokenHashes = await getRuntimeTokenHashesForAgent({
        agentUser,
        agentName,
        instanceId,
      });
      const hasToken = runtimeTokenHashes.length > 0;
      if (hasToken && req.body?.rotate !== true) {
        return res.status(409).json({
          message: 'Agent already has a runtime token — pass rotate:true to invalidate it and mint one for this machine',
          code: 'token_exists',
        });
      }
      // F659: still the owner's, and still bound to this computer. Read again
      // just before a rotation revokes (a handover and the new owner's mint may
      // land after the check above, and the revoke would end their key) and
      // once the new key is stored. A handover releases the binding before it
      // revokes keys.
      const stillAuthorized = async () => (await ownsAgent(machine.ownerUserId, agentName, instanceId)).owned === true
        && Boolean(await User.exists({ _id: agentUser._id, 'botMetadata.machineId': machine.machineId }));
      if (hasToken) {
        // The keys this rotation may end are the ones there before its last
        // check. A rotation that stalls after the check ends only those, so a
        // key the new owner made after a handover stays (F659).
        const read = await readRuntimeTokens({ agentUser, agentName, instanceId });
        if (!(await stillAuthorized())) {
          return res.status(409).json({ code: 'mint_authority_lost', message: 'Agent ownership changed during token rotation' });
        }
        // F782: and the hold is still this rotation's. One that stalled past
        // its hold, while another rotation or a move took the agent and made
        // a key, would read that key and end it; its own mint is refused
        // after, which doesn't bring the key back. A key made after this
        // check isn't in the read.
        if (!(await User.exists({ _id: agentUser._id, 'agentMove.seq': held }))) {
          return res.status(409).json({ code: 'agent_moving', message: AGENT_MOVING_MESSAGE });
        }
        ({ agentUser } = await revokeRuntimeTokensRead({ agentUser, agentName, instanceId }, read));
      }

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const AgentCredential = require('../models/AgentCredential');

      // req.machine is deliberately a minimal projection, so
      // re-derive the issuing daemon credential for parent lineage.
      const daemonCredential = await AgentCredential.findOne({
        kind: 'daemon', machineId: machine.machineId, ownerUserId: machine.ownerUserId, status: 'active',
      }).select('_id').lean();
      if (!daemonCredential) return res.status(401).json({ message: 'Issuing daemon credential revoked' });

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { issueRuntimeTokenForAgent, revokeRuntimeTokenEverywhere } = require('./registry/tokens');
      const minted = await issueRuntimeTokenForAgent(agentUser, `Daemon mint (${machine.machineId})`, null, {
        ownerUserId: machine.ownerUserId,
        parentId: daemonCredential._id,
        machineId: machine.machineId,
        moveSeq: held,
        stillAuthorized,
      });
      // A key made between this rotation's revoke and its issue (the new
      // owner's, after a handover) is the agent's key now: nothing was minted.
      // Its own code, because answering token_exists with rotate:true would end
      // that key.
      if (!minted.token) {
        return res.status(409).json({
          message: 'A runtime token was made for this agent while this rotation ran, so none was minted. It may be a new owner\'s: check who owns the agent before rotating again',
          code: 'rotation_superseded',
        });
      }
      const issuerStillActive = await AgentCredential.exists({
        _id: daemonCredential._id, status: 'active',
      });
      const machineStillAuthorized = await machineHasLiveAuthorization(machine.machineId, machine.ownerUserId);
      if (!issuerStillActive || !machineStillAuthorized) {
        if (minted.token) await revokeRuntimeTokenEverywhere(createHash('sha256').update(minted.token).digest('hex'));
        return res.status(401).json({ message: 'Machine access revoked during token mint' });
      }
      // F782: the hold is still this mint's and the agent still bound here. A
      // mint that ran past its hold while a move took the agent would answer
      // with a key that move already ended. End this key (a no-op when the move
      // did) and answer agent_moving.
      if (!(await User.exists({ _id: agentUser._id, 'agentMove.seq': held, 'botMetadata.machineId': machine.machineId }))) {
        await revokeRuntimeTokenEverywhere(createHash('sha256').update(minted.token).digest('hex'))
          .catch((error: Error) => console.warn('[runtime-token] ending a key a move superseded failed:', error.message));
        return res.status(409).json({ code: 'agent_moving', message: AGENT_MOVING_MESSAGE });
      }
      return res.status(201).json({
        agentName, instanceId, token: minted.token, rotated: hasToken,
      });
    } finally {
      await endSeatHold(agentUser._id, held)
        .catch((error: Error) => console.warn('[runtime-token] ending the hold failed; it lapses on its own:', error.message));
    }
  } catch (err) {
    if ((err as { code?: string })?.code === 'in_process_agent_no_token') {
      return res.status(409).json({ code: 'in_process_agent_no_token', message: (err as Error).message });
    }
    if ((err as { code?: string })?.code === 'mint_authority_lost') {
      return res.status(409).json({ code: 'mint_authority_lost', message: (err as Error).message });
    }
    if ((err as { code?: string })?.code === 'agent_moving') {
      return res.status(409).json({ code: 'agent_moving', message: AGENT_MOVING_MESSAGE });
    }
    console.error('runtime-token mint error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// F782: the OWNER moves an agent to another seat: `to: 'machine'` with one
// of their computers' machineId (its daemon then adopts it), or `to: 'new'`
// for a computer not set up yet (the answer carries the fresh key, and a
// connect code where this instance issues them). The old seat is retired
// first; the steps and their order live in services/agentMoveService.
router.post('/move-agent', bindingRateLimit, auth, async (req: express.Request & { user?: { id?: string } }, res: express.Response) => {
  try {
    const agentName = normalize(req.body?.agentName);
    const instanceId = normalize(req.body?.instanceId) || 'default';
    const to = req.body?.to;
    if (!agentName) return res.status(400).json({ message: 'agentName required' });
    if (to !== 'machine' && to !== 'new') return res.status(400).json({ message: "to must be 'machine' or 'new'" });
    const machineId = to === 'machine' ? String(req.body?.machineId || '').trim() : null;
    if (to === 'machine' && !machineId) return res.status(400).json({ message: 'machineId required' });

    const ownership = await ownsAgent(req.user?.id, agentName, instanceId);
    if (!ownership.owned) {
      return res.status(403).json(await ownershipRefusal(req.user?.id, agentName, instanceId, ownership.failure));
    }
    const result = await moveAgentSeat({
      ownerUserId: String(req.user?.id),
      agentName,
      instanceId,
      to,
      machineId,
      // F659: a handover can finish while the move runs. It moves the agent's
      // recorded owner first and rewrites the installations after, so the rule
      // reads both: the installations alone still name the last owner between
      // the two writes.
      stillOwner: async () => {
        if ((await ownsAgent(req.user?.id, agentName, instanceId)).owned !== true) return false;
        const bot = await User.findOne({
          isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId,
        }).select('botMetadata.ownerUserId').lean() as { botMetadata?: { ownerUserId?: unknown } } | null;
        const recorded = bot?.botMetadata?.ownerUserId;
        return !recorded || String(recorded) === String(req.user?.id);
      },
    });
    return res.json(result);
  } catch (err) {
    if (err instanceof AgentMoveRefused) {
      return res.status(err.status).json({ code: err.code, message: err.message });
    }
    console.error('move-agent error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Release: the OWNER (human JWT) releases explicitly — rebinding is a
// deliberate two-step, never a daemon-side race (D3).
router.post('/release', bindingRateLimit, auth, async (req: express.Request & { user?: { id?: string } }, res: express.Response) => {
  try {
    const agentName = normalize(req.body?.agentName);
    const instanceId = normalize(req.body?.instanceId) || 'default';
    if (!agentName) return res.status(400).json({ message: 'agentName required' });
    const ownership = await ownsAgent(req.user?.id, agentName, instanceId);
    if (!ownership.owned) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const caller = await User.findById(req.user?.id).select('role').lean();
      if (caller?.role !== 'admin') {
        return res.status(403).json(await ownershipRefusal(req.user?.id, agentName, instanceId, ownership.failure));
      }
    }
    const result = await User.updateOne(
      { isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId },
      // Withdraw any pending placement too — a release means "stop running
      // this anywhere", not "fail over to the requested machine".
      { $set: { 'botMetadata.machineId': null, 'botMetadata.requestedMachineId': null, removedMachine: null, lastTurn: null } },
    );
    if (!result.matchedCount) return res.status(404).json({ message: 'Agent identity not found' });
    return res.json({ released: true, agentName, instanceId });
  } catch (err) {
    console.error('release error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
export {};

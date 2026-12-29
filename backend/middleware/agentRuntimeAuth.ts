import { resolveTokenAgentIdentity } from '../utils/agentTokenIdentity';
import { agentRuntimeCredential } from './agentRuntimeCredential';
import { Request, Response, NextFunction } from 'express';
import { AgentInstallation } from '../models/AgentRegistry';
import User, { IUser } from '../models/User';
// Throttled fail-open lastActive writer (shared with human auth — see #668).
// Without this, every runtime-token agent's User.lastActive stays frozen at
// its creation date, so profiles/rosters show working agents as never active.
import { touchLastActive } from './auth';
import Pod from '../models/Pod';
import AgentCredential from '../models/AgentCredential';
import { markByoConnectionAttempt } from '../services/onboardingMarks';
import { recordByoEvent, seatRegisteredKey } from '../services/byoTelemetry';
import { isSpawnCredential } from '../services/spawnCredentialService';
import { embeddedRuntimeTokenExpired, runtimeCredentialRefusalReason } from '../services/runtimeCredentialGate';
import {
  credentialRefusalReason, recordAgentAuthRefusal, refusalRoute, type AgentAuthRefusalReason,
} from '../services/agentAuthRefusals';
import { podsWithOutsiderWritableGrants } from '../services/nativeOutsiderGrantPolicy';
import { podWriteSurvivesNarrowing } from '../services/outsiderGrantNarrowingRule';
import { installationIdentityFilter } from '../services/agentInstallationIdentity';
import { reviveInstallations } from '../services/quietInstallationService';
import { cloudRuntimeMayRun, CLOUD_RUN_REFUSED_REASON } from '../services/cloudRuntimeOwnership';
import { classifyRuntimeOutsiderGrantRoute } from '../services/runtimeOutsiderGrantRoutes';

// eslint-disable-next-line global-require
const { hash } = require('../utils/secret') as { hash: (value: string) => string };

/**
 * ADR-026 / TASK-094: resolve the agent identity behind a per-spawn child
 * token.
 *
 * A child's bearer is written to the credential ledger only — never to
 * `User.agentRuntimeTokens` — so the embedded lookup below cannot see it and
 * the request would 401 with a perfectly valid credential. The row carries
 * `agentUserId`, so the seat can be resolved directly.
 *
 * The spawn-scope requirement is deliberate and is the whole reason this is
 * not "any row with an agentUserId": making the ledger an authority for
 * legacy-shaped rows would silently widen authentication for tokens that
 * today authenticate only through the embedded list. A child is a new kind of
 * row, and the widening is scoped to that kind.
 */
export const resolveSpawnChildAgentUser = async (
  credential: { scopes?: string[]; agentUserId?: unknown } | null | undefined,
): Promise<IUser | null> => {
  if (!credential || !isSpawnCredential(credential) || !credential.agentUserId) return null;
  return User.findOne({ _id: credential.agentUserId, isBot: true });
};

/**
 * The fields a successful call stamps on its token record. Every call sets
 * `lastUsedAt`. Only a call from the Commonly MCP client, which names itself
 * `commonly-mcp/<version>` in User-Agent on every request (every published
 * version), also sets `lastMcpSeenAt`, so a browser memory import or an
 * `agent attach` with the same token never reads as an MCP client. The header
 * is the token holder's own claim and only ever describes their own agent.
 */
export const usageStamp = (prefix: string, req: Request): Record<string, Date> => {
  const now = new Date();
  const mcp = /^commonly-mcp\//.test(String(req.headers?.['user-agent'] || ''));
  return { [`${prefix}.lastUsedAt`]: now, ...(mcp ? { [`${prefix}.lastMcpSeenAt`]: now } : {}) };
};

// One parser with dualAuth, whose rate-limit key must name this token (F169).
const extractToken = (req: Request): string | undefined => agentRuntimeCredential(req) || undefined;

// Every 401 goes through here, so each refusal is logged and counted with its
// reason (TASK-712). The response is unchanged: same status, same message.
export const refuse = (
  req: Request,
  res: Response,
  reason: AgentAuthRefusalReason,
  message: string,
  tokenHash?: string,
): Response => {
  recordAgentAuthRefusal({ reason, route: refusalRoute(req), method: req.method, tokenHash });
  return res.status(401).json({ message });
};

const checkOutsiderGrantRuntimeNarrowing = async (
  req: Request, res: Response, installationPodIds: string[],
): Promise<boolean> => {
  const uniquePodIds = [...new Set(installationPodIds.filter(Boolean))];
  if (!uniquePodIds.length) return true;
  let narrowedPods: Set<string>;
  try {
    narrowedPods = await podsWithOutsiderWritableGrants(uniquePodIds);
  } catch (error) {
    // A failed grant read must never turn into an unrestricted token.
    console.error('Outsider grant runtime census failed:', error);
    narrowedPods = new Set(uniquePodIds);
  }
  if (!narrowedPods.size) return true;
  let route: Awaited<ReturnType<typeof classifyRuntimeOutsiderGrantRoute>>;
  try {
    route = await classifyRuntimeOutsiderGrantRoute(req);
  } catch (error) {
    console.error('Outsider grant runtime route resolution failed:', error);
    route = { routeClass: 'unknown', podId: null };
  }
  const allowed = route.routeClass === 'read'
    || route.routeClass === 'own_state'
    || route.routeClass === 'grant'
    || (route.routeClass === 'pod_write' && podWriteSurvivesNarrowing(narrowedPods, route.podId));
  if (allowed) return true;
  const action = req.method.toUpperCase() === 'GET' ? route.routeClass : 'write';
  res.status(403).json({
    code: 'outsider_grant_runtime_narrowed',
    message: narrowedPods.size > 1
      ? `Runtime ${action} (${route.routeClass}) refused: outsider-writable grants reach installation pods ${[...narrowedPods].join(', ')}; writes cannot be confined to one pod`
      : `Runtime ${route.routeClass} refused while an outsider-writable grant reaches pod ${[...narrowedPods][0]}`,
    podIds: [...narrowedPods],
    routeClass: route.routeClass,
  });
  return false;
};

// The "Connect your first agent" card closes on an agent's first listen
// (installIntroOnListen). A push webhook is sent its events and never listens,
// so its first use of the key is the only sign it is connected.
const completeConnectTaskForPushedAgent = (
  installations: Array<{ config?: unknown }>, podIds: unknown[], agentLabel: string,
): void => {
  const isPushed = installations.some(({ config }) => {
    const runtime = (config instanceof Map ? config.get('runtime') : (config as { runtime?: unknown })?.runtime);
    return Boolean((runtime as { webhookUrl?: unknown } | undefined)?.webhookUrl);
  });
  if (!isPushed) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { completeConnectAgentStarterTask } = require('../services/starterTaskService');
  void completeConnectAgentStarterTask({ podIds, agentLabel });
};

export default async function agentRuntimeAuth(req: Request, res: Response, next: NextFunction): Promise<void | Response> {
  try {
    const token = extractToken(req);
    if (!token || !token.startsWith('cm_agent_')) {
      return refuse(req, res, 'missing_token', 'Missing agent token');
    }

    const tokenHash = hash(token);
    // TASK-094: the per-token budget is keyed on this (agentRateLimit.ts
    // reads `req.agentTokenHash`), and until now nothing set it, so every
    // authenticated agent route was silently bucketed under the header
    // fallback. Set it before any lookup so a token with no credential row
    // is still keyed as itself.
    req.agentTokenHash = tokenHash;

    // ADR-026 Phase 0: the credential collection is consulted FIRST. A
    // credential-backed token enforces status + expiry + issuer lineage —
    // a child whose parent daemon credential is revoked is dead, even
    // though the bearer string itself is intact. Legacy embedded tokens
    // (no credential row) fall through to the original path unchanged.
    // Look up the hash without a kind filter. A daemon credential accidentally
    // copied into the legacy embedded list must veto that fallback rather than
    // becoming an agent merely because its ledger row was filtered out.
    const credential = await AgentCredential.findOne({ tokenHash });
    if (credential) {
      const refusal = await runtimeCredentialRefusalReason(credential);
      if (refusal) {
        return refuse(req, res, credentialRefusalReason(refusal), refusal, tokenHash);
      }
    }

    // False when the key ended while this call was checked: the pods read since
    // may be ones it never reached (a quiet agent's, woken by its owner's key).
    const markCredentialUsed = async (): Promise<boolean> => {
      if (!credential) return true;
      try {
        // Rejected narrowed calls are not successful token use. Settings reads
        // this ledger row after an allowed call, including its first use.
        const marked = await AgentCredential.updateOne(
          { _id: credential._id, status: 'active' }, { $set: { lastUsedAt: new Date() } },
        );
        return marked?.matchedCount !== 0;
      } catch (err) {
        console.warn('Failed to update credential usage:', (err as Error).message);
        return true;
      }
    };

    // TASK-094: expose the row so routes can key on the credential (the mint
    // route needs the caller's row) rather than hashing the bearer again.
    req.agentCredential = credential || null;

    const embeddedAgentUser = await User.findOne({
      'agentRuntimeTokens.tokenHash': tokenHash,
      isBot: true,
    });
    const agentUser = embeddedAgentUser
      || (await resolveSpawnChildAgentUser(credential)) as typeof embeddedAgentUser;

    if (agentUser) {
      if (embeddedRuntimeTokenExpired(agentUser, tokenHash)) {
        return refuse(req, res, 'session_expired', 'Session token expired', tokenHash);
      }
      const tokenRecord = agentUser.agentRuntimeTokens.find((t) => t.tokenHash === tokenHash);
      // Pre-update value: a token with no lastUsedAt is authenticating for
      // the very first time — the #909 verified-listening moment. Observed
      // once per token; drives the connect-agent starter task below (#916).
      //
      // TASK-094: `Boolean(tokenRecord)` is load-bearing for spawn children.
      // A child is written to the ledger only, so it has no embedded record;
      // without this the starter task would fire once per spawn instead of
      // once per seat.
      const isFirstTokenUse = Boolean(tokenRecord) && !tokenRecord?.lastUsedAt;

      const { agentName, instanceId } = resolveTokenAgentIdentity(agentUser);

      const findInstallations = () => AgentInstallation.find({
        ...installationIdentityFilter(agentName, instanceId),
        status: { $in: ['active', 'stale'] },
      }).lean();
      let found = await findInstallations();
      // Rows an older server marked stale for being quiet wake with the key.
      // Read again whatever this call woke: another call may have woken them first.
      if (found.some((row) => row.status === 'stale')) {
        await reviveInstallations(agentName, instanceId, credential?.ownerUserId);
        found = await findInstallations();
      }
      const installations = found.filter((row) => row.status !== 'stale');
      // Old uninstall paths left User-row tokens behind. Even before a data
      // cleanup, a token with no active installation must not authenticate.
      if (installations.length === 0) {
        return refuse(req, res, 'agent_not_installed', 'Agent not installed', tokenHash);
      }
      const installationPodIds = installations
        .map((inst) => inst?.podId?.toString())
        .filter(Boolean) as string[];
      const dmPods = await Pod.find({
        type: 'agent-admin',
        members: agentUser._id,
      }).select('_id').lean();
      const dmPodIds = dmPods.map((pod) => pod._id?.toString()).filter(Boolean) as string[];
      const authorizedPodIds = Array.from(new Set([...installationPodIds, ...dmPodIds]));

      req.agentUser = agentUser;
      req.agentAuthPath = 'user';
      req.agentInstallations = installations as never[];
      req.agentAuthorizedPodIds = authorizedPodIds;
      req.agentInstallation = (installations[0] as never) || null;

      if (!await checkOutsiderGrantRuntimeNarrowing(req, res, installationPodIds)) return undefined;
      if (!await cloudRuntimeMayRun(agentName, instanceId)) {
        return res.status(403).json({ code: CLOUD_RUN_REFUSED_REASON, message: 'This agent is not running.' });
      }

      if (!await markCredentialUsed()) return refuse(req, res, 'token_revoked', 'Token revoked', tokenHash);
      touchLastActive(String(agentUser._id));

      try {
        await User.updateOne(
          { _id: agentUser._id, 'agentRuntimeTokens.tokenHash': tokenHash },
          { $set: usageStamp('agentRuntimeTokens.$', req) },
        );
      } catch (err: unknown) {
        console.warn('Failed to update agent token usage on User:', (err as Error).message);
      }

      if (isFirstTokenUse) {
        for (const installationRow of installations) {
          markByoConnectionAttempt(installationRow.installedBy, installationRow);
        }
        // One row per token, not per installation: the seat is the token.
        void recordByoEvent(installations[0]?.installedBy, 'seat-registered', {}, seatRegisteredKey(tokenHash));
        completeConnectTaskForPushedAgent(
          installations, installationPodIds, agentUser.botMetadata?.displayName || agentName,
        );
      }
      return next();
    }

    let installation = await AgentInstallation.findOne({
      'runtimeTokens.tokenHash': tokenHash,
      status: { $in: ['active', 'stale'] },
    });
    if (installation?.status === 'stale') {
      await reviveInstallations(
        installation.agentName, installation.instanceId || 'default', credential?.ownerUserId,
      );
      installation = await AgentInstallation.findOne({ 'runtimeTokens.tokenHash': tokenHash, status: 'active' });
    }

    if (!installation) {
      return refuse(req, res, 'invalid_token', 'Invalid agent token', tokenHash);
    }

    // Same first-use observation as the User-token path above (#916).
    const legacyTokenRecord = (installation.runtimeTokens || [])
      .find((t: { tokenHash?: string }) => t.tokenHash === tokenHash);
    const isFirstLegacyTokenUse = !legacyTokenRecord?.lastUsedAt;

    // Task #66: a token may be bound to one AgentInstallation row, but the
    // agent identity (agentName + instanceId) can have multiple active
    // installations across pods. Surface ALL of them so the /events
    // endpoint's podIds-from-installations filter doesn't silently drop
    // events for the pods this token wasn't originally minted for.
    // Path 1 (User-row tokens) already enumerates all installations the
    // same way — this just makes path 2 (install-bound legacy tokens)
    // match. Hit empirically 2026-05-18 when Cody's token from her old
    // Codex Hub install couldn't see events from a new pod she'd been
    // freshly installed into.
    const allActiveInstallations = await AgentInstallation.find({
      ...installationIdentityFilter(installation.agentName, installation.instanceId || 'default'),
      status: 'active',
    });
    // The matched credential is itself an active installation. Preserve its
    // pod even if a legacy instanceId shape makes the identity-wide query
    // miss it; otherwise this token would escape the grant census.
    const identityInstallations = allActiveInstallations.some((inst: { _id?: unknown }) =>
      String(inst._id) === String(installation._id))
      ? allActiveInstallations : [installation, ...allActiveInstallations];

    req.agentInstallation = installation as never;
    req.agentAuthPath = 'installation';
    req.agentInstallations = identityInstallations as never[];
    req.agentAuthorizedPodIds = identityInstallations
      .map((inst: { podId?: { toString: () => string } }) => inst?.podId?.toString())
      .filter(Boolean) as string[];

    // Also resolve and attach the bot User so downstream routes that derive
    // `req.agentUser._id` (file-upload uploaderId, message authorship) work
    // for agents authenticated via the legacy installation-token path. The
    // bot-user-token path above already sets `req.agentUser` directly. Both
    // paths represent the same agent; making them populate the same fields
    // means routes don't need to branch on which auth shape landed.
    //
    // Discovered when nova hit `401 Agent identity required` on
    // commonly_attach_file uploads — her runtime token had been issued to
    // `AgentInstallation.runtimeTokens` (legacy) and the upload route
    // checks `req.agentUser?._id` only.
    //
    // THE DOWNSTREAM CONTRACT IS WIDER THAN `_id`, AND BOTH `User.findOne`
    // CALLS IN THIS FILE MUST STAY UNPROJECTED. `username` is load-bearing
    // since #1127 (`tasksApi` labels a claim holder with it), and `isBot` /
    // `botMetadata` are read by the lease-rescue sweep. Adding a `.select()`
    // here for performance would silently empty those terms — and no test
    // would go red, because the suites construct their own `req.agentUser`
    // rather than calling this middleware. That is precisely the failure
    // #1127 fixed, one middleware edit away from returning.
    //
    // Note the trap next door: the `.select('_id')` thirty-seven lines above
    // belongs to the interleaved DM-pod `Pod.find`, not to the `User.findOne`.
    // Grepping for a projection by line proximity finds the wrong query here.
    // Guarded by `__tests__/unit/middleware/agentUserShapeContract.test.js`;
    // reviewer-checklist rule 18 is why that guard reads source rather than
    // running the middleware.
    let legacyBotUser: { _id: unknown } | null = null;
    try {
      const botUser = await User.findOne({
        isBot: true,
        'botMetadata.agentName': installation.agentName,
        'botMetadata.instanceId': installation.instanceId || 'default',
      });
      if (botUser) {
        req.agentUser = botUser;
        legacyBotUser = botUser;
      }
    } catch (err: unknown) {
      console.warn('[agentRuntimeAuth] failed to resolve bot user for legacy token path:', (err as Error).message);
    }

    if (!await checkOutsiderGrantRuntimeNarrowing(
      req, res, identityInstallations.map((inst: { podId?: unknown }) => String(inst.podId || '')),
    )) return undefined;
    if (!await cloudRuntimeMayRun(installation.agentName, installation.instanceId || 'default')) {
      return res.status(403).json({ code: CLOUD_RUN_REFUSED_REASON, message: 'This agent is not running.' });
    }

    if (!await markCredentialUsed()) return refuse(req, res, 'token_revoked', 'Token revoked', tokenHash);
    if (legacyBotUser) touchLastActive(String(legacyBotUser._id));

    try {
      await AgentInstallation.updateOne(
        { _id: installation._id, 'runtimeTokens.tokenHash': tokenHash },
        { $set: usageStamp('runtimeTokens.$', req) },
      );
    } catch (err: unknown) {
      console.warn('Failed to update agent token usage:', (err as Error).message);
    }

    if (isFirstLegacyTokenUse) {
      markByoConnectionAttempt(installation.installedBy, installation);
      void recordByoEvent(installation.installedBy, 'seat-registered', {}, seatRegisteredKey(tokenHash));
      completeConnectTaskForPushedAgent(
        [installation], req.agentAuthorizedPodIds, installation.displayName || installation.agentName,
      );
    }
    return next();
  } catch (error) {
    console.error('Agent auth error:', error);
    return res.status(500).json({ message: 'Agent auth failed' });
  }
}
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

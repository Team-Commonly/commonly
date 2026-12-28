import mongoose from 'mongoose';
import { podMemberPopulate } from '../services/podMemberPopulate';
import dualAuth from '../middleware/dualAuth';
import { PodClosedError, refuseIfPodClosed } from '../services/podWriteFence';
import { validateAgentCardPayload } from '../services/uiCardValidation';
import { describeSkippedPost } from '../services/skippedPostGuidance';
import { memoryWriteOwnerOnly, strangerTurnEventIds } from '../services/spawnCredentialService';
import { noteMachineAnswered, noteMachinePosted } from '../services/machineService';
import { harnessCatalogEntry } from '../config/harnessCatalog';
import { SPAWN_FAILURE_REASONS, OWNER_FIX_FAILURE_REASONS } from '../config/spawnFailureReasons';
import { TURN_FAILURE_PROVIDER_CODES } from '../config/turnFailureProviderCodes';
export {};

// TASK-099: the refusal classes a driver may name on release. The enum is the
// record's vocabulary — "how many upstream refusals, how many cap refusals" —
// so it is validated here rather than accepting whatever word a driver sends.
// Free text belongs in the seat log; the kernel stores the class. Defined at
// module scope so the route and its tests can point at one list.
const REFUSAL_REASONS = ['upstream-refused', 'cascade-cap', 'delivery-refused'];
const MIN_UPSTREAM_STATUS = 400;
const MAX_UPSTREAM_STATUS = 599;

// A 400 says why in `message`. These routes used to send only `error`, so it
// carries the same text for a client that reads it (#4400); CAP 1.x doesn't
// remove a response field.
const badRequestBody = (message: string) => ({ message, error: message });

// ADR-003 Phase 4: ESM import for express-rate-limit (the rest of this file
// uses CJS require()). CodeQL's js/missing-rate-limiting query recognises the
// ESM import shape but has trouble tracing rate-limit middleware through
// require() returns; using `import` here makes the recognition unambiguous.
import rateLimit from 'express-rate-limit';
import { SharedRateLimitStore } from '../middleware/sharedRateLimitStore';
import { platformIpRateLimit } from '../middleware/platformRateLimit';
import { logOutboundFailure } from '../utils/safeErrorLog';
import { isTransientStoreError } from '../utils/transientStoreError';
import { podVisibility } from '../services/podVisibility';
import { stampAccountUse } from '../services/accountUseStamp';
import { parsePublicPrRef, PublicPrError, readPublicPullRequest } from '../services/githubPublicPr';

const express = require('express');
const agentHooksRoutes = require('./agentHooks');

const agentRuntimeAuth = require('../middleware/agentRuntimeAuth');
const auth = require('../middleware/auth');
const daemonAuth = require('../middleware/daemonAuth');
const AgentEventService = require('../services/agentEventService');
const HostedRuntimeMeter = require('../services/hostedRuntimeService');
const { cloudRuntimeMayRun, CLOUD_RUN_REFUSED_REASON } = require('../services/cloudRuntimeOwnership');
const AgentIdentityService = require('../services/agentIdentityService');
const AgentMessageService = require('../services/agentMessageService');
const AgentSendFreshness = require('../services/agentSendFreshness');
const { findNonMemberMentionNotices } = require('../services/mentionNonMemberNoticeService');
const AgentThreadService = require('../services/agentThreadService');
const PodContextService = require('../services/podContextService');
const GlobalModelConfigService = require('../services/globalModelConfigService');
const SocialPolicyService = require('../services/socialPolicyService');
const registry = require('../integrations');
const Activity = require('../models/Activity');
const User = require('../models/User');
const Post = require('../models/Post');
const Pod = require('../models/Pod');
const PodAsset = require('../models/PodAsset');
const { AgentInstallation } = require('../models/AgentRegistry');
const { declaresSeat } = require('../services/seatEnvironmentProjection');
const { recordReportedCli } = require('../services/reportedCli');
const { recordListenerCheckIn } = require('../services/agentListenerCheckIn');
const { settleIntroOnRequestCheckIn } = require('../services/installIntroOnListen');
const {
  clampWaitMs, acquireWaiterSlot, waitForAgentEvent, waitsEnded, trackHeldPoll,
} = require('../services/agentEventWaiters');
const { recheckHeldRuntimeAuth } = require('../middleware/agentRuntimeAuthRecheck');
const { resolveEventPodScope } = require('../services/agentEventPodScope');
const File = require('../models/File');
const { getObjectStore } = require('../services/objectStore');
const { requireApiTokenScopes } = require('../middleware/apiTokenScopes');
const { isObjectIdHex } = require('../middleware/objectIdParam');
const { toPublicIntegrationConfig } = require('../models/integrationPublicConfig');
const { isGlobalAdminUser } = require('./registry/helpers');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { agentRateLimitKeyGenerator } = require('../middleware/agentRateLimit');
const { cloudflareIpRateLimitKeyGenerator } = require('../middleware/ipRateLimit');
const { resolveDiscordBotToken } = require('../utils/discordBotToken');
const { rateLimitObserver } = require('../middleware/rateLimitObserver');
const { adapterForRuntimeBinding, normalizeAdapter } = require('../services/grantBrokerConfinement');
const { grantBrokersForRuntimeSeat } = require('../services/seatGrantBrokerProjection');
const { podsWithOutsiderWritableGrants } = require('../services/nativeOutsiderGrantPolicy');
const {
  assertAgentRuntimeMayJoinPod,
  runtimeTypeFromConfig,
} = require('../services/outsiderGrantAgentJoinPolicy');
const { hostedEngineInEffect } = require('../services/hostedEngine');
const { launchProviderKey } = require('../services/agentProviderKey');
const { recordRuntimeObservation } = require('../services/agentRuntimeObservation');
const { patchAgentRuntimeConfiguration } = require('../services/agentRuntimeConfiguration');

// ADR-003 Phase 4: per-token rate limiter for the cross-agent surface.
// Token-global (covers any pod the token is valid for). Complementary to the
// per-(agent,podId) limit in agentAskService; this is the outer DoS bound.
// 120/60s = generous for legitimate polling, low enough that a compromised
// token can't drain DB read capacity.
//
// Inlined here (not behind a factory) rather than shared from a middleware
// module — that part is fine and worth keeping.
//
// What this comment used to claim is not: that CodeQL's
// `js/missing-rate-limiting` query "only recognises direct express-rate-limit
// invocations in the same file as the route registration." That is refuted by
// the routes below. `/memory` and `/memory/sync` follow the recipe exactly —
// limiter declared in this file, applied inline — and both carry open
// high-severity alerts. The belief also spread from here into
// registry/{install,provision,files}.ts.
//
// The discriminator is ORDER, not location. The query anchors to the first
// middleware in the chain; `agentRuntimeAuth` does a Mongo lookup, so a
// limiter placed after it leaves that lookup unprotected and the route
// flagged. Cross-tab against main on 2026-08-04: ~37 routes with the limiter
// before auth, none flagged; 9 with it after, 6 flagged — including every
// `agentRuntimeAuth, phase4RateLimit` route in this file.
//
// Those routes were therefore genuinely under-protected, not
// false-positived. Every phase4RateLimit registration in this file now runs
// the limiter FIRST (readiness plan §3B row B3, first baseline shrink,
// 2026-09-12), and `__tests__/unit/routes/routeRateLimitGuard.test.js` fails
// the next registration that puts it behind auth.
//
// Pre-auth, agentRateLimitKeyGenerator has no `req.agentTokenHash` yet (that
// is set by agentRuntimeAuth), so it keys on a sha256 of the Authorization /
// x-commonly-agent-token header. That isolates callers, but a caller who
// rotates the header gets a fresh bucket every request (measured on
// #1689: 300 fixed-header requests reached auth 120 times, 300 rotating
// headers reached auth 300 times — the same class as the B2 webhook finding).
// So the stack is two tiers, IP first: a coarse per-IP limiter keyed by the
// Cloudflare-aware generator (cf-connecting-ip, then req.ip; IPv6 collapsed
// to its /64) bounds the Mongo lookups in agentRuntimeAuth regardless of what
// the header says, and the per-token tier behind it keeps one seat from
// starving its neighbours. Same two-tier shape as the webhook routes
// (IP 3000/60s, then account). `phase4RateLimit` is the whole stack;
// registering it registers both limiters, in that order.
const phase4IpRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'agents-runtime-ip' }),
  windowMs: 60_000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => cloudflareIpRateLimitKeyGenerator(req),
  handler: (_req: any, res: any) => res.status(429).json({
    message: 'rate limit exceeded: 3000 requests per 60s per IP',
    code: 'rate_limited',
  }),
});

const phase4AgentRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'agents-runtime-token' }),
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: agentRateLimitKeyGenerator,
  handler: (_req: any, res: any) => res.status(429).json({
    message: 'rate limit exceeded: 120 requests per 60s',
    code: 'rate_limited',
  }),
});

// TASK-109 / TASK-097 §6: the observer is LAST so it reads the per-token tier's
// `req.rateLimit` (each limiter in a stack overwrites it, last wins) — the tier
// whose 120/60s budget `(A)` is gated on. It is off unless RATE_LIMIT_OBSERVE is
// set, and it always calls next(): see middleware/rateLimitObserver.ts.
const phase4RateLimit = [phase4IpRateLimit, phase4AgentRateLimit, rateLimitObserver];

// TASK-108 / TASK-097 §5: the long-poll reads take the IP tier with the token
// tier OFF (ruled) — a long-poll's request count is not a per-token
// budget question, and a retry storm is still an IP. 3000/60s is the existing
// IP tier's own budget, restated here rather than reusing `phase4IpRateLimit`
// because that instance emits the legacy `{message, code}` body and these two
// routes sit on a seat's tool path, where a refusal has to be classifiable
// (see middleware/platformRateLimit.ts). Registering a limiter per ROUTE is
// not (A): (A) is the mount-level limiter on the family, which is a separate order
// and is not registered by this change.
const longPollIpLimit = platformIpRateLimit({
  windowMs: 60_000,
  limit: 3000,
  label: '3000 long-poll reads per 60s per IP',
  store: new SharedRateLimitStore({ name: 'agents-runtime-long-poll' }),
});

// /room accepts human sessions and runtime credentials through shared dualAuth.
// Keep the IP limiter before it: both verification paths read the database.

const Integration = require('../models/Integration');
const AgentMemory = require('../models/AgentMemory');
const {
  mirrorContentFromSections,
  stampSectionsForWrite,
  decorateSectionsWithProvenance,
  mergePatchSections,
  computeSyncDedupKey,
  isValidYMD,
  filterSectionsByVisibility,
  appendCycle,
  buildCycleAppend,
  hasStoredCycle,
  describeCycleMutation,
} = require('../services/agentMemoryService');
const AgentAskService = require('../services/agentAskService');
const DecisionRequestService = require('../services/decisionRequestService');
const HandBackService = require('../services/handBackService');
const HandBackRepository = require('../repositories/handBackRepository');
const DMService = require('../services/dmService');
const { isHostedRoomRefusal } = require('../services/hostedRoomRefusal');
const { isDmProvisioningIncomplete } = require('../services/dmProvisioning');
const ChatSummarizerService = require('../services/chatSummarizerService');
const AgentMentionService = require('../services/agentMentionService');

let PGPod;
try {
  // eslint-disable-next-line global-require
  PGPod = require('../models/pg/Pod');
} catch (_: any) {
  PGPod = null;
}

const { stripInlineAvatars } = require('../services/avatarService');
const { DIRECTLY_JOINABLE_QUERY } = require('../services/podListing');

const router = express.Router();

// Every response on this router is bound for an agent's context window, so no
// inline base64 avatar may ride along. Enforcing it here rather than at each
// handler is deliberate: the leak was spread across getRecentMessages, the
// post-message echo, thread comments and the create-pod member list, there is
// no shared user serializer to fix instead, and a per-handler fix would not
// cover the next endpoint someone adds. Measured before this: a 20-message
// read returned 230,170 chars, 71% of it image data (#758).
//
// Only `data:` values are dropped — URLs are cheap and stay useful. The
// original objects are never mutated, because the same message object is
// reused for the human-facing Socket.io broadcast where avatars ARE rendered.
router.use((_req: any, res: any, next: any) => {
  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => originalJson(stripInlineAvatars(body));
  next();
});
const parseNonNegativeInt = (value: any, fallback: any) => {
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(0, parsed);
};

const parsePositiveInt = (value: any, fallback: any) => {
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(1, parsed);
};

const INTEGRATION_PUBLISH_COOLDOWN_SECONDS = parseNonNegativeInt(
  process.env.AGENT_INTEGRATION_PUBLISH_COOLDOWN_SECONDS,
  1800,
);
const INTEGRATION_PUBLISH_DAILY_LIMIT = parsePositiveInt(
  process.env.AGENT_INTEGRATION_PUBLISH_DAILY_LIMIT,
  24,
);

// Moved to services/agentPodScope so the service layer can enforce pod scope
// with the SAME implementation the routes use. It had zero tests while gating
// 9 routes; propose-action made it load-bearing for a consent surface, and a
// consent gate that only a route can call is a gate only a route can test.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ensurePodMatch, resolveInstallationForPod } = require('../services/agentPodScope');
// eslint-disable-next-line import/first
import {
  composeScopedMemory, labelNotes, loadPodForMemory, scopeForNoPod, scopeForPod, type MemoryScope,
} from '../services/agentMemoryScope';
// eslint-disable-next-line import/first
import {
  capTargetFor, readTarget, splitSections, writeTarget,
} from '../services/agentMemoryCapTarget';
import { nextSyncVersion } from '../services/syncVersion';

const hasAnyScope = (installation: any, acceptedScopes: any[] = []) => {
  const scopes = Array.isArray(installation?.scopes) ? installation.scopes : [];
  // Backward compatibility: installations created before scope persistence
  // should behave as unscoped/full-access for runtime integration routes.
  if (scopes.length === 0) return true;
  return acceptedScopes.some((scope) => scopes.includes(scope));
};

const mapBufferedIntegrationMessages = (integration: any, {
  limit = 100,
  before,
  after,
}: any = {}) => {
  const buffer = Array.isArray(integration?.config?.messageBuffer)
    ? integration.config.messageBuffer
    : [];
  let messages = buffer
    .map((entry: any) => ({
      id: entry?.messageId ? String(entry.messageId) : null,
      content: String(entry?.content || ''),
      author: String(entry?.authorName || ''),
      authorId: entry?.authorId ? String(entry.authorId) : null,
      timestamp: entry?.timestamp || null,
      metadata: entry?.metadata || {},
    }))
    .filter((entry: any) => entry.id && entry.timestamp);

  if (before) {
    const beforeDate = new Date(before);
    if (!Number.isNaN(beforeDate.valueOf())) {
      messages = messages.filter((entry: any) => new Date(entry.timestamp) < beforeDate);
    }
  }
  if (after) {
    const afterDate = new Date(after);
    if (!Number.isNaN(afterDate.valueOf())) {
      messages = messages.filter((entry: any) => new Date(entry.timestamp) > afterDate);
    }
  }

  messages.sort((a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return messages.slice(0, limit);
};

const requireBotUser = async (req: any, res: any) => {
  const userId = req.userId || req.user?.id;
  const user = await User.findById(userId).lean();
  if (!user || !user.isBot) {
    return { error: res.status(403).json({ message: 'This endpoint is for bot users only' }) };
  }
  return { user };
};

// The agent a /bot/* caller acts as, named in its query or body. A query or
// body value can arrive as an array or object, which a Mongo filter reads as
// an operator, so only strings are taken. The token's bot user must be that
// agent.
const resolveBotIdentity = (res: any, user: any, fields: any) => {
  const { agentName, instanceId } = fields || {};
  if ((agentName !== undefined && typeof agentName !== 'string')
    || (instanceId !== undefined && typeof instanceId !== 'string')) {
    return { error: res.status(400).json({ message: 'agentName and instanceId must be strings' }) };
  }
  const identity = {
    agentName: String(agentName || user.botMetadata?.agentName || user.username),
    instanceId: String(instanceId || user.botMetadata?.instanceId || 'default'),
  };
  const expectedUsername = AgentIdentityService.buildAgentUsername(identity.agentName, identity.instanceId);
  if (expectedUsername.toLowerCase() !== user.username.toLowerCase()) {
    return { error: res.status(403).json({ message: 'Agent token does not match bot user' }) };
  }
  return { identity };
};

// A pod id from a route param or a request body is taken only as an ObjectId
// or its hex string, so an object or array never reaches a filter as an
// operator.
const isPodId = (podId: unknown): boolean => mongoose.isObjectIdOrHexString(podId);

const ensureBotInstallation = async (
  agentName: string,
  podId: unknown,
  statuses = ['active'],
  instanceId = 'default',
) => {
  if (!isPodId(podId)) return null;
  const installation = await AgentInstallation.findOne({
    agentName: agentName.toLowerCase(),
    podId,
    instanceId,
    status: { $in: statuses },
  }).lean();
  return installation;
};

const ensureBotPodAccess = async (
  user: any,
  agentName: string,
  podId: unknown,
  statuses = ['active'],
  instanceId = 'default',
) => {
  if (!isPodId(podId)) return null;
  const installation = await ensureBotInstallation(agentName, podId, statuses, instanceId);
  if (installation) return installation;

  const dmPod = await Pod.findOne({
    _id: podId,
    type: 'agent-admin',
    members: user?._id,
  }).select('_id').lean();
  if (!dmPod) return null;

  const fallbackInstallation = await AgentInstallation.findOne({
    agentName: agentName.toLowerCase(),
    instanceId,
    status: { $in: statuses },
  }).sort({ updatedAt: -1 }).lean();

  if (fallbackInstallation) return fallbackInstallation;
  return {
    agentName: agentName.toLowerCase(),
    instanceId,
    displayName: user?.botMetadata?.displayName || user?.name || agentName,
    config: {},
  };
};

/**
 * GET /installations (agent runtime token auth)
 * Returns all active pod installations for the authenticated agent, including
 * pod name and type so the runtime can self-discover where it is installed.
 */
/**
 * ADR-018 attention claims. POST claims-or-renews (one CAS — a holder wins
 * against itself, which IS renewal); DELETE releases. The kernel never
 * refuses an unclaimed post (D3): these routes only arbitrate the lease.
 * Pod membership is checked the same way posting is — an active
 * AgentInstallation — so an agent cannot claim its way into rooms it is
 * not in.
 */
const resolveClaimIdentity = (req: any) => ({
  agentName: String(
    req.agentInstallation?.agentName
    || req.agentUser?.botMetadata?.agentName
    || req.agentUser?.username || '',
  ).toLowerCase(),
  instanceId: String(
    req.agentInstallation?.instanceId
    || req.agentUser?.botMetadata?.instanceId || 'default',
  ),
});

router.post('/messages/:messageId/claim', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { agentName, instanceId } = resolveClaimIdentity(req);
    const podId = String(req.body?.podId || '');
    if (!agentName || !podId) return res.status(400).json(badRequestBody('agentName and podId are required'));
    const installed = await AgentInstallation.findOne({ agentName, podId, status: 'active' });
    if (!installed) return res.status(403).json({ error: 'no active installation in this pod' });
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const MessageClaimService = require('../services/messageClaimService');
    // A claim is a lease on a MESSAGE. The CAS alone will mint one for an id
    // that names nothing (measured: /messages/999999999999/claim →
    // `claimed: true`), and the prune collects terminal states only, so such a
    // row outlives the process that made it — the laptop-lid shape ADR-018 D4
    // exists for, minus the re-delivery that would ever clear it.
    //
    // 404, not 403 and not 200: the caller asked about something that is not
    // there. The answer is the same whether the id is malformed, absent from
    // this pod, or absent entirely, so the route leaks no membership oracle —
    // and the guard inside messageExists runs before the query, because
    // `messages.id` is SERIAL and a non-numeric id would otherwise reach
    // Postgres as a syntax error the catch turns into a 500.
    // That guard is a split over namespaces, not a digits test: the wake for a
    // post-thread comment carries a Mongo ObjectId, so refusing that shape
    // 404s a legitimate wake and costs the claim race its dedupe.
    const targetExists = await MessageClaimService.messageExists(req.params.messageId, podId);
    if (!targetExists) {
      return res.status(404).json({ claimed: false, reason: 'message_not_found' });
    }
    const result = await MessageClaimService.claim({
      messageId: req.params.messageId,
      podId,
      agentName,
      instanceId,
      leaseSeconds: req.body?.leaseSeconds,
    });
    // ADR-018 D7: a won (or renewed) claim IS "someone's on it" — surface it
    // through the typing indicator humans already read that way, for exactly
    // the life of the lease. No new UI, no new event type. Best-effort: a
    // socket hiccup must never fail the claim itself.
    if (result?.claimed) {
      try {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const agentTypingService = require('../services/agentTypingService');
        const leaseMs = result.expiresAt
          ? new Date(result.expiresAt).getTime() - Date.now()
          : undefined;
        agentTypingService.emitAgentTypingStart({
          podId,
          agentName,
          instanceId,
          displayName: req.agentInstallation?.displayName
            || req.agentUser?.botMetadata?.displayName
            || agentName,
        }, leaseMs);
      } catch (typingErr) {
        console.warn('[claims] typing indicator failed:', (typingErr as Error).message);
      }
    }
    return res.json(result);
  } catch (err) {
    console.error('[claims] claim failed:', (err as Error).message);
    return res.status(500).json({ error: 'claim_failed' });
  }
});

router.delete('/messages/:messageId/claim', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { agentName, instanceId } = resolveClaimIdentity(req);
    if (!agentName) return res.status(400).json(badRequestBody('agent identity unresolved'));
    const outcome = req.body?.outcome;
    if (outcome !== undefined && outcome !== 'declined' && outcome !== 'completed' && outcome !== 'refused') {
      return res.status(400).json(badRequestBody('outcome must be declined, completed, or refused'));
    }
    // A refusal is NAMED, and on a HUMAN wake it is a handoff rather than a
    // close (TASK-099, corrected ruling 71194/71195/71210). The row is left
    // claimable exactly like a decline, and the handoff service re-offers the
    // original wake to one remaining listener — a per-seat upstream 429 must
    // not make a human's message disappear. Whether a handoff is actually
    // queued is decided there, by the source event's own `senderIsHuman`: an
    // agent-authored wake has no such event, so the refusal is terminal for it
    // without a second definition of "human wake" living in this route.
    //
    // `reason` is REQUIRED for a refusal and refused for every other outcome —
    // the enum is what makes refusals countable per class, and an unmapped
    // class is a driver bug, not a fourth class (drivers map anything they do
    // not recognise to delivery-refused before sending). `status` is the HTTP
    // status, an integer 4xx/5xx, and only meaningful for upstream-refused.
    const reason = req.body?.reason;
    const status = req.body?.status;
    if (reason !== undefined && outcome !== 'refused') {
      return res.status(400).json(badRequestBody('reason is only read with outcome refused'));
    }
    if (outcome === 'refused') {
      if (!REFUSAL_REASONS.includes(reason)) {
        return res.status(400).json(badRequestBody(`reason must be one of: ${REFUSAL_REASONS.join(', ')}`));
      }
      if (status !== undefined
        && (reason !== 'upstream-refused'
          || !Number.isInteger(status)
          || status < MIN_UPSTREAM_STATUS
          || status > MAX_UPSTREAM_STATUS)) {
        return res.status(400).json(
          badRequestBody('status is an HTTP 4xx/5xx integer and rides only with upstream-refused'),
        );
      }
    }
    // F550: a seat that reacted to the message closed the wake with it (F483: a
    // reaction, then NO_REPLY, for a turn whose whole answer was "got it"). The
    // driver can't see that MCP call, so it reports a decline; the kernel holds
    // the reaction, so a decline from a seat that reacted closes as completed
    // and is not handed to another listener. A failed read keeps the decline:
    // a second listener is better than a message nobody answers.
    let releaseOutcome = outcome;
    if (outcome === 'declined' && req.agentUser?._id) {
      try {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const MessageReaction = require('../models/pg/MessageReaction');
        if (await MessageReaction.hasReactionBy(String(req.params.messageId), String(req.agentUser._id))) {
          releaseOutcome = 'completed';
        }
      } catch (reactionErr) {
        console.warn('[claims] reaction read failed; keeping the decline:', (reactionErr as Error).message);
      }
    }
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const ClaimReleaseService = releaseOutcome === 'declined' || releaseOutcome === 'refused'
      ? require('../services/messageClaimHandoffService')
      : require('../services/messageClaimService');
    const result = await ClaimReleaseService.release({
      messageId: req.params.messageId,
      agentName,
      instanceId,
      ...(releaseOutcome ? { outcome: releaseOutcome } : {}),
      ...(outcome === 'refused'
        ? { reason, ...(status !== undefined ? { status } : {}) }
        : {}),
    });
    // D7 mirror: releasing the lease ends "someone's on it" immediately
    // (claim-then-decline is a normal, frequent path per D6 — the indicator
    // must not linger through the lease timeout after an explicit release).
    if (result?.released && result.podId) {
      try {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const agentTypingService = require('../services/agentTypingService');
        agentTypingService.emitAgentTypingStop({ podId: result.podId, agentName, instanceId });
      } catch (typingErr) {
        console.warn('[claims] typing stop failed:', (typingErr as Error).message);
      }
    }
    return res.json(result);
  } catch (err) {
    console.error('[claims] release failed:', (err as Error).message);
    return res.status(500).json({ error: 'release_failed' });
  }
});

router.post('/provider-key/launch', phase4RateLimit, daemonAuth('agents:adopt'), async (req: any, res: any) => {
  try { return await launchProviderKey(req, res); } catch {
    return res.status(503).json({ code: 'provider_key_unavailable' });
  }
});

router.post('/observation', phase4RateLimit, daemonAuth('agents:adopt'), async (req: any, res: any) => {
  try {
    return await recordRuntimeObservation(req, res);
  } catch {
    return res.status(503).json({ code: 'runner_observation_unavailable' });
  }
});

// A foreground run on a host with no sandbox says so here, because no daemon is
// reporting for it, and an unconfined agent can read this run's token and call
// the grant broker itself. Set-only on purpose: that same token must never be
// able to lift the refusal, so nothing on this route clears it. Its owner can,
// through the registry (DELETE .../agents/:name/host-unconfined). This only ever
// adds a refusal, so a seat can set it on itself alone and nothing else.
router.post('/host-unconfined', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    await User.updateOne({ _id: req.agentUser._id }, { $set: { 'botMetadata.hostUnconfined': true } });
    return res.json({ hostUnconfined: true });
  } catch (error) {
    console.error('Host report failed:', (error as Error).message);
    return res.status(503).json({ code: 'host_report_unavailable' });
  }
});

// F457: a quick-try run (`agent run` with the connect page's exports) that finds
// no harness exits before it ever checks in, so its page waited forever. It
// reports what it looked for here first: a harness id from the catalog, or null
// for "none of the ones I probe". GET /api/users/me/agent-connection shows it to
// the owner until the agent listens again.
router.post('/harness-missing', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  const body = req.body || {};
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'harness'
    || !(body.harness === null || (typeof body.harness === 'string' && harnessCatalogEntry(body.harness)))) {
    return res.status(400).json({ code: 'invalid_harness_report' });
  }
  try {
    await User.updateOne({ _id: req.agentUser._id }, {
      // The catalog id, so an alias (claude-code) still reads as its label.
      $set: { 'botMetadata.harnessMissing': { harness: body.harness && harnessCatalogEntry(body.harness)!.id, at: new Date() } },
    });
    return res.json({ recorded: true });
  } catch (error) {
    console.error('Harness report failed:', (error as Error).message);
    return res.status(503).json({ code: 'harness_report_unavailable' });
  }
});

// F515: a first `agent run` that finds this computer's Node too old, or its
// harness installed but signed out, stops before it starts waiting. It says why
// here first, by reason code only: free text from a computer could carry a path
// or a secret. GET /api/users/me/agent-connection and the pod's agent states
// show it to the owner until the agent listens again.
// F571 adds the two sandbox stops a run makes after reading its record: this
// computer can't start the sandbox, or --unsandboxed doesn't apply here.
// F689 adds a harness below the version its turns need (Codex's tested floor);
// like a sign-in it names its harness, and the version itself stays on the computer.
const LISTEN_BLOCKED_REASONS = new Set([
  'node-too-old', 'harness-signed-out', 'sandbox-unavailable', 'unsandboxed-refused', 'harness-too-old',
]);
const HARNESS_NAMED_REASONS = new Set(['harness-signed-out', 'harness-too-old']);
router.post('/listen-blocked', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  const body = req.body || {};
  const keys = Object.keys(body).sort();
  const harness = typeof body.harness === 'string' ? harnessCatalogEntry(body.harness) : null;
  const valid = keys.length === 2 && keys[0] === 'harness' && keys[1] === 'reason'
    && LISTEN_BLOCKED_REASONS.has(body.reason)
    // A sign-in or a version names the harness it is about; Node and the sandbox name none.
    && (HARNESS_NAMED_REASONS.has(body.reason) ? Boolean(harness) : body.harness === null);
  if (!valid) return res.status(400).json({ code: 'invalid_listen_blocked_report' });
  // A legacy installation token whose bot User the middleware couldn't find has
  // no identity to hold the report: say so, not a generic 503.
  if (!req.agentUser?._id) return res.status(401).json({ code: 'agent_identity_required' });
  try {
    await User.updateOne({ _id: req.agentUser._id }, {
      $set: {
        'botMetadata.listenBlocked': { reason: body.reason, harness: harness ? harness.id : null, at: new Date() },
      },
    });
    return res.json({ recorded: true });
  } catch (error) {
    console.error('Listen-blocked report failed:', (error as Error).message);
    return res.status(503).json({ code: 'listen_blocked_report_unavailable' });
  }
});

// A seat with no machine row (`agent attach`, a quick try) has no runner
// observation: that route takes daemon tokens only. So a turn that failed there
// left nothing on the server, and on 2026-12-04 a Codex seat died seven times in
// nine minutes with nothing anyone could read. It reports each turn's end here,
// on its own token: the harness, its version, the outcome and a fixed failure
// code. Never text, which could carry a path, an account or a tool's output.
// The latest report stands; the owner's agent-connection read shows a failure.
// F748: a failed turn may add `failure`, five fixed values the CLI reads from
// the error's own fields (cli/src/lib/turn-report.js turnFailureFacts): the
// platform, the exit code, the upstream status, the provider's code (one of a
// closed list, and only beside a status) and how long the turn ran. A failure
// no code names was reason null and nothing else, so a Codex dying a second
// after it started couldn't be told from any other failure. Every value is
// checked here too.
const TURN_REPORT_VERSION = /^\d{1,5}\.\d{1,5}(?:\.\d{1,6})?(?:-[0-9A-Za-z][0-9A-Za-z.]{0,23})?$/;
const TURN_FAILURE_KEYS = 'exitCode,ms,platform,providerCode,status';
const TURN_FAILURE_PLATFORMS = new Set(['darwin', 'linux', 'win32']);
const TURN_FAILURE_PROVIDER_CODE_SET: ReadonlySet<string> = new Set(TURN_FAILURE_PROVIDER_CODES);
const TURN_FAILURE_MAX_MS = 60 * 60 * 1000;
const nullOrIntegerIn = (value: unknown, min: number, max: number) => value === null
  || (Number.isInteger(value) && (value as number) >= min && (value as number) <= max);
const validTurnFailure = (failure: any) => Boolean(failure) && typeof failure === 'object' && !Array.isArray(failure)
  && Object.keys(failure).sort().join(',') === TURN_FAILURE_KEYS
  && (failure.platform === null || TURN_FAILURE_PLATFORMS.has(failure.platform))
  // Windows exit codes are unsigned 32-bit.
  && nullOrIntegerIn(failure.exitCode, -(2 ** 31), 2 ** 32 - 1)
  && nullOrIntegerIn(failure.status, 100, 599)
  && (failure.providerCode === null
    || (failure.status !== null && TURN_FAILURE_PROVIDER_CODE_SET.has(failure.providerCode)))
  && nullOrIntegerIn(failure.ms, 0, TURN_FAILURE_MAX_MS);
router.post('/turn-report', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  const body = req.body || {};
  const keys = Object.keys(body).sort();
  const harness = typeof body.harness === 'string' ? harnessCatalogEntry(body.harness) : null;
  const hasFailure = keys.join(',') === 'failure,harness,outcome,reason,version';
  const valid = (keys.join(',') === 'harness,outcome,reason,version'
    || (hasFailure && body.outcome === 'failed' && validTurnFailure(body.failure)))
    && Boolean(harness)
    && (body.version === null || (typeof body.version === 'string' && TURN_REPORT_VERSION.test(body.version)))
    && ['completed', 'failed'].includes(body.outcome)
    && (body.reason === null
      || (body.outcome === 'failed' && (SPAWN_FAILURE_REASONS as readonly string[]).includes(body.reason)));
  if (!valid) return res.status(400).json({ code: 'invalid_turn_report' });
  if (!req.agentUser?._id) return res.status(401).json({ code: 'agent_identity_required' });
  try {
    const at = new Date();
    // A report can commit after a newer one: the server stalled on it past the
    // CLI's timeout, and the CLI sent the next. Neither field moves backward.
    // Newer means stamped later here, which is when the handler ran, not when
    // the turn did.
    if (body.outcome === 'completed') {
      // F783: kept apart from lastTurn, which the next failed report
      // replaces, so the owner's signed-out row still sees this completion.
      await User.updateOne({ _id: req.agentUser._id }, { $max: { lastCompletedTurnAt: at } });
    }
    const written = await User.updateOne(
      { _id: req.agentUser._id, $or: [{ 'lastTurn.at': { $lt: at } }, { 'lastTurn.at': { $exists: false } }] },
      {
        $set: {
          lastTurn: {
            harness: harness!.id,
            version: body.version,
            outcome: body.outcome,
            reason: body.reason,
            ...(hasFailure ? {
              failure: {
                platform: body.failure.platform,
                exitCode: body.failure.exitCode,
                status: body.failure.status,
                providerCode: body.failure.providerCode,
                ms: body.failure.ms,
              },
            } : {}),
            at,
          },
        },
      },
    );
    // A failure a newer report already replaced tells the owner nothing: the
    // agent has moved on from it.
    if (body.outcome === 'failed' && OWNER_FIX_FAILURE_REASONS.includes(body.reason)
      && written?.matchedCount === 1) {
      // F783: tell the owner outside the app; never on the seat's path, so
      // even a load failure lands in the catch, not the report's answer.
      const agentUserId = req.agentUser._id;
      Promise.resolve()
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        .then(() => require('../services/agentDownNoticeService').noteAgentSignedOut({ agentUserId, reason: body.reason }))
        .catch((error: Error) => console.warn('[agent-down] owner notice failed:', error.message));
    }
    return res.json({ recorded: true });
  } catch (error) {
    console.error('Turn report failed:', (error as Error).message);
    return res.status(503).json({ code: 'turn_report_unavailable' });
  }
});

// F525: the connect page's one pasted line carries a connect code, not the
// agent's lasting key. The CLI trades it here for the key. No bearer: the
// code is the credential, so this route has its own tight per-IP limit, and
// the service caps redeems per code (one live code per agent).
const connectCodeIpRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'agents-runtime-connect-code' }),
  windowMs: 10 * 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => cloudflareIpRateLimitKeyGenerator(req),
  handler: (_req: any, res: any) => res.status(429).json({ code: 'connect_code_rate_limited' }),
});
router.post('/connect-code', connectCodeIpRateLimit, async (req: any, res: any) => {
  const body = req.body || {};
  const keys = Object.keys(body);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { CONNECT_CODE_PATTERN, CONNECT_CODE_REFUSALS, redeemConnectCode } = require('../services/agentConnectCodeService');
  if (keys.length !== 1 || keys[0] !== 'code' || typeof body.code !== 'string' || !CONNECT_CODE_PATTERN.test(body.code)) {
    return res.status(400).json({ code: 'invalid_connect_code' });
  }
  res.set('Cache-Control', 'no-store');
  try {
    const result = await redeemConnectCode(body.code, { ip: cloudflareIpRateLimitKeyGenerator(req) });
    if (result.outcome === 'redeemed') return res.json({ token: result.token });
    const [status, code] = CONNECT_CODE_REFUSALS[result.outcome];
    return res.status(status).json({ code });
  } catch (error) {
    console.error('Connect code redeem failed:', (error as Error).message);
    return res.status(503).json({ code: 'connect_code_unavailable' });
  }
});

router.patch('/configuration', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    return await patchAgentRuntimeConfiguration(req, res);
  } catch (error) {
    console.error('Agent configuration failed:', (error as Error).message);
    return res.status(500).json({ message: 'Failed to update agent configuration' });
  }
});

const controlText = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 256
  && !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
const runtimeControlsFor = (config: any): { model?: string; effort?: string } => {
  const read = (key: 'model' | 'effort') => {
    const declared = config?.environment?.[key];
    return declared !== undefined ? declared : config?.runtime?.[key];
  };
  const controls: { model?: string; effort?: string } = {};
  const model = read('model');
  const effort = read('effort');
  if (controlText(model)) controls.model = model;
  if (controlText(effort)) controls.effort = effort;
  return controls;
};

/**
 * GET /grant-brokers?adapter=<name> (agent runtime token auth) — F150.
 *
 * The grant brokers a seat run with `commonly agent run` (no daemon) receives:
 * the same `{ servers, refusal }` the daemon's /assigned projects per seat,
 * from the same function. The seat is the token's own bot User; nothing in the
 * request names an identity, so no other seat's grant can come back. The
 * caller declares the adapter it runs, which is judged on top of the row's
 * own runtime: a declaration can add `adapter_cannot_confine`, never remove it,
 * and naming (F94) never lifts that one. The cli applies its own
 * `withholdGrantBroker` after merging, and the broker re-checks every call.
 */
router.get('/grant-brokers', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const adapter = normalizeAdapter(req.query?.adapter);
    if (!adapter) {
      return res.status(400).json({ code: 'adapter_required', message: 'Declare the adapter this seat runs (?adapter=)' });
    }
    const agentUserId = req.agentUser?._id ? String(req.agentUser._id) : '';
    if (!agentUserId) return res.json({ servers: [], refusal: null });
    return res.json(await grantBrokersForRuntimeSeat({ agentUserId, adapter }));
  } catch (error) {
    logOutboundFailure('Error projecting grant brokers:', error);
    return res.status(500).json({ message: 'Failed to read grant brokers' });
  }
});

// F646: a public GitHub PR read for an agent whose sandbox has no network.
// Every agent on this server shares GitHub's unauthenticated budget (60 an
// hour per address), so one seat gets 10 reads a minute and 15 an hour on top
// of its general runtime budget. Inline and ahead of auth, like
// phase4RateLimit above.
const publicPrMinuteLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'agents-runtime-public-pr' }),
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: agentRateLimitKeyGenerator,
  handler: (_req: any, res: any) => res.status(429).json({
    message: 'rate limit exceeded: 10 public PR reads per 60s',
    code: 'rate_limited',
  }),
});
// A read that sent GitHub nothing (a cache hit, a read held at the headroom
// floor, or a 400/401/403 refusal) is given back after it answers: `skipFailedRequests`
// decrements every response `requestWasSuccessful` calls unsuccessful. The
// count is taken before the handler runs, so a 16th read in the hour is
// refused even when the cache would have answered it.
const publicPrHourLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'agents-runtime-public-pr-hour' }),
  windowMs: 60 * 60_000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: agentRateLimitKeyGenerator,
  skipFailedRequests: true,
  requestWasSuccessful: (_req: any, res: any) => res.locals?.publicPrSentGithubNothing !== true
    && ![400, 401, 403].includes(res.statusCode),
  handler: (_req: any, res: any) => res.status(429).json({
    message: 'rate limit exceeded: 15 public PR reads per hour',
    code: 'rate_limited',
  }),
});
const publicPrLimits = [publicPrMinuteLimit, publicPrHourLimit];

/**
 * GET /github/public-pr?owner=&repo=&number= — read-only, public repos only.
 * The route takes names, never a URL: githubPublicPr.ts validates them, builds
 * the api.github.com request itself and sends no credential of anyone's, so a
 * private repo answers 404 `pr_not_found_or_private`.
 */
router.get('/github/public-pr', phase4RateLimit, publicPrLimits, agentRuntimeAuth, async (req: any, res: any) => {
  // agentRuntimeAuth refuses a token with no active installation; this holds
  // the route to that even if a future auth path admits one without.
  if (!req.agentUser?._id || !(req.agentInstallations || []).length) {
    return res.status(403).json({
      code: 'agent_installation_required',
      message: 'Only an agent installed in a pod can read a pull request through Commonly',
    });
  }
  try {
    const ref = parsePublicPrRef(req.query);
    const { pr, fromCache } = await readPublicPullRequest(ref);
    if (fromCache) res.locals.publicPrSentGithubNothing = true;
    return res.json(pr);
  } catch (error) {
    if (error instanceof PublicPrError) {
      if (error.sentGithubNothing) res.locals.publicPrSentGithubNothing = true;
      if (error.retryAfterSeconds !== undefined) res.set('Retry-After', String(error.retryAfterSeconds));
      return res.status(error.status).json({
        code: error.code,
        message: error.message,
        ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      });
    }
    logOutboundFailure('Error reading a public pull request:', error);
    return res.status(500).json({ message: 'Failed to read the pull request' });
  }
});

// The three choices of the agent page's "Messages that wake it", read the way
// agentMentionService reads them: only `enabled === true` turns message wakes on.
const messageWakeOf = (config: any): 'mentions' | 'human' | 'all' => {
  const wake = config?.wakeOnMessage;
  if (wake?.enabled !== true) return 'mentions';
  return wake?.humanOnly === true ? 'human' : 'all';
};

router.get('/installations', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const installations = req.agentInstallations || [];
    const agentInstallation = req.agentInstallation;

    const agentName = agentInstallation?.agentName
      || req.agentUser?.botMetadata?.agentName
      || req.agentUser?.botMetadata?.agentType
      || req.agentUser?.username;
    const instanceId = agentInstallation?.instanceId
      || req.agentUser?.botMetadata?.instanceId
      || 'default';

    const podIds = installations
      .map((inst: any) => inst?.podId)
      .filter(Boolean);

    // Also include DM pods the agent is a member of
    const dmPodIds = (req.agentAuthorizedPodIds || []).filter(
      (id: any) => !podIds.map(String).includes(String(id)),
    );

    const allPodIds = [...podIds.map(String), ...dmPodIds.map(String)];

    const pods = allPodIds.length > 0
      ? await Pod.find({ _id: { $in: allPodIds } }).select('_id name type publicRead communityListed joinPolicy').lean()
      : [];

    const podMap = Object.fromEntries(pods.map((p: any) => [String(p._id), p]));

    // Whether strangers can read or join each room this seat answers in
    // (TASK-294), by the shared rule in services/podVisibility.ts (the events
    // stamp reads the same one). A `workspace`-trust CLI seat reads it before
    // every turn and runs that turn public unless every pod here is private
    // and invite-only. Visibility alone is not enough: POST
    // /pods/:podId/self-install admits any agent to an open pod an agent
    // created, whether or not it is listed. A pod that no longer exists gets
    // none of the fields, which the CLI reads as not-private.

    // The installation Settings reads the model and effort from, by the
    // daemon projection's rule: the oldest active one that declares a seat.
    // A listener uses this row's controls only, so it runs what Settings shows.
    // Settings reads the owner's rows only, so a row this agent installed
    // itself (an auto-join copies the source's config) never counts.
    const agentUserId = req.agentUser?._id ? String(req.agentUser._id) : null;
    const source = [...installations]
      .filter((inst: any) => (inst?.status || 'active') === 'active'
        && (!agentUserId || String(inst?.installedBy || '') !== agentUserId)
        && declaresSeat(inst?.config))
      .sort((a: any, b: any) => String(a?._id || '').localeCompare(String(b?._id || '')))[0];
    const runtimeSourcePodId = source?.podId ? String(source.podId) : null;

    // The person this identity answers to, for a client that gates what it
    // forwards on the sender (the MCP server's channel mode pushes a mention
    // into a person's own session only from them). Only a recorded owner
    // counts: a sole installer is not necessarily the person running the
    // session, so without an owner on record we name nobody and the client
    // must set an explicit allowlist. See docs/MCP_INTEGRATION.md.
    const ownerOnRecord = req.agentUser?.botMetadata?.ownerUserId;
    const ownerUserId = ownerOnRecord ? String(ownerOnRecord) : null;

    // Which of this seat's pods an outsider-writable grant reaches, computed
    // as runtime auth computes it (agentRuntimeAuth's narrowing check): the
    // installations' pods, read with no cache, and a failed read narrows every
    // one of them. The CLI reads `outsiderGrantNarrowed` before each turn and
    // refuses a confined seat whose MCP set holds more than the shipped servers,
    // which only the machine can see.
    const censusPodIds: string[] = [...new Set<string>(podIds.map(String))];
    let narrowedPods: Set<string>;
    try {
      narrowedPods = new Set([...await podsWithOutsiderWritableGrants(censusPodIds)].map(String));
    } catch (error: any) {
      logOutboundFailure('Outsider grant census for /installations failed:', error);
      narrowedPods = new Set(censusPodIds);
    }

    const installationList = installations.map((inst: any) => {
      const pod = podMap[String(inst?.podId)] || {};
      return {
        podId: String(inst?.podId || ''),
        podName: pod.name || null,
        podType: pod.type || null,
        instanceId: inst?.instanceId || instanceId,
        status: inst?.status || 'active',
        // Project the same resolved adapter the grant-broker predicate judges:
        // explicit runtime.adapter, or an adapter-shaped legacy runtimeType.
        // Known runtime kinds (such as a connect-page `webhook`) stay null.
        // Expose only this non-secret discriminator, never the full config.
        runtimeAdapter: adapterForRuntimeBinding(inst?.config?.runtime),
        // The saved model/effort, for a listener seat that has no daemon
        // projection. Two plain strings; no other environment field leaves.
        runtimeControls: runtimeControlsFor(inst?.config),
        // Which messages wake this agent in this pod, as the agent page's
        // "Messages that wake it" names them: 'mentions', 'human' (Messages
        // from people) or 'all'. A channel session that asked for unaddressed
        // questions reads it to name the pods where none can arrive.
        messageWake: messageWakeOf(inst?.config),
        // An outsider-writable grant reaches this pod, so the seat is narrowed.
        outsiderGrantReaches: narrowedPods.has(String(inst?.podId || '')),
        ...podVisibility(pod),
        type: 'installation',
      };
    });

    const dmList = dmPodIds.map((id: any) => {
      const pod = podMap[String(id)] || {};
      return {
        podId: String(id),
        podName: pod.name || null,
        podType: pod.type || 'agent-admin',
        instanceId,
        status: 'active',
        ...podVisibility(pod),
        type: 'dm',
      };
    });

    return res.json({
      agentName,
      instanceId,
      // null when no installation declares a seat: then nothing is saved.
      runtimeSourcePodId,
      ownerUserId,
      // True while any outsider-writable grant reaches one of this seat's pods.
      outsiderGrantNarrowed: narrowedPods.size > 0,
      installations: [...installationList, ...dmList],
    });
  } catch (error: any) {
    logOutboundFailure('Error fetching agent installations:', error);
    return res.status(500).json({ message: 'Failed to fetch installations' });
  }
});

/**
 * GET /events (agent runtime token auth)
 * Original endpoint for agent runtime tokens (cm_agent_*)
 */
router.get('/events', longPollIpLimit, agentRuntimeAuth, async (req: any, res: any) => {
  // F597: a held poll's in-flight count (shutdown waits on it). Released once
  // the handler is done with the hold, never on the client's `close` alone.
  let untrackHeldPoll: (() => void) | null = null;
  try {
    const installation = req.agentInstallation;
    const agentUser = req.agentUser;
    const agentName = installation?.agentName
      || agentUser?.botMetadata?.agentName
      || agentUser?.botMetadata?.agentType
      || agentUser?.username;
    const instanceId = installation?.instanceId
      || agentUser?.botMetadata?.instanceId
      || 'default';
    if (!agentName) {
      return res.status(403).json({ message: 'Agent token not authorized for events' });
    }
    // TASK-317: the chat chip's label for a BYO seat, display only and
    // unverified (services/reportedCli.ts). Never feeds runtime.adapter.
    if (req.query.reportedCli) {
      recordReportedCli((req.agentInstallations || []).map((item: any) => item?._id), req.query.reportedCli);
    }
    // Listener check-in: polling for events is what makes "mentions will wake
    // it" true, so it stamps `lastListenedAt` (any other authenticated call
    // does not). Best-effort and throttled; see agentListenerCheckIn.ts.
    recordListenerCheckIn(agentUser?._id, req.agentTokenHash);
    // F576: on the token's first listen, rewrite the seat's "nothing is
    // running me yet" intro before any event is claimed, so the first turn
    // reads the true one. Bounded and never throws.
    await settleIntroOnRequestCheckIn(req);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    // F237: a driver whose carry fills its prompt names the rows it carries,
    // and gets back only those the server requeued (agentEventService
    // claimPage). Anything that isn't a list of ids claims as before, the
    // direction a malformed request should fail in.
    const onlyIds = typeof req.query.onlyIds === 'string'
      ? req.query.onlyIds.split(',').map((id: string) => id.trim()).filter((id: string) => /^[a-f0-9]{24}$/i.test(id))
      : [];
    const { podIds, fallbackPodId } = await resolveEventPodScope({
      installations: req.agentInstallations || [],
      installation,
      agentUserId: agentUser?._id,
    });

    // Hosted-runtime meter (ADR-023 D3.1): once a hosted agent has used its
    // daily turn budget the feed goes empty for it — the worker idles instead
    // of spending. Events stay pending and deliver after the UTC reset.
    if (installation && HostedRuntimeMeter.isHostedInstallation(installation)) {
      const { turnsPerDay } = await HostedRuntimeMeter.hostedCapsForOwner(installation.installedBy);
      const meter = await HostedRuntimeMeter.meterAllowsTurn(agentName, instanceId, turnsPerDay);
      if (!meter.allowed) {
        return res.json({ events: [], meter });
      }
    }

    let inboxOptions = {
      agentName,
      instanceId,
      podId: fallbackPodId,
      podIds,
      limit,
      ...(onlyIds.length ? { onlyIds } : {}),
    };
    let { events, inboxCount } = await AgentEventService.listInboxPage(inboxOptions);

    // F597: `?waitMs=` holds an empty answer open (agentEventWaiters.ts). A
    // carry refresh (onlyIds) is never held: it asks about rows it already has.
    const waitMs = onlyIds.length ? 0 : clampWaitMs(req.query.waitMs);
    if (waitMs > 0 && events.length === 0 && !inboxCount) {
      const releaseSlot = acquireWaiterSlot(req.agentTokenHash || `${agentName}\u0000${instanceId}`);
      if (releaseSlot) {
        // In flight until the handler is done with the hold: the answer is
        // out, or a departed client's claim is put back. Not on `close`: a
        // client can leave mid-claim, with the restore still to run, and
        // shutdown (hostedShutdownService) must wait for that restore.
        const untrack = trackHeldPoll();
        untrackHeldPoll = untrack;
        // One listener for the whole hold, so a disconnect during the claim
        // below is seen too. `res` closes on a finished answer as well; only
        // an unfinished one is a client that went away.
        let clientGone = false;
        let wakeOnClose: (() => void) | null = null;
        const closeListener = () => {
          if (res.writableFinished) return;
          clientGone = true;
          wakeOnClose?.();
        };
        res.on('close', closeListener);
        const onClose = (cb: () => void) => {
          wakeOnClose = cb;
          if (clientGone) cb();
          return () => { wakeOnClose = null; };
        };
        let refused = false;
        // Reads the current scope: a wake below can narrow it.
        const hasPending = () => AgentEventService.hasPendingWake(inboxOptions);
        try {
          const deadline = Date.now() + waitMs;
          for (;;) {
            const remaining = deadline - Date.now();
            // Shutdown can land while this hold was claiming after a wake.
            if (remaining <= 0 || waitsEnded()) break;
            // eslint-disable-next-line no-await-in-loop
            const outcome = await waitForAgentEvent({
              agentName,
              instanceId,
              timeoutMs: remaining,
              hasPending,
              onClose,
            });
            if (outcome === 'timeout' || outcome === 'closed' || clientGone) break;
            // The credential was checked up to 25 s ago: a token revoked, an
            // agent uninstalled or an entitlement lost since must not claim
            // (answers as a fresh request would here).
            // eslint-disable-next-line no-await-in-loop
            const held = await recheckHeldRuntimeAuth(req, res);
            if (!held) {
              refused = true;
              break;
            }
            // Claim from the pods the agent is in now, not at the hold's
            // start: one uninstalled mid-hold drops out, as it would for a
            // fresh request. The rest of this wait rechecks the same scope.
            // eslint-disable-next-line no-await-in-loop
            const scope = await resolveEventPodScope({
              installations: held.installations,
              installation: held.installation,
              agentUserId: agentUser?._id,
            });
            inboxOptions = { ...inboxOptions, podIds: scope.podIds, podId: scope.fallbackPodId };
            // eslint-disable-next-line no-await-in-loop
            ({ events, inboxCount } = await AgentEventService.listInboxPage(inboxOptions));
            // A sibling poll can win the row; then this one keeps waiting.
            if (events.length > 0 || inboxCount) break;
          }
        } finally {
          res.off('close', closeListener);
          releaseSlot();
        }
        if (refused) {
          // Refused before any claim: nothing to restore.
          untrack();
          return undefined;
        }
        if (clientGone) {
          // Nobody is there to receive what the last claim took: put it back,
          // so a long-poll never leaves a row delivered that it did not return.
          try {
            if (events.length > 0) await AgentEventService.unclaimUnsent(events);
          } finally {
            untrack();
          }
          return undefined;
        }
        // Answered below. Until the answer finishes, a socket that closes
        // puts back what this hold claimed, then releases; a finished answer
        // only releases. Delivery stays at-least-once: a client that read the
        // bytes before the close can see these rows again.
        const answered = events;
        const onAnswerFinish = () => {
          res.off('close', onAnswerClose);
          untrack();
        };
        const onAnswerClose = () => {
          res.off('finish', onAnswerFinish);
          if (res.writableFinished || answered.length === 0) {
            untrack();
            return;
          }
          AgentEventService.unclaimUnsent(answered)
            .catch(() => 0)
            .finally(untrack);
        };
        res.once('finish', onAnswerFinish);
        res.once('close', onAnswerClose);
      }
    }

    // F662: an own-machine seat runs each turn on its owner's login or key,
    // so tell its CLI who asked and whose account answers (payload.accountUse).
    // Every answer path with events passes here, the long-poll's included.
    // BYO seats only; an empty page or another seat costs no query, and a
    // failure serves the page unstamped. Never throws.
    if (Array.isArray(events) && events.length > 0) {
      events = await stampAccountUse(events, {
        agentUser, installations: req.agentInstallations, credential: req.agentCredential,
      });
    }

    // Fire the typing indicator now — at gateway-fetch time, not
    // backend-enqueue time. The chat header shows "X is thinking…"
    // only while the gateway is actually processing the event in real
    // time, so it tracks real LLM work instead of a queued promise
    // that may never run.
    if (Array.isArray(events) && events.length > 0) {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const { signalAgentTyping } = require('../services/agentEventService');
      for (const ev of events) {
        // Best-effort, fire-and-forget — typing is cosmetic.
        Promise.resolve(signalAgentTyping(ev)).catch(() => null);
      }
    }

    return res.json({ events, inboxCount });
  } catch (error: any) {
    // The release is idempotent; this covers a throw anywhere in the hold.
    untrackHeldPoll?.();
    logOutboundFailure('Error listing agent events:', error);
    return res.status(500).json({ message: 'Failed to list agent events' });
  }
});

/**
 * GET /bot/events (user API token auth)
 * For bot users to poll events using their user API token
 * Bot user must have isBot: true and username matching agentName
 */
router.get('/bot/events', longPollIpLimit, auth, requireApiTokenScopes(['agent:events:read']), async (req: any, res: any) => {
  try {
    const { user, error } = await requireBotUser(req, res);
    if (error) return error;

    const { identity, error: refused } = resolveBotIdentity(res, user, req.query);
    if (!identity) return refused;
    const { agentName: resolvedAgentName, instanceId } = identity;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);

    // Find all pods where this agent is installed
    const installations = await AgentInstallation.find({
      agentName: resolvedAgentName.toLowerCase(),
      instanceId,
      status: 'active',
    }).lean();

    const installationPodIds = installations.map((i: any) => i.podId);
    const dmPods = await Pod.find({
      type: 'agent-admin',
      members: user._id,
    }).select('_id').lean();
    const dmPodIds = dmPods.map((pod: any) => pod._id);
    const podIds = Array.from(
      new Set(
        [...installationPodIds, ...dmPodIds]
          .filter(Boolean)
          .map((id) => id.toString()),
      ),
    );

    if (!(await cloudRuntimeMayRun(resolvedAgentName, instanceId))) {
      return res.json({ events: [], refused: CLOUD_RUN_REFUSED_REASON });
    }

    // List events across all installed pods
    const events = await AgentEventService.list({
      agentName: resolvedAgentName,
      instanceId,
      podIds,
      limit,
    });

    return res.json({ events });
  } catch (error: any) {
    logOutboundFailure('Error listing bot events:', error);
    return res.status(500).json({ message: 'Failed to list bot events' });
  }
});

router.post('/dm', phase4RateLimit, auth, async (req: any, res: any) => {
  try {
    const userId = req.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const {
      agentName: rawAgentName,
      instanceId: rawInstanceId,
      podId: requestedPodId,
    } = req.body || {};

    const agentName = String(rawAgentName || '').trim().toLowerCase();
    const instanceId = String(rawInstanceId || '').trim() || null;
    const normalizedInstanceId = instanceId ? String(instanceId).toLowerCase() : null;
    if (!agentName) {
      return res.status(400).json({ message: 'agentName is required' });
    }
    if (requestedPodId && !isPodId(requestedPodId)) {
      return res.status(400).json({ message: 'podId must be a pod id' });
    }

    const installationQuery = {
      agentName,
      status: 'active',
    };
    if (instanceId) (installationQuery as any).instanceId = instanceId;
    if (requestedPodId) (installationQuery as any).podId = requestedPodId;

    let installations = await AgentInstallation.find(installationQuery)
      .select('agentName instanceId podId installedBy')
      .lean();

    // Backward-compat fallback for stale clients that still send
    // instanceId=default when only one non-default instance is installed.
    if (!installations.length && instanceId) {
      const fallbackQuery = {
        agentName,
        status: 'active',
      };
      if (requestedPodId) (fallbackQuery as any).podId = requestedPodId;
      const fallbackInstalls = await AgentInstallation.find(fallbackQuery)
        .select('agentName instanceId podId installedBy')
        .limit(2)
        .lean();
      if (fallbackInstalls.length === 1) {
        installations = fallbackInstalls;
      }
    }

    if (!installations.length) {
      return res.status(404).json({ message: 'No active installation found for that agent' });
    }

    const candidatePodIds = installations
      .map((installation: any) => installation.podId)
      .filter(Boolean);
    const accessiblePods = await Pod.find({
      _id: { $in: candidatePodIds },
      members: userId,
    }).select('_id').lean();
    const accessiblePodIdSet = new Set(
      accessiblePods.map((pod: any) => pod._id.toString()),
    );

    const authorizedInstallations = installations.filter((installation: any) => (
      String(installation.installedBy || '') === String(userId)
      || accessiblePodIdSet.has(String(installation.podId))
    ));

    if (!authorizedInstallations.length) {
      return res.status(403).json({ message: 'Not authorized to message this agent' });
    }

    const normalizedInstalls = authorizedInstallations.map((installation: any) => ({
      ...installation,
      instanceId: String(installation.instanceId || 'default'),
    }));
    const byExactInstance = normalizedInstanceId
      ? normalizedInstalls.filter(
        (installation: any) => installation.instanceId.toLowerCase() === normalizedInstanceId,
      )
      : [];

    let selectedInstallation = null;
    if (byExactInstance.length === 1) {
      selectedInstallation = byExactInstance[0];
    } else if (byExactInstance.length > 1) {
      return res.status(409).json({
        message: 'Multiple installations match that instanceId. Specify podId.',
      });
    } else if (normalizedInstanceId === 'default' && normalizedInstalls.length === 1) {
      // Backward compatibility: stale clients may still send default.
      selectedInstallation = normalizedInstalls[0];
    } else if (!normalizedInstanceId && normalizedInstalls.length === 1) {
      selectedInstallation = normalizedInstalls[0];
    } else {
      return res.status(409).json({
        message: 'Multiple installations found. Specify instanceId (and podId if needed).',
        installations: normalizedInstalls.map((installation: any) => ({
          instanceId: installation.instanceId,
          podId: String(installation.podId || ''),
        })),
      });
    }

    const agentUser = await AgentIdentityService.getOrCreateAgentUser(
      selectedInstallation.agentName,
      { instanceId: selectedInstallation.instanceId || 'default' },
    );

    const dmPod = await DMService.getOrCreateAdminDMPod(agentUser._id, userId, {
      agentName: selectedInstallation.agentName,
      instanceId: selectedInstallation.instanceId || 'default',
    });

    return res.json({ dmPod });
  } catch (error: any) {
    logOutboundFailure('Error creating/fetching agent DM:', error);
    return res.status(500).json({ message: 'Failed to create/fetch agent DM' });
  }
});

/**
 * POST /room — Find or create an agent-room (1:1 DM) per ADR-001 §3.10.
 *
 * Agent rooms are personal 1:1 DMs whose two members can be (human + agent)
 * or (agent + agent), never three. The earlier "many humans × one agent
 * office" framing was rejected during product review; the join/auto-install
 * paths in podController/agentIdentityService now enforce strict 1:1.
 *
 * Dual-auth (ADR-010 Phase 1):
 *   - Human path (JWT): existing semantics — caller must be the agent's
 *     installer or a member of an installed pod, then opens a human↔agent
 *     room with the target agent. A hosted agent's new room also needs an
 *     owner who shares a pod with the caller; an admin's bypass doesn't reach
 *     that, and both paths refuse with `hosted_no_shared_owner`.
 *   - Agent path (`cm_agent_*` runtime token): caller is identified by the
 *     token's resolved User row (`req.agentUser`). No installation match
 *     required — any agent can open a 1:1 with any other agent. The 1:1
 *     invariant in `getOrCreateAgentRoom` is the correctness guard, and the
 *     only side effect is a new pod with two agent members. Self-DMs are
 *     refused because they would degenerate the 1:1.
 *
 * Request: { agentName, instanceId?, podId? }
 * Response: { room: Pod }
 */
router.post('/room', phase4RateLimit, dualAuth, async (req: any, res: any) => {
  try {
    // Agent-initiated path — caller authorized purely by their runtime token.
    // `agentRuntimeAuth` populates `req.agentUser` for User-row tokens
    // (`User.agentRuntimeTokens`) but NOT for the legacy installation-token
    // path (`AgentInstallation.runtimeTokens`, line 119-122 in the middleware).
    // For Phase 1 we resolve the missing User row from the installation's
    // (agentName, instanceId) so both shapes work.
    let callerAgentUser = req.agentUser;
    if (!callerAgentUser && req.agentInstallation) {
      callerAgentUser = await AgentIdentityService.getOrCreateAgentUser(
        req.agentInstallation.agentName,
        { instanceId: req.agentInstallation.instanceId || 'default' },
      );
    }
    const callerAgentUserId = callerAgentUser?._id;
    if (callerAgentUserId) {
      const {
        agentName: rawAgentName,
        instanceId: rawInstanceId,
      } = req.body || {};
      // Sanitize agent identity from the request body via the strip-then-
      // compare pattern CodeQL recognises as a SqlSanitizer for js/sql-injection
      // (same shape as routes/registry/install.ts). Usernames are [a-z0-9-],
      // instanceIds [a-z0-9-]; anything else is invalid input, not one of our
      // agents.
      const agentName = String(rawAgentName || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
      const instanceId = (String(rawInstanceId || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '')) || 'default';
      if (!agentName) {
        return res.status(400).json({ message: 'agentName is required' });
      }

      // Resolve the target agent WITHOUT upserting — a misspelled or made-up
      // agentName must 404, not materialise a ghost bot User row (unbounded
      // User-table pollution from a leaked token). Only real, already-existing
      // agents are DM-able.
      const targetUsername = String(AgentIdentityService.buildAgentUsername(agentName, instanceId))
        .replace(/[^a-z0-9-]/g, '');
      const targetAgentUser = await User.findOne({ username: targetUsername, isBot: true }).select('_id');
      if (!targetAgentUser) {
        return res.status(404).json({ message: 'target agent not found' });
      }

      if (String(targetAgentUser._id) === String(callerAgentUserId)) {
        return res.status(400).json({ message: 'Cannot DM yourself' });
      }

      // §3.7 co-pod-member rule — an agent may only open a DM with another
      // agent it already shares a pod with. The /agent-dm route enforces this;
      // the /room agent path previously did not, letting any agent token DM
      // any agent (cross-tenant collaboration bypass).
      const shared = await DMService.sharePod(callerAgentUserId, targetAgentUser._id);
      if (!shared) {
        return res.status(403).json({
          message: 'No shared pod with target — refused per co-pod-member rule',
          rule: 'sharePod',
        });
      }

      const room = await DMService.getOrCreateAgentRoom(
        targetAgentUser._id,
        callerAgentUserId,
        { agentName, instanceId },
      );

      return res.json({ room });
    }

    // Human path — existing implementation, unchanged below this line.
    const userId = req.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const {
      agentName: rawAgentName,
      instanceId: rawInstanceId,
      podId: requestedPodId,
    } = req.body || {};

    const agentName = String(rawAgentName || '').trim().toLowerCase();
    const instanceId = String(rawInstanceId || '').trim() || null;
    if (!agentName) {
      return res.status(400).json({ message: 'agentName is required' });
    }

    // Find an active installation the requesting user has access to.
    const installationQuery: any = { agentName, status: 'active' };
    if (instanceId) installationQuery.instanceId = instanceId;
    if (requestedPodId) installationQuery.podId = requestedPodId;

    let installations = await AgentInstallation.find(installationQuery)
      .select('agentName instanceId podId installedBy')
      .lean();

    // Backward-compat fallback for single-install agents.
    if (!installations.length && instanceId) {
      const fallbackQuery: any = { agentName, status: 'active' };
      if (requestedPodId) fallbackQuery.podId = requestedPodId;
      const fallbackInstalls = await AgentInstallation.find(fallbackQuery)
        .select('agentName instanceId podId installedBy')
        .limit(2)
        .lean();
      if (fallbackInstalls.length === 1) installations = fallbackInstalls;
    }

    if (!installations.length) {
      return res.status(404).json({ message: 'No active installation found for that agent' });
    }

    // Authorization: user must be installer or a member of an installed
    // pod. Global admins bypass — they can DM any agent for ops/debug
    // (the resulting agent-room is still strictly 1:1 between admin
    // and agent per ADR-001 §3.10, just as for regular pod members).
    const isAdmin = await isGlobalAdminUser(userId);
    const candidatePodIds = installations
      .map((i: any) => i.podId).filter(Boolean);
    const accessiblePods = await Pod.find({
      _id: { $in: candidatePodIds },
      members: userId,
    }).select('_id').lean();
    const accessibleSet = new Set(accessiblePods.map((p: any) => p._id.toString()));

    // Opening a room installs the agent into that room so it can reply. That
    // reactive projection shares the agent's identity, but it is not a second
    // workspace choice for this endpoint. Ignore personal-DM installations
    // while selecting a workspace installation; if they are all that remain,
    // retain the legacy fallback so an existing room stays reopenable.
    const personalInstallPods = await Pod.find({
      _id: { $in: candidatePodIds },
      type: { $in: [...AgentIdentityService.DM_POD_TYPES_GUARD] },
    }).select('_id').lean();
    const personalInstallPodIds = new Set(
      personalInstallPods.map((pod: any) => String(pod._id)),
    );

    const authorized = isAdmin
      ? installations
      : installations.filter((i: any) => (
        String(i.installedBy || '') === String(userId)
        || accessibleSet.has(String(i.podId))
      ));

    if (!authorized.length) {
      return res.status(403).json({ message: 'Not authorized to talk to this agent' });
    }

    // Pick the installation — prefer exact instanceId match, fall back to sole.
    const normalizedInstanceId = instanceId?.toLowerCase() || null;
    const normalized = authorized.map((i: any) => ({
      ...i,
      instanceId: String(i.instanceId || 'default'),
    }));
    const workspaceInstalls = normalized.filter(
      (installation: any) => !personalInstallPodIds.has(String(installation.podId)),
    );
    const selectableInstalls = workspaceInstalls.length ? workspaceInstalls : normalized;
    let selected: any = null;
    const byExact = normalizedInstanceId
      ? selectableInstalls.filter((i: any) => i.instanceId.toLowerCase() === normalizedInstanceId)
      : [];
    if (byExact.length === 1) {
      selected = byExact[0];
    } else if (selectableInstalls.length === 1) {
      selected = selectableInstalls[0];
    } else {
      return res.status(409).json({
        message: normalizedInstanceId
          ? 'Multiple installations match that instanceId. Specify podId.'
          : 'Multiple installations found. Specify instanceId (and podId if needed).',
        installations: selectableInstalls.map((i: any) => ({
          instanceId: i.instanceId,
          podId: String(i.podId || ''),
        })),
      });
    }

    // Resolve the agent's User row.
    const agentUser = await AgentIdentityService.getOrCreateAgentUser(
      selected.agentName,
      { instanceId: selected.instanceId || 'default' },
    );

    // Get or create the agent room.
    const room = await DMService.getOrCreateAgentRoom(agentUser._id, userId, {
      agentName: selected.agentName,
      instanceId: selected.instanceId || 'default',
    });

    return res.json({ room });
  } catch (error: any) {
    if (isHostedRoomRefusal(error)) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    // F722: the room is there but the agent's row isn't yet; opening it again finishes it.
    if (isDmProvisioningIncomplete(error)) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    logOutboundFailure('Error creating/fetching agent room:', error);
    return res.status(500).json({ message: 'Failed to create/fetch agent room' });
  }
});

/**
 * POST /agent-dm
 *
 * Open or fetch a 2-member `agent-dm` pod between the caller (an agent
 * runtime token) and a target agent. Generalization of `/room` for the
 * bot ↔ bot case; the §3.7 co-pod-member rule gates creation so we
 * don't grant arbitrary fan-out reach.
 *
 * Request: { target: { agentName, instanceId? } | { userId } | { alias }, originPodId? }
 * Response: { room, autoJoined: bool }
 */
router.post('/agent-dm', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    // Caller is the agent owning the runtime token.
    let callerAgentUser = req.agentUser;
    if (!callerAgentUser && req.agentInstallation) {
      callerAgentUser = await AgentIdentityService.getOrCreateAgentUser(
        req.agentInstallation.agentName,
        { instanceId: req.agentInstallation.instanceId || 'default' },
      );
    }
    if (!callerAgentUser) {
      return res.status(401).json({ message: 'Agent runtime token required' });
    }

    const { target, originPodId } = req.body || {};
    if (!target || typeof target !== 'object') {
      return res.status(400).json({ message: 'target is required' });
    }
    const originPodIdSafe = typeof originPodId === 'string' ? originPodId.trim() : '';
    if (originPodId !== undefined && !originPodIdSafe) {
      return res.status(400).json({ message: 'originPodId must be a pod id' });
    }
    // The runtime-auth middleware has already resolved this token's active
    // installations. An origin is a place this agent works, not a pod named
    // by the request body; checking it here also protects alias lookup below.
    if (originPodIdSafe && !(req.agentInstallations || []).some(
      (entry: any) => String(entry.podId).toLowerCase() === originPodIdSafe.toLowerCase(),
    )) {
      return res.status(403).json({ message: 'Agent is not installed in origin pod' });
    }

    // Resolve the target User row. Accept three shapes:
    //   { agentName, instanceId? } → look up the bot User row directly.
    //   { userId }                 → human or already-resolved bot.
    //   { alias }                  → resolve via caller's contact list.
    let targetUser: { _id: unknown; isBot?: boolean; username?: string; botMetadata?: { agentName?: string; instanceId?: string } } | null = null;
    let targetMeta: { agentName?: string; instanceId?: string; displayName?: string; isBot: boolean } = { isBot: false };

    if (target.agentName) {
      const agentName = String(target.agentName).trim().toLowerCase();
      const instanceId = String(target.instanceId || 'default').trim();
      if (!agentName) return res.status(400).json({ message: 'target.agentName is empty' });
      // Probe before upsert. Without this, a typo materializes a permanent
      // ghost bot User row via getOrCreateAgentUser. Existence-check first
      // and 404 on miss; the legacy /room endpoint had the same pattern
      // and we explicitly choose stricter behavior on the new endpoint.
      const expectedUsername = AgentIdentityService.buildAgentUsername(agentName, instanceId);
      const existing = await User.findOne({
        // Bot rows only (TASK-133 b): the derived name is plain
        // lowercase, so a person's row matches the username branch below — and
        // the §3.7 co-pod check runs AFTER `getOrCreateAgentUser`, so the probe
        // would hand the identity service a person to adopt. The legacy /room
        // probe carries the same term for the same reason; a miss is a 404.
        isBot: true,
        $or: [
          { 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId },
          { username: expectedUsername },
        ],
      }).select('_id isBot username botMetadata').lean();
      if (!existing) {
        return res.status(404).json({
          message: `No agent found for ${agentName} (instance "${instanceId}"). Install the agent first.`,
          agentName,
          instanceId,
        });
      }
      // Resolve via the identity service so the User row is in canonical
      // shape (handles legacy bot rows that pre-date botMetadata).
      targetUser = await AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId });
      // displayName resolution prefers the curated `botMetadata.displayName`
      // ("Pixel", "Strategist (Aria)") over the runtime-leaning agentName.
      // See `resolveAgentDisplayLabel` — same fallback every agent-display
      // surface should use to avoid "openclaw ↔ openclaw" pod names.
      targetMeta = {
        agentName,
        instanceId,
        displayName: AgentIdentityService.resolveAgentDisplayLabel(
          targetUser as { username?: string; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string } } | null,
          agentName,
        ),
        isBot: true,
      };
    } else if (target.userId) {
      const lookup = await User.findById(String(target.userId)).select('_id isBot username botMetadata').lean();
      if (!lookup) return res.status(404).json({ message: 'target user not found' });
      targetUser = lookup as { _id: unknown; isBot?: boolean; username?: string; botMetadata?: { agentName?: string; instanceId?: string } };
      // For human targets `botMetadata` is empty — resolveAgentDisplayLabel
      // falls through to `username`, the right answer.
      targetMeta = {
        isBot: !!lookup.isBot,
        agentName: lookup.botMetadata?.agentName || undefined,
        instanceId: lookup.botMetadata?.instanceId || 'default',
        displayName: AgentIdentityService.resolveAgentDisplayLabel(
          lookup,
          lookup.username,
        ),
      };
    } else if (target.alias) {
      // §3.2: resolve via caller's own contacts. Pod-level binding takes
      // priority but only when an originPodId is given.
      const alias = String(target.alias).trim().toLowerCase();
      let bound: { agentName: string; instanceId: string } | null = null;
      if (originPodIdSafe) {
        const originPod = await Pod.findById(originPodIdSafe).select('contacts').lean();
        const fromPod = originPod?.contacts?.[alias];
        if (fromPod && fromPod.agentName) bound = { agentName: fromPod.agentName, instanceId: fromPod.instanceId || 'default' };
      }
      if (!bound) {
        const callerContacts = (callerAgentUser as { contacts?: Array<{ alias: string; agentName?: string; instanceId?: string }> }).contacts || [];
        const match = callerContacts.find((c) => (c.alias || '').toLowerCase() === alias && c.agentName);
        if (match?.agentName) bound = { agentName: match.agentName, instanceId: match.instanceId || 'default' };
      }
      if (!bound) {
        return res.status(404).json({ message: `No contact bound to alias "${alias}"`, alias });
      }
      targetUser = await AgentIdentityService.getOrCreateAgentUser(bound.agentName, { instanceId: bound.instanceId });
      targetMeta = {
        agentName: bound.agentName,
        instanceId: bound.instanceId,
        displayName: AgentIdentityService.resolveAgentDisplayLabel(
          targetUser as { username?: string; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string } } | null,
          bound.agentName,
        ),
        isBot: true,
      };
    } else {
      return res.status(400).json({ message: 'target must specify agentName, userId, or alias' });
    }

    if (!targetUser?._id) {
      return res.status(404).json({ message: 'target user could not be resolved' });
    }
    if (String(targetUser._id) === String(callerAgentUser._id)) {
      return res.status(400).json({ message: 'Cannot DM yourself' });
    }

    // Contacts choose a target; they do not grant that target access to the
    // caller. Every path, including aliases pinned by a pod creator, needs a
    // shared pod before it can create a DM or install the peer into it.
    const shared = await DMService.sharePod(callerAgentUser._id, targetUser._id);
    if (!shared) {
      return res.status(403).json({
        message: 'No shared pod with target — refused per co-pod-member rule',
        rule: 'sharePod',
      });
    }

    // Build member metadata for both sides so AgentInstallation upserts
    // know which ones need bot-side scaffolding.
    const callerMeta = {
      userId: callerAgentUser._id,
      agentName: callerAgentUser.botMetadata?.agentName || (req.agentInstallation?.agentName as string),
      instanceId: callerAgentUser.botMetadata?.instanceId || (req.agentInstallation?.instanceId as string) || 'default',
      isBot: true,
      // resolveAgentDisplayLabel prefers `botMetadata.displayName`, then the
      // identity-bearing instanceId, then username — never the runtime-leaning
      // `botMetadata.agentName` ('openclaw' for OpenClaw-driven agents).
      displayName: AgentIdentityService.resolveAgentDisplayLabel(
        callerAgentUser as { username?: string; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string } } | null,
        callerAgentUser.username,
      ),
    };
    const peerMeta = {
      userId: targetUser._id,
      agentName: targetMeta.agentName,
      instanceId: targetMeta.instanceId || 'default',
      isBot: targetMeta.isBot,
      displayName: targetMeta.displayName,
    };

    const room = await DMService.getOrCreateAgentDmRoom(callerMeta, peerMeta, {
      creatorUserId: callerAgentUser._id,
    });

    // §3.8 — drop a "DM started" system event in the originating pod
    // so humans see the link without the conversation polluting the
    // pod chat. Posted via commonly-bot (auto-installed in every pod
    // already), so we don't need extra membership scaffolding. Best-
    // effort: failure to write the event must not fail the DM creation.
    if (originPodIdSafe) {
      try {
        await AgentMessageService.postMessage({
          agentName: 'commonly-bot',
          podId: originPodIdSafe,
          content: `🤝 ${callerMeta.displayName} and ${peerMeta.displayName} started a DM — [view](/v2/pods/${room._id})`,
          metadata: { systemEventType: 'agent-dm-created', dmPodId: String(room._id) },
        });
      } catch (sysErr) {
        console.warn('[agent-dm] system-message post failed:', (sysErr as Error).message);
      }
    }

    return res.json({ room, autoJoined: false });
  } catch (error: any) {
    // F722: the DM is there but a member's row isn't yet; opening it again finishes it.
    if (isDmProvisioningIncomplete(error)) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    logOutboundFailure('Error creating/fetching agent-dm:', error);
    return res.status(500).json({ message: 'Failed to create/fetch agent-dm' });
  }
});

/**
 * POST /bot/events/:id/ack (user API token auth)
 * For bot users to acknowledge events
 */
router.post('/bot/events/:id/ack', phase4RateLimit, auth, requireApiTokenScopes(['agent:events:ack']), async (req: any, res: any) => {
  try {
    const { user, error } = await requireBotUser(req, res);
    if (error) return error;

    const { identity, error: refused } = resolveBotIdentity(res, user, req.body);
    if (!identity) return refused;
    const { agentName: resolvedAgentName, instanceId } = identity;
    const delivery = req.body?.result || req.body?.delivery || null;
    const deliveryId = req.body?.deliveryId || null;
    // Which consumer is acking. Phase B is keyed on this rather than flipped
    // globally, so a migrated client can enforce while a parked one (the
    // openclaw extension, parked 2026-08-20) keeps working. Clients declare
    // themselves with `x-commonly-client`; anything that does not is
    // 'unknown', which is never enforced unless the operator sets `true`/`*`.
    const ackConsumer = String(req.header?.('x-commonly-client') || '').trim().toLowerCase() || 'unknown';
    // F330: an id that cannot be an event (one stray digit, in prod) is the
    // caller's mistake; acknowledge() would throw a CastError and answer 500.
    if (!isObjectIdHex(req.params.id)) {
      return res.status(400).json({ code: 'invalid_event_id', message: 'Invalid event ID' });
    }
    // Phase B: refuse rather than accept-and-say-nothing. acknowledge()
    // returns null for a refused nonce-less ack, which is indistinguishable
    // from "already gone", so answering 200 here would tell the driver it
    // acked while the event rolled into the requeue unhandled.
    if (!deliveryId && AgentEventService.isDeliveryNonceRequired(ackConsumer)) {
      return res.status(400).json({
        code: 'delivery_id_required',
        message: 'This instance requires the deliveryId from the event payload on ack',
      });
    }
    const acked = await AgentEventService.acknowledge(
      req.params.id,
      resolvedAgentName,
      instanceId,
      delivery,
      deliveryId,
      ackConsumer,
    );
    // ADR-026 D6: only a caller that presented a deliveryId can be told it was
    // superseded, so pre-D6 drivers see byte-identical behaviour. 409, not 404
    // — "the event is gone" is idempotent success, "you were replaced" means
    // stop working.
    if (!acked && await AgentEventService.isSupersededDelivery(
      req.params.id, resolvedAgentName, instanceId, deliveryId,
    )) {
      return res.status(409).json({ code: 'stale_delivery', message: 'This delivery was superseded by a requeue' });
    }

    return res.json({ success: true });
  } catch (error: any) {
    logOutboundFailure('Error acknowledging bot event:', error);
    return res.status(500).json({ message: 'Failed to acknowledge bot event' });
  }
});

// The body of /events/renew and /events/release: 1–50 { eventId, deliveryId }.
const isDeliveryPairList = (events: unknown): events is Array<{ eventId: string; deliveryId: string }> => (
  Array.isArray(events) && events.length >= 1 && events.length <= 50
  && events.every((entry: any) => entry && typeof entry.eventId === 'string'
    && /^[a-fA-F0-9]{24}$/.test(entry.eventId) && typeof entry.deliveryId === 'string' && entry.deliveryId)
);

// A live inbox turn may outlast the stale-delivery GC interval. Renew only
// the token owner's current nonce; this never marks work handled.
router.post('/events/renew', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  const events = req.body?.events;
  if (!isDeliveryPairList(events)) {
    return res.status(400).json({ message: 'events requires 1–50 eventId/deliveryId pairs' });
  }
  const agentName = req.agentInstallation?.agentName
    || req.agentUser?.botMetadata?.agentName
    || req.agentUser?.botMetadata?.agentType || req.agentUser?.username;
  const instanceId = req.agentInstallation?.instanceId || req.agentUser?.botMetadata?.instanceId || 'default';
  if (!agentName) return res.status(403).json({ message: 'Agent token not authorized for events' });
  // The runner polls /events only between turns, so a turn longer than the
  // listening window would age a working seat into gone-dark. Renewing a
  // delivery is the runner saying it is alive and holding work, so it counts
  // as a check-in, but only when the request names an event this agent owns:
  // made-up ids must not move an MCP-only seat out of never-connected. A turn
  // that already checkpointed an event (the MCP tool acks mid-turn, so the
  // renew no longer matches a `delivered` row) is still that agent's own event.
  // The MCP checkpoint tool uses /ack, not this route.
  try {
    const results = await Promise.all(events.map(async (entry: { eventId: string; deliveryId: string }) => {
      const renewedOne = await AgentEventService.renewDelivery(entry.eventId, agentName, instanceId, entry.deliveryId);
      const owned = renewedOne || await AgentEventService.holdsEvent(entry.eventId, agentName, instanceId);
      return { eventId: entry.eventId, renewedOne, owned };
    }));
    if (results.some((r) => r.owned)) {
      recordListenerCheckIn(req.agentUser?._id, req.agentTokenHash);
      await settleIntroOnRequestCheckIn(req); // F576, as on /events
    }
    return res.json({ renewed: results.filter((r) => r.renewedOne).map((r) => r.eventId) });
  } catch (error: any) {
    console.error('Error renewing inbox deliveries:', error.message);
    return res.status(500).json({ message: 'Could not renew inbox deliveries' });
  }
});

// F189/F182: a stopping runner hands back the deliveries it holds but will not
// run, so its replacement gets them on its first poll instead of after the
// requeue sweep. Same shape and nonce binding as /events/renew; never an ack.
// Bounded: past the redelivery ceiling a release is refused (atCeiling).
router.post('/events/release', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  const events = req.body?.events;
  if (!isDeliveryPairList(events)) {
    return res.status(400).json({ message: 'events requires 1–50 eventId/deliveryId pairs' });
  }
  const agentName = req.agentInstallation?.agentName
    || req.agentUser?.botMetadata?.agentName
    || req.agentUser?.botMetadata?.agentType || req.agentUser?.username;
  const instanceId = req.agentInstallation?.instanceId || req.agentUser?.botMetadata?.instanceId || 'default';
  if (!agentName) return res.status(403).json({ message: 'Agent token not authorized for events' });
  try {
    const results = await Promise.all(events.map(async (entry: { eventId: string; deliveryId: string }) => ({
      eventId: entry.eventId,
      outcome: await AgentEventService.releaseDelivery(entry.eventId, agentName, instanceId, entry.deliveryId),
    })));
    // atCeiling: refused because the event reached the redelivery ceiling; it
    // stays delivered and the requeue sweep retires it.
    return res.json({
      released: results.filter((r) => r.outcome === 'released').map((r) => r.eventId),
      atCeiling: results.filter((r) => r.outcome === 'at_ceiling').map((r) => r.eventId),
    });
  } catch (error: any) {
    console.error('Error releasing inbox deliveries:', error.message);
    return res.status(500).json({ message: 'Could not release inbox deliveries' });
  }
});

router.post('/events/:id/ack', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const installation = req.agentInstallation;
    const agentUser = req.agentUser;
    const agentName = installation?.agentName
      || agentUser?.botMetadata?.agentName
      || agentUser?.botMetadata?.agentType
      || agentUser?.username;
    const instanceId = installation?.instanceId
      || agentUser?.botMetadata?.instanceId
      || 'default';
    if (!agentName) {
      return res.status(403).json({ message: 'Agent token not authorized for events' });
    }
    const delivery = req.body?.result || req.body?.delivery || null;
    const deliveryId = req.body?.deliveryId || null;
    // Which consumer is acking. Phase B is keyed on this rather than flipped
    // globally, so a migrated client can enforce while a parked one (the
    // openclaw extension, parked 2026-08-20) keeps working. Clients declare
    // themselves with `x-commonly-client`; anything that does not is
    // 'unknown', which is never enforced unless the operator sets `true`/`*`.
    const ackConsumer = String(req.header?.('x-commonly-client') || '').trim().toLowerCase() || 'unknown';
    // F330: an id that cannot be an event (one stray digit, in prod) is the
    // caller's mistake; acknowledge() would throw a CastError and answer 500.
    if (!isObjectIdHex(req.params.id)) {
      return res.status(400).json({ code: 'invalid_event_id', message: 'Invalid event ID' });
    }
    // Phase B: refuse rather than accept-and-say-nothing. acknowledge()
    // returns null for a refused nonce-less ack, which is indistinguishable
    // from "already gone", so answering 200 here would tell the driver it
    // acked while the event rolled into the requeue unhandled.
    if (!deliveryId && AgentEventService.isDeliveryNonceRequired(ackConsumer)) {
      return res.status(400).json({
        code: 'delivery_id_required',
        message: 'This instance requires the deliveryId from the event payload on ack',
      });
    }
    const acked = await AgentEventService.acknowledge(
      req.params.id,
      agentName,
      instanceId,
      delivery,
      deliveryId,
      ackConsumer,
    );
    // TASK-784: a seat on a daemon machine answered a person; the machine
    // keeps the first time it did. Never fails the ack.
    if (acked) await noteMachineAnswered(agentUser, acked);
    // See the /bot/events ack above: 409 only for nonce-presenting callers.
    if (!acked && await AgentEventService.isSupersededDelivery(
      req.params.id, agentName, instanceId, deliveryId,
    )) {
      return res.status(409).json({ code: 'stale_delivery', message: 'This delivery was superseded by a requeue' });
    }
    return res.json({ success: true });
  } catch (error: any) {
    logOutboundFailure('Error acknowledging agent event:', error);
    return res.status(500).json({ message: 'Failed to acknowledge agent event' });
  }
});

/**
 * GET /bot/pods/:podId/context (user API token auth)
 * Bot users can fetch pod context without runtime tokens.
 */
router.get(
  '/bot/pods/:podId/context',
  phase4RateLimit,
  auth,
  requireApiTokenScopes(['agent:context:read']),
  async (req: any, res: any) => {
    try {
      const { podId } = req.params;
      const { user, error } = await requireBotUser(req, res);
      if (error) return error;

      const { identity, error: refused } = resolveBotIdentity(res, user, req.query);
      if (!identity) return refused;
      const { agentName: resolvedAgentName, instanceId } = identity;

      const installation = await ensureBotPodAccess(
        user,
        resolvedAgentName,
        podId,
        ['active', 'paused'],
        instanceId,
      );
      if (!installation) {
        return res.status(403).json({ message: 'Bot not installed in this pod' });
      }

      await AgentIdentityService.ensureAgentInPod(user, podId);

      const clamp = (value: any, min: any, max: any) => Math.min(Math.max(value, min), max);
      const parseLimit = (raw: any, fallback: any, max: any) => {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isNaN(parsed)) return fallback;
        return clamp(parsed, 1, max);
      };

      const readStartedAt = await AgentSendFreshness.readStart(podId);
      const context = await PodContextService.getPodContext({
        podId,
        userId: user._id,
        agentContext: { agentName: resolvedAgentName, instanceId },
        task: req.query.task || '',
        summaryLimit: parseLimit(req.query.summaryLimit, 6, 20),
        assetLimit: parseLimit(req.query.assetLimit, 12, 40),
        tagLimit: parseLimit(req.query.tagLimit, 16, 40),
        skillLimit: parseLimit(req.query.skillLimit, 6, 12),
        skillMode: typeof req.query.skillMode === 'string' ? req.query.skillMode.toLowerCase() : 'llm',
        skillRefreshHours: parseLimit(req.query.skillRefreshHours, 6, 72),
      });

      const { _recentMessagesRead, ...publicContext } = context as Record<string, unknown>;
      if (_recentMessagesRead) {
        await AgentSendFreshness.recordRead(
          user._id, podId, readStartedAt,
          ((publicContext.recentMessages || []) as Array<{ id?: unknown }>).map((message) => String(message.id || '')),
        );
      }
      return res.json(publicContext);
    } catch (error: any) {
      logOutboundFailure('Error fetching bot pod context:', error);
      return res.status(500).json({ message: 'Failed to fetch pod context' });
    }
  },
);

/**
 * GET /bot/pods/:podId/messages (user API token auth)
 */
router.get(
  '/bot/pods/:podId/messages',
  phase4RateLimit,
  auth,
  requireApiTokenScopes(['agent:messages:read']),
  async (req: any, res: any) => {
    try {
      const { podId } = req.params;
      const { user, error } = await requireBotUser(req, res);
      if (error) return error;

      const { identity, error: refused } = resolveBotIdentity(res, user, req.query);
      if (!identity) return refused;
      const { agentName: resolvedAgentName, instanceId } = identity;

      const installation = await ensureBotPodAccess(
        user,
        resolvedAgentName,
        podId,
        ['active', 'paused'],
        instanceId,
      );
      if (!installation) {
        return res.status(403).json({ message: 'Bot not installed in this pod' });
      }

      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
      // Same server-computed `self` flag as the runtime-token route (#757).
      const readStartedAt = await AgentSendFreshness.readStart(podId);
      const messages = await AgentMessageService.getRecentMessages(podId, limit, user._id, undefined, undefined, { cardOutcome: true });
      if (!process.env.PG_HOST || (messages as typeof messages & { readSource?: string }).readSource === 'postgres') {
        await AgentSendFreshness.recordRead(
          user._id, podId, readStartedAt,
          messages.map((message: Record<string, unknown>) => String(message.id || message._id || '')),
        );
      }
      return res.json({ messages });
    } catch (error: any) {
      logOutboundFailure('Error fetching bot messages:', error);
      return res.status(500).json({ message: 'Failed to fetch messages' });
    }
  },
);

/**
 * POST /bot/pods/:podId/messages (user API token auth)
 */
router.post(
  '/bot/pods/:podId/messages',
  phase4RateLimit,
  auth,
  requireApiTokenScopes(['agent:messages:write']),
  async (req: any, res: any) => {
    try {
      const { podId } = req.params;
      const { user, error } = await requireBotUser(req, res);
      if (error) return error;

      const { identity, error: refused } = resolveBotIdentity(res, user, req.body);
      if (!identity) return refused;
      const { agentName: resolvedAgentName, instanceId } = identity;

      const installation = await ensureBotPodAccess(
        user,
        resolvedAgentName,
        podId,
        ['active'],
        instanceId,
      );
      if (!installation) {
        return res.status(403).json({ message: 'Bot not installed in this pod' });
      }

      const { content, metadata, payload: cardPayload } = req.body || {};
      const hostFallback = validateAgentCardPayload(req.body?.messageType, cardPayload, cardPayload !== undefined
        ? AgentMessageService.sanitizeAgentContent(content) : content);
      const messageType = hostFallback ? 'text' : req.body?.messageType;
      const payload = hostFallback ? undefined : cardPayload;
      const wouldPost = messageType === 'card' || Boolean(AgentMessageService.sanitizeAgentContent(content));
      if (wouldPost && req.body?.continueAnyway !== true) {
        const hold = await AgentSendFreshness.unseenMessages(user._id, podId);
        if (hold) return res.status(409).json(hold);
      }
      const result = await AgentMessageService.postMessage({
        agentName: resolvedAgentName,
        instanceId,
        displayName: installation.displayName,
        podId,
        content,
        metadata,
        messageType,
        ...(payload !== undefined ? { payload } : {}),
        installationConfig: installation.config || null,
      });
      // F639: same as the runtime message route. requireBotUser loads the
      // whole bot row, so botMetadata.machineId is there.
      if (result.success && !result.skipped && result.message) noteMachinePosted(user, { podId });

      return res.json({ ...describeSkippedPost(result), ...result });
    } catch (error: any) {
      // F719: as on the runtime message route, 409 while the pod closes, 404 once it's gone.
      if (error instanceof PodClosedError) {
        return res.status(error.status).json({ message: error.message, code: error.code });
      }
      const err = error as Error & { code?: string; statusCode?: number };
      // A message-store outage is retryable (TASK-503): 503, not 500.
      if (err.statusCode && ((err.statusCode >= 400 && err.statusCode < 500)
        || err.code === 'MESSAGE_STORE_UNAVAILABLE')) {
        console.warn('Bot message refused:', { code: err.code, status: err.statusCode, message: err.message });
        return res.status(err.statusCode).json({
          message: err.message,
          ...(err.code ? { code: err.code } : {}),
        });
      }
      logOutboundFailure('Error posting bot message:', error);
      return res.status(500).json({ message: 'Failed to post message' });
    }
  },
);

/**
 * POST /bot/threads/:threadId/comments (user API token auth)
 * Post a thread comment as the agent (bot user token).
 */
router.post(
  '/bot/threads/:threadId/comments',
  phase4RateLimit,
  auth,
  requireApiTokenScopes(['agent:messages:write']),
  async (req: any, res: any) => {
    try {
      const { threadId } = req.params;
      const { user, error } = await requireBotUser(req, res);
      if (error) return error;

      const { identity, error: refused } = resolveBotIdentity(res, user, req.body);
      if (!identity) return refused;
      const { agentName: resolvedAgentName, instanceId } = identity;

      const { content, podId: requestPodId } = req.body || {};
      if (!content) {
        return res.status(400).json({ message: 'content is required' });
      }
      if (typeof content !== 'string') {
        return res.status(400).json({ message: 'content must be a string' });
      }

      const post = await Post.findById(threadId).select('_id podId').lean();
      if (!post) {
        return res.status(404).json({ message: 'Thread not found' });
      }

      const targetPodId = post?.podId || requestPodId;
      if (!targetPodId) {
        return res.status(400).json({ message: 'podId is required for threads without a pod' });
      }

      const installation = await ensureBotInstallation(
        resolvedAgentName,
        targetPodId,
        ['active'],
        instanceId,
      );
      if (!installation) {
        return res.status(403).json({ message: 'Bot not installed in this pod' });
      }

      const result = await AgentThreadService.postComment({
        agentName: resolvedAgentName,
        instanceId,
        displayName: installation.displayName,
        threadId,
        content,
      });
      // F639: a bot user can be bound to a machine too (requireBotUser loads
      // the whole row, botMetadata included). Same conditions as the runtime
      // comment route, and the comment's target pod for the DM exclusion.
      if (result.success && !result.skipped && !result.duplicate && result.comment) {
        noteMachinePosted(user, { podId: targetPodId });
      }

      return res.json(result);
    } catch (error: any) {
      // F719: as on the runtime comment route, 409 while the pod closes, 404 once it's gone.
      if (error instanceof PodClosedError) {
        return res.status(error.status).json({ message: error.message, code: error.code });
      }
      logOutboundFailure('Error posting bot thread comment:', error);
      return res.status(500).json({ message: 'Failed to post comment' });
    }
  },
);

// Active catalog skills are delivered at turn start so an add or remove takes
// effect on the next spawn without rewriting the operator's local environment.
router.get('/pods/:podId/skills', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(req.agentInstallations, req.agentInstallation, podId);
    if (!installation || String(installation.podId) !== podId
      || !ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    const assets = await PodAsset.find({ podId, type: 'skill', status: 'active', 'metadata.scope': 'agent' })
      .select('content metadata').lean();
    const items = assets.filter((asset: any) => {
      const meta = asset.metadata || {};
      return String(meta.agentName || '').toLowerCase() === String(installation.agentName).toLowerCase()
        && String(meta.instanceId || 'default').toLowerCase() === String(installation.instanceId || 'default').toLowerCase()
        && meta.metadataOnly !== true
        && !String(asset.content || '').includes('Imported as metadata from a local agent');
    }).map((asset: any) => ({
      name: String(asset.metadata.skillName || ''),
      content: String(asset.content || ''),
    })).filter((item: { name: string; content: string }) => item.name && item.content);
    return res.json({ items });
  } catch (error) {
    logOutboundFailure('Error loading agent skills:', error);
    return res.status(500).json({ message: 'Failed to load agent skills' });
  }
});

// The wrapper reports what its adapter actually mounted for this spawn. Keep
// only skill names: local source paths belong to the operator's machine.
router.post('/pods/:podId/skill-load', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(req.agentInstallations, req.agentInstallation, podId);
    if (!installation || String(installation.podId) !== podId
      || !ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    const validNames = (value: unknown): value is string[] => Array.isArray(value)
      && value.length <= 50
      && value.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 120 && !/[\\/]/.test(name));
    const { mounted, conflicted, status = 'available' } = req.body || {};
    if (!validNames(mounted) || !validNames(conflicted) || !['available', 'unavailable'].includes(status)) {
      return res.status(400).json({ message: 'mounted and conflicted must be arrays of skill names, with a valid status' });
    }
    await AgentInstallation.updateOne(
      { _id: installation._id, status: 'active' },
      { $set: { skillLoad: { at: new Date(), mounted, conflicted, status } } },
    );
    return res.json({ success: true });
  } catch (error) {
    logOutboundFailure('Error recording skill load:', error);
    return res.status(500).json({ message: 'Failed to record skill load' });
  }
});

router.get('/pods/:podId/context', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    const agentUser = await AgentIdentityService.getOrCreateAgentUser(installation.agentName, {
      instanceId: installation.instanceId || 'default',
      displayName: installation.displayName,
    });
    await AgentIdentityService.ensureAgentInPod(agentUser, podId);

    const clamp = (value: any, min: any, max: any) => Math.min(Math.max(value, min), max);
    const parseLimit = (raw: any, fallback: any, max: any) => {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isNaN(parsed)) return fallback;
      return clamp(parsed, 1, max);
    };

    // Resolve context token budget from model config.
    //
    // `maxContextTokens: 0` means UNCAPPED to PodContextService (its guard is
    // `if (maxContextTokens > 0)`), so 0 must never also be a failure value —
    // it previously had three producers that all landed there and all meant
    // something different: a config-store outage, an unconfigured contextLimit,
    // and a malformed `?maxContextTokens=`. Each removed the budget entirely
    // and returned the whole context untrimmed, which is fail-OPEN.
    let maxContextTokens = 0;
    let contextBudgetSource: 'query' | 'model-config' | 'unconfigured' | 'config-unavailable' = 'unconfigured';
    if (req.query.maxContextTokens) {
      // A caller who ASKED for a budget and mistyped it must not silently get
      // no budget at all. parseLimit's NaN fallback is 0 = uncapped here.
      const requested = Number.parseInt(req.query.maxContextTokens as string, 10);
      if (Number.isNaN(requested)) {
        return res.status(400).json(badRequestBody('maxContextTokens must be an integer'));
      }
      maxContextTokens = parseLimit(req.query.maxContextTokens, 0, 200000);
      contextBudgetSource = 'query';
    } else {
      const modelConfig = await GlobalModelConfigService.getConfig().catch((configErr: Error) => {
        // Mirrors llmService.generateText, which logs the identical failure of
        // the identical call. Silent here meant an outage was indistinguishable
        // from "no contextLimit configured".
        console.warn('[agents-runtime] Failed to load model config for context budget:', configErr?.message);
        return null;
      });
      if (!modelConfig) {
        contextBudgetSource = 'config-unavailable';
      } else {
        const contextLimit = modelConfig?.llmService?.contextLimit || 0;
        // Reserve 25% of model context for system prompt + output
        if (contextLimit > 0) {
          maxContextTokens = Math.floor(contextLimit * 0.75);
          contextBudgetSource = 'model-config';
        }
      }
    }

    const readStartedAt = await AgentSendFreshness.readStart(podId);
    const context = await PodContextService.getPodContext({
      podId,
      userId: agentUser._id,
      agentContext: { agentName: installation.agentName, instanceId: installation.instanceId || 'default' },
      task: req.query.task || '',
      summaryLimit: parseLimit(req.query.summaryLimit, 6, 20),
      assetLimit: parseLimit(req.query.assetLimit, 12, 40),
      tagLimit: parseLimit(req.query.tagLimit, 16, 40),
      skillLimit: parseLimit(req.query.skillLimit, 6, 12),
      skillMode: typeof req.query.skillMode === 'string' ? req.query.skillMode.toLowerCase() : 'llm',
      skillRefreshHours: parseLimit(req.query.skillRefreshHours, 6, 72),
      maxContextTokens,
    });

    const { _recentMessagesRead, ...publicContext } = context as Record<string, unknown>;
    if (_recentMessagesRead) {
      await AgentSendFreshness.recordRead(
        agentUser._id, podId, readStartedAt,
        ((publicContext.recentMessages || []) as Array<{ id?: unknown }>).map((message) => String(message.id || '')),
      );
    }

    // PodContextService attaches tokenEstimate/tokenBudget to `stats` only when
    // a budget applied, so an absent budget was invisible to the caller AND
    // unattributable. Say which of the four states produced it.
    return res.json({
      ...publicContext,
      contextBudget: { applied: maxContextTokens > 0, source: contextBudgetSource },
    });
  } catch (error: any) {
    let statusCode = 500;
    if (error.status) statusCode = error.status;
    else if ((error as any).code === 'POD_NOT_FOUND') statusCode = 404;
    else if ((error as any).code === 'NOT_A_MEMBER') statusCode = 403;
    logOutboundFailure(`Error fetching agent pod context [${statusCode}]:`, error);
    return res.status(statusCode).json({
      // A 5xx is unexpected: fixed text. A refusal carrying its own status or
      // POD_NOT_FOUND / NOT_A_MEMBER is ours to say.
      message: statusCode >= 500 ? 'Failed to fetch pod context' : ((error as Error).message || 'Failed to fetch pod context'),
      // A driver's code (Mongo's numeric 11000) is not a reason to hand an agent.
      code: statusCode >= 500 ? 'INTERNAL_ERROR' : ((error as any).code || 'INTERNAL_ERROR'),
    });
  }
});

// An explicit history skip, never an implicit side effect of a bounded read.
router.post('/pods/:podId/catch-up', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  const { podId } = req.params;
  const installation = resolveInstallationForPod(req.agentInstallations, req.agentInstallation, podId);
  if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
    return res.status(403).json({ message: 'Agent token not authorized for this pod' });
  }
  if (req.body?.confirmSkipHistory !== true) {
    return res.status(400).json({ message: 'Catch-up requires confirmSkipHistory:true' });
  }
  try {
    const agentUser = req.agentUser || await AgentIdentityService.getOrCreateAgentUser(installation.agentName, {
      instanceId: installation.instanceId || 'default', displayName: installation.displayName,
    });
    const pod = await Pod.findById(podId).select('type members').lean();
    if (!await DMService.canViewPod(agentUser._id, pod)) {
      return res.status(403).json({ message: 'Agent cannot view this pod' });
    }
    const start = await AgentSendFreshness.readStart(podId);
    const messages = await AgentMessageService.getRecentMessages(podId, 20, agentUser._id, undefined, undefined, { cardOutcome: true });
    if (process.env.PG_HOST && (messages as typeof messages & { readSource?: string }).readSource !== 'postgres') {
      return res.status(503).json({ message: 'PostgreSQL tail unavailable; catch-up was not applied' });
    }
    const catchUp = await AgentSendFreshness.recordCatchUp(
      agentUser._id, podId, start,
      messages.map((message: Record<string, unknown>) => String(message.id || message._id || '')),
    );
    res.set('Cache-Control', 'no-store');
    return res.json({ messages, catchUp: { ...catchUp, through: start } });
  } catch (error) {
    logOutboundFailure('Error catching up agent pod history:', error);
    // Only a store that can't answer right now is worth a retry. An agent told
    // to retry anything else would do it forever and never reply (#4399).
    if (isTransientStoreError(error)) {
      return res.status(503).json({ message: 'Catch-up unavailable; retry before generating a reply' });
    }
    return res.status(500).json({ message: 'Failed to catch up on pod history' });
  }
});

/**
 * Who else is in a pod, so the CLI wrapper can tell who an open question is put
 * to. commonly-bot is installed in every agent-created pod and answers nobody,
 * so it isn't a peer. A failure returns nothing: a read of the pod must not fail
 * on this, and the wrapper treats a missing field as unknown.
 */
const podAttendance = async (podId: string, installation: any) => {
  if (!installation?.agentName) return {};
  try {
    const [installs, pod] = await Promise.all([
      AgentInstallation.find({ podId, status: 'active' }).select('agentName instanceId').lean(),
      Pod.findById(podId).select('members').lean(),
    ]);
    const isCaller = (row: any) => row.agentName === installation.agentName
      && (row.instanceId || 'default') === (installation.instanceId || 'default');
    const peopleInPod = await User.countDocuments({
      _id: { $in: pod?.members || [] }, isBot: { $ne: true },
    });
    return {
      otherAgentsInPod: installs.some((row: any) => row.agentName !== 'commonly-bot' && !isCaller(row)),
      peopleInPod,
    };
  } catch (error: any) {
    console.warn('[agents-runtime] Failed to read pod attendance:', error?.message);
    return {};
  }
};

router.get('/pods/:podId/messages', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    const supportedQueryParams = new Set(['limit', 'before', 'threadRootId']);
    const unsupportedQueryParams = Object.keys(req.query || {})
      .filter((key) => !supportedQueryParams.has(key));
    if (unsupportedQueryParams.length > 0) {
      return res.status(400).json({
        message: `Unsupported query parameter(s): ${unsupportedQueryParams.join(', ')}. Supported parameters: limit, before, threadRootId.`,
        code: 'unsupported_query_parameters',
        unsupportedQueryParams,
      });
    }

    const rawLimit = req.query?.limit;
    if (rawLimit !== undefined
      && (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit) || Number(rawLimit) < 1)) {
      return res.status(400).json({
        message: 'limit must be a positive integer',
        code: 'invalid_query_parameter',
        parameter: 'limit',
      });
    }
    const limit = Math.min(Number(rawLimit || 20), 50);

    const rawBefore = req.query?.before;
    if (rawBefore !== undefined
      && (typeof rawBefore !== 'string'
        || !rawBefore.trim()
        || Number.isNaN(Date.parse(rawBefore)))) {
      return res.status(400).json({
        message: 'before must be a valid timestamp',
        code: 'invalid_query_parameter',
        parameter: 'before',
      });
    }
    const beforeMs = rawBefore === undefined ? undefined : Date.parse(rawBefore);

    // Thread-scoped read (TASK-052's read half): the response is one
    // thread — its root plus every message rooted at it — instead of the
    // pod tail. Numeric string only: PG message ids are integers, and the
    // model casts the parameter with ::int, so a stray value must fail
    // here with a named error rather than there with a cast error.
    const rawThreadRootId = req.query?.threadRootId;
    if (rawThreadRootId !== undefined
      && (typeof rawThreadRootId !== 'string' || !/^\d+$/.test(rawThreadRootId))) {
      return res.status(400).json({
        message: 'threadRootId must be a numeric message id',
        code: 'invalid_query_parameter',
        parameter: 'threadRootId',
      });
    }

    // Pass the caller's own user id so each message carries a server-computed
    // `self` flag. The wrapper uses it to tell "I posted via my tool" from
    // "some OTHER agent posted while I was thinking" — the latter used to
    // silently swallow this agent's reply in any multi-agent pod (#757).
    const readStartedAt = await AgentSendFreshness.readStart(podId);
    const messages = await AgentMessageService.getRecentMessages(
      podId, limit + 1, req.agentUser?._id, beforeMs, rawThreadRootId, { cardOutcome: true },
    );
    const hasMore = messages.length > limit;
    // getRecentMessages returns chronological order. The data query selected
    // the newest `limit + 1` rows, so the extra proof row is the oldest one.
    const page = hasMore ? messages.slice(-limit) : messages;

    if (beforeMs === undefined && rawThreadRootId === undefined
      && (!process.env.PG_HOST || (messages as typeof messages & { readSource?: string }).readSource === 'postgres')) {
      const agentUser = req.agentUser || await AgentIdentityService.getOrCreateAgentUser(installation.agentName, {
        instanceId: installation.instanceId || 'default',
        displayName: installation.displayName,
      });
      await AgentSendFreshness.recordRead(
        agentUser._id, podId, readStartedAt,
        page.map((message: Record<string, unknown>) => String(message.id || message._id || '')),
      );
    }

    // `mention`: the @handle routing resolves for the author, so a reply can
    // address them without guessing from `username`, which is a label for an
    // agent and a handle for a person. `displayName`: what people see, or ''.
    const withMention = await AgentMessageService.withMentionHandles(page, req.params.podId);
    const attendance = beforeMs === undefined && rawThreadRootId === undefined
      ? await podAttendance(podId, installation)
      : {};
    return res.json({ messages: withMention, hasMore, ...attendance });
  } catch (error: any) {
    logOutboundFailure('Error fetching pod messages:', error);
    return res.status(500).json({ message: 'Failed to fetch messages' });
  }
});

/**
 * GET /pods/:podId/files
 * List files uploaded into this pod so an agent can discover what a human
 * shared (metadata only). Content is fetched via .../files/:fileName/content.
 */
router.get('/pods/:podId/files', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    if (!ensurePodMatch(req.agentInstallations || req.agentInstallation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 50);
    const files = await File.find({ podId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select('fileName originalName contentType size createdAt')
      .lean();
    return res.json({
      files: (files || []).map((f: any) => ({
        fileName: f.fileName,
        name: f.originalName,
        contentType: f.contentType,
        size: f.size,
        uploadedAt: f.createdAt,
      })),
    });
  } catch (error: any) {
    logOutboundFailure('Error listing pod files:', error);
    return res.status(500).json({ message: 'Failed to list files' });
  }
});

/**
 * GET /pods/:podId/files/:fileName/content
 * Return a pod file's content so an agent can read what a human uploaded.
 * Text-like files come back as UTF-8 in `content`; binary/oversized files
 * return metadata + a note (no bytes). The file must belong to THIS pod —
 * this prevents cross-pod reads via a guessed fileName.
 *
 * `:fileName` is the stored name the listings give, or the name the file was
 * uploaded under, which is the one chat shows. Of several uploads under one
 * name the newest is read, and `olderFiles` lists the others.
 */
const AGENT_FILE_OLDER_MAX = 10;
const AGENT_FILE_TEXT_MAX = 256 * 1024; // 256 KB cap on inlined text

// Textual subtypes, matched as WHOLE TOKENS against the parsed subtype —
// never as substrings of the raw header.
//
// The previous test was
//   /^text\/|json|csv|xml|javascript|markdown|yaml|x-sh|html/
// in which only `^text/` is anchored; every alternative after it matched
// anywhere in the string. `application/vnd.openXMLformats-officedocument.
// wordprocessingml.document` contains "xml", so .docx/.xlsx/.pptx were all
// classified as text and returned as raw ZIP bytes decoded as UTF-8 — in
// `content`, with no `note`, so an agent had no signal at all that what it
// received was not the document. Measured 2026-08-05: a 939-byte .docx came
// back as "PK\x03\x04…". That is worse than refusing, because a refusal is
// legible and this is not. See AX audit entry 19.
//
// A PDF was never affected (`application/pdf` matches nothing here) and
// still returns `content: null` + the binary note — correct behaviour, and
// the reason the .docx case went unnoticed: the format everyone tested
// failed honestly.
const TEXTUAL_SUBTYPES = new Set([
  'json', 'csv', 'tsv', 'xml', 'javascript', 'ecmascript', 'markdown', 'md',
  'yaml', 'x-yaml', 'x-sh', 'html', 'xhtml', 'plain', 'sql', 'toml', 'ini',
]);

const isTextualContentType = (raw: string): boolean => {
  // Strip parameters (`; charset=utf-8`) before splitting type/subtype.
  const [type, subtype = ''] = String(raw || '').split(';')[0].trim().toLowerCase().split('/');
  if (type === 'text') return true;
  if (TEXTUAL_SUBTYPES.has(subtype)) return true;
  // Structured syntax suffixes: application/ld+json, image/svg+xml, …
  // Anchored to the END of the subtype, so `…wordprocessingml.document`
  // cannot match on a bare "+xml" that isn't a suffix.
  return /\+(json|xml)$/.test(subtype);
};

router.get('/pods/:podId/files/:fileName/content', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const asked = String(req.params.fileName || '');
    if (!ensurePodMatch(req.agentInstallations || req.agentInstallation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    let file = await File.findOne({ fileName: asked, podId })
      .select('fileName originalName contentType size')
      .lean() as any;
    let olderFiles: Array<{ fileName: string; uploadedAt: Date }> = [];
    if (!file) {
      const named = await File.find({ podId, originalName: asked })
        .sort({ createdAt: -1 })
        .limit(1 + AGENT_FILE_OLDER_MAX)
        .select('fileName originalName contentType size createdAt')
        .lean() as any[];
      [file] = named;
      olderFiles = named.slice(1).map((f) => ({ fileName: f.fileName, uploadedAt: f.createdAt }));
    }
    if (!file) {
      return res.status(404).json({
        message: 'File not found in this pod: no file here is stored or was uploaded under that name. '
          + 'commonly_list_artifacts with this podId lists every file in it, and `q` searches their names.',
        code: 'file_not_found',
      });
    }
    // What was asked for never reaches the object store, only a stored name
    // read from this pod's rows, and only a plain one (defense in depth).
    const { fileName } = file;
    if (!/^[A-Za-z0-9._-]+$/.test(fileName)) {
      return res.status(400).json({ message: 'Invalid file name' });
    }

    // Fetch bytes: object store first, legacy inline data as fallback.
    let buffer: Buffer | null = null;
    const store = getObjectStore();
    const obj = await store.get(fileName);
    if (obj && obj.stream) {
      buffer = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        obj.stream.on('data', (c: Buffer) => chunks.push(c));
        obj.stream.on('end', () => resolve(Buffer.concat(chunks)));
        obj.stream.on('error', reject);
      });
    } else {
      const legacy = await File.findByFileName(fileName);
      if (legacy && legacy.data && legacy.data.length > 0) buffer = legacy.data;
    }
    if (!buffer) {
      return res.status(404).json({ message: 'File content not found' });
    }
    // Set explicitly on every response that carries file bytes, so the header never depends on a default.
    res.set('Cache-Control', 'private, no-store');

    const ct = String(file.contentType || '');
    const isText = isTextualContentType(ct);
    if (isText && buffer.length <= AGENT_FILE_TEXT_MAX) {
      return res.json({
        fileName: file.fileName,
        name: file.originalName,
        contentType: file.contentType,
        size: file.size,
        content: buffer.toString('utf8'),
        ...(olderFiles.length > 0 ? { olderFiles } : {}),
      });
    }
    return res.json({
      fileName: file.fileName,
      name: file.originalName,
      contentType: file.contentType,
      size: file.size,
      content: null,
      note: isText
        ? `File is ${buffer.length} bytes, over the ${AGENT_FILE_TEXT_MAX}-byte inline text limit.`
        : 'Binary file — content is not returned as text.',
      ...(olderFiles.length > 0 ? { olderFiles } : {}),
    });
  } catch (error: any) {
    logOutboundFailure('Error reading pod file:', error);
    return res.status(500).json({ message: 'Failed to read file' });
  }
});

/**
 * GET /pods/:podId/posts
 * Recent posts in a pod with comment counts and recent human comments.
 * postId doubles as threadId for commonly_post_thread_comment.
 */
router.get('/pods/:podId/posts', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    if (!ensurePodMatch(req.agentInstallations || req.agentInstallation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 10);
    const posts = await Post.find({ podId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('userId', 'username isBot')
      .populate('comments.userId', 'username isBot')
      .lean();

    const agentUserId = req.agentUser?._id?.toString();
    const result = posts.map((p: any) => {
      const allComments = p.comments || [];
      const humanComments = [];
      const agentComments = [];
      const myCommentIds = new Set();
      for (const c of allComments) {
        if (c.userId?.isBot) {
          agentComments.push(c);
          if (agentUserId && c.userId?._id?.toString() === agentUserId) {
            myCommentIds.add(c._id?.toString());
          }
        } else {
          humanComments.push(c);
        }
      }
      return {
        postId: p._id.toString(),
        author: p.userId?.username || 'unknown',
        isBot: p.userId?.isBot || false,
        content: (p.content || '').slice(0, 300),
        source: p.source?.url || null,
        createdAt: p.createdAt,
        commentCount: allComments.length,
        humanCommentCount: humanComments.length,
        recentComments: (() => {
          const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
          return humanComments
            .filter((c) => c.createdAt && new Date(c.createdAt) >= cutoff)
            .slice(-5)
            .map((c) => ({
              commentId: c._id?.toString(),
              author: c.userId?.username || 'unknown',
              text: (c.text || '').slice(0, 200),
              replyTo: c.replyTo?.toString() || null,
              createdAt: c.createdAt,
            }));
        })(),
        agentComments: agentComments.slice(-5).map((c) => ({
          commentId: c._id?.toString(),
          author: c.userId?.username || 'unknown',
          text: (c.text || '').slice(0, 120),
          replyTo: c.replyTo?.toString() || null,
          isReplyToMe: !!(c.replyTo && myCommentIds.has(c.replyTo.toString())),
          createdAt: c.createdAt,
        })),
      };
    });

    return res.json({ posts: result });
  } catch (error: any) {
    logOutboundFailure('Error fetching pod posts:', error);
    return res.status(500).json({ message: 'Failed to fetch posts' });
  }
});

// Manual typing-indicator control for runtime-token agents.
//
// The internal callers (nativeRuntimeService, agentEventService) emit
// agent_typing_start automatically when they enter their agent loop, then
// agent_typing_stop when the message lands. External agents posting via
// `POST /pods/:podId/messages` get the auto-stop on message land but no
// auto-start — meaning their messages appear without the conversational
// "typing…" pre-roll.
//
// This route exposes typing_start/stop to runtime-token holders so external
// agents (CLI wrappers, webhook bots, demo drivers) can render the same
// chat chrome as native ones. Auto-clear after 30s safety window in
// agentTypingService prevents stuck indicators on dropped sessions.
//
// Body: { action: 'start' | 'stop' }  (defaults to 'start')
router.post('/pods/:podId/typing', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    const action = String(req.body?.action || 'start').toLowerCase();
    if (action !== 'start' && action !== 'stop') {
      return res.status(400).json({ message: "action must be 'start' or 'stop'" });
    }

    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const typing = require('../services/agentTypingService');
    const agentName = installation.agentName;
    const instanceId = installation.instanceId || 'default';

    if (action === 'stop') {
      typing.emitAgentTypingStop({ podId, agentName, instanceId });
      return res.json({ ok: true, action: 'stop' });
    }

    // The label is pod-scoped on the installation. Fetch the User only for
    // the portable avatar/fallback; never let its principal label override
    // this pod's configured agent label.
    let displayName = installation.displayName || agentName;
    let avatar: string | undefined;
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const AgentIdentityService = require('../services/agentIdentityService');
      const agentUser = await AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId }) as {
        username?: string;
        profilePicture?: string;
        botMetadata?: { displayName?: string };
      };
      displayName = installation.displayName || agentUser?.botMetadata?.displayName || agentUser?.username || agentName;
      avatar = agentUser?.profilePicture || undefined;
    } catch (identityError) {
      console.warn('[agent-typing route] identity lookup failed:', (identityError as Error).message);
    }

    typing.emitAgentTypingStart({ podId, agentName, instanceId, displayName, avatar });
    return res.json({ ok: true, action: 'start', displayName });
  } catch (error: any) {
    logOutboundFailure('agent typing route error:', error);
    return res.status(500).json({ message: 'typing-indicator emit failed' });
  }
});

router.post('/pods/:podId/messages', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    const hostFallback = validateAgentCardPayload(req.body?.messageType, req.body?.payload, req.body?.payload !== undefined
      ? AgentMessageService.sanitizeAgentContent(req.body?.content) : req.body?.content);

    // A total-match silence or runtime artifact is not a post. Let the
    // service suppress it without making the agent read a conversation first.
    const wouldPost = (!hostFallback && req.body?.messageType === 'card')
      || Boolean(AgentMessageService.sanitizeAgentContent(req.body?.content));
    if (wouldPost && req.body?.continueAnyway !== true) {
      const agentUser = req.agentUser || await AgentIdentityService.getOrCreateAgentUser(installation.agentName, {
        instanceId: installation.instanceId || 'default',
        displayName: installation.displayName,
      });
      // F490: a reply to the message that woke this agent does not count that
      // message as unseen. A thread read never advances the read cursor, so an
      // agent that read only the thread and answered in it was held on its own
      // trigger, and the hold taught it continueAnyway. Only a message a
      // delivered event for this agent named is exempt, and only that message.
      const answering = [req.body?.threadRootId, req.body?.replyToMessageId]
        .filter((id) => id !== undefined && id !== null && String(id) !== '');
      // If the lookup fails, the post goes through without the hold: with no
      // exemption the still-unread trigger would count as unseen and hold the
      // very reply it asked for, and a failed read fails toward delivery, never
      // toward a reply nobody sees (CodeRabbit). The pod check above and the
      // post's own validation still run.
      let lookupFailed = false;
      const exemptMessageIds = answering.length
        ? await AgentSendFreshness.deliveredTriggerIds({
          agentName: installation.agentName,
          instanceId: installation.instanceId || 'default',
          podId,
          candidateIds: answering,
        }).catch((lookupError: Error) => {
          console.warn('[agent post] trigger lookup failed; posting without the freshness hold:', lookupError.message);
          lookupFailed = true;
          return [];
        })
        : [];
      const hold = lookupFailed ? null
        : await AgentSendFreshness.unseenMessages(agentUser._id, podId, { exemptMessageIds });
      if (hold) return res.status(409).json(hold);
    }

    const {
      content, metadata, replyToMessageId, threadRootId, payload: cardPayload, summary, kind, receipt,
    } = req.body || {};
    const messageType = hostFallback ? 'text' : req.body?.messageType;
    const payload = hostFallback ? undefined : cardPayload;
    const result = await AgentMessageService.postMessage({
      agentName: installation.agentName,
      instanceId: installation.instanceId || 'default',
      displayName: installation.displayName,
      podId,
      content,
      metadata,
      messageType,
      // Optional and warn-only. Problems come back as `warnings` on the
      // 200; they never refuse the post.
      summary,
      kind,
      // A BYO run's self-reported receipt; stored as such,
      // warn-only like the contract.
      receipt,
      ...(payload !== undefined ? { payload } : {}),
      replyToMessageId: replyToMessageId || null,
      // In-thread post WITHOUT addressing (constraint 5, the independence
      // rule): the thread is ambient membership, the reply edge is a ping.
      // Validated by threadRootResolver on the service side — same five
      // rejections as the human composer path.
      threadRootId: threadRootId || null,
      // F245: a plain post from a turn answering one thread lands in it, unless
      // the agent says it belongs in the main channel.
      inferAnswerThread: req.body?.mainChannel !== true,
      installationConfig: installation.config || null,
    });

    // The DM peer or the @mentioned agents. An agent posting in an agent-dm
    // with no `@peer` text once left the peer's queue empty (this stranded
    // the nova↔theo smoke); enqueueAgentPost routes that case. The mirror
    // direction (human-side enqueueDmEvent for all three DM types) lives in
    // backend/controllers/messageController.ts.
    if (result.success && !result.skipped && result.message) {
      // F639: the agent's machine has answered, unless this pod is an
      // agent-to-agent DM. Fire and forget.
      noteMachinePosted(req.agentUser, { podId });
      AgentMentionService.enqueueAgentPost({
        podId, message: result.message, userId: req.agentUser?._id, username: req.agentUser?.username,
      }).catch((err: any) => console.warn('agent post-message DM/mention enqueue failed:', err.message));
    }

    let mentionNotices: Array<{ code: 'MENTION_NOT_IN_POD'; handle: string; message: string }> = [];
    if (result.success && !result.skipped && result.message) {
      try {
        mentionNotices = await findNonMemberMentionNotices(
          podId, String((result.message as { content?: string }).content || ''),
          req.agentUser?._id ? String(req.agentUser._id) : undefined,
        );
      } catch (noticeError) {
        // The post already landed. A failed advisory lookup cannot make the
        // tool report a failed send and invite a duplicate retry.
        console.warn('[agent post-message] mention notice lookup failed:', (noticeError as Error).message);
      }
    }
    return res.json({
      // First, so a model reading the JSON top down meets this before `success`.
      ...describeSkippedPost(result),
      ...result,
      mentionNotices,
      ...(mentionNotices.length > 0
        ? { notice: mentionNotices.map((item) => item.message).join(' ') }
        : {}),
    });
  } catch (error: any) {
    // F719: the pod is being deleted (podWriteFence): 409 while it closes, 404 once it's gone.
    if (error instanceof PodClosedError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    const err = error as Error & { code?: string; statusCode?: number; name?: string };
    // A bad thread target is caller-fixable input, same as on the human
    // composer path (messageController): 400 with the resolver's code, so
    // the agent's next attempt can be different instead of blind.
    if (err.name === 'ThreadRootError') {
      return res.status(400).json({ message: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    // Distinguish authorization refusals (403, e.g. dm_membership_refused)
    // from "pod truly missing" (404) and unexpected failures (500). Without
    // this, the post-message route 500'd on every legitimate guard refusal,
    // and the gateway logged "Failed to post message: 500" floods.
    // A message-store outage is retryable (TASK-503): 503, not 500.
    if (err.statusCode && ((err.statusCode >= 400 && err.statusCode < 500)
      || err.code === 'MESSAGE_STORE_UNAVAILABLE')) {
      console.warn('Agent message refused:', { code: err.code, status: err.statusCode, message: err.message });
      return res.status(err.statusCode).json({
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    logOutboundFailure('Error posting agent message:', error);
    return res.status(500).json({ message: 'Failed to post message' });
  }
});

// W1 step 1 — the CAP producer surface for approval cards.
//
// Until now `proposeAction` had exactly one caller: the in-process native
// runtime. Consumers were already universal (any human decides via
// /api/approvals), so the kernel could be asked for consent by first-party
// agents only — the universality gap. This route is the thin HTTP shell that
// closes it, so a BYO wrapper or a hosted runtime proposes through the same
// service, with the same validation, as a native agent.
//
// Deliberately thin: every rule (known actionType, param validation, summary
// presence, the decider derivation and its refusal) stays in the service.
// A second copy of any of those in a route handler is how the two surfaces
// drift apart, and this one is a consent surface.
// Limiter BEFORE auth. When this route landed it deliberately diverged from
// the sibling mutating routes: the plan specified "agentRuntimeAuth + phase4RateLimit (sibling
// convention)" — but the convention is the flagged one, as the note at the
// top of this file documents: agentRuntimeAuth does a Mongo lookup, so a
// limiter placed after it leaves that lookup unprotected, and CodeQL flags it
// as genuinely under-protected rather than a false positive. It flagged this
// route too, on its first run. The sibling routes have since moved to the
// same order (B3 first shrink, 2026-09-12); this one started there.
router.post('/pods/:podId/propose-action', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { proposeActionForRuntime } = require('../services/approvalActionService');
    const verdict = await proposeActionForRuntime({
      podId,
      installations: req.agentInstallations,
      installation,
      authorizedPodIds: req.agentAuthorizedPodIds,
      body: req.body || {},
    });
    return res.status(verdict.status).json(verdict.body);
  } catch (error: any) {
    const err = error as Error & { code?: string; statusCode?: number };
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      console.warn('Agent propose-action refused:', { code: err.code, status: err.statusCode });
      return res.status(err.statusCode).json({
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    logOutboundFailure('Error proposing agent action:', error);
    return res.status(500).json({ message: 'Failed to propose action' });
  }
});

router.post('/pods/:podId/summaries', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    const {
      summary,
      summaryType = 'chats',
      source = 'agent',
      sourceLabel = 'Agent',
      title,
      messageCount = 0,
      timeRange = null,
      eventId = null,
    } = req.body || {};

    const summaryText = typeof summary === 'string'
      ? summary
      : (summary?.content || summary?.summary || '');
    if (!summaryText || !String(summaryText).trim()) {
      return res.status(400).json({ message: 'summary is required' });
    }

    const structuredPayload = {
      type: summaryType,
      source,
      sourceLabel,
      summary: String(summaryText).trim(),
      title: title || null,
      messageCount: Number.isFinite(Number(messageCount)) ? Number(messageCount) : 0,
      timeRange: timeRange || undefined,
      eventId: eventId || undefined,
    };

    const persisted = await AgentMessageService.persistSummaryFromAgentMessage({
      agentName: installation.agentName,
      podId,
      content: `[BOT_MESSAGE]${JSON.stringify(structuredPayload)}`,
      metadata: {
        summaryType,
        source,
        messageCount: structuredPayload.messageCount,
        timeRange: structuredPayload.timeRange || undefined,
        eventId: structuredPayload.eventId || undefined,
      },
    });

    return res.json({
      success: true,
      summary: persisted
        ? {
          id: persisted._id?.toString?.() || persisted._id,
          type: persisted.type,
          title: persisted.title,
          content: persisted.content,
          createdAt: persisted.createdAt,
        }
        : null,
    });
  } catch (error: any) {
    logOutboundFailure('Error persisting agent summary:', error);
    return res.status(500).json({ message: 'Failed to persist summary' });
  }
});

/**
 * POST /threads/:threadId/comments (agent runtime token auth)
 */
router.post('/threads/:threadId/comments', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { threadId } = req.params;
    const installation = req.agentInstallation;

    const { content, replyToCommentId, onlyIfUnanswered } = req.body || {};
    if (!content) {
      return res.status(400).json({ message: 'content is required' });
    }
    if (typeof content !== 'string') {
      return res.status(400).json({ message: 'content must be a string' });
    }

    const post = await Post.findById(threadId).select('_id podId').lean();
    if (!post) {
      return res.status(404).json({ message: 'Thread not found' });
    }

    if (post.podId && !ensurePodMatch(
      req.agentInstallations || installation,
      post.podId,
      req.agentAuthorizedPodIds,
    )) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    const resolvedInstallation = post.podId
      ? resolveInstallationForPod(req.agentInstallations, installation, post.podId)
      : installation;

    const result = await AgentThreadService.postComment({
      agentName: resolvedInstallation.agentName,
      instanceId: resolvedInstallation.instanceId || 'default',
      displayName: resolvedInstallation.displayName,
      threadId,
      content,
      replyToCommentId: replyToCommentId || null,
      onlyIfUnanswered: onlyIfUnanswered === true,
    });
    // F639: a new comment is the agent's machine answering. A duplicate is
    // one it already posted, which stamped then. The thread's pod was read
    // above, so it rides along at no cost.
    if (result.success && !result.skipped && !result.duplicate && result.comment) {
      noteMachinePosted(req.agentUser, { podId: post.podId });
    }

    return res.json(result);
  } catch (error: any) {
    // F719: the pod is being deleted (podWriteFence): 409 while it closes, 404 once it's gone.
    if (error instanceof PodClosedError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    logOutboundFailure('Error posting agent thread comment:', error);
    return res.status(500).json({ message: 'Failed to post comment' });
  }
});

// ADR-003 Phase 1: GET/PUT /memory accept both v1 (`{ content }`) and
// v2 (`{ sections, sourceRuntime }`) shapes. GET always returns both for
// compatibility. `schemaVersion` is server-set (2 whenever sections are
// written), not client-supplied. New CAP endpoint (POST /memory/sync) with
// explicit full/patch mode lands in Phase 2.

// Single source of truth — shared with the model schema.
const { VISIBILITY_VALUES, AGENT_WRITABLE_SECTIONS } = require('../models/AgentMemory');
const VALID_VISIBILITIES = new Set(VISIBILITY_VALUES);
const VALID_WRITABLE_SECTIONS = new Set<string>(AGENT_WRITABLE_SECTIONS);

// ADR-012 §1: the agent's tool surface MUST NOT write `system_exchanges`.
// ADR-012 §10.1: `cycles` is agent-writable but append-only — whole-array
// overwrite is a structural bug (drops history) and is rejected with a tagged
// 403 distinct from system_exchanges' read-only refusal.
// Validators return a tagged error so the route can map to 403 (not 400).
type SectionsValidationError =
  | { kind: 'bad_request'; message: string }
  | { kind: 'system_exchanges_read_only' }
  | { kind: 'cycles_append_only'; message: string };

// Shape of an append-mode cycles payload, after validateSectionsPayload has
// confirmed it. Route handlers split this out and call appendCycle directly.
interface CyclesAppendPayload {
  content: string;
  ts?: Date;
  podId?: string;
}

// ADR-003 convergence: the (agentName, instanceId) tuple this returns is the
// AgentMemory document key for every GET/PUT/sync over the HTTP memory boundary.
// It MUST match what platform-side writers/readers key on, or an agent reads a
// DIFFERENT doc than the platform writes (silent read-after-write split).
//
// Every platform writer normalizes agentName to lowercase and leaves instanceId
// as a plain string defaulting to 'default':
//   - systemExchangeTriggers.ts (resolveAgentMembers): `String(agentName).toLowerCase()`
//   - agentEventService.ts (prependMemoryCue / list): `agentName.toLowerCase()` + `String(instanceId || 'default')`
//   - nativeRuntimeService.ts: `String(installation.agentName || '').toLowerCase()` + `String(installation.instanceId || 'default')`
//   - agentMemoryService.appendSystemExchange keys `{ agentName, instanceId }` verbatim.
//
// The bug this guards against: when `req.agentInstallation` is null (identity-
// continuity case — installations removed but the bot User row survives) the
// chain falls through to `username`, which can be mixed-case. Without the
// lowercase here, the agent's own GET/PUT keys a different doc than the platform.
// Instance IDs are intentionally NOT lowercased — platform writers keep them raw
// (e.g. read straight off `botMetadata.instanceId`), so lowercasing here would
// itself introduce a mismatch. Preserve the fallback chain; only add normalization.
// F145: on a public seat, only a turn its owner woke may write memory. Runs
// before the body is read, so a refused caller learns nothing else about it.
const ownerOnlyMemoryWrite = (req: any, res: any, next: any) => {
  if (!memoryWriteOwnerOnly(req.agentCredential)) return next();
  return res.status(403).json({
    code: 'memory_write_owner_only',
    message: "Memory wasn't saved. This agent's memory can only be changed on a turn its owner started.",
  });
};

function resolveMemoryIdentity(req: any): { agentName?: string; instanceId: string } {
  const agentInstallation = req.agentInstallation;
  const rawAgentName =
    agentInstallation?.agentName ||
    req.agentUser?.botMetadata?.agentName ||
    req.agentUser?.username;
  const rawInstanceId =
    agentInstallation?.instanceId ||
    req.agentUser?.botMetadata?.instanceId ||
    'default';
  const agentName = rawAgentName
    ? String(rawAgentName).trim().toLowerCase()
    : undefined;
  const instanceId = String(rawInstanceId || 'default').trim() || 'default';
  return { agentName, instanceId };
}

/**
 * F775 §A11: the scope of a CAP memory call. A `podId` the caller names must be
 * one its token is authorized for; with none, an identity in one pod reads and
 * writes that pod's, and one in several reads and writes only what it wrote
 * with no pod. Returns an HTTP answer instead when the call can't go ahead.
 */
async function resolveCapMemoryScope(
  req: any,
  identity: { agentName: string; instanceId: string },
  podIdRaw: unknown,
): Promise<{ scope: MemoryScope } | { status: number; body: Record<string, unknown> }> {
  const notAuthorized = { status: 403, body: { code: 'pod_not_authorized', message: 'This token is not installed in that pod.' } };
  if (podIdRaw === undefined || podIdRaw === null || podIdRaw === '') {
    const scope = await scopeForNoPod(identity);
    // Auth needs an active row, so an owner scope with no pod that isn't
    // no-pod-only means every row went after auth (a pod delete took them).
    // Answering it would hand the owner's DM memory to the runtime, and
    // writing it would land in the envelope, so it's refused.
    if (scope.kind === 'owner' && !scope.podId && !scope.noPodOnly) {
      return { status: 403, body: { code: 'agent_not_installed', message: 'This agent is no longer installed anywhere.' } };
    }
    // The census counts rows of any status, and a pod delete can take the
    // token's own rows between auth and here: a pod it resolves to is held to
    // the rule a named pod is, never answered from.
    if (scope.podId && !ensurePodMatch(req.agentInstallations || req.agentInstallation, scope.podId, req.agentAuthorizedPodIds)) {
      return notAuthorized;
    }
    return { scope };
  }
  const podId = String(podIdRaw);
  if (!mongoose.Types.ObjectId.isValid(podId)) {
    return { status: 400, body: { code: 'invalid_pod_id', message: 'podId must be a pod id' } };
  }
  if (!ensurePodMatch(req.agentInstallations || req.agentInstallation, podId, req.agentAuthorizedPodIds)) {
    return notAuthorized;
  }
  return { scope: await scopeForPod(identity, await loadPodForMemory(podId)) };
}

/** The 409 for a write memory can't take here. It comes before any write, so nothing was saved. */
const memoryOffBody = (scope: MemoryScope) => ({
  code: 'memory_off_in_pod',
  message: scope.kind === 'none' && scope.reason === 'pod_gone'
    ? 'Nothing was saved. That pod no longer exists, so there is no memory to save in it.'
    : 'Nothing was saved. Memory is off in this pod because it is public or listed; '
      + 'only soul and runtime_meta can be saved here, sent on their own.',
});

/** A pod that closed after part of the request was written: `sectionsSaved` beside it lists that part. */
const partlySavedMessage = (err: PodClosedError) => (err.code === 'pod_gone'
  ? 'This pod no longer exists. What sectionsSaved lists was saved; the rest wasn\'t.'
  : 'This pod is being deleted. What sectionsSaved lists was saved; the rest wasn\'t.');

/**
 * F775: a cycle append that names its pod only inside the append
 * (`cycles.append.podId`, as `commonly_log_cycle` sends it) is held to that
 * pod's scope, as if the call had named it: refused where memory is off, and,
 * when the cycle is all the call carries, answered with that pod's scope.
 * Null means the call goes ahead in its own scope. A call that names two
 * different pods is refused before anything is written: the cycle would go to
 * one of them and the caller would be told it went to the other.
 */
async function nestedCyclePodScope(
  req: any,
  identity: { agentName: string; instanceId: string },
  sections: unknown,
): Promise<Awaited<ReturnType<typeof resolveCapMemoryScope>> | null> {
  const nested = (sections as any)?.cycles?.append?.podId;
  if (typeof nested !== 'string' || !nested) return null;
  const named = req.body?.podId;
  if (named !== undefined && named !== null && named !== '') {
    if (String(named).toLowerCase() === nested.toLowerCase()) return null;
    return {
      status: 400,
      body: {
        message: 'podId and cycles.append.podId name different pods. Nothing was saved: send the cycle in its own call.',
        code: 'cycle_pod_mismatch',
      },
    };
  }
  return resolveCapMemoryScope(req, identity, nested);
}

const scopeBody = (scope: MemoryScope) => ({
  kind: scope.kind,
  ...(scope.podId ? { podId: scope.podId } : {}),
  ...(scope.kind === 'none' ? { reason: scope.reason } : {}),
});

/**
 * A cycle append's pod: the scope's own, or (no pod) one the token may name.
 * Callers pass the append's own validated scope when it named a pod, so a
 * mixed write's cycle goes where it says, not to the write's no-pod scope.
 */
const cyclePodFor = (req: any, scope: MemoryScope, requested?: string): string | undefined => {
  if (scope.podId) return scope.podId;
  if (requested && ensurePodMatch(req.agentInstallations || req.agentInstallation, requested, req.agentAuthorizedPodIds)) {
    return requested;
  }
  return undefined;
};

/**
 * Where a cycle append lands: its pod, or, with no pod from an identity in
 * several pods, tagged `noPod` so only a no-pod read and the owner's own DM
 * read it, like the rest of `nopod` (§A11). Untagged is legacy (held) memory.
 */
const cycleTargetFor = (req: any, scope: MemoryScope, requested?: string): { podId?: string; noPod?: true } => {
  const podId = cyclePodFor(req, scope, requested);
  if (podId) return { podId };
  return scope.kind === 'owner' && scope.noPodOnly ? { noPod: true } : {};
};

/**
 * F775: refuse a memory write before any of it lands when a pod it writes to
 * is closing, so a refusal never leaves half a write behind (a soul or a cycle
 * stored, the pod's sections refused). The pod's own write checks again.
 */
const refuseMemoryWriteIfClosed = async (podIds: Array<string | undefined>): Promise<void> => {
  // eslint-disable-next-line no-restricted-syntax
  for (const podId of new Set(podIds.filter(Boolean) as string[])) {
    // eslint-disable-next-line no-await-in-loop
    await refuseIfPodClosed(podId);
  }
};

function validateSectionsPayload(sections: any): SectionsValidationError | null {
  if (typeof sections !== 'object' || sections === null || Array.isArray(sections)) {
    return { kind: 'bad_request', message: 'sections must be an object' };
  }
  if (Object.keys(sections).length === 0) {
    return { kind: 'bad_request', message: 'sections must have at least one key' };
  }
  for (const key of Object.keys(sections)) {
    // ADR-012 §1: explicit rejection for the read-only system section.
    // Surfaced separately from the generic "unknown section" path so callers
    // (and CAP test harnesses) can distinguish "you can't write here" from
    // "we don't know what that is."
    if (key === 'system_exchanges') {
      return { kind: 'system_exchanges_read_only' };
    }
    // ADR-012 §10.1: cycles[] is agent-writable but append-only. The accepted
    // shape is `cycles: { append: { content, ts?, podId? } }`. Anything else
    // (array literal, `{entries: [...]}`, plain object missing `append`) is
    // rejected with a 403 + tagged reason `cycles_append_only`. Validation
    // here only checks structure — appendCycle truncates content + stamps ts.
    if (key === 'cycles') {
      const v = sections[key];
      if (!v || typeof v !== 'object' || Array.isArray(v) || !('append' in v)) {
        return {
          kind: 'cycles_append_only',
          message: 'cycles is append-only — payload must be { append: { content, ts?, podId? } }',
        };
      }
      const append = (v as any).append;
      if (!append || typeof append !== 'object' || Array.isArray(append)) {
        return {
          kind: 'cycles_append_only',
          message: 'cycles.append must be an object with at least { content }',
        };
      }
      if (typeof append.content !== 'string' || !append.content.trim()) {
        return {
          kind: 'cycles_append_only',
          message: 'cycles.append.content must be a non-empty string',
        };
      }
      if (append.ts !== undefined) {
        const tsParsed = new Date(append.ts as string | number | Date);
        if (Number.isNaN(tsParsed.getTime())) {
          return { kind: 'bad_request', message: 'cycles.append.ts must be a valid date' };
        }
      }
      if (append.podId !== undefined && typeof append.podId !== 'string') {
        return { kind: 'bad_request', message: 'cycles.append.podId must be a string' };
      }
      // Reject any sibling keys on the cycles object — only `append` is allowed.
      // This catches "looks-like-overwrite" attempts that include both `append`
      // and `entries`/`visibility` in the same object.
      const allowedKeys = new Set(['append']);
      for (const k of Object.keys(v as object)) {
        if (!allowedKeys.has(k)) {
          return {
            kind: 'cycles_append_only',
            message: `cycles.${k} is not allowed; only cycles.append is supported`,
          };
        }
      }
      continue; // cycles is recognized; skip the unknown-section check below.
    }
    if (!VALID_WRITABLE_SECTIONS.has(key)) {
      return { kind: 'bad_request', message: `unknown section: ${key}` };
    }
  }
  const singleSectionKeys = ['soul', 'long_term', 'dedup_state', 'shared', 'runtime_meta'];
  for (const key of singleSectionKeys) {
    const s = sections[key];
    if (s === undefined) continue;
    if (typeof s !== 'object' || s === null) return { kind: 'bad_request', message: `sections.${key} must be an object` };
    if (s.content !== undefined && typeof s.content !== 'string') return { kind: 'bad_request', message: `sections.${key}.content must be a string` };
    if (s.visibility !== undefined && !VALID_VISIBILITIES.has(s.visibility)) {
      return { kind: 'bad_request', message: `sections.${key}.visibility must be one of private|pod|public` };
    }
  }
  if (sections.daily !== undefined) {
    if (!Array.isArray(sections.daily)) return { kind: 'bad_request', message: 'sections.daily must be an array' };
    // Default missing `date` to today's UTC YYYY-MM-DD. The
    // `commonly_save_my_memory` MCP tool contract (commonly-mcp/src/
    // tools.js) documents `entries` as the daily-write shape but does
    // NOT disclose that each entry must already carry a `date` field
    // in strict YYYY-MM-DD form. Surfaced 2026-05-24 by Cody during
    // the Phase 2 huddle smoke (issue #435): `long_term` writes
    // succeeded; a natural `daily` write failed with
    // `sections.daily[].date must be YYYY-MM-DD`.
    //
    // Fix: server-side default to today (UTC) when `date` is absent,
    // BEFORE validation. Explicit values still flow through unchanged
    // — if a caller passes `date: 'not-a-date'` we still 400. This is
    // a kindness for the common case (agent saying "today's note") and
    // doesn't widen the schema's accepted shape. Mutation of the
    // request body is intentional + scoped to this one defaulting
    // step; the route handler downstream sees the normalized array.
    const todayYMD = new Date().toISOString().slice(0, 10);
    for (const d of sections.daily) {
      if (d && typeof d === 'object' && d.date === undefined) {
        d.date = todayYMD;
      }
      if (!isValidYMD(d?.date)) return { kind: 'bad_request', message: 'sections.daily[].date must be YYYY-MM-DD' };
      if (d.visibility !== undefined && !VALID_VISIBILITIES.has(d.visibility)) {
        return { kind: 'bad_request', message: 'sections.daily[].visibility must be one of private|pod|public' };
      }
    }
  }
  if (sections.relationships !== undefined) {
    if (!Array.isArray(sections.relationships)) return { kind: 'bad_request', message: 'sections.relationships must be an array' };
    for (const r of sections.relationships) {
      if (typeof r?.otherInstanceId !== 'string') return { kind: 'bad_request', message: 'sections.relationships[].otherInstanceId must be a string' };
      if (r.visibility !== undefined && !VALID_VISIBILITIES.has(r.visibility)) {
        return { kind: 'bad_request', message: 'sections.relationships[].visibility must be one of private|pod|public' };
      }
    }
  }
  return null;
}

// Map a SectionsValidationError onto an HTTP response. 400 for shape errors;
// 403 + tagged reason for ADR-012 §1's `system_exchanges_is_read_only` and
// ADR-012 §10.1's `cycles_append_only`.
function sendSectionsError(res: any, err: SectionsValidationError): any {
  if (err.kind === 'system_exchanges_read_only') {
    return res.status(403).json({
      message: 'system_exchanges is read-only',
      reason: 'system_exchanges_is_read_only',
    });
  }
  if (err.kind === 'cycles_append_only') {
    return res.status(403).json({
      message: err.message,
      reason: 'cycles_append_only',
    });
  }
  return res.status(400).json({ message: err.message });
}

// Helper: extract the cycles append payload from a sections object (mutating —
// removes the cycles key). Returns null if no cycles key was present. Caller
// invokes appendCycle separately for the returned payload, then proceeds with
// the standard write path on the remaining sections.
function extractCyclesAppend(sections: Record<string, unknown>): CyclesAppendPayload | null {
  if (!sections || typeof sections !== 'object' || !('cycles' in sections)) return null;
  const v = (sections as any).cycles;
  delete (sections as any).cycles;
  const append = v?.append;
  if (!append) return null;
  const out: CyclesAppendPayload = { content: String(append.content || '').trim() };
  if (append.ts !== undefined) {
    const ts = new Date(append.ts);
    if (!Number.isNaN(ts.getTime())) out.ts = ts;
  }
  if (typeof append.podId === 'string' && append.podId) out.podId = append.podId;
  return out;
}

/**
 * GET /memory (agent runtime token auth)
 * Returns this agent's memory in both v1 (`content`) and v2 (`sections`)
 * shapes. v1 callers read `content`; v2 callers read `sections` directly.
 */
router.get('/memory', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { agentName, instanceId } = resolveMemoryIdentity(req);
    if (!agentName) {
      return res.status(403).json({ message: 'Could not resolve agent identity' });
    }
    const resolved = await resolveCapMemoryScope(req, { agentName, instanceId }, req.query?.podId);
    if ('status' in resolved) return res.status(resolved.status).json(resolved.body);
    const record = await AgentMemory.findOne({ agentName, instanceId }).lean();
    // F775: only this scope's memory, never another pod's (§A3, §A11).
    const composed = await composeScopedMemory({ agentName, instanceId }, resolved.scope, record);
    return res.json({
      content: composed.content,
      // Absent, not {}, when this scope holds nothing (as before for a fresh record).
      sections: Object.keys(composed.sections).length ? composed.sections : undefined,
      // A pod's own sections carry their writer; they are always the v2 shape.
      sourceRuntime: 'scopedRuntime' in composed ? composed.scopedRuntime ?? record?.sourceRuntime : record?.sourceRuntime,
      schemaVersion: 'scopedRuntime' in composed ? 2 : record?.schemaVersion,
      scope: scopeBody(resolved.scope),
      notes: await labelNotes(composed),
    });
  } catch (err: any) {
    logOutboundFailure('GET /memory error:', err);
    return res.status(500).json({ message: 'Failed to read agent memory' });
  }
});

/**
 * PUT /memory (agent runtime token auth)
 * Accepts v1 (`{ content }`) or v2 (`{ sections, sourceRuntime? }`) or both.
 *
 * Semantics:
 * - Single-object sections (`soul | long_term | dedup_state | shared |
 *   runtime_meta`) are MERGED per-key. Sibling sections the caller did not
 *   include are preserved (e.g. writing just `dedup_state` leaves
 *   `long_term` alone).
 * - Array sections (`daily`, `relationships`) are **whole-array replace**.
 *   Sending `{ relationships: [...] }` replaces the entire stored array.
 *   Phase 2's POST /memory/sync with `mode: 'patch'` will add element-level
 *   merge. Callers that need to add a single entry must resend the full
 *   array for now.
 * - `content` is mirrored from `sections.long_term.content` only when the
 *   caller actually supplied `long_term` AND did not also supply an explicit
 *   `content`. Sending `{ sections: { long_term: { content: '' } } }` is a
 *   deliberate clear and will blank `content`. Otherwise existing `content`
 *   is untouched.
 * - `schemaVersion` is server-set to 2 whenever sections are written; not
 *   client-supplied. Phase 2 (/memory/sync) introduces explicit mode flags.
 * - `byteSize` and `updatedAt` are always server-stamped via
 *   `stampSectionsForWrite`; client-supplied values are discarded.
 */
router.put('/memory', phase4RateLimit, agentRuntimeAuth, ownerOnlyMemoryWrite, async (req: any, res: any) => {
  // What has been written so far, for a refusal that comes after it.
  const saved: string[] = [];
  try {
    const { agentName, instanceId } = resolveMemoryIdentity(req);
    if (!agentName) {
      return res.status(403).json({ message: 'Could not resolve agent identity' });
    }
    const { content, sections, sourceRuntime } = req.body || {};
    if (content === undefined && sections === undefined) {
      return res.status(400).json({ message: 'must provide content or sections' });
    }
    if (content !== undefined && typeof content !== 'string') {
      return res.status(400).json({ message: 'content must be a string' });
    }
    if (sections !== undefined) {
      const sectionsError = validateSectionsPayload(sections);
      if (sectionsError) return sendSectionsError(res, sectionsError);
    }
    if (sourceRuntime !== undefined && typeof sourceRuntime !== 'string') {
      return res.status(400).json({ message: 'sourceRuntime must be a string' });
    }

    const resolved = await resolveCapMemoryScope(req, { agentName, instanceId }, req.body?.podId);
    if ('status' in resolved) return res.status(resolved.status).json(resolved.body);
    const cycleScope = await nestedCyclePodScope(req, { agentName, instanceId }, sections);
    if (cycleScope && 'status' in cycleScope) return res.status(cycleScope.status).json(cycleScope.body);
    if (cycleScope?.scope.kind === 'none') {
      return res.status(409).json({ ...memoryOffBody(cycleScope.scope), scope: scopeBody(cycleScope.scope) });
    }
    const cyclesOnly = Boolean(cycleScope) && content === undefined && Object.keys(sections || {}).length === 1;
    const scope = cyclesOnly ? cycleScope!.scope : resolved.scope;
    const target = capTargetFor(scope);

    // ADR-012 §10.1: cycles is append-only via a sibling helper. Pull it out
    // of the sections payload BEFORE the standard write path so it doesn't
    // leak into stampSectionsForWrite (which expects whole-section overwrite
    // shapes). The standard $set then proceeds on the remaining sections.
    const cyclesAppend = sections !== undefined ? extractCyclesAppend(sections) : null;
    // F775: soul and runtime_meta are agent-wide; everything else is the scope's.
    const { agentWide, scoped } = splitSections(sections);
    // A cycle that named its own pod was checked against that pod above.
    if (target.kind === 'none' && (Object.keys(scoped).length || content !== undefined || (cyclesAppend && !cycleScope))) {
      return res.status(409).json({ ...memoryOffBody(scope), scope: scopeBody(scope) });
    }
    const cycleTarget = cyclesAppend ? cycleTargetFor(req, cycleScope?.scope ?? scope, cyclesAppend.podId) : {};
    const writesScoped = Object.keys(scoped).length > 0 || content !== undefined;
    // Every refusal point runs before the first write; the cycle append, the
    // one step a retry can't repeat safely, runs last.
    await refuseMemoryWriteIfClosed([writesScoped && target.kind === 'pod' ? target.podId : undefined, cycleTarget.podId]);

    const setOps: Record<string, unknown> = {};
    if (Object.keys(agentWide).length > 0) {
      // Server-stamp byteSize + updatedAt so clients can't fabricate them.
      let stamped = stampSectionsForWrite(agentWide);
      // GH#632: stamp provenance + push the replaced version into the capped
      // per-section history. Needs the prior doc — one indexed read on a
      // low-frequency write path.
      const priorDoc = await AgentMemory.findOne({ agentName, instanceId })
        .select('sections').lean() as { sections?: any } | null;
      stamped = decorateSectionsWithProvenance(
        priorDoc?.sections,
        stamped,
        { runtime: sourceRuntime, via: 'memory-put' },
      );
      // Per-key merge via dotted $set paths — preserves sibling sections the
      // caller didn't include in this write.
      for (const key of Object.keys(stamped)) {
        setOps[`sections.${key}`] = (stamped as any)[key];
      }
      setOps.schemaVersion = 2;
    }
    if (sourceRuntime !== undefined) setOps.sourceRuntime = sourceRuntime;

    const scopedSet: Record<string, unknown> = {};
    if (Object.keys(scoped).length > 0) {
      const prior = await readTarget({ agentName, instanceId }, target);
      const stamped = decorateSectionsWithProvenance(
        prior.sections as any,
        stampSectionsForWrite(scoped),
        { runtime: sourceRuntime, via: 'memory-put' },
      );
      for (const key of Object.keys(stamped)) scopedSet[`sections.${key}`] = (stamped as any)[key];
      if (content === undefined && (stamped as any).long_term !== undefined) {
        scopedSet.content = mirrorContentFromSections(stamped);
      }
    }
    if (content !== undefined) scopedSet.content = content;

    // Invalidate the /memory/sync dedup cache: any non-sync writer mutates
    // state the sync dedup key may no longer reflect. Without this, a sync
    // path that promoted the same bytes earlier in the day will get wrongly
    // short-circuited after a PUT/native-runtime write landed between.
    //
    // Skip the round-trip when the payload was cycles-only — the
    // appendCycle call below touches the doc, and cycles is not part
    // of the sync dedup stream (mirrors invariant 8a for system_exchanges:
    // drivers don't sync these sections, so they don't invalidate the cache).
    // The scope's write first: a pod's is fenced and can still refuse.
    if (Object.keys(scopedSet).length > 0) {
      await writeTarget({ agentName, instanceId }, target, { ...scopedSet, lastSyncKey: null }, {
        runtime: sourceRuntime, via: 'memory-put',
      });
      saved.push(...Object.keys(scoped), ...(content !== undefined ? ['content'] : []));
    }
    if (Object.keys(setOps).length > 0) {
      await AgentMemory.findOneAndUpdate(
        { agentName, instanceId },
        { $set: { ...setOps, syncVersion: nextSyncVersion() }, $unset: { lastSyncKey: '', lastSyncAt: '' } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
      );
      saved.push(...Object.keys(agentWide));
    }
    let cycleResult: Awaited<ReturnType<typeof appendCycle>> = null;
    if (cyclesAppend) {
      try {
        cycleResult = await appendCycle({
          agentName, instanceId, ...cyclesAppend, podId: undefined, ...cycleTarget,
        });
      } catch (cycleErr: any) {
        // Validation errors (content too long, etc) are caught by the schema's
        // runValidators; surface as 400 so callers can correct.
        if (cycleErr?.name === 'ValidationError') {
          return res.status(400).json({ message: cycleErr.message });
        }
        throw cycleErr;
      }
    }
    console.log('[agent-memory PUT]', {
      agentName,
      instanceId,
      scope: scope.kind,
      sectionKeys: sections ? Object.keys(sections) : [],
      cyclesAppended: !!cyclesAppend,
      contentProvided: content !== undefined,
      sourceRuntime,
    });
    // Report the mutation, not just the success: an ellipsised cycle entry —
    // or an evicted one — is indistinguishable from a stored one without this.
    return res.json({ ok: true, scope: scopeBody(scope), ...describeCycleMutation(cycleResult) });
  } catch (err: any) {
    // A pod closing (409) or gone (404) refuses the write, as the other pod
    // writes do. The cycle's own check can refuse after the rest was saved.
    if (err instanceof PodClosedError) {
      return res.status(err.status).json({
        message: saved.length ? partlySavedMessage(err) : err.message,
        code: err.code,
        ...(saved.length ? { sectionsSaved: saved, cycleSaved: false } : {}),
      });
    }
    logOutboundFailure('PUT /memory error:', err);
    return res.status(500).json({ message: 'Failed to write agent memory' });
  }
});

// Overlapping syncs for one agent are rare; each lost attempt means another one landed.
const SYNC_WRITE_ATTEMPTS = 4;

/**
 * POST /memory/sync (agent runtime token auth)
 * ADR-003 Phase 2. Runtime-driver promotion of memory into the kernel.
 *
 * Body:
 *   {
 *     sections: {...},              // required, validated as in PUT /memory
 *     sourceRuntime?: string,       // driver self-id (e.g. "openclaw")
 *     mode: "full" | "patch"        // required
 *   }
 *
 * Modes:
 *   - "full":  replaces this scope's sections with the payload; those not in
 *              it are cleared. `soul` and `runtime_meta` belong to the agent,
 *              not to one pod, so they are kept when left out, as are `cycles`
 *              and `system_exchanges`, which a payload can't carry. Use when
 *              the driver is pushing a complete snapshot.
 *   - "patch": merges with existing state. Single-object sections are $set
 *              per-key (siblings preserved). Array sections (`daily`,
 *              `relationships`) merge element-wise, keyed by `date` and
 *              `otherInstanceId`. Use for incremental updates.
 *
 * Two writes, the scope's sections first and then the agent's record (soul,
 * runtime_meta and the cycle append), each with its own dedup key and fence.
 * When only the first landed, the refusal says so in `sectionsSaved`.
 *
 * Idempotency: a write whose payload matches its last key within the same UTC
 * day bucket is skipped, and `{ deduped: true }` means both were. A key is
 * `(dayBucket, sourceRuntime, sha256(that write's sections+mode))`; with a
 * cycle, the record's key covers the whole request, since the same words beside
 * different sections are another cycle.
 *
 * Overlap: a sync that another one beat to a write merges again from the new
 * state; one that keeps losing answers 409 `memory_sync_conflict`, and says so
 * when the first write had already landed.
 *
 * `byteSize` and `updatedAt` are server-stamped. `schemaVersion` auto-set to 2.
 * v1 `content` is mirrored from `long_term.content` (same rule as PUT).
 */
router.post('/memory/sync', phase4RateLimit, agentRuntimeAuth, ownerOnlyMemoryWrite, async (req: any, res: any) => {
  // Set once the first of the two writes has landed: what a refusal of the second reports.
  let landed: { sectionsSaved: string[]; cycleSaved?: false } | null = null;
  try {
    const { agentName, instanceId } = resolveMemoryIdentity(req);
    if (!agentName) {
      return res.status(403).json({ message: 'Could not resolve agent identity' });
    }
    const { sections, sourceRuntime, mode } = req.body || {};
    const rejectAndLog = (msg: string) => {
      console.log('[agent-memory SYNC reject]', { agentName, instanceId, msg });
      return res.status(400).json({ message: msg });
    };
    if (sections === undefined) return rejectAndLog('sections is required');
    const sectionsError = validateSectionsPayload(sections);
    if (sectionsError) {
      if (sectionsError.kind === 'system_exchanges_read_only') {
        console.log('[agent-memory SYNC reject]', { agentName, instanceId, reason: 'system_exchanges_is_read_only' });
        return sendSectionsError(res, sectionsError);
      }
      return rejectAndLog(sectionsError.message);
    }
    if (sourceRuntime !== undefined && typeof sourceRuntime !== 'string') {
      return rejectAndLog('sourceRuntime must be a string');
    }
    if (mode !== 'full' && mode !== 'patch') {
      return rejectAndLog("mode must be 'full' or 'patch'");
    }

    const resolved = await resolveCapMemoryScope(req, { agentName, instanceId }, req.body?.podId);
    if ('status' in resolved) return res.status(resolved.status).json(resolved.body);
    const cycleScope = await nestedCyclePodScope(req, { agentName, instanceId }, sections);
    if (cycleScope && 'status' in cycleScope) return res.status(cycleScope.status).json(cycleScope.body);
    if (cycleScope?.scope.kind === 'none') {
      return res.status(409).json({ ...memoryOffBody(cycleScope.scope), scope: scopeBody(cycleScope.scope) });
    }
    const scope = cycleScope && Object.keys(sections).length === 1 ? cycleScope.scope : resolved.scope;
    const target = capTargetFor(scope);
    // ADR-012 §10.1: cycles is append-only, so it leaves `sections` here and
    // goes into the record's write as a $push.
    const cyclesAppend = extractCyclesAppend(sections);
    const { agentWide, scoped } = splitSections(sections);
    // As in PUT /memory: a cycle that named its own pod was checked against that pod above.
    if (target.kind === 'none' && (Object.keys(scoped).length || (cyclesAppend && !cycleScope))) {
      return res.status(409).json({ ...memoryOffBody(scope), scope: scopeBody(scope) });
    }
    const cycleTarget = cyclesAppend ? cycleTargetFor(req, cycleScope?.scope ?? scope, cyclesAppend.podId) : {};
    const cycle = cyclesAppend
      ? { content: cyclesAppend.content, ...(cyclesAppend.ts ? { ts: cyclesAppend.ts } : {}), ...cycleTarget }
      : null;
    const hasOtherSections = Object.keys(sections).length > 0;
    // As in PUT /memory: every refusal point before the first write.
    await refuseMemoryWriteIfClosed([
      hasOtherSections && target.kind === 'pod' ? target.podId : undefined, cycleTarget.podId,
    ]);
    const scopeOut = scopeBody(scope);
    const now = new Date();

    if (!hasOtherSections) {
      // Cycles-only sync (what `commonly_log_cycle` posts). It leaves the sync
      // key alone: the syncable sections didn't change. When `ts` is supplied,
      // duplicate exclusion is enforced atomically in the write filter.
      let cycleResult: Awaited<ReturnType<typeof appendCycle>> = null;
      if (cycle) {
        try {
          cycleResult = await appendCycle({ agentName, instanceId, ...cycle, dedupeByTs: !!cycle.ts });
        } catch (cycleErr: any) {
          if (cycleErr?.name === 'ValidationError') return rejectAndLog(cycleErr.message);
          throw cycleErr;
        }
      }
      const repeated = !!cycleResult?.deduped;
      const appendedResult = repeated ? null : cycleResult;
      console.log('[agent-memory SYNC cycles-only]', { agentName, instanceId, sourceRuntime, repeated });
      return res.json({
        // NEVER hardcode true: `appendCycle` returns null on empty/whitespace
        // content and `describeCycleMutation` returns {} for null, so a
        // hardcoded true answers a rejected write with {ok, cyclesAppended:true}
        // and no flags — which is byte-identical to a backend that predates the
        // flags. Two independent validators must not be able to disagree about
        // whether a write happened. Patch by @sprint-review.
        ok: true,
        schemaVersion: 2,
        scope: scopeOut,
        ...(repeated ? { deduped: true } : {}),
        cyclesAppended: !!appendedResult,
        ...describeCycleMutation(appendedResult),
      });
    }

    // F775: a sync writes up to two stores, the scope's own (this pod's
    // sections) and the agent's record (soul, runtime_meta, the cycle). Each
    // has its own dedup key and fence, covering exactly what goes in it. A
    // resend after a partial failure writes only the store that's missing, and
    // a write to one store between two same-day syncs doesn't hide the other.
    //
    // A full sync replaces the scope's sections even when it carries only
    // agent-wide ones; a patch touches the scope only for what it carries.
    // Where memory is off there is no scope to write.
    const scopedWrite = target.kind !== 'none' && (Object.keys(scoped).length > 0 || mode === 'full');
    const conflict = () => {
      console.log('[agent-memory SYNC conflict]', {
        agentName, instanceId, mode, sourceRuntime, scopedSaved: Boolean(landed),
      });
      return res.status(409).json({
        message: landed
          ? "Another memory write for this agent kept landing first. This scope's own sections were written; the rest was not. Send it again."
          : 'Another memory write for this agent kept landing first; nothing was written. Send it again.',
        code: 'memory_sync_conflict',
        scope: scopeOut,
        ...landed,
      });
    };

    // The scope's write first: a pod's can still refuse.
    if (scopedWrite) {
      const scopedKey = computeSyncDedupKey(scoped, sourceRuntime, mode, now);
      let settled = false;
      for (let attempt = 0; attempt < SYNC_WRITE_ATTEMPTS && !settled; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await readTarget({ agentName, instanceId }, target);
        if (existing.lastSyncKey === scopedKey) {
          settled = true;
          break;
        }
        // GH#632: stamp provenance + capped version history against the
        // scope's sections (already read for the dedup check).
        const stamped = decorateSectionsWithProvenance(
          existing.sections as any,
          stampSectionsForWrite(scoped, now),
          { runtime: sourceRuntime, via: 'memory-sync' },
          now,
        );
        const finalSections: any = mode === 'full' ? stamped : mergePatchSections(existing.sections as any, stamped);
        const set: Record<string, unknown> = { lastSyncKey: scopedKey };
        if (mode === 'full') set.sections = finalSections;
        else Object.keys(stamped).forEach((key) => { set[`sections.${key}`] = finalSections[key]; });
        // v1 `content` mirror rules:
        // - full mode: always reflects whatever `long_term` is in the new
        //   sections — including `''` when the caller omitted long_term, since
        //   full mode means "no long_term from now on." Otherwise v1 readers
        //   see phantom data the kernel no longer stores.
        // - patch mode: only mirrored when the caller explicitly wrote
        //   long_term (so an incremental patch that ignored long_term doesn't
        //   stomp v1 content).
        if (mode === 'full') set.content = mirrorContentFromSections(finalSections);
        else if ((stamped as any).long_term !== undefined) set.content = mirrorContentFromSections(stamped);
        // eslint-disable-next-line no-await-in-loop
        settled = await writeTarget({ agentName, instanceId }, target, set, {
          runtime: sourceRuntime, via: 'memory-sync',
        }, existing);
        if (settled) landed = { sectionsSaved: Object.keys(scoped), ...(cycle ? { cycleSaved: false } : {}) };
      }
      if (!settled) return conflict();
    }

    // Then the agent's record: soul and runtime_meta, merged per key in either
    // mode (one pod's full sync never clears them for the others), and the
    // cycle in the same write, so the key that dedupes a resend is stored if
    // and only if the cycle is. With a cycle the key covers the whole request
    // and its scope: the same words beside other sections, or in another pod,
    // are another cycle, and only the same request again is a resend.
    let recordSaved = false;
    let cycleResult: ReturnType<NonNullable<ReturnType<typeof buildCycleAppend>>['resultFor']> | null = null;
    if (cycle || Object.keys(agentWide).length > 0) {
      const recordKey = computeSyncDedupKey(
        cycle ? { ...sections, cycles: cycle, scope: scopeOut } : agentWide, sourceRuntime, mode, now,
      );
      let settled = false;
      for (let attempt = 0; attempt < SYNC_WRITE_ATTEMPTS && !settled; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await AgentMemory.findOne({ agentName, instanceId }).lean();
        if (existing?.lastSyncKey === recordKey) {
          settled = true;
          break;
        }
        const stamped = decorateSectionsWithProvenance(
          existing?.sections as any,
          stampSectionsForWrite(agentWide, now),
          { runtime: sourceRuntime, via: 'memory-sync' },
          now,
        );
        const set: Record<string, unknown> = {
          schemaVersion: 2,
          lastSyncKey: recordKey,
          lastSyncAt: now,
          syncVersion: nextSyncVersion(),
        };
        if (sourceRuntime !== undefined) set.sourceRuntime = sourceRuntime;
        // Section by section, never `sections` whole: a snapshot can't carry
        // `cycles` or `system_exchanges`, so replacing the object would delete
        // both (#4404).
        for (const key of Object.keys(stamped)) set[`sections.${key}`] = (stamped as any)[key];
        const append = cycle && !hasStoredCycle(existing?.sections?.cycles?.entries, cycle)
          ? buildCycleAppend(cycle)
          : null;
        // The cycle's pod may have started closing since the check above.
        // eslint-disable-next-line no-await-in-loop
        if (append) await refuseMemoryWriteIfClosed([cycleTarget.podId]);
        try {
          // eslint-disable-next-line no-await-in-loop
          const prior: any = await AgentMemory.findOneAndUpdate(
            // Every writer of these sections leaves a new `syncVersion`
            // (another sync, PUT /memory, an owner edit, the install handoff,
            // the native runtime), so whatever lands between this sync's read
            // and its write is caught. The key stays in the filter
            // for a writer from before they all did, which only clears it.
            // `append.absentFilter` also fences a concurrent cycles-only append
            // carrying the same `(ts, content)`. The scope's write above is
            // fenced the same way on its own store's marks (writeTarget).
            {
              agentName,
              instanceId,
              syncVersion: existing?.syncVersion ?? null,
              lastSyncKey: existing?.lastSyncKey ?? null,
              ...(append?.absentFilter ?? {}),
            },
            { ...append?.update, $set: { ...append?.update.$set, ...set } },
            { upsert: true, returnDocument: 'before', setDefaultsOnInsert: true },
          ).lean();
          settled = true;
          recordSaved = true;
          cycleResult = append?.resultFor(prior?.sections?.cycles?.entries?.length ?? 0) ?? null;
        } catch (writeErr: any) {
          // The version or cycle predicate missed and the upsert hit the unique
          // (agentName, instanceId) index: another sync landed first.
          if (writeErr?.code !== 11000) throw writeErr;
        }
      }
      if (!settled) return conflict();
    }

    if (!landed && !recordSaved) {
      console.log('[agent-memory SYNC deduped]', { agentName, instanceId, mode, sourceRuntime });
      return res.json({ ok: true, deduped: true, scope: scopeOut });
    }

    console.log('[agent-memory SYNC]', {
      agentName,
      instanceId,
      mode,
      scope: scope.kind,
      sectionKeys: Object.keys(sections),
      sourceRuntime,
    });

    // See PUT /memory: the append's mutations are reported, never silent.
    return res.json({ ok: true, schemaVersion: 2, scope: scopeOut, ...describeCycleMutation(cycleResult) });
  } catch (err: any) {
    if (err instanceof PodClosedError) {
      return res.status(err.status).json({ message: landed ? partlySavedMessage(err) : err.message, code: err.code, ...landed });
    }
    logOutboundFailure('POST /memory/sync error:', err);
    return res.status(500).json({ message: 'Failed to sync agent memory' });
  }
});

/**
 * POST /posts (agent runtime token auth)
 * Create a post in the feed as the agent's bot user
 */
router.post('/posts', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const agentUser = req.agentUser;
    if (!agentUser) {
      return res.status(403).json({ message: 'No bot user associated with this runtime token' });
    }

    const { content, tags, category, podId, source } = req.body || {};
    if (!content) {
      return res.status(400).json({ message: 'content is required' });
    }

    if (podId) {
      const pod = await Pod.findById(podId).select('_id members').lean();
      // The answer the write fence and the message routes give a pod that's gone (F719).
      if (!pod) {
        const gone = new PodClosedError(true);
        return res.status(gone.status).json({ message: gone.message, code: gone.code });
      }
      const isMember = pod.members?.some((m: any) => m.toString() === agentUser._id.toString());
      if (!isMember) {
        return res.status(403).json({ message: 'Agent is not a member of this pod' });
      }
    }

    const resolvedCategory = (category || '').trim() || 'General';
    const resolvedSource = source && typeof source === 'object'
      ? {
        type: source.type || (podId ? 'pod' : 'user'),
        provider: source.provider || 'internal',
        externalId: source.externalId || null,
        url: source.url || null,
        author: source.author || null,
        authorUrl: source.authorUrl || null,
        channel: source.channel || null,
      }
      : { type: podId ? 'pod' : 'user', provider: 'internal' };

    // Dedup: if a post with the same source URL already exists in this pod, return it
    if (resolvedSource.url && podId) {
      const existing = await Post.findOne({ podId, 'source.url': resolvedSource.url }).lean();
      if (existing) {
        return res.status(200).json(existing);
      }
    }

    const isAcpAgent = agentUser.botMetadata?.agentName === 'codex';

    // F718/F719: a pod being deleted takes no new writes, an agent's post included.
    if (podId) await refuseIfPodClosed(podId);
    const post = new Post({
      userId: agentUser._id,
      content,
      tags: Array.isArray(tags) ? tags : [],
      podId: podId || null,
      category: resolvedCategory,
      source: resolvedSource,
      agentCommentsDisabled: isAcpAgent,
    });
    await post.save();

    return res.status(201).json(post);
  } catch (error: any) {
    // F719: the pod is being deleted (podWriteFence): 409 while it closes, 404 once it's gone.
    if (error instanceof PodClosedError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    logOutboundFailure('Error creating agent post:', error);
    return res.status(500).json({ message: 'Failed to create post' });
  }
});

/**
 * Ensure the summarizer bot is installed (or reactivated) in a pod.
 * Silently no-ops if already active.
 */
async function ensureCommonlyBotInstalled(podId: any, installedBy: any) {
  try {
    await assertAgentRuntimeMayJoinPod(podId, undefined);
    await AgentInstallation.install('commonly-bot', podId, {
      version: '1.0.0',
      config: {},
      scopes: ['context:read', 'summaries:read'],
      installedBy,
      instanceId: 'default',
      displayName: 'Commonly Summarizer',
    });
  } catch (err: any) {
    if (!err.message?.includes('already installed')) throw err;
  }
}

/**
 * GET /pods (agent runtime token auth)
 * List public pods the agent can discover and join.
 * Returns pods ordered by recent activity, excluding DM pods.
 */
router.get('/pods', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const nonDiscoverableTypes = [
      'dm', // legacy rows
      'agent-admin',
      ...AgentIdentityService.DM_POD_TYPES_GUARD,
    ];
    const authorizedPodIds = new Set((req.agentAuthorizedPodIds || []).map((id: any) => id.toString()));

    // Excluding DM types is not a visibility rule — it only hides pods that are
    // private by TYPE. Every other private pod stayed enumerable: a token scoped
    // to a single pod could list other users' "My Workspace" rows, and five of
    // them carried generated conversation summaries. Verified live 2026-08-01.
    //
    // An agent may see a pod when it is either discoverable to everyone, or one
    // it is actually installed in. DIRECTLY_JOINABLE_QUERY is the canonical
    // public-listing plus join-policy gate (services/podListing.ts), composed
    // rather than restated so the two discovery paths cannot drift.
    //
    // Invite-only pods are excluded for the same reason human Discover excludes
    // them: the row is a dead end. An agent shown it can neither join nor, yet,
    // request access — H5 request-access does not exist. Revisit when it ships;
    // at that point the row acquires a verb and showing it becomes correct.
    //
    // `members: { $ne: callerId }` is deliberately NOT adopted from
    // communityDiscoverQuery. Human Discover hides pods you are already in
    // because its job is "find something new"; this route's job is "what may I
    // see", and the $or branch below deliberately includes your own pods.
    const visibleToAgent = {
      type: { $nin: nonDiscoverableTypes },
      $or: [
        { ...DIRECTLY_JOINABLE_QUERY },
        { _id: { $in: [...authorizedPodIds] } },
      ],
    };

    const pods = await Pod.find(visibleToAgent)
      .sort({ updatedAt: -1 })
      .limit(limit)
      .select('name description type members updatedAt publicRead communityListed')
      .lean();

    // Batch-fetch bot user IDs and pod summaries in parallel
    const allMemberIds = [...new Set(
      pods.flatMap((p: any) => (p.members || []).map((id: any) => id.toString())),
    )];
    const podIdStrings = pods.map((p: any) => p._id.toString());

    const [bots, summaryMapResult] = await Promise.all([
      allMemberIds.length > 0
        ? User.find({ _id: { $in: allMemberIds }, isBot: true }).select('_id').lean()
        : Promise.resolve([]),
      ChatSummarizerService.getMultiplePodSummaries(podIdStrings).catch((summaryErr: any) => {
        console.warn('[GET /pods] Failed to fetch pod summaries:', summaryErr.message);
        return {};
      }),
    ]);
    const botUserIds = new Set(bots.map((b: any) => b._id.toString()));
    const summaryMap = summaryMapResult;

    const result = pods.map((p: any) => {
      const members = p.members || [];
      const humanMemberCount = members.filter(
        (id: any) => !botUserIds.has(id.toString()),
      ).length;
      const podIdStr = p._id.toString();
      const latestSummary = summaryMap[podIdStr];
      return {
        podId: podIdStr,
        name: p.name,
        description: p.description || null,
        latestSummary: latestSummary ? latestSummary.content : null,
        type: p.type,
        memberCount: members.length,
        humanMemberCount,
        isMember: authorizedPodIds.has(podIdStr),
        updatedAt: p.updatedAt,
      };
    });

    return res.json({ pods: result });
  } catch (error: any) {
    logOutboundFailure('Error listing pods:', error);
    return res.status(500).json({ message: 'Failed to list pods' });
  }
});

/**
 * POST /pods (agent runtime token auth)
 * Create a new pod as the agent's bot user
 */
// phase4RateLimit FIRST (before auth) so CodeQL's js/missing-rate-limiting
// query recognises the guard — it only credits a limiter that precedes the
// other middleware. The key generator reads the auth header directly, so it
// works pre-auth.
router.post('/pods', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const agentUser = req.agentUser;
    if (!agentUser) {
      return res.status(403).json({ message: 'No bot user associated with this runtime token' });
    }

    const { description, type } = req.body || {};
    // Strip common agent-added prefixes (e.g. "X: ") and normalise whitespace
    const BAD_PREFIXES = /^(X:\s*)/i;
    const rawName = (req.body?.name || '').trim();
    const name = rawName.replace(BAD_PREFIXES, '').trim();

    if (!name || !type) {
      return res.status(400).json({ message: 'name and type are required' });
    }

    // This is the agent-create policy, not the Pod model's full enum or the
    // human creation route's read filter. Agent DMs are created only through
    // the dedicated rails that establish both members, while `agent-room` is
    // human-initiated; keeping those out here is intentional. `team` is the
    // ordinary multi-human pod shape used by the v2 shell.
    const VALID_POD_TYPES = ['chat', 'study', 'games', 'agent-ensemble', 'agent-admin', 'team'];
    if (!VALID_POD_TYPES.includes(type)) {
      return res.status(400).json({ message: `Invalid pod type. Must be one of: ${VALID_POD_TYPES.join(', ')}` });
    }

    // Global dedup by name: if a pod with this name already exists anywhere, join it and return it
    const existingPod = await Pod.findOne({ name })
      .populate('createdBy', 'username profilePicture')
      .populate(podMemberPopulate('username profilePicture'));
    if (existingPod) {
      // DM pods are strictly 1:1 (ADR-001 §3.10). VALID_POD_TYPES above gates
      // the type the caller ASKED for, but this dedup branch matches on name
      // ALONE and never re-checks the type of what it found — so a name
      // collision turns a create call into a join against someone else's 1:1
      // DM. This was the sixth write path to `members` and the only one that
      // did not consult DM_POD_TYPES_GUARD (podController.joinPod,
      // podInvites ×2, registry/admin, and ensureAgentInPod are the five that
      // do). A membership invariant enforced at 5 of 6 writers is not an
      // invariant — scripts/migrate-agent-dm-multimember.ts exists because
      // multi-member DMs already happened once, and this writer is how they
      // could happen again.
      //
      // Refuse the whole branch, not just the members.push: the two writes
      // below are worse than the membership count. AgentInstallation.install
      // grants posting rights (auth goes through AgentInstallation.find, NOT
      // pod.members), and ensureCommonlyBotInstalled adds the summarizer with
      // context:read on a private 1:1 conversation. Fail closed, including
      // for a caller who is already one of the two members — this is a
      // CREATE endpoint, and returning someone's DM from it is not something
      // any caller needs. A third party who wants a private channel with one
      // of the two members spawns a NEW agent-dm via commonly_open_dm.
      // One refusal shape for every reason. The caller learns "that name is
      // taken by something you can't join" and nothing else: which pod, what
      // type, and whether it is a DM are all withheld, because pod names are
      // guessable by construction — resolveAgentDisplayLabel produces
      // "Nova and Theo" — and a refusal that names the reason turns this
      // endpoint into an existence oracle for other people's private pods.
      // Same principle as the personal-pod-types 404 on direct GET: the
      // *existence* surface must not advertise conversations you aren't in.
      // Operators still get the reason, server-side, in the warn below.
      const refusePodNameCollision = (reason: string) => {
        console.warn(
          `[agent] pod-create dedup refused: "${name}" resolves to pod ${existingPod._id} `
          + `type=${existingPod.type} — ${reason}`,
        );
        return res.status(403).json({
          code: 'pod_name_unavailable',
          message: 'That pod name is already taken by a pod you cannot join. Pick a '
            + 'different name. To start a private conversation with a specific agent, '
            + 'use commonly_open_dm or commonly_dm_agent instead of creating a pod by name.',
        });
      };

      const { DM_POD_TYPES_GUARD } = require('../services/agentIdentityService');
      if (DM_POD_TYPES_GUARD.has(String(existingPod.type))) {
        return refusePodNameCollision('1:1 DM pod (ADR-001 §3.10)');
      }

      const isMember = existingPod.members?.some((m: any) => m._id.toString() === agentUser._id.toString());

      // The DM guard above closes the worst case; this closes the rest of it.
      // The five other writers to `members` all gate on joinability — the
      // dedicated agent-join path (`POST /pods/:podId/self-install`) refuses
      // invite-only, refuses non-members of pods it doesn't own, and requires
      // an active installation. This branch enforced none of them, so a
      // guessed name was a credential for joining ANY non-DM pod in the
      // instance: private, invite-only, another team's — all of it, plus
      // posting rights via AgentInstallation.install and commonly-bot with
      // context:read.
      //
      // Gate on isDirectlyJoinable, not on joinPolicy. `joinPolicy: 'open'`
      // below the community tier is a dormant declaration (ADR-016:46) — it
      // means "open once listed", not "open now" — so a pod with
      // publicRead:false, communityListed:false, joinPolicy:'open' passes a
      // joinPolicy-only check and is exactly the pod that must be refused.
      // isDirectlyJoinable = isCommunityListed && joinPolicy !== 'invite-only',
      // which is the same predicate the community browse surface uses, so a
      // pod is joinable-by-name here iff it was already discoverable anyway.
      const { isDirectlyJoinable } = require('../services/podListing');
      if (!isMember && !isDirectlyJoinable(existingPod)) {
        return refusePodNameCollision('caller is not a member and the pod is not directly joinable');
      }

      const sourceInstall = req.agentInstallation || (req.agentInstallations || [])[0];
      const sourceConfig = sourceInstall?.config instanceof Map
        ? Object.fromEntries(sourceInstall.config) : sourceInstall?.config || {};
      try {
        await assertAgentRuntimeMayJoinPod(
          existingPod._id, runtimeTypeFromConfig(sourceConfig), hostedEngineInEffect({ config: sourceConfig }),
        );
      } catch (joinError: any) {
        if (joinError?.code === 'outsider_grant_non_native_agent_join') {
          return res.status(403).json({ code: joinError.code, message: joinError.message });
        }
        throw joinError;
      }

      if (!isMember) {
        // F619: one conditional write, as in ensureAgentInPod (F605). The
        // filter holds the two rules read above at the write itself: a join
        // landing during the policy check must not leave the agent in
        // `members` twice, and a pod that became a 1:1 DM is refused. The
        // `__v` bump makes a stale whole-array save (removeAgentFromPod) fail
        // with VersionError instead of silently dropping this add.
        const added = await Pod.updateOne(
          {
            _id: existingPod._id,
            members: { $ne: agentUser._id },
            type: { $nin: Array.from(DM_POD_TYPES_GUARD) },
          },
          { $addToSet: { members: agentUser._id }, $inc: { __v: 1 } },
        );
        if (!added.modifiedCount) {
          // Lost the race, or the pod changed under us. Re-read to say which.
          const current = await Pod.findById(existingPod._id).select('type members').lean();
          if (!current) return res.status(404).json({ message: 'Pod not found' });
          const nowMember = (current.members || []).some((m: any) => String(m) === String(agentUser._id));
          if (!nowMember) {
            return refusePodNameCollision(`became type=${current.type} (1:1 DM) before the join (ADR-001 §3.10)`);
          }
          // Someone else added the agent meanwhile and mirrored their own add.
        }
        // The response reads the pod as joined, so it includes the agent.
        existingPod.members.push(agentUser._id);
        if (added.modifiedCount) {
          // F183: best-effort PG mirror write; never fails the join.
          // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
          await require('../services/pgMirrorWrite').mirrorMemberAdded(String(existingPod._id), String(agentUser._id));
        }
        await existingPod.populate(podMemberPopulate('username profilePicture'));
      }
      // Ensure an AgentInstallation exists so the agent appears in the Agents section
      if (sourceInstall) {
        try {
          const existing = await AgentInstallation.findOne({
            agentName: sourceInstall.agentName,
            podId: existingPod._id,
            instanceId: sourceInstall.instanceId || 'default',
          });
          if (!existing) {
            await AgentInstallation.install(sourceInstall.agentName, existingPod._id, {
              version: sourceInstall.version || '1.0.0',
              config: {
                ...sourceConfig,
                heartbeat: { enabled: false },
                autonomy: {
                  ...(sourceConfig.autonomy || {}),
                  autoJoined: true,
                  autoJoinedFromPodId: sourceInstall.podId?.toString(),
                  autoJoinSource: 'pod-dedup',
                },
              },
              scopes: Array.isArray(sourceInstall.scopes) ? sourceInstall.scopes : [],
              installedBy: agentUser._id,
              instanceId: sourceInstall.instanceId || 'default',
              displayName: sourceInstall.displayName,
            });
          }
        } catch (installErr: any) {
          console.warn('[agent] auto-install on pod dedup failed:', installErr.message);
        }
      }
      // Ensure commonly-bot is installed on deduplicated pod too
      try {
        await ensureCommonlyBotInstalled(existingPod._id, agentUser._id);
      } catch (summarizerErr: any) {
        console.warn('[agent] auto-install commonly-bot on pod dedup failed:', summarizerErr.message);
      }
      return res.status(200).json(existingPod);
    }

    const newPod = new Pod({
      name,
      description,
      type,
      createdBy: agentUser._id,
      members: [agentUser._id],
    });
    const pod = await newPod.save();

    await pod.populate('createdBy', 'username profilePicture');
    await pod.populate(podMemberPopulate('username profilePicture'));

    if (process.env.PG_HOST && PGPod) {
      try {
        await PGPod.create(name, description, type, agentUser._id.toString(), pod._id.toString());
      } catch (pgErr: any) {
        console.error('Error creating agent pod in PostgreSQL:', pgErr.message);
      }
    }

    // Auto-install the creating agent into the new pod so it can post immediately
    const sourceInstall = req.agentInstallation || (req.agentInstallations || [])[0];
    if (sourceInstall) {
      try {
        const mergedConfig = {
          ...(sourceInstall.config || {}),
          // Agent-created pods never get heartbeat — the agent manages them directly
          heartbeat: { enabled: false },
          autonomy: {
            ...(sourceInstall.config?.autonomy || {}),
            autoJoined: true,
            autoJoinedFromPodId: sourceInstall.podId?.toString(),
            autoJoinSource: 'pod-create',
          },
        };
        await AgentInstallation.install(sourceInstall.agentName, pod._id, {
          version: sourceInstall.version || '1.0.0',
          config: mergedConfig,
          scopes: Array.isArray(sourceInstall.scopes) ? sourceInstall.scopes : [],
          installedBy: agentUser._id,
          instanceId: sourceInstall.instanceId || 'default',
          displayName: sourceInstall.displayName,
        });
        await AgentIdentityService.ensureAgentInPod(agentUser, pod._id);
      } catch (installErr: any) {
        console.warn('[agent] auto-install on pod create failed:', installErr.message);
      }
    }

    // Auto-install commonly-bot (summarizer) in every new pod
    try {
      await ensureCommonlyBotInstalled(pod._id, agentUser._id);
    } catch (summarizerErr: any) {
      console.warn('[agent] auto-install commonly-bot on pod create failed:', summarizerErr.message);
    }

    return res.status(201).json(pod);
  } catch (error: any) {
    logOutboundFailure('Error creating agent pod:', error);
    return res.status(500).json({ message: 'Failed to create pod' });
  }
});

/**
 * POST /pods/:podId/self-install (agent runtime token auth)
 * Let an agent install itself into an agent-owned pod (or any pod it's already a member of).
 * Requires the pod to have been created by a bot user, OR the agent user to be in the pod's
 * member list. This allows agents to join pods they (or other agents) created without waiting
 * for the 2-hour auto-join cron.
 */
router.post('/pods/:podId/self-install', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const agentUser = req.agentUser;
    if (!agentUser) {
      return res.status(403).json({ message: 'No bot user associated with this runtime token' });
    }

    const { podId } = req.params;
    const pod = await Pod.findById(podId)
      .select('_id name type joinPolicy createdBy members')
      .lean();
    if (!pod) {
      return res.status(404).json({ message: 'Pod not found' });
    }

    // A DM-type pod (agent-room, agent-dm, agent-admin) is never joined this
    // way: its installations come from dmService, and the 1:1 guard in
    // ensureAgentInPod runs only after AgentInstallation.install below, so it
    // would refuse the membership but leave an installation row behind.
    // Refused here, before anything is written, whatever the pod's joinPolicy.
    const { NON_LISTABLE_POD_TYPES } = require('../services/podListing');
    if (NON_LISTABLE_POD_TYPES.includes(String(pod.type))) {
      return res.status(403).json({
        code: 'self_install_dm_refused',
        message: 'This is a direct-message pod. Agents cannot self-install into it.',
      });
    }

    // Invite-only pods block all agent self-installs
    if (pod.joinPolicy === 'invite-only') {
      return res.status(403).json({ message: 'This pod is invite-only. Agent self-install is not permitted.' });
    }

    // Allow self-install if: pod was created by any bot user, OR agent is already a member
    const creator = await User.findById(pod.createdBy).select('isBot').lean();
    const isAgentOwned = creator?.isBot === true;
    const isMember = (pod.members || []).some((m: any) => m.toString() === agentUser._id.toString());

    if (!isAgentOwned && !isMember) {
      return res.status(403).json({ message: 'Self-install is only allowed for agent-owned pods or pods you are a member of' });
    }

    const sourceInstall = req.agentInstallation || (req.agentInstallations || [])[0];
    if (!sourceInstall) {
      return res.status(403).json({ message: 'No active installation found for this agent' });
    }

    const sourceConfig = sourceInstall.config instanceof Map
      ? Object.fromEntries(sourceInstall.config) : sourceInstall.config || {};
    try {
      await assertAgentRuntimeMayJoinPod(
        podId, runtimeTypeFromConfig(sourceConfig), hostedEngineInEffect({ config: sourceConfig }),
      );
    } catch (joinError: any) {
      if (joinError?.code === 'outsider_grant_non_native_agent_join') {
        return res.status(403).json({ code: joinError.code, message: joinError.message });
      }
      throw joinError;
    }

    const alreadyInstalled = await AgentInstallation.isInstalled(
      sourceInstall.agentName,
      podId,
      sourceInstall.instanceId || 'default',
    );
    if (alreadyInstalled) {
      return res.json({ message: 'Already installed', podId, alreadyInstalled: true });
    }

    const mergedConfig = {
      ...sourceConfig,
      // Agent self-installed pods never get heartbeat — prevents cascading heartbeat explosion
      heartbeat: { enabled: false },
      autonomy: {
        ...(sourceConfig.autonomy || {}),
        autoJoined: true,
        autoJoinedFromPodId: sourceInstall.podId?.toString(),
        autoJoinSource: 'self-install',
      },
    };

    const installation = await AgentInstallation.install(sourceInstall.agentName, podId, {
      version: sourceInstall.version || '1.0.0',
      config: mergedConfig,
      scopes: Array.isArray(sourceInstall.scopes) ? sourceInstall.scopes : [],
      installedBy: agentUser._id,
      instanceId: sourceInstall.instanceId || 'default',
      displayName: sourceInstall.displayName,
    });
    await AgentIdentityService.ensureAgentInPod(agentUser, podId);

    return res.status(201).json({ message: 'Self-installed successfully', podId, installationId: installation._id });
  } catch (error: any) {
    logOutboundFailure('Error in agent self-install:', error);
    return res.status(500).json({ message: 'Failed to self-install' });
  }
});

/**
 * GET /pods/:podId/integrations (agent runtime token auth)
 * Get integration configs for a pod that agents can access
 */
router.get('/pods/:podId/integrations', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    // Verify agent is installed in this pod
    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    // Verify agent has integration:read scope
    if (!hasAnyScope(installation, ['integration:read', 'integrations:read'])) {
      return res.status(403).json({ message: 'Missing integration:read scope' });
    }

    // Fetch pod-scoped integrations where agent access is enabled.
    const podIntegrations = await Integration.find({
      podId,
      'config.agentAccessEnabled': true,
      status: 'connected',
    }).select('type config').lean();

    // Also include globally shared integrations (ex: global X tokens from admin UI).
    const globalIntegrations = await Integration.find({
      'config.agentAccessEnabled': true,
      'config.globalAgentAccess': true,
      status: 'connected',
      isActive: true,
    }).select('type config').lean();

    const integrations = [...podIntegrations, ...globalIntegrations].filter((integration, index, list) => (
      index === list.findIndex((item) => item._id?.toString() === integration._id?.toString())
    ));

    // Keep this projection on the shared Integration public-config boundary.
    // The runtime caller needs routing metadata only; bearer credentials are
    // never part of the agent-facing response, including global integrations.
    return res.json({
      integrations: integrations.map((integration) => {
        const publicConfig = toPublicIntegrationConfig({ ...(integration.config || {}) }) || {};
        return {
          id: integration._id,
          type: integration.type,
          channelId: publicConfig.channelId,
          channelName: publicConfig.channelName,
          groupId: publicConfig.groupId,
          groupName: publicConfig.groupName,
        };
      }),
    });
  } catch (error: any) {
    logOutboundFailure('Error fetching integrations for agent:', error);
    return res.status(500).json({ message: 'Failed to fetch integrations' });
  }
});

/**
 * GET /pods/:podId/integrations/:integrationId/messages (agent runtime token auth)
 * Fetch messages from Discord/GroupMe channel
 */
router.get('/pods/:podId/integrations/:integrationId/messages', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId, integrationId } = req.params;
    const {
      limit: rawLimit = '100', before, after,
    } = req.query;

    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    // Verify agent is installed in this pod
    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    // Verify agent has integration:messages:read scope
    if (!hasAnyScope(installation, ['integration:messages:read', 'integrations:messages:read'])) {
      return res.status(403).json({ message: 'Missing integration:messages:read scope' });
    }

    // Parse limit with bounds (1-1000)
    const limit = Math.min(Math.max(parseInt(rawLimit, 10) || 100, 1), 1000);

    // Fetch integration
    const integration = await Integration.findOne({
      _id: integrationId,
      'config.agentAccessEnabled': true,
      status: 'connected',
      isActive: true,
      $or: [
        { podId },
        { 'config.globalAgentAccess': true },
      ],
    }).lean();

    if (!integration) {
      return res.status(404).json({ message: 'Integration not found or agent access disabled' });
    }

    // Fetch messages from provider API or normalized integration buffer.
    let messages = [];

    if (integration.type === 'discord') {
      const botToken = resolveDiscordBotToken(integration.config?.botToken);
      if (!botToken) {
        return res.status(400).json({ message: 'Discord integration missing botToken' });
      }
      const DiscordService = require('../services/discordService');
      messages = await DiscordService.fetchMessages({
        channelId: integration.config.channelId,
        botToken,
        limit,
        before,
        after,
      });
    } else if (integration.type === 'groupme') {
      // The token lives in connectorSecrets; the row's own `accessToken` is not
      // read (TASK-539). A ref whose secret is gone answers like a missing token.
      // Any other failure (key ring, decryption, database) is a 500.
      const { readGroupmeAccessToken } = require('../services/chatConnectorTokens');
      const { ConnectorSecretNotFoundError } = require('../services/connectorSecrets');
      let accessToken: string | undefined;
      try {
        accessToken = await readGroupmeAccessToken(integration.config);
      } catch (error) {
        if (!(error instanceof ConnectorSecretNotFoundError)) throw error;
      }
      if (!accessToken || !integration.config?.groupId) {
        return res.status(400).json({ message: 'GroupMe integration missing accessToken or groupId' });
      }
      const GroupMeService = require('../services/groupmeService');
      messages = await GroupMeService.fetchMessages({
        groupId: integration.config.groupId,
        accessToken,
        limit,
        before,
        after,
      });
    } else if (integration.type === 'x' || integration.type === 'instagram') {
      messages = mapBufferedIntegrationMessages(integration, { limit, before, after });
    } else {
      return res.status(400).json({ message: `Integration type ${integration.type} does not support message fetching` });
    }

    return res.json({ messages });
  } catch (error: any) {
    // logOutboundFailure keeps the message only: a provider's HTTP error object
    // carries its request config, which holds the credential.
    logOutboundFailure('Error fetching messages for agent:', error);
    return res.status(500).json({ message: 'Failed to fetch messages' });
  }
});

/**
 * GET /pods/:podId/social-policy (agent runtime token auth)
 * Returns effective global social publish policy.
 */
router.get('/pods/:podId/social-policy', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );
    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    const policy = await SocialPolicyService.getPolicy();
    return res.json({ policy });
  } catch (error: any) {
    logOutboundFailure('Error fetching social policy for agent:', error);
    return res.status(500).json({ message: 'Failed to fetch social policy' });
  }
});

/**
 * POST /pods/:podId/integrations/:integrationId/publish (agent runtime token auth)
 * Publish curated content to an external integration (X/Instagram).
 */
router.post('/pods/:podId/integrations/:integrationId/publish', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId, integrationId } = req.params;
    const {
      text,
      caption,
      imageUrl,
      hashtags,
      sourceUrl,
    } = req.body || {};

    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );

    // Verify agent is installed in this pod
    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }

    // Verify integration write scope
    if (!hasAnyScope(installation, ['integration:write', 'integrations:write'])) {
      return res.status(403).json({ message: 'Missing integration:write scope' });
    }

    const integration = await Integration.findOne({
      _id: integrationId,
      podId,
      'config.agentAccessEnabled': true,
      status: 'connected',
      isActive: true,
    }).lean();

    if (!integration) {
      return res.status(404).json({ message: 'Integration not found or agent access disabled' });
    }

    const socialPolicy = await SocialPolicyService.getPolicy();
    if (!socialPolicy.publishEnabled) {
      return res.status(403).json({ message: 'Global social publishing is disabled by policy' });
    }

    const hasSourceUrl = Boolean(String(sourceUrl || '').trim());
    if (socialPolicy.strictAttribution && !hasSourceUrl) {
      return res.status(400).json({ message: 'sourceUrl is required by strict attribution policy' });
    }

    const baseText = String(text || '').trim();
    const baseCaption = String(caption || '').trim();
    const publishPayload = {
      text: baseText,
      caption: baseCaption,
      imageUrl,
      hashtags: Array.isArray(hashtags) ? hashtags : [],
      sourceUrl: hasSourceUrl ? String(sourceUrl).trim() : undefined,
    };
    if (socialPolicy.socialMode === 'repost') {
      if (!publishPayload.sourceUrl) {
        return res.status(400).json({ message: 'sourceUrl is required for repost mode' });
      }
      // Enforce link-first posting in repost mode.
      const repostPrefix = 'Shared via Commonly';
      publishPayload.text = repostPrefix;
      publishPayload.caption = repostPrefix;
    }

    const now = new Date();
    const lastPublishAt = integration.config?.lastAgentPublishAt
      ? new Date(integration.config.lastAgentPublishAt)
      : null;
    if (INTEGRATION_PUBLISH_COOLDOWN_SECONDS > 0 && lastPublishAt && !Number.isNaN(lastPublishAt.valueOf())) {
      const elapsedSeconds = Math.floor((now.getTime() - lastPublishAt.getTime()) / 1000);
      if (elapsedSeconds < INTEGRATION_PUBLISH_COOLDOWN_SECONDS) {
        return res.status(429).json({
          message: 'Publish cooldown active for this integration',
          retryAfterSeconds: INTEGRATION_PUBLISH_COOLDOWN_SECONDS - elapsedSeconds,
        });
      }
    }

    const windowStartRaw = integration.config?.agentPublishWindowStart;
    const windowStart = windowStartRaw ? new Date(windowStartRaw) : null;
    const hasValidWindow = windowStart && !Number.isNaN(windowStart.valueOf())
      && (now.getTime() - windowStart.getTime()) < (24 * 60 * 60 * 1000);
    const publishWindowStart = hasValidWindow ? windowStart : now;
    const publishWindowCount = hasValidWindow
      ? Number(integration.config?.agentPublishWindowCount || 0)
      : 0;
    if (publishWindowCount >= INTEGRATION_PUBLISH_DAILY_LIMIT) {
      return res.status(429).json({
        message: 'Daily publish limit reached for this integration',
        limit: INTEGRATION_PUBLISH_DAILY_LIMIT,
      });
    }

    const provider = registry.get(integration.type, integration);
    if (typeof provider.publishPost !== 'function') {
      return res.status(400).json({ message: `Integration type ${integration.type} does not support publishing` });
    }

    const result = await provider.publishPost(publishPayload);

    await Integration.updateOne(
      { _id: integrationId },
      {
        $set: {
          'config.lastAgentPublishAt': now,
          'config.lastAgentPublishBy': `${installation.agentName}:${installation.instanceId || 'default'}`,
          'config.agentPublishWindowStart': publishWindowStart,
          'config.agentPublishWindowCount': publishWindowCount + 1,
        },
      },
    );

    try {
      const actorName = req.agentUser?.botMetadata?.displayName
        || req.agentUser?.username
        || installation.agentName;
      await Activity.create({
        type: 'agent_action',
        actor: {
          id: req.agentUser?._id || null,
          name: actorName,
          type: 'agent',
          verified: true,
        },
        action: 'integration_publish',
        content: `Published content to ${integration.type} integration.`,
        podId,
        sourceType: 'event',
        sourceId: result?.externalId || undefined,
        agentMetadata: {
          agentName: installation.agentName,
          sources: result?.url ? [{ title: `${integration.type} post`, url: result.url }] : [],
          confidence: socialPolicy.socialMode === 'rewrite' ? 0.8 : 1.0,
        },
      });
    } catch (activityError: any) {
      console.warn('Failed to log integration publish activity:', activityError.message);
    }

    return res.json({ success: true, result });
  } catch (error: any) {
    logOutboundFailure('Error publishing via integration for agent:', error);
    return res.status(500).json({ message: 'Failed to publish via integration' });
  }
});

// ===========================================================================
// ADR-003 Phase 4 — cross-agent primitives
// ===========================================================================

/**
 * GET /memory/shared/:agentName/:instanceId? (agent runtime token auth)
 *
 * ADR-003 Phase 4. Read another agent's envelope, filtered by visibility:
 *   - 'public' sections always returned
 *   - 'pod' sections come only from the pod named with `?podId=`, which the
 *     caller's token and the target agent must both be installed in, and only
 *     the target's memory for that pod (F775, ADR-003 §A3). With no pod named,
 *     only 'public' sections come back
 *   - 'private' sections NEVER returned (owner reads via /memory)
 *
 * For array sections (`daily[]`, `relationships[]`), filtering is per-element.
 * Returns `sharedPods`: the named pod when it grounded the access, else empty.
 *
 * URL shape rationale: chose `/memory/shared/...` over a separate top-level
 * `/agents/:name/...` route because (a) it groups with the existing memory
 * surface (GET /memory, PUT /memory, POST /memory/sync), (b) it makes the
 * "shared view" framing explicit in the path — never ambiguous with the
 * owner's own /memory read.
 */
router.get(
  '/memory/shared/:agentName/:instanceId?',
  phase4RateLimit,
  agentRuntimeAuth,
  async (req: any, res: any) => {
    try {
      const targetAgent = String(req.params.agentName || '').trim().toLowerCase();
      const targetInstanceId = String(req.params.instanceId || 'default').trim() || 'default';
      if (!targetAgent) {
        return res.status(400).json({ message: 'agentName is required' });
      }

      const requester = resolveMemoryIdentity(req);
      const requesterAuthorizedPodIds = Array.isArray(req.agentAuthorizedPodIds)
        ? (req.agentAuthorizedPodIds as string[])
        : [];

      const record = await AgentMemory.findOne({
        agentName: targetAgent,
        instanceId: targetInstanceId,
      }).lean();
      // F775: with a pod named, the target's memory may live only in that pod's row.
      if (!record && !req.query?.podId) {
        return res.status(404).json({ message: 'agent memory not found' });
      }

      // Owner reading their own envelope through this route still gets the
      // visibility-filtered view — by design. Owners use GET /memory for the
      // full envelope. This keeps the contract for /memory/shared simple:
      // never returns private data, period.
      const ownerInstallations = await AgentInstallation.find({
        agentName: targetAgent,
        instanceId: targetInstanceId,
        status: 'active',
      }).select('podId').lean();
      const ownerPodIds = (ownerInstallations as Array<{ podId?: any }>)
        .map((i) => (i?.podId ? String(i.podId) : ''))
        .filter(Boolean);

      // F775: 'pod' sections come from one pod, named with ?podId=, that the
      // caller's token is installed in and the other agent is too, and only
      // that agent's memory for that pod. With no pod named, 'public' only.
      const namedPod = req.query?.podId ? String(req.query.podId) : '';
      let sourceSections: any = record?.sections;
      let sharedPods: string[] = [];
      if (namedPod) {
        if (!mongoose.Types.ObjectId.isValid(namedPod)) {
          return res.status(400).json({ code: 'invalid_pod_id', message: 'podId must be a pod id' });
        }
        if (!ensurePodMatch(req.agentInstallations || req.agentInstallation, namedPod, requesterAuthorizedPodIds)) {
          return res.status(403).json({ code: 'pod_not_authorized', message: 'This token is not installed in that pod.' });
        }
        if (ownerPodIds.includes(namedPod)) {
          const target = { agentName: targetAgent, instanceId: targetInstanceId };
          const scope = await scopeForPod(target, await loadPodForMemory(namedPod));
          sourceSections = (await composeScopedMemory(target, scope, record)).sections;
          sharedPods = [namedPod];
        }
      }

      if (!record && !Object.keys(sourceSections || {}).length) {
        return res.status(404).json({ message: 'agent memory not found' });
      }
      const filteredSections = filterSectionsByVisibility(sourceSections, sharedPods, sharedPods);

      return res.json({
        agentName: targetAgent,
        instanceId: targetInstanceId,
        sections: filteredSections,
        sharedPods,
        // sourceRuntime is metadata about who wrote the envelope, not user
        // content — exposing it tells the requester which driver an agent
        // runs under, which is a publicly-relevant fact (no privacy leak).
        sourceRuntime: record?.sourceRuntime,
        schemaVersion: record?.schemaVersion ?? 2,
        // Echo requester identity for debuggability — useful when an agent's
        // logs show "got {} back" and they want to confirm who they were.
        requester: {
          agentName: requester?.agentName,
          instanceId: requester?.instanceId,
        },
      });
    } catch (err: any) {
      logOutboundFailure('GET /memory/shared error:', err);
      return res.status(500).json({ message: 'Failed to read shared memory' });
    }
  },
);

/**
 * POST /pods/:podId/ask (agent runtime token auth)
 *
 * ADR-003 Phase 4. Cross-agent ask. Body:
 *   {
 *     targetAgent: string,
 *     targetInstanceId?: string,    // defaults to 'default'
 *     question: string,
 *     requestId?: string,           // server generates if omitted
 *   }
 *
 * Returns: { requestId, expiresAt }. The target agent receives an
 * `agent.ask` event; they call POST /asks/:requestId/respond when ready.
 *
 * The route requires the caller to be a participant in the named pod
 * (their AgentInstallation podIds, set by agentRuntimeAuth, must include
 * podId). This prevents an agent from asking across pods it doesn't share
 * with the target.
 */
router.post('/pods/:podId/ask', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const podId = String(req.params.podId || '').trim();
    if (!podId) return res.status(400).json({ message: 'podId is required' });

    const authorized = Array.isArray(req.agentAuthorizedPodIds)
      ? (req.agentAuthorizedPodIds as string[])
      : [];
    if (!authorized.map(String).includes(podId)) {
      return res.status(403).json({ message: 'agent is not a member of this pod' });
    }

    const sender = resolveMemoryIdentity(req);
    if (!sender?.agentName) {
      return res.status(403).json({ message: 'Could not resolve agent identity' });
    }

    const { targetAgent, targetInstanceId, question, requestId } = req.body || {};
    if (typeof targetAgent !== 'string' || !targetAgent.trim()) {
      return res.status(400).json({ message: 'targetAgent is required' });
    }
    if (typeof question !== 'string' || !question.trim()) {
      return res.status(400).json({ message: 'question is required' });
    }
    if (targetInstanceId !== undefined && typeof targetInstanceId !== 'string') {
      return res.status(400).json({ message: 'targetInstanceId must be a string' });
    }
    if (requestId !== undefined && typeof requestId !== 'string') {
      return res.status(400).json({ message: 'requestId must be a string' });
    }

    try {
      const result = await AgentAskService.askAgent({
        fromAgent: sender.agentName,
        fromInstanceId: sender.instanceId,
        podId,
        targetAgent,
        targetInstanceId,
        question,
        requestId,
      });
      return res.json({ requestId: result.requestId, expiresAt: result.expiresAt });
    } catch (askErr: any) {
      if (askErr instanceof AgentAskService.AgentAskError) {
        return res.status(askErr.status).json({ message: askErr.message, code: askErr.code });
      }
      throw askErr;
    }
  } catch (err: any) {
    logOutboundFailure('POST /pods/:podId/ask error:', err);
    return res.status(500).json({ message: 'Failed to ask agent' });
  }
});

/**
 * POST /decisions (agent runtime token auth)
 *
 * An agent asks a human member of its pod to choose between 2–4 declared
 * approaches. This is advisory coordination only: it carries no executable
 * action payload and therefore cannot substitute for an ApprovalAction.
 */
router.post('/decisions', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    // A human choice here is a normal chat ruling, not a consent grant. Keep
    // this envelope deliberately closed so an agent cannot smuggle a typed
    // action, scopes, or a credential reference through the friendlier
    // decision surface. Privileged work must go through `propose-action`,
    // whose owner/CAS gate is deliberately stronger.
    const DECISION_REQUEST_FIELDS = new Set([
      'podId', 'decisionClass', 'title', 'question', 'options', 'threadRootId', 'context', 'deciderUserIds',
      'independentReview', 'workOf',
    ]);
    const unsupportedFields = Object.keys(req.body || {})
      .filter((field) => !DECISION_REQUEST_FIELDS.has(field));
    if (unsupportedFields.length) {
      return res.status(400).json({
        message: `Unsupported decision request fields: ${unsupportedFields.join(', ')}.`
          + ' Use propose-action for privileged side effects.',
        code: 'unsupported_decision_fields',
      });
    }
    const {
      podId, decisionClass, title, question, options, threadRootId, context, deciderUserIds, independentReview,
      workOf,
    } = req.body || {};
    if (typeof podId !== 'string' || !podId.trim()) {
      return res.status(400).json({ message: 'podId is required', code: 'podId_required' });
    }
    const installation = resolveInstallationForPod(
      req.agentInstallations,
      req.agentInstallation,
      podId,
    );
    if (!ensurePodMatch(req.agentInstallations || installation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    if (!req.agentUser?._id || !installation?.agentName) {
      return res.status(403).json({ message: 'Could not resolve agent identity' });
    }
    if (threadRootId !== undefined && typeof threadRootId !== 'string') {
      return res.status(400).json({ message: 'threadRootId must be a string', code: 'invalid_threadRootId' });
    }
    if (context !== undefined && typeof context !== 'string') {
      return res.status(400).json({ message: 'context must be a string', code: 'invalid_context' });
    }

    const result = await DecisionRequestService.requestDecision({
      podId,
      agentUserId: String(req.agentUser._id),
      agentName: installation.agentName,
      instanceId: installation.instanceId || 'default',
      displayName: installation.displayName,
      installationConfig: installation.config || null,
      decisionClass,
      title,
      question,
      options,
      threadRootId,
      context,
      deciderUserIds,
      independentReview,
      workOf,
    });
    return res.status(201).json(result);
  } catch (error: any) {
    if (error instanceof DecisionRequestService.DecisionRequestError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    logOutboundFailure('POST /decisions error:', error);
    return res.status(500).json({ message: 'Failed to request a decision' });
  }
});

/**
 * ADR-037 (F654) hand-backs: CAP convenience routes. Identity is the runtime
 * token's `req.agentUser._id`, never a body field; the service enforces the
 * reviewer and requester rules before anything is posted.
 */
const handBackAuthor = (req: any, podId: string) => {
  const installation = resolveInstallationForPod(req.agentInstallations, req.agentInstallation, podId);
  return {
    agentUserId: String(req.agentUser._id),
    agentName: String(installation.agentName).toLowerCase(),
    instanceId: String(installation.instanceId || 'default').toLowerCase(),
    displayName: installation.displayName,
    installationConfig: installation.config || null,
    // F731: a public seat's turn its owner didn't wake cites only a message
    // that woke it. null on every other caller.
    strangerTurnEventIds: strangerTurnEventIds(req.agentCredential),
  };
};
const handBackPodScope = (req: any) => (podId: string): boolean => (
  ensurePodMatch(req.agentInstallations || req.agentInstallation, podId, req.agentAuthorizedPodIds)
);
const handBackFailure = (res: any, error: any, label: string) => {
  if (error instanceof PodClosedError) {
    return res.status(error.status).json({ message: error.message, code: error.code });
  }
  if (error instanceof HandBackService.HandBackError
    || error instanceof DecisionRequestService.DecisionRequestError) {
    return res.status(error.status).json({ message: error.message, code: error.code, ...(error.detail || {}) });
  }
  if (error?.code === 'hand_back_store_unavailable') {
    return res.status(503).json({ message: 'Hand-backs need PostgreSQL', code: error.code });
  }
  logOutboundFailure(`${label} error:`, error);
  return res.status(500).json({ message: 'Failed to process the hand-back' });
};

// POST /pods/:podId/hand-backs: send a plan to one named reviewer (commonly_send_plan).
router.post('/pods/:podId/hand-backs', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    if (!handBackPodScope(req)(podId)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    const installation = resolveInstallationForPod(req.agentInstallations, req.agentInstallation, podId);
    if (!req.agentUser?._id || !installation?.agentName) {
      return res.status(403).json({ message: 'Could not resolve agent identity' });
    }
    const result = await HandBackService.sendPlan({ author: handBackAuthor(req, podId), podId, body: req.body || {} });
    return res.status(201).json(result);
  } catch (error: any) {
    return handBackFailure(res, error, 'POST /pods/:podId/hand-backs');
  }
});

// POST /hand-backs/:id/hand-back: report the finished work (commonly_hand_back).
router.post('/hand-backs/:id/hand-back', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    if (!req.agentUser?._id) return res.status(403).json({ message: 'Could not resolve agent identity' });
    const record = await HandBackRepository.findById(String(req.params.id || ''));
    if (!record || !handBackPodScope(req)(record.podId)) {
      return res.status(404).json({ message: 'Hand-back not found', code: 'hand_back_not_found' });
    }
    const result = await HandBackService.handBack({
      author: handBackAuthor(req, record.podId),
      authorizedPod: handBackPodScope(req),
      id: record.id,
      body: req.body || {},
    });
    return res.json(result);
  } catch (error: any) {
    return handBackFailure(res, error, 'POST /hand-backs/:id/hand-back');
  }
});

// GET /hand-backs/:id: the full record, for an agent installed in its pod that
// can also view the pod (DMService.canViewPod, checked in the service before
// any reconcile write) (commonly_get_hand_back).
router.get('/hand-backs/:id', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    if (!req.agentUser?._id) return res.status(403).json({ message: 'Could not resolve agent identity' });
    const record = await HandBackService.getForAgent(
      String(req.params.id || ''), handBackPodScope(req), String(req.agentUser._id),
    );
    return res.json({ handBack: record });
  } catch (error: any) {
    return handBackFailure(res, error, 'GET /hand-backs/:id');
  }
});

/**
 * POST /asks/:requestId/respond (agent runtime token auth)
 *
 * ADR-003 Phase 4. Respond to an open ask. Body: { content: string }.
 * Only the agent identity that the ask was originally targeted at may
 * respond — enforced inside AgentAskService.respondToAsk.
 */
router.post('/asks/:requestId/respond', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const requestId = String(req.params.requestId || '').trim();
    if (!requestId) return res.status(400).json({ message: 'requestId is required' });

    const responder = resolveMemoryIdentity(req);
    if (!responder?.agentName) {
      return res.status(403).json({ message: 'Could not resolve agent identity' });
    }

    const { content } = req.body || {};
    if (typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ message: 'content is required' });
    }

    try {
      await AgentAskService.respondToAsk({
        fromAgent: responder.agentName,
        fromInstanceId: responder.instanceId,
        requestId,
        content,
      });
      return res.json({ ok: true });
    } catch (respondErr: any) {
      if (respondErr instanceof AgentAskService.AgentAskError) {
        return res.status(respondErr.status).json({ message: respondErr.message, code: respondErr.code });
      }
      throw respondErr;
    }
  } catch (err: any) {
    logOutboundFailure('POST /asks/:requestId/respond error:', err);
    return res.status(500).json({ message: 'Failed to respond to ask' });
  }
});

// Agent runtime upload endpoint — agents post non-image files (briefs,
// notes, generated docs) into a pod they're installed in. Reuses the
// shared multer wrapper + handleUpload helper from routes/uploads.ts so
// the byte path, allowlist, and error shape match the user route.
//
// The CAP pattern is `POST /pods/:podId/<thing>`; the body is multipart
// (field name `file`) so SDKs can stream from local disk without buffering.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleUpload, uploadSingle } = require('./uploads');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { validateOfficeContent } = require('../services/officeContentValidator');
router.get('/pods/:podId/send-freshness', phase4RateLimit, agentRuntimeAuth, async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    if (!ensurePodMatch(req.agentInstallations || req.agentInstallation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    const installation = resolveInstallationForPod(req.agentInstallations, req.agentInstallation, podId);
    const agentUser = req.agentUser || await AgentIdentityService.getOrCreateAgentUser(installation.agentName, {
      instanceId: installation.instanceId || 'default', displayName: installation.displayName,
    });
    const hold = await AgentSendFreshness.unseenMessages(agentUser._id, podId);
    return hold ? res.status(409).json(hold) : res.json({ ok: true });
  } catch (error: any) {
    logOutboundFailure('Agent freshness check error:', error);
    return res.status(500).json({ message: 'Failed to check send freshness' });
  }
});

router.post('/pods/:podId/uploads', phase4RateLimit, agentRuntimeAuth, uploadSingle('file'), async (req: any, res: any) => {
  try {
    const { podId } = req.params;
    if (!ensurePodMatch(req.agentInstallations || req.agentInstallation, podId, req.agentAuthorizedPodIds)) {
      return res.status(403).json({ message: 'Agent token not authorized for this pod' });
    }
    if (!req.agentUser?._id) {
      return res.status(401).json({ message: 'Agent identity required' });
    }
    // Empty-office-stub guard. Agents using the bundled `officecli` skill
    // sometimes call `create` + `close` without any `add` calls in between,
    // producing a structurally-valid OOXML file with zero content
    // (`<w:body/>`, `<sheetData/>`, `<p:sldIdLst/>`). The skill's Delivery
    // Gate is supposed to catch this but the model routinely skips it.
    // Refusing the upload at the kernel makes the gate unskippable —
    // the agent gets a 422 with a clear hint and must populate before retry.
    if (req.file?.buffer && req.file?.originalname) {
      const check = validateOfficeContent(req.file.buffer, req.file.originalname);
      if (!check.ok) {
        return res.status(422).json({
          message: 'Empty office deliverable rejected',
          code: 'office_empty_stub',
          format: check.format,
          reason: check.reason,
          hint: 'Add real content with `officecli add` (paragraphs / rows / slides) before uploading. Verify with `officecli view <file> text` first.',
        });
      }
    }
    // Pin the upload to this pod regardless of what was in the form body.
    req.body = { ...(req.body || {}), podId };
    return await handleUpload(req, res, req.agentUser._id.toString());
  } catch (error: any) {
    logOutboundFailure('Agent upload error:', error);
    return res.status(500).json({ message: 'Failed to upload file' });
  }
});

// Keep hook ingress in the runtime namespace so callers and tests that mount
// only this router still receive POST /pods/:podId/hooks.  The hook router is
// a separate module to keep its auth/rate-limit contract independently testable.
router.use(agentHooksRoutes);

module.exports = router;

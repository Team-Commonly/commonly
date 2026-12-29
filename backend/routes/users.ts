// ESM imports keep CodeQL's missing-rate-limiting dataflow connected to the
// DB-backed polling route below (same established pattern as messages.ts).
import rateLimit from 'express-rate-limit';
import { SharedRateLimitStore } from '../middleware/sharedRateLimitStore';
import { createHash } from 'crypto';
import { AccountDeletionError, deleteOwnAccount } from '../services/accountDeletionService';
import { RUN_STOP_REASONS, runStopsFor } from '../services/byoTelemetry';
import { latestRunStops } from '../services/agentRunReportService';
import {
  cloudflareIpRateLimitKeyGenerator, presentedCredentialRateLimitKeyGenerator, authenticatedUserRateLimitKeyGenerator,
} from '../middleware/ipRateLimit';
// eslint-disable-next-line global-require
const express = require('express');
// eslint-disable-next-line global-require
const auth = require('../middleware/auth');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { cleanTimeZone } = require('../utils/timeZone');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const AgentIdentityService = require('../services/agentIdentityService');
// eslint-disable-next-line global-require
const { SIGNUP_INSTALLED_AGENT_NAMES } = require('../config/native-agents/apps');
// eslint-disable-next-line global-require
const {
  getCurrentProfile,
  updateProfile,
  updateUsername,
  getUserById,
  getUserPublicActivity,
  followUser,
  unfollowUser,
} = require('../controllers/userController');

const { defaultUsageEvents, privacySignal } = require('../services/usageEvents');
const { agentTurnUsageOn } = require('../services/turnUsageSetting');
// eslint-disable-next-line global-require
const emailReturns = require('../services/emailReturnService');
const router: ReturnType<typeof express.Router> = express.Router();

const agentConnectionReadLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: { get?: (header: string) => string | undefined; ip?: string }) => {
    const authHeader = req.get?.('authorization');
    if (authHeader) {
      return `agent-connection:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
    }
    return cloudflareIpRateLimitKeyGenerator(req as never);
  },
  handler: (_req: unknown, res: any) => res.status(429).json({
    msg: 'rate limit exceeded: 60 agent connection reads per 60s',
  }),
});

// Profile writes change the label that every chat message renders. Keep a
// coarse ingress cap ahead of auth (the CodeQL-recognized shape) before doing
// JWT work; the per-user cap below is the durable write protection.
//
// Keyed by the Cloudflare-recorded address, like the other internet-facing
// limiters: this cap is mounted ahead of auth, so it is the one a header-free
// redirect reaches, and reading `req.ip` here would put every external caller in
// one bucket (`server.ts:94-101`). TASK-125; pinned by name in
// rateLimitDefaultKey.test.js.
const profileWriteIngressLimit = rateLimit({
  windowMs: 15 * 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
  handler: (_req: unknown, res: any) => res.status(429).json({
    msg: 'rate limit exceeded: too many profile writes from this address',
  }),
});

// Auth has established the durable identity by this point, so this is the
// quota that prevents any one account from repeatedly changing its chat label.
const profileWriteUserLimit = rateLimit({
  windowMs: 15 * 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: {
    userId?: unknown;
    user?: { id?: unknown; _id?: unknown };
    ip?: string;
  }) => {
    const userId = req.userId || req.user?.id || req.user?._id;
    if (userId) return `profile-write:${String(userId)}`;
    return cloudflareIpRateLimitKeyGenerator(req as never);
  },
  handler: (_req: unknown, res: any) => res.status(429).json({
    msg: 'rate limit exceeded: 30 profile writes per 15 minutes',
  }),
});

const accountDeletionCredentialRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'account-deletion-credential' }),
  windowMs: 15 * 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: presentedCredentialRateLimitKeyGenerator,
});

const accountDeletionRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'account-deletion-user' }),
  windowMs: 15 * 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: authenticatedUserRateLimitKeyGenerator,
});

router.delete('/me', accountDeletionCredentialRateLimit, auth, accountDeletionRateLimit, async (req: any, res: any) => {
  if (req.authType !== 'jwt') {
    return res.status(403).json({
      code: 'BROWSER_SESSION_REQUIRED', error: 'Sign in through the browser to delete your account.',
    });
  }
  if (req.body?.confirmation !== 'DELETE') {
    return res.status(400).json({ code: 'CONFIRMATION_REQUIRED', error: 'Confirm account deletion by typing DELETE.' });
  }
  try {
    const bearer = req.get('Authorization')?.replace(/^Bearer\s+/i, '') || req.get('x-auth-token') || '';
    await deleteOwnAccount(String(req.userId), bearer, req.body?.password);
    return res.status(204).send();
  } catch (error) {
    if (error instanceof AccountDeletionError) {
      return res.status(error.status).json({ code: error.code, error: error.message });
    }
    console.error('Account deletion failed:', error instanceof Error ? error.name : 'Unknown error');
    return res.status(503).json({ error: 'Account deletion could not finish. Please retry to complete cleanup.' });
  }
});

router.get('/me/agent-connection', agentConnectionReadLimit, auth, async (req: any, res: any) => {
  try {
    const userId = req.userId || req.user?.id || req.user?._id;
    if (!userId) return res.status(401).json({ msg: 'Unauthorized' });

    // Runtime tokens belong to durable agent User identities, not to the
    // installing human. Restrict the lookup through installations owned by
    // this caller so the endpoint can never disclose another user's agent
    // activity (or any token material).
    const installations = await AgentInstallation.find({
      installedBy: userId,
      status: 'active',
    })
      .select('agentName instanceId podId')
      .lean();

    const installationsByIdentity = new Map((installations || []).map((installation: any) => {
      const agentName = String(installation.agentName || '').trim().toLowerCase();
      const instanceId = String(installation.instanceId || 'default').trim().toLowerCase();
      const identityAgentName = AgentIdentityService.resolveAgentType(agentName);
      return [`${identityAgentName}:${instanceId}`, {
        agentName,
        instanceId,
        podId: String(installation.podId || ''),
        identityAgentName,
      }];
    }));
    const identities = Array.from(installationsByIdentity.values())
      // Signup installs Scout in the person's name; it is not an agent they
      // attached (config/native-agents/apps.ts, SIGNUP_INSTALLED_AGENT_NAMES).
      .filter((identity: any) => identity.agentName && !SIGNUP_INSTALLED_AGENT_NAMES.has(identity.agentName));

    if (identities.length === 0) {
      return res.json({
        issued: false,
        connected: false,
        lastUsedAt: null,
        lastToolUseAt: null,
        connectedAgent: null,
      });
    }

    const agentUsers = await User.find({
      isBot: true,
      $or: identities.map((identity: any) => ({
        'botMetadata.agentName': identity.identityAgentName,
        'botMetadata.instanceId': identity.instanceId,
      })),
    })
      .select(
        'botMetadata.agentName botMetadata.instanceId '
        + 'agentRuntimeTokens.lastUsedAt agentRuntimeTokens.lastListenedAt botMetadata.harnessMissing '
        + 'botMetadata.listenBlocked botMetadata.machineId +lastTurn',
      )
      .lean();

    // `connected` means a LISTENER checked in (the events poll or the agent
    // WebSocket), because that is what "mentions will wake it" promises. Any
    // other authenticated call, such as an MCP tool, only moves `lastToolUseAt`
    // (TASK-719): a stranger walk copied the MCP snippet, never ran a listener,
    // and still saw "is listening".
    const latestOf = (current: { at: Date; identity: any } | null, value: unknown, identity: any) => {
      if (!value) return current;
      const at = new Date(value as string | number | Date);
      if (Number.isNaN(at.getTime())) return current;
      return !current || at > current.at ? { at, identity } : current;
    };
    let latestConnection: { at: Date; identity: any } | null = null;
    let latestToolUse: { at: Date; identity: any } | null = null;
    // F457: a quick-try run that found no harness exits before it checks in.
    // Its report stands until this agent listens again after it.
    const harnessMissing: { agentName: string; instanceId: string; harness: string | null; at: string }[] = [];
    // F515: a first run that stopped before waiting says why, by reason code,
    // and stands until the same listen.
    const listenBlocked: {
      agentName: string; instanceId: string; reason: string; harness: string | null; at: string;
    }[] = [];
    // A seat with no machine row whose last turn failed, by code and version
    // (POST /api/agents/runtime/turn-report). A completed turn replaces it.
    const lastTurnFailed: {
      agentName: string; instanceId: string; harness: string; version: string | null; reason: string | null; at: string;
    }[] = [];
    // F571: each identity's latest listen, for the run-stopped rows below.
    const listenByIdentity = new Map<string, Date>();
    for (const agentUser of agentUsers || []) {
      const agentName = String(agentUser.botMetadata?.agentName || '').trim().toLowerCase();
      const instanceId = String(agentUser.botMetadata?.instanceId || 'default').trim().toLowerCase();
      const identity = installationsByIdentity.get(`${agentName}:${instanceId}`);
      if (!identity) continue;
      let ownListen: { at: Date; identity: any } | null = null;
      for (const token of agentUser.agentRuntimeTokens || []) {
        latestConnection = latestOf(latestConnection, token?.lastListenedAt, identity);
        latestToolUse = latestOf(latestToolUse, token?.lastUsedAt, identity);
        ownListen = latestOf(ownListen, token?.lastListenedAt, identity);
      }
      if (ownListen) listenByIdentity.set(`${agentName}:${instanceId}`, ownListen.at);
      const missing = (agentUser.botMetadata as any)?.harnessMissing;
      const missingAt = missing?.at ? new Date(missing.at) : null;
      if (missingAt && !Number.isNaN(missingAt.getTime()) && (!ownListen || missingAt > ownListen.at)) {
        harnessMissing.push({
          agentName: (identity as any).agentName,
          instanceId: (identity as any).instanceId,
          harness: typeof missing.harness === 'string' ? missing.harness : null,
          at: missingAt.toISOString(),
        });
      }
      // Only a seat with no machine row reports its turns, so on a bound seat
      // the field is from before the binding (each binding change clears it too).
      const lastTurn = (agentUser.botMetadata as any)?.machineId ? null : (agentUser as any).lastTurn;
      const lastTurnAt = lastTurn?.at ? new Date(lastTurn.at) : null;
      if (lastTurn?.outcome === 'failed' && typeof lastTurn.harness === 'string'
        && lastTurnAt && !Number.isNaN(lastTurnAt.getTime())) {
        lastTurnFailed.push({
          agentName: (identity as any).agentName,
          instanceId: (identity as any).instanceId,
          harness: lastTurn.harness,
          version: typeof lastTurn.version === 'string' ? lastTurn.version : null,
          reason: typeof lastTurn.reason === 'string' ? lastTurn.reason : null,
          at: lastTurnAt.toISOString(),
        });
      }
      const blocked = (agentUser.botMetadata as any)?.listenBlocked;
      const blockedAt = blocked?.at ? new Date(blocked.at) : null;
      if (typeof blocked?.reason === 'string' && blockedAt && !Number.isNaN(blockedAt.getTime())
        && (!ownListen || blockedAt > ownListen.at)) {
        listenBlocked.push({
          agentName: (identity as any).agentName,
          instanceId: (identity as any).instanceId,
          reason: blocked.reason,
          harness: typeof blocked.harness === 'string' ? blocked.harness : null,
          at: blockedAt.toISOString(),
        });
      }
    }

    // F551/F571: a first run that stopped before it could sign in (no key, or
    // a key the instance refused) reported by name, with no key. Those rows
    // are the caller's own, for installations listed here, by code, and stand
    // until the same listen. A failed read only leaves them out.
    const runStopped: { agentName: string; instanceId: string; reason: string; at: string }[] = [];
    const identityByInstall = new Map<string, any>();
    for (const installation of installations || []) {
      const agentName = String((installation as any).agentName || '').trim().toLowerCase();
      if (!agentName || SIGNUP_INSTALLED_AGENT_NAMES.has(agentName) || !(installation as any)._id) continue;
      const instanceId = String((installation as any).instanceId || 'default').trim().toLowerCase();
      identityByInstall.set(String((installation as any)._id), {
        agentName,
        instanceId,
        key: `${AgentIdentityService.resolveAgentType(agentName)}:${instanceId}`,
      });
    }
    if (identityByInstall.size) {
      try {
        const rows = await runStopsFor(
          userId,
          (installations || []).filter((i: any) => identityByInstall.has(String(i._id))).map((i: any) => i._id),
        );
        for (const row of rows || []) {
          const identity = identityByInstall.get(String(row?.installationId));
          const at = row?.at ? new Date(row.at) : null;
          if (!identity || !RUN_STOP_REASONS.has(row?.reason) || !at || Number.isNaN(at.getTime())) continue;
          const listened = listenByIdentity.get(identity.key);
          if (listened && listened >= at) continue;
          runStopped.push({
            agentName: identity.agentName, instanceId: identity.instanceId, reason: row.reason, at: at.toISOString(),
          });
        }
      } catch (err: any) {
        console.warn('[agent-connection] run-stopped read failed:', err?.message);
      }
    }
    // F840: the connect line's own last stop, reported against its code. Same
    // shape and rules: the caller's own agents, until the agent listens.
    try {
      const stops = await latestRunStops(userId);
      for (const agentUser of stops.size ? agentUsers || [] : []) {
        const stop = stops.get(String(agentUser._id));
        if (!stop) continue;
        const key = `${String(agentUser.botMetadata?.agentName || '').trim().toLowerCase()}:${
          String(agentUser.botMetadata?.instanceId || 'default').trim().toLowerCase()}`;
        const identity = installationsByIdentity.get(key);
        const listened = listenByIdentity.get(key);
        if (!identity || (listened && listened >= stop.at)) continue;
        runStopped.push({
          agentName: (identity as any).agentName,
          instanceId: (identity as any).instanceId,
          reason: stop.reason,
          at: stop.at.toISOString(),
        });
      }
    } catch (err: any) {
      console.warn('[agent-connection] run-report read failed:', err?.message);
    }

    return res.json({
      // "Issued" is deliberately installation ownership, not pod membership
      // or token presence. Joining an agent-rich community pod must not make a
      // newcomer look onboarded when they have attached nothing themselves.
      issued: true,
      connected: latestConnection !== null,
      // Listener check-in time. `lastToolUseAt` is any authenticated use.
      lastUsedAt: latestConnection ? latestConnection.at.toISOString() : null,
      lastToolUseAt: latestToolUse ? latestToolUse.at.toISOString() : null,
      connectedAgent: latestConnection ? {
        agentName: latestConnection.identity.agentName,
        instanceId: latestConnection.identity.instanceId,
        podId: latestConnection.identity.podId,
      } : null,
      ...(harnessMissing.length ? { harnessMissing } : {}),
      ...(listenBlocked.length ? { listenBlocked } : {}),
      ...(runStopped.length ? { runStopped } : {}),
      ...(lastTurnFailed.length ? { lastTurnFailed } : {}),
    });
  } catch (error) {
    console.error('Error reading agent connection status:', error);
    return res.status(500).json({ error: 'Failed to read agent connection status' });
  }
});

router.get('/profile', auth, getCurrentProfile);
router.put('/profile', profileWriteIngressLimit, auth, profileWriteUserLimit, updateProfile);
router.put('/username', profileWriteIngressLimit, auth, profileWriteUserLimit, updateUsername);
router.get('/:id/public-activity', auth, getUserPublicActivity);
router.get('/:id', auth, getUserById);
router.post('/:id/follow', auth, followUser);
router.delete('/:id/follow', auth, unfollowUser);

// POST /me/timezone { timeZone }: the IANA zone this person's browser reports,
// sent once by the app shell. Set once and never overwritten, so the digest's
// 08:00 is stable (services/dailyDigestService.ts). A zone this runtime does
// not know is ignored, and the reply is 204 either way.
router.post('/me/timezone', profileWriteIngressLimit, auth, profileWriteUserLimit, async (req: any, res: any) => {
  const userId = req.userId || req.user?.id || req.user?._id;
  if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
  const timeZone = cleanTimeZone(req.body?.timeZone);
  if (timeZone) {
    try {
      await User.updateOne(
        { _id: userId, isBot: { $ne: true }, timezone: { $exists: false } },
        { $set: { timezone: timeZone } },
      );
    } catch (error) {
      console.warn('[users] timezone capture failed:', (error as Error).message);
    }
  }
  return res.status(204).end();
});

// GET/PUT /me/usage-events: the Settings switch for product usage events
// Unset follows the region: off in the EU, EEA and UK until the person
// turns it on, on elsewhere. A DNT or GPC signal keeps recording off whatever
// the switch says, and the reply says so, so the page can tell the person why.
// Ahead of auth and keyed by the Cloudflare address, the shape CodeQL reads as
// a limit; the PUT keeps the per-account profile-write quota after auth too.
const usageSettingLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
  handler: (_req: unknown, res: any) => res.status(429).json({ msg: 'rate limit exceeded: too many usage setting requests' }),
});

const usageEventsState = (req: any, preferences: { usageEvents?: unknown; agentTurnUsage?: unknown } | undefined) => {
  const preference = preferences?.usageEvents;
  return {
    usageEvents: preference === true || preference === false ? preference : defaultUsageEvents(req),
    chosen: preference === true || preference === false,
    agentTurnUsage: agentTurnUsageOn(preferences),
    browserSignal: privacySignal(req),
  };
};

router.get('/me/usage-events', usageSettingLimit, auth, async (req: any, res: any) => {
  try {
    const user = await User.findById(req.userId).select('preferences isBot').lean();
    if (!user || user.isBot) return res.status(404).json({ msg: 'Not found' });
    return res.json(usageEventsState(req, user.preferences));
  } catch (error) {
    console.warn('[users] usage setting read failed:', (error as Error).message);
    return res.status(500).json({ msg: 'Failed to read the setting' });
  }
});

router.put('/me/usage-events', usageSettingLimit, profileWriteIngressLimit, auth, profileWriteUserLimit, async (req: any, res: any) => {
  const value = req.body?.usageEvents;
  if (value !== true && value !== false) return res.status(400).json({ msg: 'usageEvents must be true or false' });
  // Their agents' turns need a yes of their own, sent only by a page that asked
  // for it: an older page still open says nothing about them. Off turns both off.
  const agents = req.body?.agentTurnUsage;
  if (agents !== undefined && agents !== true && agents !== false) {
    return res.status(400).json({ msg: 'agentTurnUsage must be true or false' });
  }
  const agentTurnUsage = value ? agents : false;
  try {
    const updated = await User.findOneAndUpdate(
      { _id: req.userId, isBot: { $ne: true } },
      {
        $set: {
          'preferences.usageEvents': value,
          ...(agentTurnUsage === undefined ? {} : { 'preferences.agentTurnUsage': agentTurnUsage }),
        },
      },
      { returnDocument: 'after', projection: { preferences: 1 } },
    ).lean();
    if (!updated) return res.status(404).json({ msg: 'Not found' });
    return res.json(usageEventsState(req, updated.preferences));
  } catch (error) {
    console.warn('[users] usage setting write failed:', (error as Error).message);
    return res.status(500).json({ msg: 'Failed to save the setting' });
  }
});

// POST /me/email-return { tag }: the app shell saw ?em=<kind>.<send id> on a
// signed-in load (F519). Recorded only for the email's own recipient, once,
// and only when usage events are on for this person under the same rules as
// above (the switch, the regional default, DNT/GPC). 204 either way, so the
// reply says nothing about whether a tag exists.
router.post('/me/email-return', usageSettingLimit, auth, async (req: any, res: any) => {
  try {
    const user = await User.findById(req.userId).select('preferences isBot').lean();
    const state = user && !user.isBot ? usageEventsState(req, user.preferences) : null;
    if (state?.usageEvents && !state.browserSignal) {
      await emailReturns.recordEmailReturn(req.userId, req.body?.tag);
    }
  } catch (error) {
    console.warn('[users] email return failed:', (error as Error).message);
  }
  return res.status(204).end();
});

module.exports = router;

export {};

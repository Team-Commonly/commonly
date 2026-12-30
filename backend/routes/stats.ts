// eslint-disable-next-line global-require
const express = require('express');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const Message = require('../models/Message');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const { platformIpRateLimit } = require('../middleware/platformRateLimit');

// TASK-108 (triage doc §6): `GET /public` is NOT a probe
// exemption, and the rule is why — "does an anonymous hit do database work".
// This one runs three countDocuments (Mongo) plus a Postgres COUNT per hit,
// uncached, so it takes the IP tier beside the OAuth callback at the same
// 600/60s. The four liveness/meta reads that stay exempt (health.ts ×2,
// pg-status.ts, docs.ts) are exempt for the opposite reason: a limiter on a
// liveness probe can BE the outage.
const statsPublicLimit = platformIpRateLimit({
  windowMs: 60_000,
  limit: 600,
  label: '600 public stats reads per 60s per IP',
});

const router: ReturnType<typeof express.Router> = express.Router();

const pgMessageCount24h = async (since: Date): Promise<number> => {
  // eslint-disable-next-line global-require
  const { pool } = require('../config/db-pg');
  const result = await pool.query(
    'SELECT COUNT(*)::int AS count FROM messages WHERE created_at >= $1',
    [since],
  );
  return result.rows[0].count;
};

router.get('/public', statsPublicLimit, async (_req: unknown, res: { json: (d: unknown) => void; status: (n: number) => { json: (d: unknown) => void } }) => {
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [
      activePods,
      activeAgents,
      messageCount24h,
      agentCount,
    ] = await Promise.all([
      Pod.countDocuments({ updatedAt: { $gte: sevenDaysAgo } }),
      AgentInstallation.distinct('agentName').then((names: string[]) => names.length),
      pgMessageCount24h(oneDayAgo).catch((err: { message?: string }) => {
        console.warn('stats: PG message count failed:', err?.message);
        // MongoDB holds the chat only on a server without Postgres. Anywhere
        // else its count is wrong, so the number is left out of the answer.
        return process.env.PG_HOST ? undefined : Message.countDocuments({ createdAt: { $gte: oneDayAgo } });
      }),
      User.countDocuments({ 'botMetadata.agentName': { $exists: true } }),
    ]);

    res.json({
      activePods,
      activeAgents,
      messageCount24h,
      agentCount,
    });
  } catch {
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// ── BYO funnel telemetry ────────────────────────────────────────────────────
//
// Measured 2026-08-21: 7 of 14 recent signups created a BYO seat and 0 ever
// made one authenticated call — the loss is at the paste-into-terminal step,
// and the server cannot see whether the user even copied the command. These
// two client pings (copy-clicked, listen-timeout) close exactly that gap.
// Auth'd so events attribute to a user; body is a fixed enum, nothing free-
// form; fire-and-forget on the client so the flow never waits on telemetry.
// eslint-disable-next-line global-require
const auth = require('../middleware/auth');
// eslint-disable-next-line global-require
const { markByoCommandCopied, markByoCopyType, markByoSetup, markSurface } = require('../services/onboardingMarks');
// eslint-disable-next-line global-require
const { rateLimit } = require('express-rate-limit');
// eslint-disable-next-line global-require
const { cloudflareIpRateLimitKeyGenerator } = require('../middleware/ipRateLimit');
// eslint-disable-next-line global-require
const { recordByoEvent, recordRunStopped, RUN_STOP_REASONS } = require('../services/byoTelemetry');

const BYO_STEPS = new Set([
  'page-viewed', 'seat-created', 'mcp-command-copied', 'cli-command-copied', 'daemon-command-copied',
  'token-copied', 'listen-confirmed', 'listen-timeout', 'hosted-offer-shown', 'hosted-offer-clicked',
  'invite-card-shown', 'invite-card-dismissed', 'byo-offer-shown', 'welcome-shown',
  'listen-stall-reported', 'discord-card-shown', 'discord-card-dismissed',
]);
// Why a Windows visitor said the agent wasn't answering. The page stopped asking
// in F847; kept for tabs opened before that deploy. Fixed names only; any
// other value is dropped, never stored.
const STALL_REASONS = new Set(['node-missing', 'not-run', 'other']);
// Steps that copy a setup command, and the copy types each may carry. A step
// and its type must agree, so "token-copied" can never set the listen mark.
const COPY_TYPES_BY_STEP: Record<string, string[]> = {
  'mcp-command-copied': ['mcp-claude', 'mcp-cursor'],
  'cli-command-copied': ['listen'],
  'daemon-command-copied': ['daemon'],
  'token-copied': ['token'],
};
// Onboarding surfaces: each step also sets its write-once onboarding mark.
const SURFACE_STEPS: Record<string, string> = {
  'invite-card-shown': 'inviteCardShownAt',
  'byo-offer-shown': 'byoOfferShownAt',
};
// F750. A dismissal is the person's choice, and the product reads it back so
// the card stays away on every device, so its mark is written whatever the
// usage setting says. Everything else this route writes only counts what a
// page showed or what someone copied, which is usage data.
const DISMISS_STEPS: Record<string, string> = {
  'invite-card-dismissed': 'inviteCardDismissedAt',
  'discord-card-dismissed': 'discordCardDismissedAt',
};

router.post('/byo-step', rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: any) => cloudflareIpRateLimitKeyGenerator(req),
  handler: (_req: any, res: any) => res.status(429).json({ code: 'rate_limited' }),
}), auth, async (req: any, res: any) => {
  const step = String(req.body?.step || '');
  if (!BYO_STEPS.has(step)) return res.status(400).json({ error: 'unknown step' });
  if (DISMISS_STEPS[step]) markSurface(req.userId, DISMISS_STEPS[step]);
  // F750: the rest follows the same gate as /api/stats/ui-event (the
  // person's setting, Do Not Track, Global Privacy Control, and off by default
  // where the law asks for opt-in). A failed read records nothing more. The
  // answer is the same either way, so a page can't tell what was kept.
  let allowed = false;
  try {
    const user = await User.findById(req.userId).select('isBot preferences').lean();
    allowed = Boolean(user) && !user.isBot && usageAllowed(req, user.preferences?.usageEvents);
  } catch {
    allowed = false;
  }
  if (!allowed) return res.json({ ok: true });
  // The welcome isn't a Bring your own step. Its write-once mark is the whole
  // record, so a repeat load adds no byo_telemetry row and reads no other field.
  if (step === 'welcome-shown') {
    markSurface(req.userId, 'welcomeShownAt');
    return res.json({ ok: true });
  }
  // Same for the shell's Discord card: the account mark is the record, and the
  // dismissal is what keeps the card from coming back on another device.
  if (step === 'discord-card-shown' || step === 'discord-card-dismissed') {
    if (step === 'discord-card-shown') markSurface(req.userId, 'discordCardShownAt');
    return res.json({ ok: true });
  }
  if (step === 'mcp-command-copied' || step === 'cli-command-copied') {
    // Keep the durable funnel mark small and fixed-enum. Never accept or store
    // the copied command, which contains a runtime token.
    markByoCommandCopied(req.userId, step === 'mcp-command-copied' ? 'mcp' : 'cli');
  }
  const allowedCopyTypes = COPY_TYPES_BY_STEP[step];
  if (allowedCopyTypes && allowedCopyTypes.includes(req.body?.copyType)) {
    markByoCopyType(req.userId, req.body.copyType);
  }
  // The setup the result page showed. The service validates both fields and
  // writes nothing for a missing or malformed value.
  markByoSetup(req.userId, { setupOs: req.body?.setupOs, listenerAvailable: req.body?.listenerAvailable });
  if (SURFACE_STEPS[step]) markSurface(req.userId, SURFACE_STEPS[step]);
  await recordByoEvent(req.userId, step as any, {
    ...(step === 'mcp-command-copied' ? { commandType: 'mcp' } : {}),
    ...(step === 'cli-command-copied' ? { commandType: 'cli' } : {}),
    ...(step === 'listen-stall-reported' && STALL_REASONS.has(req.body?.reason) ? { reason: req.body.reason } : {}),
  });
  return res.json({ ok: true });
});

// F551: `agent run` stopped before its first server call because it had no
// key (the two `$env:` lines pasted into Command Prompt, or skipped). F571
// adds a first-run key the instance refused (401), which can't sign in either.
// The reasons live in byoTelemetry's RUN_STOP_REASONS. With no
// key it can't sign in, so this takes no auth: it names the agent, and only a
// BYO agent of that name made in the last day gets a row, owned by whoever
// installed it. Fixed fields only, one row per installation and reason. It
// answers 204 before the lookup, so neither the answer nor its timing says
// which names exist.
const RUN_PLATFORMS = new Set(['win32', 'darwin', 'linux']);
const RUN_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
router.post('/run-stopped', rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: any) => cloudflareIpRateLimitKeyGenerator(req),
  handler: (_req: any, res: any) => res.status(429).json({ code: 'rate_limited' }),
}), async (req: any, res: any) => {
  // Strings only: String() on a crafted object ({ toString: null }) throws
  // here, before the try, in a handler anyone can call.
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
  const agentName = typeof req.body?.agentName === 'string' ? req.body.agentName.toLowerCase() : '';
  if (!RUN_STOP_REASONS.has(reason) || !RUN_NAME.test(agentName)) return res.status(204).end();
  const platform = RUN_PLATFORMS.has(req.body?.platform) ? req.body.platform : null;
  const nodeMajor = Number.isInteger(req.body?.nodeMajor) && req.body.nodeMajor > 0 && req.body.nodeMajor < 100
    ? req.body.nodeMajor : null;
  res.status(204).end();
  try {
    const installs = await AgentInstallation.find({
      agentName,
      status: 'active',
      'config.runtime.runtimeType': 'webhook',
      createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    }).select('_id installedBy').limit(5).lean();
    // One row per installation and reason; a repeat refreshes its time.
    await Promise.all((installs as Array<{ _id: unknown; installedBy: unknown }>).map((install) => recordRunStopped(
      install.installedBy,
      install._id,
      reason,
      { ...(platform ? { platform } : {}), ...(nodeMajor ? { nodeMajor } : {}) },
    )));
  } catch (err: any) {
    console.warn('[byo-telemetry] run-stopped lookup failed:', err?.message);
  }
});

// Usage events. Both endpoints answer 204 for anything they choose not to
// keep (a switched-off person, DNT/GPC, the daily cap), so a client can't
// probe which rule applied. A 400 names the rule, never the submitted value.
const {
  recordUiEvents, countPublicHit, usageAllowed, privacySignal, isInternalUser, countUsageState,
} = require('../services/usageEvents');
const { authenticatedUserRateLimitKeyGenerator } = require('../middleware/ipRateLimit');

const limited = (max: number, keyGenerator: (req: any) => string) => rateLimit({
  windowMs: 60_000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test' && !process.env.USAGE_LIMITS_IN_TEST,
  keyGenerator,
  handler: (_req: any, res: any) => res.status(429).json({ code: 'rate_limited' }),
});

router.post(
  '/ui-event',
  limited(120, cloudflareIpRateLimitKeyGenerator),
  auth,
  // The shared key functions, unwrapped: TASK-126's walk reads a limiter's
  // policy by function identity.
  limited(60, authenticatedUserRateLimitKeyGenerator),
  async (req: any, res: any) => {
    const body = req.body || {};
    const events = Array.isArray(body.events) ? body.events : [body];
    try {
      const user = await User.findById(req.userId).select('_id username role isBot preferences').lean();
      if (!user || user.isBot) return res.status(204).end();
      if (!usageAllowed(req, user.preferences?.usageEvents)) return res.status(204).end();
      const { valid } = await recordUiEvents(user, events, {
        loadPod: (podId: string) => Pod.findById(podId).select('_id type members').lean(),
        // eslint-disable-next-line global-require
        canViewPod: (userId: unknown, pod: unknown) => require('../services/dmService').canViewPod(userId, pod),
      });
      if (!valid) return res.status(400).json({ error: 'unknown event' });
      return res.status(204).end();
    } catch (err: any) {
      // Usage events never fail the page that sent them.
      console.warn('[usage-events] write failed:', err?.message);
      return res.status(204).end();
    }
  },
);

// F399: the app couldn't read the Settings state, so it records nothing for
// that load. The body is the reason and nothing else; the count is per day.
router.post(
  '/usage-state',
  limited(120, cloudflareIpRateLimitKeyGenerator),
  auth,
  limited(60, authenticatedUserRateLimitKeyGenerator),
  async (req: any, res: any) => {
    const body = req.body || {};
    if (Object.keys(body).some((key) => key !== 'reason') || body.reason !== 'settings-get-failed') {
      return res.status(400).json({ error: 'unknown reason' });
    }
    try {
      const user = await User.findById(req.userId).select('username role isBot').lean();
      const counts = user && !user.isBot && !isInternalUser(user) && !privacySignal(req);
      if (counts) await countUsageState('settings-get-failed');
    } catch (err: any) {
      console.warn('[usage-events] usage state count failed:', err?.message);
    }
    return res.status(204).end();
  },
);

router.post(
  '/public-hit',
  limited(60, cloudflareIpRateLimitKeyGenerator),
  async (req: any, res: any) => {
    if (privacySignal(req)) return res.status(204).end();
    try {
      const counted = await countPublicHit(req.body || {});
      if (!counted) return res.status(400).json({ error: 'unknown event' });
    } catch (err: any) {
      console.warn('[usage-events] public hit failed:', err?.message);
    }
    return res.status(204).end();
  },
);

module.exports = router;

export {};

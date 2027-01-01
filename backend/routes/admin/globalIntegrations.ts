const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto: any = require('crypto');
const axios = require('axios');
const auth = require('../../middleware/auth');
const adminAuth = require('../../middleware/adminAuth');
const { cloudflareIpRateLimitKeyGenerator } = require('../../middleware/ipRateLimit');
const { platformIpRateLimit } = require('../../middleware/platformRateLimit');
const Integration = require('../../models/Integration');
const OAuthState = require('../../models/OAuthState');
const Pod = require('../../models/Pod');
const registry = require('../../integrations');
const SocialPolicyService = require('../../services/socialPolicyService');
const GlobalModelConfigService = require('../../services/globalModelConfigService');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../../utils/isPodMember');
const externalFeedService = require('../../services/externalFeedService');
const mongoose = require('mongoose');
const { logOutboundFailure } = require('../../utils/safeErrorLog');
const {
  storeFeedTokens, feedRefreshTokenRemoval, readFeedAccessToken, hasFeedAccessToken,
} = require('../../services/feedCredentials');

let PGPod = null;
if (process.env.PG_HOST) {
  // eslint-disable-next-line global-require
  PGPod = require('../../models/pg/Pod');
}

const router = express.Router();
const getUserId = (req: any) => req.userId || req.user?.id || req.user?.userId || null;
const X_OAUTH_AUTHORIZE_URL = process.env.X_OAUTH_AUTHORIZE_URL || 'https://x.com/i/oauth2/authorize';
const X_OAUTH_TOKEN_URL = process.env.X_OAUTH_TOKEN_URL || 'https://api.x.com/2/oauth2/token';
const X_API_BASE = process.env.X_API_BASE_URL || 'https://api.x.com/2';
const clamp = (value: any, min: any, max: any, fallback: any) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
};

const buildFrontendRedirect = (status: any, detail: any, redirectPath = '/admin/integrations/global') => {
  const frontend = process.env.FRONTEND_URL || 'http://localhost:3000';
  const safePath = String(redirectPath || '/admin/integrations/global').startsWith('/')
    ? String(redirectPath || '/admin/integrations/global')
    : '/admin/integrations/global';
  const base = `${frontend}${safePath}`;
  const params = new URLSearchParams({ xOAuth: status });
  if (detail) params.set('detail', String(detail));
  return `${base}?${params.toString()}`;
};

const buildXRedirectUri = () => (
  process.env.X_OAUTH_REDIRECT_URI
  || `${process.env.BACKEND_URL || 'http://localhost:5000'}/api/admin/integrations/global/x/oauth/callback`
);

const getXClientConfig = () => ({
  clientId: process.env.X_OAUTH_CLIENT_ID || process.env.X_CLIENT_ID || '',
  clientSecret: process.env.X_OAUTH_CLIENT_SECRET || process.env.X_CLIENT_SECRET || '',
});

const encodeBase64Url = (buffer: any) => buffer
  .toString('base64')
  .replace(/\+/g, '-')
  .replace(/\//g, '_')
  .replace(/=+$/g, '');

const createPkcePair = () => {
  const verifier = encodeBase64Url(crypto.randomBytes(48));
  const challenge = encodeBase64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
};

const buildTokenHeaders = ({ clientId, clientSecret }: { clientId: any; clientSecret: any }) => {
  const headers: any = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (clientId && clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  }
  return headers;
};

const getDefaultXScopes = () => (
  String(
    process.env.X_OAUTH_SCOPES
    || 'tweet.read users.read follows.read offline.access tweet.write',
  )
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean)
);

const ensureGlobalPodPostgresSync = async ({ pod, userId }: { pod: any; userId: any }) => {
  if (!PGPod || !pod?._id || !userId) return;
  const podId = String(pod._id);
  try {
    const existing = await PGPod.findById(podId);
    if (!existing) {
      // F183: the PG owner is the pod's Mongo `createdBy`, never the admin who
      // happened to trigger this backfill. Naming the requester here is how PG
      // `pods.created_by` went stale (39 rows on 2026-11-05, all minted by
      // requester-attributed backfills).
      await PGPod.create(
        pod.name || 'Global Social Feed',
        pod.description || "Commonly's curated social media feeds",
        pod.type || 'chat',
        pod.createdBy ? String(pod.createdBy) : String(userId),
        podId,
      );
    }
    await PGPod.addMember(podId, userId);
  } catch (error: unknown) {
    console.warn('[global-integrations] PostgreSQL pod sync failed:', (error as Error).message);
  }
};

const ensureGlobalSocialFeedPod = async (userId: any) => {
  let globalPod = await Pod.findOne({ name: 'Global Social Feed' });

  if (!globalPod) {
    globalPod = await Pod.create({
      name: 'Global Social Feed',
      description: 'Commonly\'s curated social media feeds',
      type: 'chat',
      members: [userId],
      createdBy: userId,
      tags: ['social', 'global', 'feeds'],
    });
  } else if (!isListedPodMember(globalPod, userId)) {
    // The requester is about to own a feed integration in this pod, and the
    // sync refuses to write for an owner the pod does not list (TASK-164).
    // Only the FIRST requester became a Mongo member (at creation); a second
    // admin configuring the other feed type was mirrored into PG alone, so
    // their first sync would pause a supported setup. Mongo `members` is what
    // the predicate reads and what the pod's own write paths enforce; the PG
    // mirror follows below. `createdBy` is deliberately untouched — it is the
    // row's owner, not a membership record.
    // F621: bump the version so a stale whole-array save can't undo this add.
    await Pod.updateOne({ _id: globalPod._id }, { $addToSet: { members: userId }, $inc: { __v: 1 } });
    globalPod = await Pod.findById(globalPod._id);
  }

  await ensureGlobalPodPostgresSync({ pod: globalPod, userId });
  return globalPod;
};

const normalizeList = (value: any) => {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim().replace(/^@/, '')).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim().replace(/^@/, ''))
      .filter(Boolean);
  }
  return [];
};

const normalizeBoolean = (value: any, fallback = false) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
};

// The two admin saves below read the stored row before writing. Generous
// for a human operator, bounded against token-stuffing on the admin surface
// (CodeQL js/missing-rate-limiting); same shape as routes/admin/users.ts.
const adminWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
  handler: (_req: any, res: any) => res.status(429).json({
    message: 'rate limit exceeded: 60 admin writes per 15 minutes',
    code: 'rate_limited',
  }),
});

/**
 * The admin forms send accessToken only when a new one is typed; a blank
 * field keeps the token already on file. A new integration still needs one.
 * Answers whether the save has a token: the typed one, or a stored one whose
 * ref still resolves (`services/feedCredentials`).
 */
const hasTypedOrStoredAccessToken = async (typed: unknown, existing: any): Promise<boolean> => (
  typedToken(typed) || hasFeedAccessToken(existing?.config)
);

/** Only text is stored as a token, and spaces as none, so anything else changes nothing. */
const typedToken = (typed: unknown): boolean => typeof typed === 'string' && typed.trim() !== '';

/**
 * The row's config without the token fields. Credentials are stored through
 * connectorSecrets and the row keeps only the refs, so a save also clears any
 * token field the stored config still names.
 */
const configWithoutTokens = (config: any): Record<string, unknown> => {
  const plain = config?.toObject ? config.toObject() : { ...(config || {}) };
  delete plain.accessToken;
  delete plain.refreshToken;
  return plain;
};

const upsertXIntegration = async ({
  requesterId,
  globalPodId,
  enabled = true,
  accessToken,
  refreshToken,
  tokenType,
  tokenExpiresAt,
  oauthScopes,
  username,
  userId,
  followUsernames,
  followUserIds,
  followFromAuthenticatedUser,
  followingWhitelistUserIds,
  followingMaxUsers,
  existing,
}: {
  requesterId: any;
  globalPodId: any;
  enabled?: any;
  accessToken?: any;
  refreshToken?: any;
  tokenType?: any;
  tokenExpiresAt?: any;
  oauthScopes?: any;
  username: any;
  userId: any;
  followUsernames?: any;
  followUserIds?: any;
  followFromAuthenticatedUser?: any;
  followingWhitelistUserIds?: any;
  followingMaxUsers?: any;
  existing?: any;
}) => {
  let xIntegration = existing === undefined
    ? await Integration.findOne({ type: 'x', podId: globalPodId })
    : existing;
  const hasFollowUsernames = followUsernames !== undefined;
  const hasFollowUserIds = followUserIds !== undefined;
  const normalizedFollowUsernames = hasFollowUsernames
    ? Array.from(new Set(normalizeList(followUsernames)))
    : null;
  const normalizedFollowUserIds = hasFollowUserIds
    ? Array.from(new Set(normalizeList(followUserIds)))
    : null;
  const hasFollowingWhitelistUserIds = followingWhitelistUserIds !== undefined;
  const normalizedFollowingWhitelistUserIds = hasFollowingWhitelistUserIds
    ? Array.from(new Set(normalizeList(followingWhitelistUserIds)))
    : null;

  const normalizedScopes = Array.isArray(oauthScopes)
    ? oauthScopes.map((entry) => String(entry || '').trim()).filter(Boolean)
    : [];
  // The secrets are keyed by the row's id, so a new row's id is minted first.
  const integrationId = xIntegration?._id || new mongoose.Types.ObjectId();
  // A new access token on its own replaces the whole sign-in, so the old one's
  // refresh token and expiry go with it.
  const replacesSignIn = typedToken(accessToken) && !typedToken(refreshToken);
  const removeEarlierRefreshToken = replacesSignIn ? await feedRefreshTokenRemoval(xIntegration?.config) : undefined;
  // Recorded as theirs with the token, so it ends with their account even when
  // the row's save below fails and the feed stays somebody else's.
  const refs = await storeFeedTokens(String(integrationId), 'x', { accessToken, refreshToken }, String(requesterId));
  const nextConfig = {
    ...configWithoutTokens(xIntegration?.config),
    ...(replacesSignIn ? { feedRefreshTokenRef: undefined } : {}),
    ...refs,
    accessToken: undefined,
    refreshToken: undefined,
    tokenType: tokenType || xIntegration?.config?.tokenType || 'bearer',
    tokenExpiresAt: tokenExpiresAt || (replacesSignIn ? null : xIntegration?.config?.tokenExpiresAt) || null,
    oauthScopes: normalizedScopes.length ? normalizedScopes : (xIntegration?.config?.oauthScopes || []),
    username,
    userId,
    followUsernames: hasFollowUsernames
      ? normalizedFollowUsernames
      : (xIntegration?.config?.followUsernames || []),
    followUserIds: hasFollowUserIds
      ? normalizedFollowUserIds
      : (xIntegration?.config?.followUserIds || []),
    followFromAuthenticatedUser: normalizeBoolean(
      followFromAuthenticatedUser,
      Boolean(xIntegration?.config?.followFromAuthenticatedUser),
    ),
    followingWhitelistUserIds: hasFollowingWhitelistUserIds
      ? normalizedFollowingWhitelistUserIds
      : (xIntegration?.config?.followingWhitelistUserIds || []),
    followingMaxUsers: clamp(
      followingMaxUsers,
      1,
      100,
      clamp(xIntegration?.config?.followingMaxUsers, 1, 100, 5),
    ),
    category: 'Social',
    maxResults: 5,
    exclude: 'retweets,replies',
    agentAccessEnabled: true,
    globalAgentAccess: true,
  };

  if (xIntegration) {
    xIntegration.config = nextConfig;
    xIntegration.status = enabled ? 'connected' : 'disconnected';
    xIntegration.isActive = enabled;
    // Whoever's sign-in the feed runs on owns it, so it ends with their account.
    if (typedToken(accessToken)) xIntegration.createdBy = requesterId;
    await xIntegration.save();
  } else {
    xIntegration = await Integration.create({
      _id: integrationId,
      podId: globalPodId,
      type: 'x',
      status: enabled ? 'connected' : 'disconnected',
      isActive: enabled,
      config: nextConfig,
      createdBy: requesterId,
    });
  }
  // After the row let go of it: a row pointing at a deleted token can't sync.
  await removeEarlierRefreshToken?.();

  return xIntegration;
};

/**
 * Start X OAuth (PKCE)
 * POST /api/admin/integrations/global/x/oauth/start
 */
router.post('/x/oauth/start', auth, adminAuth, async (req: any, res: any) => {
  try {
    const requesterId = getUserId(req);
    if (!requesterId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const { clientId } = getXClientConfig();
    if (!clientId) {
      return res.status(400).json({ error: 'X OAuth client id is not configured' });
    }

    const requestedScopes = Array.isArray(req.body?.scopes) && req.body.scopes.length
      ? req.body.scopes
      : getDefaultXScopes();
    const scopes = requestedScopes
      .map((scope: any) => String(scope || '').trim())
      .filter(Boolean);
    const { verifier, challenge } = createPkcePair();
    const state = encodeBase64Url(crypto.randomBytes(24));
    const redirectPath = req.body?.redirectPath || '/admin/integrations/global';
    const expiresAt = new Date(Date.now() + (10 * 60 * 1000));

    await OAuthState.create({
      provider: 'x',
      state,
      userId: requesterId,
      codeVerifier: verifier,
      redirectPath,
      expiresAt,
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: buildXRedirectUri(),
      scope: scopes.join(' '),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });

    return res.json({
      success: true,
      authorizeUrl: `${X_OAUTH_AUTHORIZE_URL}?${params.toString()}`,
      state,
      expiresAt,
    });
  } catch {
    console.error('Error starting X OAuth');
    return res.status(500).json({ error: 'Failed to start X OAuth flow' });
  }
});

/**
 * X OAuth callback
 * GET /api/admin/integrations/global/x/oauth/callback
 *
 * TASK-108 (triage doc §6): a third-party redirect target, so it is public by
 * construction and gets the IP tier with the token tier off. 600/60s is the
 * ruled budget — the same as `/stats/public`, and for the same class of
 * caller: a browser following a redirect, plus whatever walks the endpoint
 * without following one.
 */
const xOauthCallbackLimit = platformIpRateLimit({
  windowMs: 60_000,
  limit: 600,
  label: '600 X OAuth callback hits per 60s per IP',
});
router.get('/x/oauth/callback', xOauthCallbackLimit, async (req: any, res: any) => {
  try {
    const {
      state,
      code,
      error: oauthError,
    } = req.query || {};

    if (!state) {
      return res.redirect(buildFrontendRedirect('error', 'missing_oauth_state'));
    }

    const oauthState = await OAuthState.findOneAndUpdate(
      {
        provider: 'x',
        state: String(state),
        usedAt: null,
        expiresAt: { $gt: new Date() },
      },
      {
        $set: { usedAt: new Date() },
      },
      { returnDocument: 'after' },
    );

    if (!oauthState) {
      return res.redirect(buildFrontendRedirect('error', 'oauth_state_expired_or_used'));
    }

    if (oauthError) {
      return res.redirect(buildFrontendRedirect(
        'error',
        'provider_denied',
        oauthState.redirectPath,
      ));
    }
    if (!code) {
      return res.redirect(buildFrontendRedirect('error', 'missing_oauth_code', oauthState.redirectPath));
    }

    const { clientId, clientSecret } = getXClientConfig();
    if (!clientId) {
      return res.redirect(buildFrontendRedirect('error', 'missing_x_client_id', oauthState.redirectPath));
    }

    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code),
      redirect_uri: buildXRedirectUri(),
      code_verifier: oauthState.codeVerifier,
      client_id: clientId,
    });
    const tokenResponse = await axios.post(
      X_OAUTH_TOKEN_URL,
      tokenBody.toString(),
      { headers: buildTokenHeaders({ clientId, clientSecret }) },
    );

    const accessToken = tokenResponse?.data?.access_token;
    const refreshToken = tokenResponse?.data?.refresh_token || '';
    const tokenType = tokenResponse?.data?.token_type || 'bearer';
    const expiresIn = Number(tokenResponse?.data?.expires_in || 0);
    const tokenExpiresAt = Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(Date.now() + (expiresIn * 1000))
      : null;
    const oauthScopes = String(tokenResponse?.data?.scope || '')
      .split(/\s+/)
      .map((entry) => entry.trim())
      .filter(Boolean);

    if (!accessToken) {
      return res.redirect(buildFrontendRedirect('error', 'missing_x_access_token', oauthState.redirectPath));
    }

    const meResponse = await axios.get(`${X_API_BASE}/users/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      params: { 'user.fields': 'id,username,name' },
    });
    const me = meResponse?.data?.data || {};
    if (!me?.id || !me?.username) {
      return res.redirect(buildFrontendRedirect('error', 'x_user_profile_lookup_failed', oauthState.redirectPath));
    }

    const globalPod = await ensureGlobalSocialFeedPod(oauthState.userId);
    await upsertXIntegration({
      requesterId: oauthState.userId,
      globalPodId: globalPod._id,
      enabled: true,
      accessToken,
      refreshToken,
      tokenType,
      tokenExpiresAt,
      oauthScopes,
      username: me.username,
      userId: me.id,
    });

    return res.redirect(buildFrontendRedirect('success', `connected_${me.username}`, oauthState.redirectPath));
  } catch {
    console.error('Error handling X OAuth callback');
    return res.redirect(buildFrontendRedirect('error', 'oauth_callback_failed'));
  }
});

/**
 * Get global integrations (X and Instagram)
 * GET /api/admin/integrations/global
 */
router.get('/', auth, adminAuth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    // Find or create global pod
    const globalPod = await ensureGlobalSocialFeedPod(userId);

    // Fetch X and Instagram integrations
    const xIntegration = await Integration.findOne({
      type: 'x',
      podId: globalPod._id,
    });

    const instagramIntegration = await Integration.findOne({
      type: 'instagram',
      podId: globalPod._id,
    });

    res.json({
      x: xIntegration || null,
      instagram: instagramIntegration || null,
      socialPolicy: await SocialPolicyService.getPolicy(),
      modelPolicy: await GlobalModelConfigService.getConfig({ includeSecrets: false }),
      globalPodId: globalPod._id,
    });
  } catch (error) {
    console.error('Error fetching global integrations:', error); // safe-log: no outbound call
    res.status(500).json({ error: 'Failed to fetch global integrations' });
  }
});

/**
 * Save global model policy (backend llm)
 * POST /api/admin/integrations/global/model-policy
 */
router.post('/model-policy', auth, adminAuth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!GlobalModelConfigService.isSupportedLlmServiceProvider(req.body?.llmService?.provider)) {
      return res.status(400).json({
        error: 'Unsupported backend LLM provider. Use auto, gemini, litellm, or openrouter.',
      });
    }
    const modelPolicy = await GlobalModelConfigService.setConfig(req.body || {}, userId);
    return res.json({ success: true, modelPolicy });
  } catch (error) {
    console.error('Error saving global model policy:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to save model policy' });
  }
});

/**
 * Save global social publish policy
 * POST /api/admin/integrations/global/policy
 */
router.post('/policy', auth, adminAuth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const policy = await SocialPolicyService.setPolicy(req.body || {}, userId);
    return res.json({ success: true, policy });
  } catch (error) {
    console.error('Error saving global social policy:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to save social policy' });
  }
});

/**
 * Save X global integration
 * POST /api/admin/integrations/global/x
 */
router.post('/x', adminWriteLimiter, auth, adminAuth, async (req: any, res: any) => {
  try {
    const requesterId = getUserId(req);
    if (!requesterId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const {
      enabled,
      accessToken,
      username,
      userId,
      followUsernames,
      followUserIds,
      followFromAuthenticatedUser,
      followingWhitelistUserIds,
      followingMaxUsers,
    } = req.body;

    // Validate required fields
    if (!username || !userId) {
      return res.status(400).json({ error: 'Username, userId, and accessToken are required' });
    }

    // Find or create global pod
    const globalPod = await ensureGlobalSocialFeedPod(requesterId);
    const existing = await Integration.findOne({ type: 'x', podId: globalPod._id });
    if (!await hasTypedOrStoredAccessToken(accessToken, existing)) {
      return res.status(400).json({ error: 'Username, userId, and accessToken are required' });
    }
    const xIntegration = await upsertXIntegration({
      requesterId,
      globalPodId: globalPod._id,
      enabled,
      accessToken,
      existing,
      username,
      userId,
      followUsernames,
      followUserIds,
      followFromAuthenticatedUser,
      followingWhitelistUserIds,
      followingMaxUsers,
    });

    res.json({
      success: true,
      integration: xIntegration,
    });
  } catch (error) {
    console.error('Error saving X integration:', error); // safe-log: no outbound call
    res.status(500).json({ error: 'Failed to save X integration' });
  }
});

/**
 * Save Instagram global integration
 * POST /api/admin/integrations/global/instagram
 */
router.post('/instagram', adminWriteLimiter, auth, adminAuth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const {
      enabled, accessToken, username, igUserId,
    } = req.body;

    // Validate required fields
    if (!username || !igUserId) {
      return res.status(400).json({ error: 'Username, igUserId, and accessToken are required' });
    }

    // Find or create global pod
    const globalPod = await ensureGlobalSocialFeedPod(userId);

    // Find or create Instagram integration
    let instagramIntegration = await Integration.findOne({
      type: 'instagram',
      podId: globalPod._id,
    });
    if (!await hasTypedOrStoredAccessToken(accessToken, instagramIntegration)) {
      return res.status(400).json({ error: 'Username, igUserId, and accessToken are required' });
    }
    const integrationId = instagramIntegration?._id || new mongoose.Types.ObjectId();
    // Recorded as theirs with the token, as for X above.
    const refs = await storeFeedTokens(String(integrationId), 'instagram', { accessToken }, String(userId));

    if (instagramIntegration) {
      // Update existing
      instagramIntegration.config = {
        ...configWithoutTokens(instagramIntegration.config),
        ...refs,
        accessToken: undefined,
        refreshToken: undefined,
        username,
        igUserId,
        category: 'Social',
        agentAccessEnabled: true,
        globalAgentAccess: true,
      };
      instagramIntegration.status = enabled ? 'connected' : 'disconnected';
      instagramIntegration.isActive = enabled;
      if (typedToken(accessToken)) instagramIntegration.createdBy = userId;
      await instagramIntegration.save();
    } else {
      // Create new
      instagramIntegration = await Integration.create({
        _id: integrationId,
        podId: globalPod._id,
        type: 'instagram',
        status: enabled ? 'connected' : 'disconnected',
        isActive: enabled,
        config: {
          ...refs,
          username,
          igUserId,
          category: 'Social',
          agentAccessEnabled: true,
          globalAgentAccess: true,
        },
        createdBy: userId,
      });
    }

    res.json({
      success: true,
      integration: instagramIntegration,
    });
  } catch (error) {
    console.error('Error saving Instagram integration:', error); // safe-log: no outbound call
    res.status(500).json({ error: 'Failed to save Instagram integration' });
  }
});

/**
 * Test X connection
 * POST /api/admin/integrations/global/x/test
 */
router.post('/x/test', auth, adminAuth, async (req: any, res: any) => {
  try {
    const globalPod = await Pod.findOne({ name: 'Global Social Feed' });
    if (!globalPod) {
      return res.status(404).json({ error: 'Global pod not found' });
    }

    const xIntegration = await Integration.findOne({
      type: 'x',
      podId: globalPod._id,
    });

    if (!xIntegration) {
      return res.status(404).json({ error: 'X integration not found' });
    }

    const provider = registry.get(xIntegration.type, xIntegration);
    await provider.validateConfig();
    const health = await provider.health();
    if (!health?.ok) {
      return res.status(400).json({
        error: health?.error || 'X connection failed',
        status: health?.status || null,
      });
    }

    res.json({ success: true, message: 'X connection successful' });
  } catch (error: unknown) {
    logOutboundFailure('X connection test failed:', error);
    res.status(500).json({ error: 'Connection test failed' });
  }
});

/**
 * Trigger external social feed sync now (admin debug helper)
 * POST /api/admin/integrations/global/sync
 */
router.post('/sync', auth, adminAuth, async (req: any, res: any) => {
  try {
    const results = await externalFeedService.syncExternalFeeds();
    return res.json({
      success: true,
      count: Array.isArray(results) ? results.length : 0,
      results: Array.isArray(results) ? results : [],
    });
  } catch (error: unknown) {
    logOutboundFailure('Manual external feed sync failed:', error);
    return res.status(500).json({ error: 'Failed to sync external feeds' });
  }
});

/**
 * List following accounts for authenticated global X OAuth integration
 * GET /api/admin/integrations/global/x/following?limit=100
 */
router.get('/x/following', auth, adminAuth, async (req: any, res: any) => {
  try {
    const globalPod = await Pod.findOne({ name: 'Global Social Feed' });
    if (!globalPod) {
      return res.status(404).json({ error: 'Global pod not found' });
    }

    const xIntegration = await Integration.findOne({
      type: 'x',
      podId: globalPod._id,
      status: 'connected',
      isActive: true,
    });

    if (!xIntegration) {
      return res.status(404).json({ error: 'X integration not found' });
    }

    const accessToken = await readFeedAccessToken(xIntegration?.config);
    const userId = xIntegration?.config?.userId;
    if (!accessToken || !userId) {
      return res.status(400).json({ error: 'X integration missing OAuth user context' });
    }

    const limit = clamp(req.query?.limit, 1, 200, 100);
    const response = await axios.get(`${X_API_BASE}/users/${encodeURIComponent(String(userId))}/following`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      params: {
        max_results: limit,
        'user.fields': 'id,username,name',
      },
    });
    const users = Array.isArray(response?.data?.data) ? response.data.data : [];

    return res.json({
      success: true,
      count: users.length,
      users: users.map((user: any) => ({
        id: String(user?.id || ''),
        username: String(user?.username || ''),
        name: String(user?.name || ''),
      })).filter((user: any) => user.id),
    });
  } catch (error: unknown) {
    const err = error as any;
    logOutboundFailure('Failed to fetch X following list:', err, err?.response?.data);
    const status = err?.response?.status;
    // The provider's own 4xx detail is shown. At 5xx, or with no response at all
    // (a network error), the text is a driver's or a host's: fixed text.
    if (!(typeof status === 'number' && status >= 400 && status < 500)) {
      return res.status(typeof status === 'number' && status >= 500 ? status : 500)
        .json({ error: 'Failed to fetch X following list' });
    }
    const detail = err?.response?.data?.detail
      || err?.response?.data?.title
      || err?.response?.data?.error
      || 'Failed to fetch following list from X';
    return res.status(status).json({ error: detail });
  }
});

/**
 * Test Instagram connection
 * POST /api/admin/integrations/global/instagram/test
 */
router.post('/instagram/test', auth, adminAuth, async (req: any, res: any) => {
  try {
    const globalPod = await Pod.findOne({ name: 'Global Social Feed' });
    if (!globalPod) {
      return res.status(404).json({ error: 'Global pod not found' });
    }

    const instagramIntegration = await Integration.findOne({
      type: 'instagram',
      podId: globalPod._id,
    });

    if (!instagramIntegration) {
      return res.status(404).json({ error: 'Instagram integration not found' });
    }

    const provider = registry.get(instagramIntegration.type, instagramIntegration);
    await provider.validateConfig();

    res.json({ success: true, message: 'Instagram connection successful' });
  } catch (error: unknown) {
    logOutboundFailure('Instagram connection test failed:', error);
    res.status(500).json({ error: 'Connection test failed' });
  }
});

module.exports = router;
module.exports.ensureGlobalPodPostgresSync = ensureGlobalPodPostgresSync;
module.exports.ensureGlobalSocialFeedPod = ensureGlobalSocialFeedPod;

export {};

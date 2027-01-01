// eslint-disable-next-line global-require
const express = require('express');
// eslint-disable-next-line global-require
const axios = require('axios');
// eslint-disable-next-line global-require
const { resolveDiscordBotToken } = require('../utils/discordBotToken');
// eslint-disable-next-line global-require
const auth = require('../middleware/auth');
// eslint-disable-next-line global-require
const { requireObjectIdParam, INVALID_POD_ID } = require('../middleware/objectIdParam');
// eslint-disable-next-line global-require
const adminAuth = require('../middleware/adminAuth');
// eslint-disable-next-line global-require
const hostedMcpConnectRoutes = require('./hostedMcpConnect');
// eslint-disable-next-line global-require
const Integration = require('../models/Integration');
// eslint-disable-next-line global-require
const { upsertGithubGigBinding, removeGithubGigBinding } = require('../repositories/githubGigBindingRepository');
// eslint-disable-next-line global-require
const DiscordIntegration = require('../models/DiscordIntegration');
// eslint-disable-next-line global-require
const DiscordService = require('../services/discordService');
// eslint-disable-next-line global-require
const connectorSecrets = require('../services/connectorSecrets');
// eslint-disable-next-line global-require
const { DISCORD_WEBHOOK_URL } = require('../services/connectorSecretKinds');
// eslint-disable-next-line global-require
const { isFeedType, takeFeedTokens, storeFeedTokens, feedRefreshTokenRemoval } = require('../services/feedCredentials');
const { isChatTokenType, takeChatTokens, storeGroupmeAccessToken } = require('../services/chatConnectorTokens');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { buildCatalogEntries } = require('../integrations/catalog');
// eslint-disable-next-line global-require
const { manifests } = require('../integrations/manifests');
// eslint-disable-next-line global-require
const registry = require('../integrations');
// eslint-disable-next-line global-require
const { normalizeBufferMessage } = require('../integrations/normalizeBufferMessage');
// eslint-disable-next-line global-require
const { hash, randomSecret } = require('../utils/secret');
// eslint-disable-next-line global-require
const { mintConnectCode } = require('../services/telegramConnectCode');
// eslint-disable-next-line global-require
const {
  isConnectorTargetPod,
  isListedPodMember,
} = require('../services/connectorRelayPolicy');
// eslint-disable-next-line global-require
const { projectIntegrationForViewer, withoutConnectCode, withoutStoredLines } = require('../models/integrationPublicConfig');
// eslint-disable-next-line global-require
const { revokeConnectionGrants, SYSTEM_REVOKER } = require('../services/roomGrantService');
// eslint-disable-next-line global-require
const {
  removeConnection, removeGithubAppRepositoryConnection, HOSTED_MCP_TYPE,
} = require('../services/connectionRemovalService');
import { isGithubAppConfigured } from '../services/githubAppNames';
import { githubRepositoryListRateLimit } from '../middleware/githubRepositoryListRateLimit';
import { GithubConnectProofError, GITHUB_MCP_ENTRY_ID, listConnectRepositories, proveConnectRepository } from '../services/githubConnectProof';
import { loadSessionAccount, sessionRefusal } from '../services/sessionAccountService';
import { Types } from 'mongoose';
import {
  DISCORD_BINDING_ID_FIELDS, invalidDiscordIdError, isDiscordSnowflake, isSupplied,
  malformedDiscordBindingField, serverOwnedConfigError,
} from '../utils/discordBinding';
import { readDiscordInstallProof } from '../utils/discordInstallProof';
import {
  assertCanBindSurface, isSurfaceBindType, retargetsSurface, SurfaceBindRefusedError,
} from '../services/chatRelay/bindSurface';
import { liveRelayRefusalFor } from '../services/chatRelay/adapters';
// Keep this as an ESM import: static analysis recognizes the rate limiter at
// the route sink, while the middleware owns the shared token/IP bucket.
import {
  writeIntegrationsRateLimit,
  listIntegrationsRateLimit,
  ingestIngressRateLimit,
  ingestIntegrationsRateLimit,
} from '../middleware/integrationRateLimit';
import { logOutboundFailure, warnOutboundFailure } from '../utils/safeErrorLog';
import { logAdminPodAccess } from '../services/auditService';
import { isPersonalPodType } from '../services/podTypePolicyService';

// F90: the instance bot is in many guilds, so a request naming a guild proves
// nothing. The caller has authority over a guild when they themselves bound it
// to one of their pods before, or, on a first install, when they carry the
// OAuth callback's proof for this pod and guild (F89). A binding someone else
// made does not count: anyone can join a listed pod, and membership must not
// hand over every channel in that pod's guild. The channel list (routes/
// discord.ts) is looser, since it only shows channel names.
const hasDiscordGuildAuthority = async (
  userId: unknown, podId: string, guildId: string, install: unknown,
): Promise<boolean> => {
  const callerPods = await Pod.find({ $or: [{ members: userId }, { createdBy: userId }] })
    .select('_id')
    .lean();
  const podIds = (callerPods || []).map((pod: { _id: unknown }) => pod._id);
  if (podIds.length
    && await Integration.findOne({
      type: 'discord', 'config.serverId': guildId, podId: { $in: podIds }, createdBy: userId,
    })) return true;
  const proof = readDiscordInstallProof(install);
  return !!proof && proof.guildId === guildId && proof.podId === podId
    && proof.userId === String(userId)
    && podIds.some((id: unknown) => String(id) === podId);
};

// A text or announcement channel, the kinds the picker lists and a webhook
// can be made on; a thread, category or forum would fail after the row saves.
const WEBHOOK_CHANNEL_TYPES = new Set([0, 5]);

// The guild a channel belongs to, as Discord answers it, or '' when it doesn't
// (or when it is not a channel a connector can use).
const discordChannelGuild = async (channelId: string): Promise<string> => {
  if (!isDiscordSnowflake(channelId)) return '';
  try {
    const response = await axios.get(`https://discord.com/api/channels/${channelId}`, {
      headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` },
      timeout: 10_000,
    });
    const channel = response.data as { guild_id?: unknown; type?: unknown };
    if (!WEBHOOK_CHANNEL_TYPES.has(Number(channel?.type))) return '';
    return String(channel?.guild_id || '');
  } catch {
    return '';
  }
};

// The list lives in `utils/serverOwnedConfigKeys.ts` so the manifest contract
// and this strip read the same one (TASK-140).
// eslint-disable-next-line global-require
const { SERVER_OWNED_CONFIG_KEYS } = require('../utils/serverOwnedConfigKeys');
const stripServerOwnedConfig = (config: Record<string, unknown>): Record<string, unknown> => {
  const next = { ...config };
  SERVER_OWNED_CONFIG_KEYS.forEach((k: string) => { delete next[k]; });
  return next;
};

// liveRelay / relayAllAgentMessages are declared Boolean paths, so Mongoose
// casts on the way in while the guards below compare strictly (=== true).
// Mongoose's truth table is wider than 'true'/'false': 1, '1' and 'yes' are
// all stored as true. Anything that would be stored as a boolean but is not
// one the guards recognise must be refused at the edge, or the value skips
// the linkedUserId stamp and the group refusal (#1293 through a different
// literal). Accepted: true/false and the legacy string forms 'true'/'false';
// everything else is a 400, never a silent cast. agentAccessEnabled takes the
// same rule: the GroupMe saved-token guard below compares it strictly too.
const RELAY_FLAG_KEYS = ['liveRelay', 'relayAllAgentMessages', 'agentAccessEnabled'];
// Gate names become Mongo subdocument keys. They are accepted only in the
// canonical ObjectId form before a request can turn one into a dotted update
// path; this also gives every caller the same bounded membership-check cost.
const MAX_GATES_PER_WRITE = 100;
const isObjectIdKey = (value: string): boolean => /^[a-f\d]{24}$/i.test(value);
const readRelayFlags = (config: Record<string, unknown>): { next: Record<string, unknown>; invalid?: string } => {
  const next = { ...config };
  for (const k of RELAY_FLAG_KEYS) {
    const v = next[k];
    if (v === undefined) continue;
    if (v === true || v === 'true') next[k] = true;
    else if (v === false || v === 'false') next[k] = false;
    else return { next, invalid: k };
  }
  return { next };
};
const relayFlagError = (key: string) => ({ message: `${key} must be true or false` });

interface AuthReq {
  user?: { id: string; role?: string };
  integrationAuth?: boolean;
  integration?: Record<string, unknown>;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  header?: (name: string) => string | undefined;
}
interface Res {
  status: (n: number) => Res;
  json: (d: unknown) => void;
}

let validateRequiredConfig: (config: unknown, manifest: unknown) => void;
try {
  // eslint-disable-next-line global-require, import/no-unresolved, import/extensions
  ({ validateRequiredConfig } = require('../../packages/integration-sdk/src/manifest'));
} catch (_err) {
  validateRequiredConfig = (config: unknown, manifest: unknown) => {
    const m = manifest as { requiredConfig?: string[] };
    const required = m?.requiredConfig || [];
    const missing = required.filter((field) => {
      const c = config as Record<string, unknown>;
      const value = c?.[field];
      return value === undefined || value === null || value === '';
    });
    if (missing.length) {
      const error = Object.assign(new Error(`Missing fields: ${missing.join(', ')}`), { missing });
      throw error;
    }
  };
}

const router: ReturnType<typeof express.Router> = express.Router();

// hosted-MCP intake (§4) is public where it must be: an authorization server
// reads the client metadata document before anyone has consented, and its
// callback arrives with no bearer. Mounted before `/:podId` so the deeper path
// owns its own space.
router.use('/connect/hosted-mcp', hostedMcpConnectRoutes);

const resolveEffectiveConfig = (type: string, config: Record<string, unknown> = {}) => {
  // An X / Instagram row holds its token as a ref (`services/feedCredentials`),
  // so the stored ref satisfies the `accessToken` the manifest names; a request
  // that supplies a token satisfies it before the token is stored.
  if (isFeedType(type)) return { ...config, accessToken: config.accessToken || config.feedAccessTokenRef };
  if (type !== 'discord') return config;
  // env-first for every read, including this validation one (TASK-124).
  return { ...config, botToken: resolveDiscordBotToken(config.botToken) };
};

const getMissingRequiredFields = (type: string, config: unknown): string[] => {
  const manifest = (manifests as Record<string, { requiredConfig?: string[] }>)[type];
  if (!manifest?.requiredConfig?.length) return [];
  const effectiveConfig = resolveEffectiveConfig(type, config as Record<string, unknown>);
  return manifest.requiredConfig.filter((field) => {
    const value = (effectiveConfig as Record<string, unknown>)?.[field];
    return value === undefined || value === null || value === '';
  });
};

const isManifestComplete = (type: string, config: unknown) => getMissingRequiredFields(type, config).length === 0;

const validateManifestIfComplete = (type: string, config: unknown) => {
  const manifest = (manifests as Record<string, unknown>)[type];
  if (!manifest || !isManifestComplete(type, config)) return;
  validateRequiredConfig(resolveEffectiveConfig(type, config as Record<string, unknown>), manifest);
};

// TASK-168: `createdBy` records who made the pod and survives `leavePod`, so a
// pod-creator arm that reads the field alone admits someone who has left — to act
// on a pod whose channel they can no longer read. Every pod-creator arm in this
// file therefore also requires listed membership, the strict rule this file
// already imports from the connector policy (line 38). The admin and
// integration-creator arms are untouched: neither ever claimed pod membership.
async function canDeleteIntegration(integration: { createdBy?: { toString: () => string }; podId?: unknown } | null, userId: string): Promise<boolean> {
  const user = await User.findById(userId) as { role?: string } | null;
  if (!user) return false;
  if (user.role === 'admin') return true;
  const pod = await Pod.findById(integration?.podId) as { createdBy?: { toString: () => string } } | null;
  if (pod && pod.createdBy?.toString() === userId && isListedPodMember(pod, userId)) return true;
  if (integration?.createdBy?.toString() === userId) return true;
  return false;
}

type ManagedConnector = {
  scope?: unknown;
  createdBy?: { toString: () => string };
  podId?: unknown;
  config?: { linkedUserId?: unknown };
};

// Everything but removing a connector: the same people, except that the admin
// role doesn't open a personal pod (DMService.canViewPod), and an admin let in
// by the role alone to a private pod is logged. It covers seeing which keys a
// connector has, and ending one.
async function canOperateIntegration(
  integration: { createdBy?: { toString: () => string }; podId?: unknown } | null, userId: string,
): Promise<boolean> {
  if (!await canDeleteIntegration(integration, userId)) return false;
  if (String(integration?.createdBy || '') === userId) return true;
  const pod = await Pod.findById(integration?.podId) as { _id?: unknown; type?: string; publicRead?: boolean } | null;
  // Not the creator and not in the pod: only the admin role got them here.
  if (!pod || isListedPodMember(pod, userId)) return true;
  if (isPersonalPodType(pod.type)) return false;
  await logAdminPodAccess(userId, pod);
  return true;
}

// A user-scoped connector belongs to the person who made it, whichever pod it
// points at: only they make its codes and keys or push into it, as only they
// can PATCH it. A pod-scoped connector is managed by whoever may operate it.
async function canManageIntegration(integration: ManagedConnector, userId: string): Promise<boolean> {
  if (!userId) return false;
  if (integration.scope === 'user') return integration.createdBy?.toString() === userId;
  return canOperateIntegration(integration, userId);
}

// A connect code binds a chat whose messages are written as the connector's
// linked person, so once one is named the code is theirs alone to mint.
async function canMintConnectCode(integration: ManagedConnector, userId: string): Promise<boolean> {
  const linkedUserId = integration.config?.linkedUserId;
  if (linkedUserId && String(linkedUserId) !== userId) return false;
  return canManageIntegration(integration, userId);
}

// Who may see a connector's routing state: the connector's creator and an
// instance administrator. Every response that echoes a connector row to a pod
// member resolves its viewer here — `canDeleteIntegration` is the WRITE gate and
// it also admits the POD's creator, who may not have created this connector, so
// an echo that skips the projection hands that member back the very fields the
// pod read redacts (#1731 review). The projection itself lives with the rest of
// the Integration JSON contract in models/integrationPublicConfig; this is only
// the database read that supplies it.
type ConnectorViewer = { isAdmin: boolean; requesterId: string };

async function resolveConnectorViewer(viewerId?: unknown): Promise<ConnectorViewer> {
  // middleware/auth sets req.user.role only on the JWT branch, so an admin
  // caller is resolved from the database rather than from the request.
  const requester = await User.findById(viewerId) as { role?: string } | null;
  return { isAdmin: requester?.role === 'admin', requesterId: String(viewerId || '') };
}

const extractToken = (req: AuthReq) => {
  const authHeader = req.header?.('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) return authHeader.replace('Bearer ', '').trim();
  return req.header?.('x-commonly-integration-token');
};

const ingestAuth = async (req: AuthReq, res: Res, next: () => void) => {
  const token = extractToken(req);
  if (token && token.startsWith('cm_int_')) {
    const tokenHash = hash(token);
    const integration = await Integration.findOne({ 'ingestTokens.tokenHash': tokenHash }) as Record<string, unknown> | null;
    if (!integration) return res.status(401).json({ message: 'Invalid integration token' });
    try {
      await Integration.updateOne({ _id: integration._id, 'ingestTokens.tokenHash': tokenHash }, { $set: { 'ingestTokens.$.lastUsedAt': new Date() } });
    } catch (err) {
      console.warn('Failed to update integration token usage:', (err as Error).message);
    }
    req.integrationAuth = true;
    req.integration = integration;
    return next();
  }
  return auth(req, res, next);
};

router.get('/catalog', listIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const entries = await buildCatalogEntries({ userId: req.user?.id });
    res.json({ entries });
  } catch (error) {
    console.error('Error fetching integration catalog:', error); // safe-log: no outbound call
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GitHub App connections (one row per App, installation and repository) ──
//
// F172. A `github-app` row is one repository on one installation of one App:
// `tools` (the private commonly-tools App, admin route only) or `connect` (the
// public Commonly Connect App, self-serve with proof). An installation covers
// many repositories, so a row written here keeps its installation in `config`
// and leaves the top-level `installationId` unset: that field is unique per
// installation and still holds the rows written before F172. Grants on these
// rows name the row `_id`.
const GITHUB_SLUG = /^[A-Za-z0-9_.-]{1,100}$/;
const GITHUB_INSTALLATION_ID = /^\d{1,20}$/;

type GithubAppRowShape = {
  _id?: unknown;
  createdBy?: unknown;
  status?: unknown;
  revokedAt?: unknown;
  installationId?: unknown;
  config?: { app?: unknown; installationId?: unknown; owner?: unknown; repo?: unknown };
};

/** The row already holding (app, installation, repository), legacy rows included. */
const findGithubAppRepositoryRow = async (
  app: 'tools' | 'connect', installationId: string, repoKey: string,
): Promise<GithubAppRowShape | null> => {
  const rows = await Integration.find({
    type: 'github-app',
    $or: [{ installationId }, { 'config.installationId': installationId }],
  }).lean() as GithubAppRowShape[];
  return rows.find((row) => {
    const rowApp = row.config?.app === undefined || row.config?.app === null ? 'tools' : row.config.app;
    const rowKey = `${String(row.config?.owner || '')}/${String(row.config?.repo || '')}`.toLowerCase();
    return rowApp === app && rowKey === repoKey;
  }) || null;
};

const isDuplicateKeyError = (error: unknown): boolean => (error as { code?: unknown })?.code === 11000;

// The admin route binds a tools-App installation (our own org). It must never
// pass through the pod-member connector route: a member must never be able to
// bind the broker to Commonly's private App credential.
router.post('/github-app', writeIntegrationsRateLimit, auth, adminAuth, async (req: AuthReq, res: Res) => {
  try {
    const body = (req.body || {}) as { installationId?: unknown; owner?: unknown; repo?: unknown; ownerUserId?: unknown; app?: unknown };
    const installationId = String(body.installationId || '').trim();
    const owner = String(body.owner || '').trim();
    const repo = String(body.repo || '').trim();
    if (!installationId || !owner || !repo) {
      return res.status(400).json({ message: 'installationId, owner, and repo are required' });
    }
    if (!GITHUB_INSTALLATION_ID.test(installationId) || !GITHUB_SLUG.test(owner) || !GITHUB_SLUG.test(repo)) {
      return res.status(400).json({ message: 'installationId must be numeric, and owner and repo valid GitHub names' });
    }
    // A Connect row is created only with the person's own proof, on the
    // self-serve route; this route cannot write one.
    if (body.app !== undefined && body.app !== 'tools') {
      return res.status(400).json({ message: 'the administrator route binds commonly-tools installations only' });
    }
    // The connection owner is the granter of every grant on it. Default the
    // admin; a named owner must be a usable human account (never a bot).
    let ownerUserId = String(req.user?.id || '');
    if (body.ownerUserId !== undefined) {
      const named = String(body.ownerUserId || '').trim();
      const refusal = Types.ObjectId.isValid(named) && /^[a-f\d]{24}$/i.test(named)
        ? sessionRefusal(await loadSessionAccount(named))
        : 'missing';
      if (refusal) return res.status(400).json({ error: 'invalid_owner', message: 'ownerUserId must name an existing human account' });
      ownerUserId = named;
    }
    const repoKey = `${owner}/${repo}`.toLowerCase();
    const existing = await findGithubAppRepositoryRow('tools', installationId, repoKey);
    if (existing) {
      // Rows are immutable here: never reassign createdBy or retarget grants.
      return res.status(409).json({ error: 'connection_exists', message: 'that repository is already connected on this installation', integrationId: String(existing._id) });
    }
    const integration = new Integration({
      type: 'github-app',
      scope: 'user',
      status: 'connected',
      config: { app: 'tools', installationId, owner, repo, repoKey },
      createdBy: ownerUserId,
      isActive: true,
    });
    try {
      await integration.save();
    } catch (error) {
      if (isDuplicateKeyError(error)) return res.status(409).json({ error: 'connection_exists', message: 'that repository is already connected on this installation' });
      throw error;
    }
    return res.status(201).json({ integration });
  } catch (error) {
    logOutboundFailure('Error creating GitHub App integration:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Self-serve (F172): a signed-in person connects one repository of a Commonly
// Connect installation. The installation and repository are proven from the
// person's own GitHub App user token (services/githubConnectProof), never
// taken from the body, and the person becomes the owner. Remove it with
// DELETE /api/integrations/:id, which admits the row's creator.
router.post('/github-app/repositories', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const userId = String(req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    const body = (req.body || {}) as { installationId?: unknown; owner?: unknown; repo?: unknown };
    const installationId = typeof body.installationId === 'number' || typeof body.installationId === 'string'
      ? String(body.installationId).trim() : '';
    const owner = typeof body.owner === 'string' ? body.owner.trim() : '';
    const repo = typeof body.repo === 'string' ? body.repo.trim() : '';
    if (!GITHUB_INSTALLATION_ID.test(installationId) || !GITHUB_SLUG.test(owner) || !GITHUB_SLUG.test(repo)) {
      return res.status(400).json({ error: 'invalid_repository', message: 'installationId, owner and repo are required' });
    }
    // A row the broker could never sign for is not created.
    if (!isGithubAppConfigured('connect')) {
      return res.status(503).json({ error: 'github_app_not_configured', message: 'Commonly Connect is not configured on this instance' });
    }
    let proven;
    try {
      proven = await proveConnectRepository({ userId, installationId, owner, repo });
    } catch (error) {
      if (error instanceof GithubConnectProofError) {
        return res.status(error.statusCode).json({
          error: error.code,
          message: error.message,
          ...(error.code === 'github_connect_required'
            ? { connect: `/api/integrations/connect/hosted-mcp/${GITHUB_MCP_ENTRY_ID}/start` } : {}),
        });
      }
      throw error;
    }
    const repoKey = `${proven.owner}/${proven.repo}`.toLowerCase();
    // Before the read: a grant minted after this moment was minted on a row
    // that was live after the read, so it is not the dead row's to end.
    const readAt = new Date();
    const existing = await findGithubAppRepositoryRow('connect', proven.installationId, repoKey);
    if (existing) {
      // Only its owner learns which row it is.
      const own = String(existing.createdBy || '') === userId;
      // A row nobody can use (disconnected when its owner's GitHub connection
      // was removed, or revoked) does not hold the repository. A fresh proof
      // takes it: its owner revives it, or another person replaces the owner
      // (F173). Every grant on the row ends first, so none survives the change
      // of owner; the old owner's identity and memory are untouched. A
      // connected row is never taken.
      const stale = existing.status !== 'connected' || Boolean(existing.revokedAt);
      if (stale) {
        // F176: the row's old grants end BEFORE it goes live. The broker serves
        // a Connect grant to the row's current owner, so a revoke that failed
        // after the write would bring back the grants of whoever takes it:
        // its owner reviving it, or a former owner taking it back. Here a
        // failure answers 500 with the row still dead, and the retry ends them.
        // Only grants older than this request's read are reached, and the row
        // was dead then. A request that loses the write below therefore only
        // revoked grants the winner's own revoke ends too.
        await revokeConnectionGrants({ connection: existing, revokedBy: SYSTEM_REVOKER, createdBefore: readAt });
        // Then win the row, conditionally on it still being dead and still
        // held by the owner this request read (F174). A request that read a
        // row its owner has since revived loses here and revokes nothing newer
        // than its read. Grants minted between the read and the write then
        // end, as the system.
        const takenAt = new Date();
        const taken = await Integration.findOneAndUpdate(
          {
            _id: existing._id,
            createdBy: existing.createdBy,
            $or: [{ status: { $ne: 'connected' } }, { revokedAt: { $ne: null } }],
          },
          {
            $set: {
              createdBy: userId,
              status: 'connected',
              'config.owner': proven.owner,
              'config.repo': proven.repo,
              'config.repositoryId': proven.repositoryId,
            },
            $unset: { revokedAt: 1 },
          },
          { returnDocument: 'after' },
        );
        if (taken) {
          await revokeConnectionGrants({ connection: taken, revokedBy: SYSTEM_REVOKER, createdBefore: takenAt });
          return res.json({ integration: taken });
        }
      }
      return res.status(409).json({
        error: 'connection_exists',
        message: own ? 'you already connected this repository' : 'this repository is already connected by someone else',
        ...(own ? { integrationId: String(existing._id) } : {}),
      });
    }
    const integration = new Integration({
      type: 'github-app',
      scope: 'user',
      status: 'connected',
      config: {
        app: 'connect',
        installationId: proven.installationId,
        owner: proven.owner,
        repo: proven.repo,
        repoKey,
        repositoryId: proven.repositoryId,
      },
      createdBy: userId,
      isActive: true,
    });
    try {
      await integration.save();
    } catch (error) {
      if (isDuplicateKeyError(error)) return res.status(409).json({ error: 'connection_exists', message: 'this repository is already connected' });
      throw error;
    }
    return res.status(201).json({ integration });
  } catch (error) {
    logOutboundFailure('Error creating Commonly Connect repository connection:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// The picker for the route above: what the caller's own token could connect,
// less what they already have. Listing proves nothing; the POST still does.
router.get('/github-app/repositories', githubRepositoryListRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const userId = String(req.user?.id || '').trim();
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!isGithubAppConfigured('connect')) {
      return res.status(503).json({ error: 'github_app_not_configured', message: 'Commonly Connect is not configured on this instance' });
    }
    const listed = await listConnectRepositories({ userId });
    const own = await Integration.find({
      type: 'github-app', createdBy: userId, status: 'connected', revokedAt: null, 'config.app': 'connect',
    }).select('config.installationId config.repoKey').lean() as Array<{ config?: { installationId?: string; repoKey?: string } }>;
    // Keyed as the POST keys it: a reinstall under a new id is a new connection.
    const connected = new Set(own.map((row) => `${row.config?.installationId}:${row.config?.repoKey}`));
    return res.json({
      repositories: listed.repositories
        .filter(({ installationId, owner, repo }) => !connected.has(`${installationId}:${`${owner}/${repo}`.toLowerCase()}`)),
      truncated: listed.truncated,
    });
  } catch (error) {
    if (error instanceof GithubConnectProofError) {
      return res.status(error.statusCode).json({
        error: error.code,
        message: error.message,
        ...(error.code === 'github_connect_required'
          ? { connect: `/api/integrations/connect/hosted-mcp/${GITHUB_MCP_ENTRY_ID}/start` } : {}),
      });
    }
    logOutboundFailure('Error listing Commonly Connect repositories:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Explicit admin bind for the App-wide activity webhook. Connection creation
// alone never opts a repository into a pod or agent-visible activity.
router.put('/github-app/:id/gig-pod', writeIntegrationsRateLimit, auth, adminAuth, async (req: AuthReq, res: Res) => {
  const podId = String(req.body?.podId || '');
  const integrationId = String(req.params?.id || '');
  if (!Types.ObjectId.isValid(podId)) return res.status(400).json({ message: 'Valid podId required' });
  if (!Types.ObjectId.isValid(integrationId)) return res.status(404).json({ message: 'GitHub App connection not found' });
  const integration = await Integration.findOne({ _id: integrationId, type: 'github-app', isActive: true, status: 'connected' }).lean();
  if (!integration) return res.status(404).json({ message: 'GitHub App connection not found' });
  const owner = String(req.body?.owner || integration.config?.owner || '').toLowerCase();
  const repo = String(req.body?.repo || integration.config?.repo || '').toLowerCase();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
    return res.status(400).json({ message: 'Valid owner and repo required' });
  }
  const pod = await Pod.findById(new Types.ObjectId(podId)).select('type members').lean();
  if (!pod) return res.status(404).json({ message: 'Pod not found' });
  if (pod.type === 'agent-room' || pod.type === 'agent-dm' || pod.type === 'agent-admin') {
    return res.status(400).json({ message: 'GitHub activity requires a shared pod' });
  }
  if (!pod.members?.some((member: unknown) => String(member) === String(req.user?.id))) {
    return res.status(403).json({ message: 'Only pod members can bind GitHub activity' });
  }
  // ADR-034: the binding's store (repositories/githubGigBindingRepository) makes
  // the same Mongoose upsert in mongo; dual and pg-read also copy it to Postgres.
  let binding: unknown;
  try {
    const installationId = String(integration.installationId || integration.config?.installationId || '');
    binding = await upsertGithubGigBinding(
      { installationId, owner, repo },
      new Types.ObjectId(podId),
      new Types.ObjectId(String(req.user?.id)),
    );
  } catch (error) {
    logOutboundFailure('Error binding GitHub activity to a pod:', error);
    return res.status(500).json({ message: 'Server error' });
  }
  return res.json({ binding });
});

router.delete('/github-app/:id/gig-pod', writeIntegrationsRateLimit, auth, adminAuth, async (req: AuthReq, res: Res) => {
  const integrationId = String(req.params?.id || '');
  if (!Types.ObjectId.isValid(integrationId)) return res.status(404).json({ message: 'GitHub App connection not found' });
  const integration = await Integration.findOne({ _id: integrationId, type: 'github-app' }).lean();
  if (!integration) return res.status(404).json({ message: 'GitHub App connection not found' });
  const owner = String(req.body?.owner || integration.config?.owner || '').toLowerCase();
  const repo = String(req.body?.repo || integration.config?.repo || '').toLowerCase();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) return res.status(400).json({ message: 'Valid owner and repo required' });
  try {
    const installationId = String(integration.installationId || integration.config?.installationId || '');
    await removeGithubGigBinding({ installationId, owner, repo });
  } catch (error) {
    logOutboundFailure('Error unbinding GitHub activity from a pod:', error);
    return res.status(500).json({ message: 'Server error' });
  }
  return res.status(204).json({});
});

router.post('/ingest', ingestIngressRateLimit, ingestIntegrationsRateLimit, ingestAuth, async (req: AuthReq, res: Res) => {
  try {
    const { provider, integrationId, event, messages } = (req.body || {}) as { provider?: string; integrationId?: string; event?: unknown; messages?: unknown[] };
    const { integration: tokenIntegration } = req;
    let integration = tokenIntegration as Record<string, unknown> | null | undefined;
    if (!integrationId && !integration) return res.status(400).json({ message: 'integrationId is required' });
    if (!integration) integration = await Integration.findById(integrationId).lean();
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    // A signed-in session (not a cm_int_ token) may push only where it could
    // mint an ingest token: the mint route's own gate, so this path grants
    // nothing the mint does not. The buffer feeds summaries and agent context.
    if (!req.integrationAuth && !await canManageIntegration(integration, req.user?.id || '')) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (integrationId && (integration._id as { toString: () => string }).toString() !== integrationId.toString()) return res.status(400).json({ message: 'integrationId does not match token' });
    const providerName = provider || (integration.type as string);
    if (providerName !== integration.type) return res.status(400).json({ message: 'Provider does not match integration type' });
    let normalizedMessages: unknown[] = [];
    if (Array.isArray(messages) && messages.length > 0) {
      normalizedMessages = messages;
    } else if (event) {
      let providerInstance: { ingestEvent: (e: unknown) => Promise<unknown[]> };
      try { providerInstance = registry.get(providerName, integration); }
      catch (_err) { return res.status(400).json({ message: 'Provider not registered' }); }
      normalizedMessages = await providerInstance.ingestEvent(event);
    } else {
      return res.status(400).json({ message: 'event or messages is required' });
    }
    const bufferMessages = (normalizedMessages || []).map(normalizeBufferMessage).filter(Boolean);
    if (bufferMessages.length === 0) return res.json({ success: true, count: 0 });
    const maxBufferSize = (integration.config as { maxBufferSize?: number })?.maxBufferSize || 1000;
    await Integration.findByIdAndUpdate(integration._id, { $push: { 'config.messageBuffer': { $each: bufferMessages, $slice: -1 * maxBufferSize } } });
    res.json({ success: true, count: bufferMessages.length });
  } catch (error) {
    logOutboundFailure('Error ingesting integration event:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/ingest-tokens', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const { label } = (req.body || {}) as { label?: string };
    const integration = await Integration.findById(id) as { _id: unknown; createdBy?: { toString: () => string }; podId?: unknown; ingestTokens?: Array<unknown>; save: () => Promise<void> } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const canUpdate = await canManageIntegration(integration, req.user?.id || '');
    if (!canUpdate) return res.status(403).json({ message: 'Not authorized' });
    const token = `cm_int_${randomSecret(16)}`;
    const tokenHash = hash(token);
    integration.ingestTokens = integration.ingestTokens || [];
    integration.ingestTokens.push({ tokenHash, label: label || '', createdBy: req.user?.id, createdAt: new Date() });
    await integration.save();
    res.json({ token });
  } catch (error) {
    console.error('Error issuing ingest token:', error); // safe-log: no outbound call
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:id/ingest-tokens', listIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const integration = await Integration.findById(id) as { createdBy?: { toString: () => string }; podId?: unknown; ingestTokens?: Array<{ _id: { toString: () => string }; label?: string; createdAt?: Date; lastUsedAt?: Date; createdBy?: unknown }> } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const canUpdate = await canOperateIntegration(integration, req.user?.id || '');
    if (!canUpdate) return res.status(403).json({ message: 'Not authorized' });
    const tokens = (integration.ingestTokens || []).map((token) => ({ id: token._id.toString(), label: token.label, createdAt: token.createdAt, lastUsedAt: token.lastUsedAt, createdBy: token.createdBy }));
    res.json({ tokens });
  } catch (error) {
    console.error('Error listing ingest tokens:', error); // safe-log: no outbound call
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/:id/ingest-tokens/:tokenId', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id, tokenId } = req.params || {};
    const integration = await Integration.findById(id) as { createdBy?: { toString: () => string }; podId?: unknown; ingestTokens?: Array<{ _id: { toString: () => string } }>; save: () => Promise<void> } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const canUpdate = await canOperateIntegration(integration, req.user?.id || '');
    if (!canUpdate) return res.status(403).json({ message: 'Not authorized' });
    const before = integration.ingestTokens?.length || 0;
    integration.ingestTokens = (integration.ingestTokens || []).filter((token) => token._id.toString() !== tokenId);
    if ((integration.ingestTokens || []).length === before) return res.status(404).json({ message: 'Token not found' });
    await integration.save();
    res.json({ success: true });
  } catch (error) {
    console.error('Error revoking ingest token:', error); // safe-log: no outbound call
    res.status(500).json({ message: 'Server error' });
  }
});

// Same read bucket as /user/all: token-hash/IP keyed, ahead of auth, so the
// membership lookup below cannot be driven unmetered (CodeQL
// js/missing-rate-limiting on the gated route).
// A non-ObjectId here is a guessed path ("connections", "tools",
// "hosted-mcp" in the 11-07 log), not a pod: 400 before the cast (F330).
router.get('/:podId', listIntegrationsRateLimit, auth, requireObjectIdParam('podId', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  try {
    const { podId } = req.params || {};
    // Pod-scoped content: canViewPod decides (members, admins, some
    // people for an agent-dm), the same gate every other pod-scoped read uses. Until #1673
    // any signed-in user could list any pod's rows.
    const pod = await Pod.findById(podId);
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const DMService = require('../services/dmService');
    if (!await DMService.canViewPod(req.user?.id, pod, { opening: true })) return res.status(403).json({ message: 'Access denied' });
    const integrations = await Integration.find({ podId, isActive: true }).populate('createdBy', 'username').populate('platformIntegration');
    // Routing state is the connector's, not the pod's: a member who did not
    // create this connector sees that it is linked (config.linked) and to
    // which chat (config.chatTitle), never the external chat id, the identity
    // inbound messages are authored as, or the reply/digest tables. The
    // connector's creator and an instance administrator see the row whole.
    // canViewPod admits every pod member, so the projection is what keeps a
    // shared pod's other connectors from being readable here. No surface reads
    // a Telegram connect code from this list (the Connectors page reads the
    // owner's /user/all), so it is dropped for every viewer.
    const viewer = await resolveConnectorViewer(req.user?.id);
    return res.json(integrations.map((integration: unknown) => withoutConnectCode(projectIntegrationForViewer(integration, viewer))));
  } catch (error) {
    console.error('Error fetching integrations:', error); // safe-log: no outbound call
    res.status(500).json({ message: 'Server error' });
  }
});

// F161: "Add the bot again" on a Discord row that dropped starts a fresh
// install, and the bind below writes a new row. The caller's own dropped rows
// on the same pod, guild and channel are then retired the way Remove retires a
// row: grants revoked, webhook deleted, platform record gone. The row itself is
// kept, inactive, rather than deleted. Best effort: a failure here leaves a
// stale row, never a failed bind.
const retireDroppedDiscordRows = async (
  keepId: unknown, podId: unknown, userId: string, serverId: string, channelId: string,
): Promise<void> => {
  // Every value comes from the request path: pin each to the shape it must
  // have, so the filter can only ever hold plain strings.
  const guild = String(serverId);
  const channel = String(channelId);
  const pod = String(podId);
  if (!/^\d{17,20}$/.test(guild) || !/^\d{17,20}$/.test(channel) || !/^[a-f0-9]{24}$/i.test(pod)) return;
  let dropped: Array<{ _id: unknown }> = [];
  try {
    dropped = await Integration.find({
      _id: { $ne: String(keepId) },
      type: 'discord',
      isActive: true,
      podId: pod,
      createdBy: String(userId),
      'config.serverId': guild,
      'config.channelId': channel,
      status: { $in: ['error', 'disconnected'] },
    }) as Array<{ _id: unknown }>;
  } catch (error) {
    console.warn(`Discord rebind: could not look up dropped rows: ${(error as Error).message}`);
    return;
  }
  await Promise.all(dropped.map(async (row) => {
    try {
      await revokeConnectionGrants({ connection: row, revokedBy: userId });
      const service = new DiscordService(row._id);
      if (await service.initialize()) await service.disconnect();
      await DiscordIntegration.findOneAndDelete({ integrationId: row._id });
      await Integration.findByIdAndUpdate(row._id, { $set: { isActive: false, status: 'disconnected' } });
    } catch (error) {
      console.warn(`Discord rebind: could not retire integration ${String(row._id)}: ${(error as Error).message}`);
    }
  }));
};

router.post('/', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, type, config } = (req.body || {}) as { podId?: string; type?: unknown; config?: Record<string, unknown> };
    // First, so every check below compares a string: an array or object `type`
    // must not reach the shared-surface gate or a Mongoose cast (F143).
    if (type !== undefined && typeof type !== 'string') return res.status(400).json({ message: 'type must be a string' });
    if (!podId || !type || !config) return res.status(400).json({ message: 'Missing required fields' });
    if (type === 'github-app') return res.status(400).json({ message: 'github-app connections require the administrator route' });
    // `hosted-mcp` is refused by NAME for the reason the type exists (TASK-172,
    // scope §2): a connected row may only be written by the entry's OAuth
    // callback, so `createdBy` is always the person who consented. The manifest
    // lookup below already answers 400 for a type it does not know, but that
    // refusal would disappear the day a manifest is added, and it does not say
    // why. A row that named its own `entryId`, `grantedScope` or
    // `credentialRef` from a body would be a consent nobody gave.
    if (type === 'hosted-mcp') {
      return res.status(400).json({
        message: 'hosted-mcp connections are created by the vendor consent flow: '
          + 'GET /api/integrations/connect/hosted-mcp/:entryId/start',
      });
    }
    // This block refuses an id in a shape Discord would not accept, and a
    // supplied `botToken` rather than stripping it, because a 200 for a write we
    // ignored reports a binding that does not exist. Both refusals run before
    // the row is saved and before the webhook is created.
    if (type === 'discord') {
      const malformed = malformedDiscordBindingField(config);
      if (malformed) return res.status(400).json(invalidDiscordIdError(malformed));
      if (isSupplied(config.botToken)) return res.status(400).json(serverOwnedConfigError('botToken'));
    }
    const manifest = (manifests as Record<string, unknown>)[type];
    if (!manifest) return res.status(400).json({ message: 'Unsupported integration type' });
    if ('linkedUserId' in config && String(config.linkedUserId) !== String(req.user?.id)) {
      return res.status(400).json({ message: 'linkedUserId is derived from the authenticated caller and cannot be set' });
    }
    // Membership gate: an integration relays a pod's content outward and
    // authors content into it — a WRITE, so it takes the strict predicate the
    // pod's own write path runs: `pod.members` alone, no creator bypass and no
    // admin read-bypass (TASK-161; DMService.canViewPod's admin clause exists
    // for read observability, and would make "only members can write here"
    // untrue). Plain findById: unit mocks resolve a bare doc.
    const targetPod = await Pod.findById(String(podId));
    // The target predicate, not membership alone: a created connector makes this
    // pod a relay target, and the pod types the default listing hides have no
    // gate UI, so a connector pointed at one is invisible from the page that
    // would show it (TASK-171).
    if (!targetPod || !isConnectorTargetPod(targetPod, req.user?.id)) {
      return res.status(403).json({ message: 'Access denied' });
    }
    const relay = readRelayFlags(stripServerOwnedConfig(config));
    if (relay.invalid) return res.status(400).json(relayFlagError(relay.invalid));
    const nextConfig: Record<string, unknown> = relay.next;
    if (type === 'telegram') Object.assign(nextConfig, mintConnectCode());
    // F131: the installer's Discord user id, from the OAuth callback's proof and
    // nowhere else (a body copy was stripped above). Only a proof for this pod,
    // this guild and this caller counts; without one the row has no proven
    // Discord author and cannot relay live.
    if (type === 'discord') {
      const proof = readDiscordInstallProof((req.body as { install?: unknown })?.install);
      if (proof?.discordUserId && proof.podId === String(podId)
        && proof.guildId === String(config.serverId) && proof.userId === String(req.user?.id)) {
        nextConfig.discordUserId = proof.discordUserId;
      }
    }
    // First-run default: mirror. A fresh connector has no leadAgentUsername
    // and its agents use no escalation markers, so attention mode relays
    // NOTHING — a new user's first experience of the bridge would be silence.
    // Mirror shows everything; the Connected message teaches /mode attention.
    if (type === 'telegram' && nextConfig.relayAllAgentMessages === undefined) {
      nextConfig.relayAllAgentMessages = true;
      if (nextConfig.liveRelay === undefined) nextConfig.liveRelay = true;
    }
    // Ordering is load-bearing: the default above may have just switched
    // liveRelay on, and a live relay with no linkedUserId authors nothing
    // inbound (the bridge fails closed on a missing linked user) while still
    // streaming outbound. The creator IS the authenticated caller, so the
    // defaulted case is stamped exactly like an explicit liveRelay:true.
    if (nextConfig.liveRelay === true) nextConfig.linkedUserId = req.user?.id;
    // The platform's live-relay rule (its adapter's declaration), on the config
    // as it will be stored, before the row or any webhook exists.
    if (nextConfig.liveRelay === true) {
      const refusal = liveRelayRefusalFor(
        type, { config: nextConfig, createdBy: req.user?.id, pod: targetPod }, String(req.user?.id || ''),
      );
      if (refusal) return res.status(400).json({ message: refusal });
    }
    const missingRequired = getMissingRequiredFields(type, nextConfig);
    if (type === 'discord' && missingRequired.length) return res.status(400).json({ message: `Missing required fields: ${missingRequired.join(', ')}`, missing: missingRequired });
    // F143: a chat surface people outside the pod can read (a Slack channel, a
    // Discord channel, a Telegram group) takes authority over the POD — its
    // creator or an instance admin — not membership. Before the row or any
    // Discord webhook exists. `nextConfig` is past the server-owned strip, so a
    // body cannot claim a private chat; a Telegram row's chat is judged where
    // its code is redeemed (routes/webhooks/telegram.ts).
    if (isSurfaceBindType(type)) {
      await assertCanBindSurface({
        userId: req.user?.id, pod: targetPod, type, config: nextConfig,
      });
    }
    if (type === 'discord') {
      // Guild authority, then the channel. One answer for both refusals, as on
      // the channel list. The prior-binding arm proves the guild, not the pod:
      // the rule above is what keeps a plain member from bridging a pod.
      const guildId = String(config.serverId);
      const install = (req.body as { install?: unknown })?.install;
      if (!await hasDiscordGuildAuthority(req.user?.id, String(podId), guildId, install)
        || await discordChannelGuild(String(config.channelId)) !== guildId) {
        return res.status(404).json({ message: 'Guild not found' });
      }
    }
    if (missingRequired.length && (req.body as { status?: string })?.status === 'connected') return res.status(400).json({ message: `Missing required fields: ${missingRequired.join(', ')}`, missing: missingRequired });
    validateManifestIfComplete(type, nextConfig);
    let rowConfig = nextConfig;
    const integrationId = new Types.ObjectId();
    if (isFeedType(type)) {
      // The token is stored through connectorSecrets under the row's id; the row
      // is created holding only its ref.
      const { rest, tokens } = takeFeedTokens(nextConfig);
      rowConfig = { ...rest, ...await storeFeedTokens(String(integrationId), type, tokens) };
    }
    if (isChatTokenType(type)) {
      // GroupMe's token is stored through connectorSecrets; Slack's copy has no
      // reader and is dropped (TASK-539).
      const { rest, accessToken } = takeChatTokens(type, nextConfig);
      rowConfig = { ...rest, ...await storeGroupmeAccessToken(String(integrationId), accessToken) };
    }
    const integration = new Integration({
      _id: integrationId, podId, type, config: rowConfig, createdBy: req.user?.id, status: 'pending',
    });
    await integration.save();
    let platformIntegration = null;
    if (type === 'discord') {
      const webhookResponse = await axios.post(`https://discord.com/api/channels/${config.channelId}/webhooks`, { name: 'Commonly Bot', avatar: null }, { headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' } });
      const webhook = webhookResponse.data as { id: string; token: string };
      // The webhook URL is a bearer credential (it embeds the token), so it goes
      // into the connector-secret envelope and the row keeps only the ref — the
      // shape the Slack bind already uses for its bot token. `webhookId` is not a
      // secret and stays on the platform document. No botToken copy either: that
      // token is instance-wide and read from the environment on every use, and
      // storing it is what made a rotation miss integrations that already existed
      // (TASK-124).
      const webhookUrlRef = await connectorSecrets.put(
        String(integration._id),
        DISCORD_WEBHOOK_URL,
        `https://discord.com/api/webhooks/${webhook.id}/${webhook.token}`,
      );
      await Integration.findByIdAndUpdate(integration._id, { $set: { 'config.webhookUrlRef': webhookUrlRef } });
      platformIntegration = new DiscordIntegration({ integrationId: integration._id, serverId: config.serverId, serverName: config.serverName, channelId: config.channelId, channelName: config.channelName, webhookId: webhook.id, permissions: config.permissions || ['read_messages', 'send_messages'] });
      await platformIntegration.save();
    } else if (['slack', 'groupme', 'telegram', 'messenger', 'whatsapp', 'x', 'instagram'].includes(type)) {
      integration.status = isManifestComplete(type, rowConfig) ? 'connected' : 'pending';
      await integration.save();
    } else {
      return res.status(400).json({ message: 'Unsupported integration type' });
    }
    if (type === 'discord') {
      const service = new DiscordService(integration._id);
      const initialized = await service.initialize();
      if (!initialized) return res.status(500).json({ message: 'Failed to initialize integration' });
      const connected = await service.connect();
      if (!connected) console.warn('Integration initialized but failed to connect');
      await retireDroppedDiscordRows(
        integration._id, podId, String(req.user?.id), String(config.serverId), String(config.channelId),
      );
    }
    res.status(201).json({ integration, platformIntegration });
  } catch (error) {
    if (error instanceof SurfaceBindRefusedError) return res.status(403).json(error.body);
    logOutboundFailure('Error creating integration:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/connect', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const integration = await Integration.findById(id) as { type?: string; podId?: unknown } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const pod = await Pod.findById(integration.podId) as { createdBy?: { toString: () => string } } | null;
    if (!pod || pod.createdBy?.toString() !== req.user?.id
      || !isListedPodMember(pod, req.user?.id)) return res.status(403).json({ message: 'Access denied' });
    let service: { connect: () => Promise<boolean> } | null = null;
    if (integration.type === 'discord') service = new DiscordService(id);
    else if (integration.type !== 'slack') return res.status(400).json({ message: 'Unsupported integration type' });
    const connected = service ? await service.connect() : true;
    if (connected) res.json({ message: 'Integration connected successfully' });
    else res.status(500).json({ message: 'Failed to connect integration' });
  } catch (error) {
    logOutboundFailure('Error connecting integration:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/disconnect', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const integration = await Integration.findById(id) as { type?: string; podId?: unknown } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const pod = await Pod.findById(integration.podId) as { createdBy?: { toString: () => string } } | null;
    if (!pod || pod.createdBy?.toString() !== req.user?.id
      || !isListedPodMember(pod, req.user?.id)) return res.status(403).json({ message: 'Access denied' });
    if (integration.type !== 'discord') return res.status(400).json({ message: 'Unsupported integration type' });
    const service = new DiscordService(id);
    const disconnected = await service.disconnect();
    if (disconnected) res.json({ message: 'Integration disconnected successfully' });
    else res.status(500).json({ message: 'Failed to disconnect integration' });
  } catch (error) {
    logOutboundFailure('Error disconnecting integration:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:id/stats', listIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const integration = await Integration.findById(id) as { type?: string; podId?: unknown } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const pod = await Pod.findById(integration.podId) as { createdBy?: { toString: () => string } } | null;
    if (!pod || pod.createdBy?.toString() !== req.user?.id
      || !isListedPodMember(pod, req.user?.id)) return res.status(403).json({ message: 'Access denied' });
    let service: { getStats: () => Promise<unknown> } | null = null;
    if (integration.type === 'discord') service = new DiscordService(id);
    else if (integration.type !== 'slack') return res.status(400).json({ message: 'Unsupported integration type' });
    const stats = service ? await service.getStats() : { connected: true };
    res.json(stats);
  } catch (error) {
    logOutboundFailure('Error getting integration stats:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:id/messages', listIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const { limit, before } = req.query || {};
    const integration = await Integration.findById(id) as { type?: string; podId?: unknown } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const pod = await Pod.findById(integration.podId) as { createdBy?: { toString: () => string } } | null;
    if (!pod || pod.createdBy?.toString() !== req.user?.id
      || !isListedPodMember(pod, req.user?.id)) return res.status(403).json({ message: 'Access denied' });
    if (integration.type === 'discord') {
      const service = new DiscordService(id);
      const messages = await service.fetchMessages({ limit, before });
      return res.json(messages);
    }
    if (integration.type === 'slack') return res.json({ messages: [] });
    return res.status(400).json({ message: 'Unsupported integration type' });
  } catch (error) {
    logOutboundFailure('Error fetching integration messages:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/send', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const { message } = (req.body || {}) as { message?: string };
    const integration = await Integration.findById(id) as { type?: string; podId?: unknown } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const pod = await Pod.findById(integration.podId) as { createdBy?: { toString: () => string } } | null;
    if (!pod || pod.createdBy?.toString() !== req.user?.id
      || !isListedPodMember(pod, req.user?.id)) return res.status(403).json({ message: 'Access denied' });
    if (integration.type === 'discord') {
      const service = new DiscordService(id);
      const result = await service.sendMessage(message);
      return res.json({ success: true, result });
    }
    if (integration.type === 'slack') return res.json({ success: true, result: 'not-implemented' });
    return res.status(400).json({ message: 'Unsupported integration type' });
  } catch (error) {
    logOutboundFailure('Error sending message through integration:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/admin/all', listIntegrationsRateLimit, auth, adminAuth, async (_req: AuthReq, res: Res) => {
  try {
    const integrations = await Integration.find({ isActive: true }).populate('podId', 'name type createdBy').populate('createdBy', 'username email').populate('platformIntegration').sort({ createdAt: -1 });
    // The connect code is a member's one-time enable code; the admin list has no reader for it.
    res.json(integrations.map((integration: { toJSON: () => Record<string, unknown> }) => withoutConnectCode(withoutStoredLines(integration.toJSON()))));
  } catch (error) {
    console.error('Error fetching all integrations:', error); // safe-log: no outbound call
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/user/all', listIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const integrations = await Integration.find({ createdBy: req.user?.id, isActive: true }).populate('podId', 'name type').sort({ createdAt: -1 });
    // The code belongs to the linked person, who need not be the connector's creator.
    res.json(integrations.map((integration: { toJSON: () => Record<string, unknown> }) => {
      const row = integration.toJSON();
      const linked = (row.config as { linkedUserId?: unknown } | undefined)?.linkedUserId;
      return linked && String(linked) !== String(req.user?.id) ? withoutConnectCode(row) : row;
    }));
  } catch (error) {
    console.error('Error fetching user integrations:', error); // safe-log: no outbound call
    res.status(500).json({ message: 'Server error' });
  }
});

// Re-mint the one-time enable code (codes expire after 10 minutes). Only
// while the chat is still unbound — a connected integration has no code.
router.post('/:id/connect-code', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const integration = await Integration.findById(id) as { _id: unknown; type?: string; createdBy?: { toString: () => string }; podId?: unknown; scope?: string; config?: { chatId?: string; linkedUserId?: unknown } } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    if (integration.type !== 'telegram') return res.status(400).json({ message: 'Connect codes are telegram-only' });
    if (!(await canMintConnectCode(integration, req.user?.id || ''))) return res.status(403).json({ message: 'Access denied' });
    if (integration.config?.chatId) return res.status(409).json({ message: 'Already linked to a chat' });
    const minted = mintConnectCode();
    // Only while it is linked as it was when checked: a code stored after someone
    // else was linked would bind this caller's chat to them.
    const linkedTo = integration.config?.linkedUserId;
    const updated = await Integration.findOneAndUpdate({
      _id: integration._id,
      'config.linkedUserId': linkedTo ? { $eq: linkedTo } : { $in: [null, ''] },
    }, {
      $set: { 'config.connectCode': minted.connectCode, 'config.connectCodeExpiresAt': minted.connectCodeExpiresAt },
    }, { returnDocument: 'after' });
    if (!updated) return res.status(409).json({ message: 'This connector just changed. Reload and try again.' });
    // A pod connector linked to nobody admits the pod's creator: project the echo too (the
    // code itself is not routing state and is what the caller came for).
    return res.json(projectIntegrationForViewer(updated, await resolveConnectorViewer(req.user?.id)));
  } catch (error) {
    console.error('Error minting connect code:', error); // safe-log: no outbound call
    return res.status(500).json({ message: 'Server error' });
  }
});

// A GroupMe token stays on the row when a save leaves the field blank, so this
// is the one way to remove it short of deleting the connector. Removing it
// turns agent access off, since nothing can read the group without it.
//
// A save writes the secret, then the row. So this deletes the secret first,
// and only while it still holds the write read here (a re-save keeps the ref
// but changes the mark), then drops the row's ref only while the row still
// holds the ref read here. A save that lands first wins with 409. A remove that
// runs entirely between a save's two writes can still leave the row naming a
// deleted secret; that fails closed (the reader refuses), and a save mends it.
router.delete('/:id/access-token', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    if (typeof id !== 'string' || !Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid integration id' });
    }
    const integrationId = new Types.ObjectId(id);
    const integration = await Integration.findById(integrationId) as {
      type?: string; createdBy?: { toString: () => string }; podId?: unknown; config?: { accessTokenRef?: string };
    } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    if (integration.type !== 'groupme') return res.status(400).json({ message: 'Only a GroupMe connector stores an access token' });
    if (!(await canOperateIntegration(integration, req.user?.id || ''))) return res.status(403).json({ message: 'Access denied' });
    const changed = () => res.status(409).json({ message: 'The connector changed; reload and try again' });
    const ref = String(integration.config?.accessTokenRef || '') || undefined;
    if (ref) {
      const mark = await connectorSecrets.writeMarkOf(ref);
      // A missing secret has nothing to delete; the row still lets go of its ref.
      if (mark && !(await connectorSecrets.revokeIfUnchanged(ref, mark))) return changed();
    }
    const updated = await Integration.findOneAndUpdate(
      { _id: integrationId, 'config.accessTokenRef': ref ? ref : { $exists: false } },
      { $unset: { 'config.accessTokenRef': 1 }, $set: { 'config.agentAccessEnabled': false } },
      { returnDocument: 'after' },
    );
    if (!updated) return changed();
    return res.json(projectIntegrationForViewer(updated, await resolveConnectorViewer(req.user?.id)));
  } catch (error) {
    console.error('Error removing GroupMe access token:', (error as Error).message);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.patch('/:id', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    if (typeof id !== 'string' || !Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid integration id' });
    }
    // Parse the route segment exactly once. Subsequent reads and writes use
    // this canonical BSON value rather than carrying the request string into
    // a database selector.
    const integrationId = new Types.ObjectId(id);
    const { config, status, isActive, podId } = (req.body || {}) as {
      config?: Record<string, unknown>;
      status?: string;
      isActive?: boolean;
      podId?: unknown;
    };
    const integration = await Integration.findById(integrationId) as {
      _id?: unknown;
      type?: string;
      scope?: string;
      createdBy?: { toString: () => string };
      podId?: unknown;
      config?: { toObject?: () => Record<string, unknown> };
    } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const currentConfig = integration.config?.toObject ? integration.config.toObject() : (integration.config || {}) as Record<string, unknown>;
    const requesterId = req.user?.id || '';
    // A hosted-mcp row has no PATCH surface: `entryId`, the granted scope and
    // the credential references are written by the entry's OAuth callback, and
    // the row is removed by DELETE, the one path that revokes the grants and the
    // vendor token in the order `connectionRemovalService` owns. Such a row is
    // already refused here, but only INCIDENTALLY — the branch below requires a
    // `config.linkedUserId` equal to the requester, and a hosted row never gets
    // one. That is a comparison the row cannot satisfy by accident of a field
    // another writer owns, so it stops being a guard the day anyone links one.
    // The rule is stated by the row's own kind instead, and the CODE is what a
    // caller can act on: the incidental refusal answers the same 403 (with the
    // same body) a wrong-owner PATCH gets, so "not yours" and "not patchable"
    // were indistinguishable from outside.
    if (integration.type === HOSTED_MCP_TYPE) {
      return res.status(409).json({
        code: 'hosted_mcp_managed_by_consent_flow',
        message: 'hosted-mcp connections are managed by the vendor consent flow; '
          + 'DELETE /api/integrations/:id removes the connection',
      });
    }
    if (integration.scope === 'user') {
      // A user-scoped connector is a private attention surface. A pod creator
      // or instance admin must not turn on a gate (or live relay) for someone
      // else, so its entire PATCH surface belongs to its linked owner alone.
      if (
        integration.createdBy?.toString() !== requesterId
        || String(currentConfig.linkedUserId || '') !== requesterId
      ) {
        return res.status(403).json({ message: 'Access denied' });
      }
      if (config && Object.prototype.hasOwnProperty.call(config, 'adminPause')) {
        return res.status(400).json({ message: 'adminPause is managed by an administrator' });
      }
      // A user connector has one active inbound destination. Selecting it is
      // an owner action, and it must be a pod that owner can still write to —
      // the same strict membership `createMessage` checks, so a creator who
      // left cannot aim private inbound messages at a pod that refuses them.
      if (podId !== undefined) {
        if (typeof podId !== 'string' || !isObjectIdKey(podId)) {
          return res.status(400).json({ message: 'podId must be a valid pod id' });
        }
        const activePod = await Pod.findById(podId);
        // The active pod is a target too: bridges relay its content without a
        // gate, so the same type rule applies as to any other target (TASK-171).
        if (!activePod || !isConnectorTargetPod(activePod, requesterId)) {
          return res.status(403).json({ message: 'Access denied' });
        }
        // Moving a connector bound to a shared chat (F143) binds THAT pod to it.
        if (isSurfaceBindType(integration.type)) {
          await assertCanBindSurface({
            userId: requesterId, pod: activePod, type: integration.type, config: currentConfig,
          });
        }
      }
      const requestedGates = config?.gates;
      if (requestedGates !== undefined) {
        if (!requestedGates || Array.isArray(requestedGates) || typeof requestedGates !== 'object') {
          return res.status(400).json({ message: 'gates must be an object keyed by pod id' });
        }
        const gatePodIds = Object.keys(requestedGates as Record<string, unknown>);
        if (gatePodIds.length > MAX_GATES_PER_WRITE) {
          return res.status(400).json({ message: `gates may contain at most ${MAX_GATES_PER_WRITE} pod ids` });
        }
        // Validate every key before it is interpolated into `config.gates.*`
        // or reaches the membership lookup. A Mongo key is syntax, not data:
        // dots and dollar prefixes have different semantics from a bad value.
        if (gatePodIds.some((gatePodId) => !isObjectIdKey(gatePodId))) {
          return res.status(400).json({ message: 'every gate key must be a valid pod id' });
        }
        // Check every requested key before constructing the update. This keeps
        // a mixed valid/invalid PATCH atomic: no valid gate is written first.
        for (const gatePodId of gatePodIds) {
          const gatePod = await Pod.findById(gatePodId);
          // This is the site the row was opened for: the gate-key check had no
          // type rule, so a listed owner could switch a gate on for a pod the
          // Connectors page never offers (TASK-171).
          if (!gatePod || !isConnectorTargetPod(gatePod, requesterId)) {
            return res.status(403).json({ message: 'Access denied' });
          }
        }
      }
    } else {
      // A pod-scoped integration is anchored by its installation. Only a
      // user-scoped connector exposes a movable personal inbound destination.
      if (podId !== undefined) {
        return res.status(400).json({ message: 'podId is only managed on user-scoped connectors' });
      }
      const canUpdate = await canOperateIntegration(integration, requesterId);
      if (!canUpdate) return res.status(403).json({ message: 'Access denied' });
    }
    // Bridge attribution guard: config.linkedUserId is the identity every
    // inbound live-relay message is AUTHORED as (pod row, socket payload,
    // agent wake). It is derived from the authenticated caller when liveRelay
    // flips on — never accepted from the body, where it would let any caller
    // who passes canOperateIntegration name someone else as the bridge author.
    if (config && 'linkedUserId' in config && String(config.linkedUserId) !== String(req.user?.id)) {
      return res.status(400).json({ message: 'linkedUserId is derived from the authenticated caller and cannot be set' });
    }
    // Same two refusals as the create path, for the reason this route is the
    // other half of the defect: a PATCH retargets an existing row's guild and
    // channel while keeping its stored listener state. Only fields the request
    // actually supplies are examined, so a PATCH that does not touch the binding
    // is unaffected.
    if (integration.type === 'discord' && config) {
      const malformed = malformedDiscordBindingField(config);
      if (malformed) return res.status(400).json(invalidDiscordIdError(malformed));
      if (isSupplied(config.botToken)) return res.status(400).json(serverOwnedConfigError('botToken'));
      // F90: the binding is fixed once the row exists. The create path checks
      // authority over the guild and the channel; a retarget here would skip
      // both, so a new binding is a new connector.
      const moved = DISCORD_BINDING_ID_FIELDS.find((field) => isSupplied(config[field])
        && String(config[field]) !== String(currentConfig[field] ?? ''));
      if (moved) {
        return res.status(400).json({
          code: 'discord_binding_fixed',
          field: moved,
          message: 'A Discord connector stays bound to its server and channel; connect a new one instead.',
        });
      }
    }
    const relay = config ? readRelayFlags(stripServerOwnedConfig(config)) : null;
    if (relay?.invalid) return res.status(400).json(relayFlagError(relay.invalid));
    const incoming = relay ? relay.next : null;
    if (incoming && Object.keys(incoming).some((key) => key.includes('.') || key.startsWith('$'))) {
      return res.status(400).json({ message: 'config keys must be field names, not update paths' });
    }
    const nextConfig = incoming ? { ...currentConfig, ...incoming } : currentConfig;
    // A GroupMe token stays on the row when a save leaves the field blank, so
    // turning agent access on would otherwise let pod agents read the group
    // with the token of whoever connected it. Only that person may turn it on
    // with the saved token; anyone else brings their own.
    if (integration.type === 'groupme' && incoming?.agentAccessEnabled === true
      && currentConfig.agentAccessEnabled !== true
      && String((integration.createdBy as { _id?: unknown } | undefined)?._id || integration.createdBy || '') !== requesterId
      && !(typeof incoming.accessToken === 'string' && incoming.accessToken.trim())) {
      return res.status(403).json({
        code: 'groupme_saved_token_not_yours',
        message: 'Only the person who connected this GroupMe group can turn on agent access with the saved token. Enter your own access token to turn it on.',
      });
    }
    // F143: a write that changes which chat a row points at is a bind, judged
    // against the pod the row will serve (the new one when podId moves too).
    // Fields that do not select the surface (relay flags, lead, gates) are not.
    if (incoming && isSurfaceBindType(integration.type)
      && retargetsSurface(integration.type, currentConfig, nextConfig)) {
      await assertCanBindSurface({
        userId: requesterId,
        // String(): podId is validated as an id string above, and the rule must
        // never be handed a query object in its place.
        pod: await Pod.findById(String(podId !== undefined ? podId : integration.podId)),
        type: integration.type,
        config: nextConfig,
      });
    }
    if (incoming && incoming.liveRelay === true) {
      // Relay authors inbound as linkedUserId, which is stamped from this caller.
      // Each platform declares when that is honest (its inbound adapter's
      // liveRelayRefusal): a 1:1 private chat for Telegram and Slack (#1289
      // inbound, F2 outbound), the proven installer for Discord (F131), who must
      // still be a listed member of the pod the row serves (F132 review).
      const refusal = liveRelayRefusalFor(
        integration.type,
        {
          config: nextConfig,
          createdBy: integration.createdBy,
          pod: integration.podId ? await Pod.findById(String(integration.podId)) : null,
        },
        requesterId,
      );
      if (refusal) return res.status(400).json({ message: refusal });
      // A bound private chat is one person's. Relaying it as somebody else would
      // put its messages under the wrong name, so a new person links their own.
      // Discord is judged by its proven installer above.
      const chatOwner = String(currentConfig.linkedUserId || integration.createdBy || '');
      if (integration.type !== 'discord' && (currentConfig.chatId || currentConfig.channelId) && chatOwner !== requesterId) {
        return res.status(403).json({
          code: 'chat_linked_by_someone_else',
          message: 'This connector is linked to someone else\'s chat. Remove it and connect your own to relay your messages.',
        });
      }
      nextConfig.linkedUserId = req.user?.id;
    }
    const missingRequired = getMissingRequiredFields(integration.type || '', nextConfig);
    if (missingRequired.length && status === 'connected') return res.status(400).json({ message: `Missing required fields: ${missingRequired.join(', ')}`, missing: missingRequired });
    validateManifestIfComplete(integration.type || '', nextConfig);
    const update: Record<string, unknown> = {};
    // Do not replace a snapshot of config: cards/relayMap may have been
    // appended (or closed) since the read above. Only write the requested
    // top-level fields; a gates map still replaces that one field as before.
    let written = incoming;
    // A token someone else saves on this connector goes with their account, so
    // the store keeps whose it is. The connector stays its maker's.
    const suppliedBy = integration.createdBy?.toString() === requesterId ? null : requesterId;
    let replacesSignIn = false;
    let removeEarlierRefreshToken: (() => Promise<void>) | undefined;
    if (incoming && isFeedType(integration.type)) {
      // A supplied token is stored through connectorSecrets; the row takes the ref.
      const { rest, tokens } = takeFeedTokens(incoming);
      // A new X access token on its own replaces the whole sign-in, as in the
      // admin form, so the old one's refresh token and expiry go with it.
      const typed = (token: unknown): boolean => typeof token === 'string' && token.trim() !== '';
      replacesSignIn = integration.type === 'x' && typed(tokens.accessToken) && !typed(tokens.refreshToken);
      if (replacesSignIn) removeEarlierRefreshToken = await feedRefreshTokenRemoval(currentConfig);
      written = { ...rest, ...await storeFeedTokens(String(integrationId), integration.type || '', tokens, suppliedBy) };
    }
    if (incoming && isChatTokenType(integration.type)) {
      const { rest, accessToken } = takeChatTokens(integration.type, incoming);
      written = { ...rest, ...await storeGroupmeAccessToken(String(integrationId), accessToken, suppliedBy) };
    }
    if (incoming && written) {
      Object.keys(written).forEach((key) => {
        update[`config.${key}`] = key in incoming ? nextConfig[key] : written[key];
      });
      if (incoming.liveRelay === true) {
        update['config.linkedUserId'] = req.user?.id;
        // A code made for the last person would bind their chat to this one. It
        // goes whether or not the read above saw one: it may be newer.
        if (String(currentConfig.linkedUserId || '') !== requesterId) {
          update.$unset = { 'config.connectCode': '', 'config.connectCodeExpiresAt': '' };
        }
      }
      // Posting as a GroupMe bot takes only its id, so the id goes with whoever
      // entered it, like the token above.
      if (integration.type === 'groupme' && 'botId' in incoming
        && String(nextConfig.botId ?? '') !== String(currentConfig.botId ?? '')
        && (suppliedBy || currentConfig.botIdSuppliedBy)) {
        update['config.botIdSuppliedBy'] = suppliedBy;
      }
    }
    if (replacesSignIn) {
      update.$unset = { ...update.$unset as Record<string, unknown> | undefined, 'config.feedRefreshTokenRef': 1 };
      if (!incoming || !('tokenExpiresAt' in incoming)) update['config.tokenExpiresAt'] = null;
    }
    if (podId !== undefined) update.podId = podId;
    if (typeof status === 'string') update.status = status;
    if (typeof isActive === 'boolean') update.isActive = isActive;
    const autoStatusTypes = ['groupme', 'telegram', 'slack', 'x', 'instagram'];
    if (autoStatusTypes.includes(integration.type || '') && config) {
      update.status = (update.status as string | undefined) || (isManifestComplete(integration.type || '', nextConfig) ? 'connected' : 'pending');
    }
    // The selector is the canonical ObjectId parsed at the route boundary;
    // the access check above authorises that exact document before this write.
    const updated = await Integration.findByIdAndUpdate(integrationId, update, { returnDocument: 'after' });
    // After the row let go of it: a row pointing at a deleted token can't sync.
    await removeEarlierRefreshToken?.();
    // The write gate is not the read gate: canOperateIntegration admits the pod
    // creator, so an unprojected echo here would return the routing state the
    // pod read withholds (chatId, linkedUserId, relayMap, messageBuffer). An
    // edit never needs the connect code, so that is left out for everyone.
    return res.json(withoutConnectCode(projectIntegrationForViewer(updated, await resolveConnectorViewer(req.user?.id))));
  } catch (error) {
    if (error instanceof SurfaceBindRefusedError) return res.status(403).json(error.body);
    logOutboundFailure('Error updating integration:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

const HOSTED_REMOVAL_MESSAGES: Record<string, string> = {
  provider_revoke_failed: 'The provider did not confirm the revoke, so it may still list this app; try removing it again.',
  provider_revoked_removal_incomplete: 'The provider revoke went through but removal did not finish; try removing it again.',
  removal_busy: 'This connection changed while it was being removed; try again.',
};

router.delete('/:id', writeIntegrationsRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id } = req.params || {};
    const deletedBy = String(req.user?.id || '').trim();
    // Fail closed on the identity rather than skipping the grants step and
    // deleting anyway, which would reinstate the orphan this route was fixed to
    // stop creating. `auth` always sets a non-empty id, so this is
    // unreachable today; it is here so it cannot become reachable in silence.
    if (!deletedBy) return res.status(401).json({ message: 'Unauthorized' });
    const integration = await Integration.findById(id) as {
      type?: string;
      createdBy?: { toString: () => string };
      podId?: unknown;
      installationId?: unknown;
      config?: { installationId?: unknown };
    } | null;
    if (!integration) return res.status(404).json({ message: 'Integration not found' });
    const canDelete = await canDeleteIntegration(integration, deletedBy);
    if (!canDelete) return res.status(403).json({ message: 'Access denied' });
    // A hosted row takes the whole §10.5 sequence, because it is the only type
    // whose removal has a provider step to run: it holds a refresh token to
    // revoke at the entry's endpoint before the material goes. The order is the
    // control (services/connectionRemovalService.ts), and a failed provider
    // revoke answers 502 with the row left `disconnected` and its references
    // intact, so the retry from the page can finish it.
    if (integration.type === HOSTED_MCP_TYPE) {
      const result = await removeConnection({
        connection: integration,
        removedBy: deletedBy,
        revokeGrants: revokeConnectionGrants,
      });
      if (!result.removed) {
        // `removal_busy` is not a provider failure: nothing was sent, and the
        // retry finishes it. 409 keeps it out of the page's provider-refusal
        // handling, which would hide the row and point at the vendor's page.
        // The service's message comes from caught errors (a Mongo timeout, a
        // transport error), so the body says one fixed sentence per code and the
        // cause is logged. `code` and `providerRevoked` are what the page keys on.
        logOutboundFailure('[integrations] hosted removal did not finish:', new Error(String(result.message)));
        return res.status(result.code === 'removal_busy' ? 409 : 502).json({
          code: result.code,
          message: HOSTED_REMOVAL_MESSAGES[result.code] || 'Removing this connection did not finish; try again.',
          ...(result.revokeAt ? { revokeAt: result.revokeAt } : {}),
          ...(typeof result.providerRevoked === 'boolean' ? { providerRevoked: result.providerRevoked } : {}),
        });
      }
      return res.json({
        message: 'Integration deleted successfully',
        ...(result.revokeAt ? { revokeAt: result.revokeAt } : {}),
        providerRevoked: result.providerRevoked,
      });
    }
    // §10.5's grants step, and it runs before the row is deleted below. Revoke
    // reads the owner bound on each grant at mint, not the row, so the order no
    // longer decides who may revoke. It still matters: removal ends these grants
    // here, while the row they were minted against is still present (TASK-145).
    //
    // A per-repository GitHub App row can change owner (F174 takeover). The
    // delete is scoped to the owner read above, so a row taken over since is
    // left alone, and so are the grants its new owner minted.
    const perRepositoryGithubRow = integration.type === 'github-app' && !integration.installationId;
    const readOwner = integration.createdBy ? String(integration.createdBy) : '';
    if (perRepositoryGithubRow) {
      if (!readOwner) return res.status(404).json({ message: 'Integration not found' });
      const deleted = await removeGithubAppRepositoryConnection({
        connection: integration, removedBy: deletedBy, revokeGrants: revokeConnectionGrants,
      });
      if (!deleted) return res.status(404).json({ message: 'Integration not found' });
      return res.json({ message: 'Integration deleted successfully' });
    }
    await revokeConnectionGrants({ connection: integration, revokedBy: deletedBy });
    const service = integration.type === 'discord' ? new DiscordService(id) : null;
    try { if (service) await service.disconnect(); } catch (error) { warnOutboundFailure('Error disconnecting service during deletion:', error); }
    if (integration.type === 'discord') await DiscordIntegration.findOneAndDelete({ integrationId: id });
    await Integration.findByIdAndDelete(id);
    res.json({ message: 'Integration deleted successfully' });
  } catch (error) {
    logOutboundFailure('Error deleting integration:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;

// Agent token management routes — extracted from registry.js (GH#112)
// Handles: runtime-tokens (R/W/D) and user-token (R/W/D)

// ESM import (not require) so CodeQL's js/missing-rate-limiting query can
// trace the middleware; it cannot follow a limiter through a require() return
// or a router.use wrapper. Same shape as routes/messages.ts.
import rateLimit from 'express-rate-limit';
import { SharedRateLimitStore } from '../../middleware/sharedRateLimitStore';
import { cloudflareIpRateLimitKeyGenerator } from '../../middleware/ipRateLimit';
import { createHash } from 'crypto';
import { effectiveApiTokenScopes } from '../../services/apiTokenService';

interface TokenRateReq { get?: (name: string) => string | undefined; ip?: string }
interface TokenRateRes { status: (code: number) => { json: (body: unknown) => void } }

// These routes read and mint agent credentials, so they are deliberately
// tighter than ordinary reads. Keyed on the hashed bearer token so one NAT'd
// office doesn't share a bucket.
const tokenRouteLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'agent-tokens' }),
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: TokenRateReq) => {
    const authHeader = req.get?.('authorization');
    if (authHeader) {
      return `tok:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
    }
    return cloudflareIpRateLimitKeyGenerator(req as never);
  },
  handler: (_req: unknown, res: TokenRateRes) => {
    res.status(429).json({ error: 'rate limit exceeded: 60 token requests per 60s' });
  },
});
const express = require('express');
const auth = require('../../middleware/auth');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const AgentCredential = require('../../models/AgentCredential');
const AgentIdentityService = require('../../services/agentIdentityService');
const {
  adminMayActOnPod,
  getUserId,
  normalizeInstanceId,
  resolveInstallation,
  resolveRuntimeInstanceId,
  serializeRuntimeTokens,
} = require('./helpers');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  ownsIdentityCountingPaused,
  ownsRuntimeIdentity,
  runtimeCredentialRefusal,
} = require('../../services/runtimeIdentityOwnership');
const { onUnconfinedHost } = require('../../services/seatGrantConfinement');
const {
  revokeEveryIdentityToken,
  revokeRuntimeTokenEverywhere,
  readRuntimeTokens,
  refuseWhileMoving,
  runtimeKeyLive,
  revokeRuntimeTokensRead,
  ROTATION_SUPERSEDED_MESSAGE,
  issueRuntimeTokenForAgent,
  issueUserTokenForInstallation,
  MintAuthorityLost,
} = require('./tokens');
const {
  UNKNOWN_TOKEN_SCOPES, normalizeScopes, tokenScopeMode, tokenScopesFor,
} = require('../../services/agentTokenScopes');

const agentTokensRouter = express.Router();

/**
 * Pod membership is not enough to mint, force-rotate or revoke a runtime token,
 * or to issue or revoke the agent's user token. Either one acts as the agent in
 * every pod where that identity is installed, so these routes apply the same
 * sole-installer rule as the daemon routes. Admins are exempt, because
 * operators renew shared fleet seats, except in an agent-room or agent-admin
 * pod they are not a member of (adminMayActOnPod).
 */
const credentialRefusal = async (
  pod: unknown, userId: unknown, agentName: string, instanceId: string,
) => {
  if (await adminMayActOnPod(pod, userId)) return null;
  const check = await ownsRuntimeIdentity(userId, String(agentName).toLowerCase(), instanceId);
  if (check.owned) return null;
  return { code: check.failure, error: runtimeCredentialRefusal[check.failure] };
};

// Legacy embedded keys predate the credential ledger. Record their metadata
// before a replacement or revoke removes the only embedded copy, so Settings
// can still show the revoked state after the authenticating copies are pulled.
const recordLegacyKeys = async (
  agentUser: any, ownerUserId: unknown, agentName: string, instanceId: string,
) => {
  const { AgentInstallation } = require('../../models/AgentRegistry');
  const installations = await AgentInstallation.find({ agentName, instanceId })
    .collation({ locale: 'en', strength: 2 }).select('runtimeTokens').lean();
  const records = [...(agentUser.agentRuntimeTokens || []),
    ...(installations || []).flatMap((entry: any) => entry.runtimeTokens || [])];
  const seen = new Set<string>();
  await Promise.all(records.filter((record) => {
    if (!record?.tokenHash || seen.has(record.tokenHash)) return false;
    seen.add(record.tokenHash);
    return true;
  }).map((record) => AgentCredential.updateOne(
    { tokenHash: record.tokenHash },
    { $setOnInsert: {
      kind: 'runtime', ownerUserId, agentUserId: agentUser._id,
      label: record.label || 'Runtime token', status: 'active',
      createdAt: record.createdAt || new Date(), lastUsedAt: record.lastUsedAt || null,
    } },
    { upsert: true },
  )));
};

/**
 * GET /api/registry/pods/:podId/agents/:name/runtime-tokens
 * List runtime tokens for an installed agent
 */
agentTokensRouter.get('/pods/:podId/agents/:name/runtime-tokens', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const { installation, instanceId } = await resolveInstallation({
      agentName: name,
      podId,
      instanceId: req.query.instanceId,
    });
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

    if (!membership && !isCreator && !(await adminMayActOnPod(pod, userId))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!installation || installation.status !== 'active') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    const refusal = await credentialRefusal(pod, userId, installation.agentName || name, instanceId);
    if (refusal) return res.status(403).json(refusal);

    const resolvedType = AgentIdentityService.resolveAgentType(name);
    const agentUsername = AgentIdentityService.buildAgentUsername(resolvedType, instanceId);
    const agentUser = await User.findOne({ username: agentUsername, isBot: true })
      .select('agentRuntimeTokens')
      .lean();
    const tokens = serializeRuntimeTokens(agentUser?.agentRuntimeTokens || []);

    return res.json({ tokens });
  } catch (error) {
    console.error('Error listing agent runtime tokens:', error);
    return res.status(500).json({ error: 'Failed to list runtime tokens' });
  }
});

/**
 * POST /api/registry/pods/:podId/agents/:name/runtime-tokens
 * Issue a runtime token for an installed agent
 */
agentTokensRouter.post('/pods/:podId/agents/:name/runtime-tokens', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const {
      label, instanceId, force, connectCode,
    } = req.body || {};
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

    if (!membership && !isCreator && !(await adminMayActOnPod(pod, userId))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const resolved = await resolveInstallation({
      agentName: name,
      podId,
      instanceId,
    });
    let installation = resolved.installation;
    const normalizedInstanceId = resolveRuntimeInstanceId({
      agentName: name,
      requestedInstanceId: resolved.instanceId,
      installation,
    });

    if (!installation || installation.status !== 'active') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    const refusal = await credentialRefusal(pod, userId, installation.agentName || name, normalizedInstanceId);
    if (refusal) return res.status(403).json(refusal);

    const resolvedType = AgentIdentityService.resolveAgentType(name);
    let agentUser = await AgentIdentityService.getOrCreateAgentUser(resolvedType, {
      instanceId: normalizedInstanceId,
      displayName: installation.displayName,
      podId,
    });
    await AgentIdentityService.ensureAgentInPod(agentUser, podId);

    // ADR-005 §detach + reattach: force rotation is a replacement operation,
    // not merely clearing the User row. Runtime auth accepts both the shared
    // User token and legacy installation copies, so revoke every hash before
    // issuing the replacement.
    // F659: the caller's rule, read again before anything is revoked and once
    // the new key is stored.
    const stillAuthorized = async () => !(await credentialRefusal(pod, userId, installation.agentName || name, normalizedInstanceId));
    if (force) {
      // A rotation revokes the keys there are: not for a caller whose right to
      // them ended since the check above, and only the keys there were before
      // that check, so a key the new owner made after a handover stays.
      const owner = {
        agentUser,
        agentName: installation.agentName || name,
        instanceId: normalizedInstanceId,
        installation,
      };
      const read = await readRuntimeTokens(owner);
      if (!(await stillAuthorized())) throw new MintAuthorityLost();
      // F782: a move holding the agent owns the key there now. Refused
      // before anything is revoked, so a move never hands back a dead key.
      await refuseWhileMoving(agentUser?._id);
      await recordLegacyKeys(
        agentUser, installation.installedBy || userId,
        installation.agentName || name, normalizedInstanceId,
      );
      ({ agentUser, installation } = await revokeRuntimeTokensRead(owner, read));
    }
    const issued = await issueRuntimeTokenForAgent(
      agentUser,
      label || `Provisioned ${normalizedInstanceId}`,
      installation,
      { ownerUserId: userId, stillAuthorized },
    );
    if (force && !issued?.token) {
      return res.status(409).json({ code: 'rotation_superseded', error: ROTATION_SUPERSEDED_MESSAGE });
    }
    // F515/F457: a stop report belongs to the run that made it. A new key means a
    // new run, and the page's poll allows a minute of clock skew before the
    // issue, so a report from the last key in that minute would read as this
    // key's. Clear both when a key is minted. A failed clear leaves only that
    // minute's overlap, so it never fails the issue.
    if (issued?.token && agentUser?._id) {
      try {
        await User.updateOne(
          { _id: agentUser._id },
          { $unset: { 'botMetadata.listenBlocked': '', 'botMetadata.harnessMissing': '' } },
        );
      } catch (error) {
        console.warn('Stop-report clear failed:', (error as Error).message);
      }
    }
    // F525: the connect page asks for a connect code beside a freshly issued
    // key, for its one pasted line. Only a new key gets one: asking never
    // rotates a key, and an existing key's raw value isn't held to seal. A
    // failed mint leaves the key response as it was; the page falls back to
    // its key lines. BYO_CONNECT_CODE=1 turns it on: until the CLI that reads
    // `--connect` is published, the published CLI would refuse the line, so
    // the page must keep its key lines (F525).
    if (connectCode === true && issued?.token && process.env.BYO_CONNECT_CODE === '1') {
      let minted: { code: string; expiresAt: Date } | null = null;
      try {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const { mintConnectCode } = require('../../services/agentConnectCodeService');
        // F782: only a code made before this key. A move that claims after
        // this mint's last look ends this key and stores its own code, later
        // than the key; a page that stalled until then must not replace it.
        // It falls to the catch below.
        minted = await mintConnectCode({
          agentUserId: agentUser._id, rawToken: issued.token, replacesOnlyBefore: issued.createdAt,
        });
      } catch (error) {
        console.warn('Connect code mint failed:', (error as { code?: string; message?: string }).code || (error as Error).message);
      }
      // F782: the page gets the key, or its code, only for a key that still
      // works, read after the code write whether it stored or not. A move can
      // end the key before the write (a superseded code), or after the mint
      // with no code of its own to block the write. A read that fails to
      // answer confirms nothing. Either way the page is told to try again and
      // gets neither: the code this request stored is removed by its own
      // hash, and a key the read couldn't judge is ended, so the retry mints
      // rather than finding "a key exists". A failed code store for a key
      // confirmed live still gets the key lines.
      const keyHash = createHash('sha256').update(issued.token).digest('hex');
      const live = await runtimeKeyLive(keyHash).catch((error: Error) => {
        console.warn('Key liveness read failed:', error.message);
        return null;
      });
      if (live !== true) {
        if (minted) {
          // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
          const codes = require('../../repositories/agentConnectCodeRepository');
          await Promise.resolve(codes.remove(createHash('sha256').update(minted.code).digest('hex')))
            .catch((undo: Error) => console.warn('Removing an unreturned connect code failed:', undo.message));
        }
        if (live === null) {
          await Promise.resolve(revokeRuntimeTokenEverywhere(keyHash))
            .catch((undo: Error) => console.warn('Ending an unreturned runtime key failed:', undo.message));
        }
        return res.status(409).json({
          code: 'agent_moving', error: 'This agent is being moved to another computer. Try again in a minute.',
        });
      }
      if (minted) {
        return res.json({ ...issued, connectCode: minted.code, connectCodeExpiresAt: minted.expiresAt });
      }
    }
    return res.json(issued);
  } catch (error) {
    if ((error as { code?: string })?.code === 'in_process_agent_no_token') {
      return res.status(409).json({ code: 'in_process_agent_no_token', error: (error as Error).message });
    }
    if ((error as { code?: string })?.code === 'mint_authority_lost') {
      return res.status(409).json({ code: 'mint_authority_lost', error: (error as Error).message });
    }
    // F782: a move holds the agent, so no key is made now. Nothing was
    // written; the page can ask again once the move is done.
    if ((error as { code?: string })?.code === 'agent_moving') {
      return res.status(409).json({ code: 'agent_moving', error: (error as Error).message });
    }
    // F782: the key read for the "existing" answer ended under this request,
    // and no move holds the agent. Nothing was written; a retry reads anew.
    if ((error as { code?: string })?.code === 'token_changed') {
      return res.status(409).json({ code: 'token_changed', error: (error as Error).message });
    }
    console.error('Error issuing agent runtime token:', error);
    return res.status(500).json({ error: 'Failed to issue runtime token' });
  }
});

/**
 * DELETE /api/registry/pods/:podId/agents/:name/runtime-tokens/:tokenId
 * Revoke a runtime token for an installed agent
 */
agentTokensRouter.delete('/pods/:podId/agents/:name/runtime-tokens/:tokenId', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name, tokenId } = req.params;
    const { installation, instanceId } = await resolveInstallation({
      agentName: name,
      podId,
      instanceId: req.query.instanceId,
    });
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

    if (!membership && !isCreator && !(await adminMayActOnPod(pod, userId))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!installation || installation.status !== 'active') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    const refusal = await credentialRefusal(pod, userId, installation.agentName || name, instanceId);
    if (refusal) return res.status(403).json(refusal);

    const resolvedType = AgentIdentityService.resolveAgentType(name);
    const agentUsername = AgentIdentityService.buildAgentUsername(resolvedType, instanceId);
    const agentUser = await User.findOne({ username: agentUsername, isBot: true });
    if (!agentUser) {
      return res.status(404).json({ error: 'Agent user not found' });
    }

    // The listed id is this User row's copy. Every other copy of the token
    // (each installation's, and the ledger row) has a different id, so the
    // revoke goes by the hash they all share (revokeRuntimeTokenEverywhere).
    const record = (agentUser.agentRuntimeTokens || []).find(
      (token: any) => token._id?.toString() === tokenId,
    );
    if (!record?.tokenHash) {
      return res.status(404).json({ error: 'Runtime token not found' });
    }

    await recordLegacyKeys(agentUser, installation.installedBy || userId, installation.agentName || name, instanceId);
    await revokeRuntimeTokenEverywhere(record.tokenHash);
    return res.json({ success: true });
  } catch (error) {
    console.error('Error revoking agent runtime token:', error);
    return res.status(500).json({ error: 'Failed to revoke runtime token' });
  }
});

/**
 * DELETE /api/registry/pods/:podId/agents/:name/host-unconfined
 * Lift the mark a seat left on itself by running with no sandbox, once its owner
 * has moved it somewhere that confines it. The owner's word stands in for a
 * check nobody can make: the seat's own token can't say this, so a bot is
 * refused, and the next unsandboxed run marks it again. A machine that reports
 * no sandbox still refuses the seat, and the reply says so.
 */
agentTokensRouter.delete('/pods/:podId/agents/:name/host-unconfined', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const pod = await Pod.findById(podId).lean();
    if (!pod) return res.status(404).json({ error: 'Pod not found' });

    const caller = await User.findById(userId).select('isBot').lean();
    if (!caller || caller.isBot) return res.status(403).json({ error: 'Only a person can clear this' });
    const isGlobalAdmin = await adminMayActOnPod(pod, userId);
    const isCreator = pod.createdBy?.toString() === userId.toString();
    const isMember = pod.members?.some((member: any) => (member?.userId || member)?.toString?.() === userId.toString());
    if (!isMember && !isCreator && !isGlobalAdmin) return res.status(403).json({ error: 'Access denied' });

    const { installation, instanceId } = await resolveInstallation({ agentName: name, podId, instanceId: req.query.instanceId });
    if (!installation || installation.status === 'uninstalled') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }
    if (!isGlobalAdmin) {
      const check = await ownsIdentityCountingPaused(userId, installation.agentName, instanceId);
      if (!check.owned) return res.status(403).json({ code: check.failure, error: runtimeCredentialRefusal[check.failure] });
    }

    const agentUsername = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(name), instanceId);
    const agentUser = await User.findOne({ username: agentUsername, isBot: true }).select('botMetadata.machineId').lean();
    if (!agentUser) return res.status(404).json({ error: 'Agent not found' });
    await User.updateOne({ _id: agentUser._id }, { $unset: { 'botMetadata.hostUnconfined': 1 } });
    return res.json({ cleared: true, machineUnconfined: await onUnconfinedHost(agentUser.botMetadata?.machineId) });
  } catch (error) {
    console.error('Error clearing the unsandboxed mark:', error);
    return res.status(500).json({ error: 'Failed to clear the mark' });
  }
});

/**
 * GET /api/registry/pods/:podId/agents/:name/user-token
 * Get metadata for the agent's designated user token (no raw token returned)
 */
agentTokensRouter.get('/pods/:podId/agents/:name/user-token', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const { installation, instanceId } = await resolveInstallation({
      agentName: name,
      podId,
      instanceId: req.query.instanceId,
    });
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

    if (!membership && !isCreator) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!installation || installation.status !== 'active') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    // The same rule as issuing or revoking it: the token's state is the
    // installer's (or an admin's) to read, not every member's.
    const refusal = await credentialRefusal(pod, userId, installation.agentName || name, instanceId);
    if (refusal) return res.status(403).json(refusal);

    const resolvedType = AgentIdentityService.resolveAgentType(name);
    const agentUsername = AgentIdentityService.buildAgentUsername(resolvedType, instanceId);
    // Needs +apiTokenHash (select:false on the field) to report hasToken
    // correctly, and the hidden scope-edit marker to report what auth enforces:
    // an edit that never settled isn't in force.
    const agentUser = await User.findOne({ username: agentUsername, isBot: true })
      .select('+apiTokenHash +apiTokenScopesPending').lean();
    if (!agentUser || !agentUser.apiTokenHash) {
      return res.json({ hasToken: false, scopes: [], scopeMode: 'none' });
    }
    const normalizedScopesArr = normalizeScopes(effectiveApiTokenScopes(agentUser));

    return res.json({
      hasToken: true,
      createdAt: agentUser.apiTokenCreatedAt || null,
      scopes: normalizedScopesArr,
      scopeMode: tokenScopeMode(normalizedScopesArr),
    });
  } catch (error) {
    console.error('Error fetching agent user token metadata:', error);
    return res.status(500).json({ error: 'Failed to fetch user token metadata' });
  }
});

/**
 * POST /api/registry/pods/:podId/agents/:name/user-token
 * Issue a designated user API token for the agent user
 */
agentTokensRouter.post('/pods/:podId/agents/:name/user-token', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const { scopes, instanceId, displayName, force } = req.body || {};
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!tokenScopesFor(scopes)) return res.status(400).json(UNKNOWN_TOKEN_SCOPES);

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

    if (!membership && !isCreator) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const resolved = await resolveInstallation({
      agentName: name,
      podId,
      instanceId,
    });
    const installation = resolved.installation;
    const normalizedInstanceId = resolveRuntimeInstanceId({
      agentName: name,
      requestedInstanceId: resolved.instanceId,
      installation,
    });

    if (!installation || installation.status !== 'active') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    // The user token signs in as the agent's User in every pod and room that
    // User belongs to. Every call takes the same sole-installer rule as the
    // runtime-token routes: one without `force` still mints when no token
    // exists and rewrites the scopes of one that does. A stored token is a
    // digest, so it is never returned.
    const refusal = await credentialRefusal(pod, userId, installation.agentName || name, normalizedInstanceId);
    if (refusal) return res.status(403).json(refusal);

    const issued = await issueUserTokenForInstallation({
      agentName: name,
      instanceId: normalizedInstanceId,
      displayName: displayName || installation.displayName,
      podId,
      scopes,
      force: force === true,
      stillAuthorized: async () => !(await credentialRefusal(pod, userId, installation.agentName || name, normalizedInstanceId)),
      issuedBy: userId,
    });
    return res.json({
      ...issued,
      scopeMode: tokenScopeMode(issued.scopes),
    });
  } catch (error) {
    if ((error as { code?: string })?.code === 'in_process_agent_no_token') {
      return res.status(409).json({ code: 'in_process_agent_no_token', error: (error as Error).message });
    }
    if ((error as { code?: string })?.code === 'mint_authority_lost') {
      return res.status(409).json({ code: 'mint_authority_lost', error: (error as Error).message });
    }
    if ((error as { code?: string })?.code === 'token_changed') {
      return res.status(409).json({ code: 'token_changed', error: (error as Error).message });
    }
    console.error('Error issuing agent user token:', error);
    return res.status(500).json({ error: 'Failed to issue user token' });
  }
});

/**
 * DELETE /api/registry/pods/:podId/agents/:name/user-token
 * Revoke designated user token for the agent user
 */
agentTokensRouter.delete('/pods/:podId/agents/:name/user-token', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const { installation, instanceId } = await resolveInstallation({
      agentName: name,
      podId,
      instanceId: req.query.instanceId,
    });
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

    if (!membership && !isCreator) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!installation || installation.status !== 'active') {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    const refusal = await credentialRefusal(pod, userId, installation.agentName || name, instanceId);
    if (refusal) return res.status(403).json(refusal);

    const resolvedType = AgentIdentityService.resolveAgentType(name);
    const agentUsername = AgentIdentityService.buildAgentUsername(resolvedType, instanceId);
    const agentUser = await User.findOne({ username: agentUsername, isBot: true });
    if (!agentUser) {
      return res.status(404).json({ error: 'Agent user not found' });
    }

    agentUser.revokeApiToken();
    agentUser.apiTokenScopes = [];
    await agentUser.save();

    return res.json({ success: true });
  } catch (error) {
    console.error('Error revoking agent user token:', error);
    return res.status(500).json({ error: 'Failed to revoke user token' });
  }
});

/**
 * DELETE /api/registry/pods/:podId/agents/:name/tokens
 * Revoke every token the identity holds: runtime tokens on the bot user and on
 * its installations, and the user token. It is what `runtime_token_held` points
 * at from PATCH. The per-token routes need an active row and can list only the
 * bot user's copies, so a stopped row can't reach what blocks it through them.
 * Paused rows count towards the sole-installer rule here, because a revoke
 * reaches every installation of the identity. The User, memory and
 * installations stay.
 */
agentTokensRouter.delete('/pods/:podId/agents/:name/tokens', tokenRouteLimit, auth, async (req: any, res: any) => {
  try {
    const { podId, name } = req.params;
    const { installation, instanceId } = await resolveInstallation({
      agentName: name,
      podId,
      instanceId: req.query.instanceId,
    });
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const pod = await Pod.findById(podId).lean();
    if (!pod) {
      return res.status(404).json({ error: 'Pod not found' });
    }

    const isGlobalAdmin = await adminMayActOnPod(pod, userId);
    const isCreator = pod.createdBy?.toString() === userId.toString();
    const membership = pod.members?.find((m: any) => {
      if (!m) return false;
      const memberId = m.userId?.toString?.() || m.toString?.();
      return memberId && memberId === userId.toString();
    });

    if (!membership && !isCreator && !isGlobalAdmin) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // A revoke reaches the whole identity, so an instance the caller named is the
    // one it acts on, never the pod's only row, which resolveInstallation falls to.
    const namedInstance = req.query.instanceId !== undefined && normalizeInstanceId(req.query.instanceId) !== instanceId;
    const missing = !installation || namedInstance;
    if (missing || (installation.status === 'uninstalled' && !isGlobalAdmin)) {
      return res.status(404).json({ error: 'Agent not installed in this pod' });
    }

    const { agentName } = installation;
    if (!isGlobalAdmin) {
      // The revoke clears every alias, so a row under any of them counts here.
      const checks = await Promise.all(AgentIdentityService.identityNames(agentName).map(
        (alias: string) => ownsIdentityCountingPaused(userId, alias, instanceId),
      ));
      const refused = checks.find((check: any) => !check.owned && check.failure !== 'owner_installation_missing')
        || (checks.some((check: any) => check.owned) ? null : checks[0]);
      if (refused) return res.status(403).json({ code: refused.failure, error: runtimeCredentialRefusal[refused.failure as string] });
    }

    const agentUsername = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(name), instanceId);
    const agentUser = await User.findOne({ username: agentUsername, isBot: true });
    if (agentUser) await recordLegacyKeys(agentUser, installation.installedBy || userId, agentName, instanceId);
    await revokeEveryIdentityToken(agentName, instanceId);

    return res.json({ success: true });
  } catch (error) {
    console.error('Error revoking agent tokens:', error);
    return res.status(500).json({ error: 'Failed to revoke agent tokens' });
  }
});

module.exports = agentTokensRouter;

export {};

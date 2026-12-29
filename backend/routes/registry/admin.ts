// Admin-only registry routes — extracted from registry.js (GH#112)
import { assertAgentRuntimeMayJoinPod, OutsiderGrantAgentJoinError } from '../../services/outsiderGrantAgentJoinPolicy';
import { recordInstaller } from '../../repositories/agentInstallerRepository';
import {
  logAdminPodAccess, logAdminPodRemoval, logAdminTokenIssue, waitAtMost,
} from '../../services/auditService';
import { IDENTITY_COLLATION, installationIdentityFilter } from '../../services/agentInstallationIdentity';
import { PERSONAL_POD_TYPES } from '../../services/podTypePolicyService';
import { leaveChatsBeforeSelfRun } from '../../services/hostedAgentChats';
import { adminKeyCheck, adminKeyRefusal, ownsRuntimeIdentity } from '../../services/runtimeIdentityOwnership';
import { randomUUID } from 'crypto';

const express = require('express');
const auth = require('../../middleware/auth');
const adminAuth = require('../../middleware/adminAuth');
const { AgentInstallation } = require('../../models/AgentRegistry');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const AgentIdentityService = require('../../services/agentIdentityService');
const AgentEventService = require('../../services/agentEventService');
const { endKeysOthersMade } = require('../../services/quietInstallationService');
const { retireHostedRoomRows } = require('../../services/hostedRuntimeService');
const { retireDmRowsWithAgent } = require('../../services/agentDmRowService');
const { hash, randomSecret } = require('../../utils/secret');
const {
  adminRoleReachesPod,
  escapeRegExp,
  getUserId,
  serializeRuntimeTokens,
  normalizeConfigMap,
  sanitizeRuntimeConfig,
  userHasPodAccess,
} = require('./helpers');
const { reprovisionInstallation } = require('./reprovision');
const { takeAgentOutOfPod } = require('./uninstallCleanup');
const {
  InProcessAgentTokenRefused,
  revokeRuntimeTokenEverywhere,
  revokeRuntimeTokensAfterLastUninstall,
  runsInProcess,
} = require('./tokens');

const adminRouter = express.Router();

// Taking an agent out, or ending its key, is an admin's on any pod. In a
// private pod they aren't in, it is logged. The read of the pod counts toward
// the log's wait, so a slow one doesn't hold up what follows.
const logRemoval = (podId: unknown, userId: unknown): Promise<void> => waitAtMost((async () => {
  try {
    const pod = await Pod.findById(podId).select('_id publicRead createdBy members').lean();
    if (pod && !userHasPodAccess(pod, userId)) await logAdminPodRemoval(userId, pod);
  } catch (err) {
    console.error('Error logging an admin removal:', (err as Error).message);
  }
})());

/**
 * GET /api/registry/admin/installations
 * List all agent installations (admin only)
 */
adminRouter.get('/admin/installations', auth, adminAuth, async (req: any, res: any) => {
  try {
    const {
      q,
      status = 'active',
      limit: limitParam,
      offset: offsetParam,
    } = req.query || {};

    const limit = Math.min(Math.max(parseInt(limitParam, 10) || 200, 1), 1000);
    const offset = Math.max(parseInt(offsetParam, 10) || 0, 0);

    const filter: any = {};
    if (status && status !== 'all') {
      filter.status = status;
    }

    if (q) {
      const regex = new RegExp(escapeRegExp(String(q).trim()), 'i');
      // Not by the name of a personal pod the admin isn't in: the list doesn't
      // show it (adminRoleReachesPod).
      const adminId = getUserId(req);
      const matchedPods = await Pod.find({
        name: regex,
        $or: [{ type: { $nin: [...PERSONAL_POD_TYPES] } }, { members: adminId }, { createdBy: adminId }],
      }).select('_id').lean();
      const matchedPodIds = (matchedPods as any[]).map((pod: any) => pod._id);
      filter.$or = [
        { agentName: regex },
        { displayName: regex },
        { instanceId: regex },
        ...(matchedPodIds.length ? [{ podId: { $in: matchedPodIds } }] : []),
      ];
    }

    const [total, installations] = await Promise.all([
      AgentInstallation.countDocuments(filter),
      AgentInstallation.find(filter)
        .sort({ updatedAt: -1 })
        .skip(offset)
        .limit(limit)
        .lean(),
    ]);

    const podIds = (installations as any[]).map((install: any) => install.podId).filter(Boolean);
    const pods = await Pod.find({ _id: { $in: podIds } })
      .select('_id name type members createdBy')
      .lean();
    const podMap = new Map((pods as any[]).map((pod: any) => [pod._id.toString(), pod]));

    const userIds = new Set();
    (installations as any[]).forEach((install: any) => {
      if (install.installedBy) userIds.add(install.installedBy.toString());
    });
    (pods as any[]).forEach((pod: any) => {
      if (pod.createdBy) userIds.add(pod.createdBy.toString());
    });

    const users = userIds.size
      ? await User.find({ _id: { $in: Array.from(userIds) } })
        .select('_id username email role')
        .lean()
      : [];
    const userMap = new Map((users as any[]).map((user: any) => [user._id.toString(), user]));

    const payload = (installations as any[]).map((install: any) => {
      const pod: any = podMap.get(install.podId?.toString?.() || '');
      // The row stays, so an admin can end it. A personal pod's name and the
      // agent's settings there do not.
      const open = !pod || adminRoleReachesPod(pod, getUserId(req));
      const installedBy: any = install.installedBy
        ? userMap.get(install.installedBy.toString())
        : null;
      const podOwner: any = pod?.createdBy
        ? userMap.get(pod.createdBy.toString())
        : null;

      return {
        id: install._id?.toString(),
        agentName: install.agentName,
        instanceId: install.instanceId,
        displayName: install.displayName,
        version: install.version,
        status: install.status,
        scopes: install.scopes || [],
        pod: pod
          ? {
            id: pod._id?.toString(),
            name: open ? pod.name : null,
            createdBy: podOwner
              ? {
                id: podOwner._id?.toString(),
                username: podOwner.username,
                email: podOwner.email,
                role: podOwner.role,
              }
              : null,
          }
          : null,
        installedBy: installedBy
          ? {
            id: installedBy._id?.toString(),
            username: installedBy.username,
            email: installedBy.email,
            role: installedBy.role,
          }
          : null,
        runtimeTokens: serializeRuntimeTokens(install.runtimeTokens || []),
        usage: install.usage || {},
        createdAt: install.createdAt,
        updatedAt: install.updatedAt,
        config: (() => {
          if (!open) return {};
          const { suppliedBy: _whose, ...normalizedConfig } = normalizeConfigMap(install.config) || {};
          if (normalizedConfig.runtime) {
            normalizedConfig.runtime = sanitizeRuntimeConfig(normalizedConfig.runtime);
          }
          return normalizedConfig;
        })(),
      };
    });

    return res.json({
      total,
      installations: payload,
      limit,
      offset,
    });
  } catch (error) {
    console.error('Error listing admin installations:', error);
    return res.status(500).json({ error: 'Failed to list installations' });
  }
});

/**
 * POST /api/registry/admin/installations/reprovision-all
 * Force reprovision all active agent installations (global admin only).
 */
adminRouter.post('/admin/installations/reprovision-all', auth, adminAuth, async (req: any, res: any) => {
  try {
    const limitRaw = Number(req.body?.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(Math.floor(limitRaw), 5000)
      : 1000;
    const activeInstallations = await AgentInstallation.find({ status: 'active' })
      .sort({ updatedAt: -1 })
      .limit(limit);

    const runtimeTokenCache = new Map();
    const userTokenCache = new Map();
    const items = [];
    for (const installation of activeInstallations) {
      try {
        const result = await reprovisionInstallation({
          installation,
          force: true,
          runtimeTokenCache,
          userTokenCache,
          skipRuntimeRestart: true,
        });
        if (result.skipped) {
          // A skipped row (an external seat, or a stored OpenClaw row as
          // runtime_retired) gets no token and no restart.
          items.push({ ...result, success: true });
          continue;
        }
        items.push({
          installationId: result.installationId,
          agentName: result.agentName,
          instanceId: result.instanceId,
          podId: result.podId,
          success: true,
          runtimeStarted: result.runtimeStarted,
          runtimeRestarted: false,
          runtimeStartError: result.runtimeStartError,
          runtimeRestartError: null,
        });
      } catch (error: unknown) {
        items.push({
          installationId: installation._id?.toString(),
          agentName: installation.agentName,
          instanceId: installation.instanceId || 'default',
          podId: installation.podId?.toString?.() || null,
          success: false,
          error: (error as Error).message,
        });
      }
    }

    // A skipped row that failed counts once, as failed.
    const skippedCount = items.filter((item) => item.skipped && item.success).length;
    const failed = items.filter((item) => !item.success).length;
    return res.json({
      success: failed === 0,
      attempted: items.length,
      succeeded: items.length - failed - skippedCount,
      failed,
      skipped: skippedCount,
      items,
    });
  } catch (error) {
    console.error('Error running bulk reprovision:', error);
    return res.status(500).json({ error: 'Failed to run bulk reprovision' });
  }
});

/**
 * DELETE /api/registry/admin/installations/:installationId/runtime-tokens/:tokenId
 * Revoke a runtime token for an installation (admin only)
 */
adminRouter.delete('/admin/installations/:installationId/runtime-tokens/:tokenId', auth, adminAuth, async (req: any, res: any) => {
  try {
    const { installationId, tokenId } = req.params;
    const installation = await AgentInstallation.findById(installationId);
    if (!installation) {
      return res.status(404).json({ error: 'Installation not found' });
    }

    // The id names this installation's copy; the User row and any sibling
    // installation hold the same token under other ids, so revoke by hash.
    const record = (installation.runtimeTokens || []).find(
      (token: any) => token._id?.toString() === tokenId,
    );
    if (!record?.tokenHash) {
      return res.status(404).json({ error: 'Runtime token not found' });
    }

    await revokeRuntimeTokenEverywhere(record.tokenHash);
    await logRemoval(installation.podId, getUserId(req));
    return res.json({ success: true });
  } catch (error) {
    console.error('Error revoking admin runtime token:', error);
    return res.status(500).json({ error: 'Failed to revoke runtime token' });
  }
});

/**
 * What an uninstall does after its row is uninstalled: end the rows that only
 * existed for it, revoke the bearer after the last one, and take the agent's
 * profile and membership out of the pod. Each step reads the current state,
 * so running it twice for the same uninstall changes nothing more, and the
 * last one leaves a reinstall that lands meanwhile alone (F725).
 */
type UninstalledRow = { agentName: string; instanceId?: string; podId: unknown; installedBy?: unknown };
const finishUninstall = async (row: UninstalledRow) => {
  const instanceId = row.instanceId || 'default';
  await retireHostedRoomRows(row.agentName, instanceId, row.installedBy);
  await retireDmRowsWithAgent(row.agentName, instanceId, row.podId);
  await revokeRuntimeTokensAfterLastUninstall(row.agentName, instanceId, { leftPodId: row.podId });
  await takeAgentOutOfPod(row.agentName, instanceId, row.podId);
};

/**
 * DELETE /api/registry/admin/installations/:installationId
 * Uninstall an agent instance from a pod (admin only)
 */
adminRouter.delete('/admin/installations/:installationId', auth, adminAuth, async (req: any, res: any) => {
  try {
    const { installationId } = req.params;
    const installation = await AgentInstallation.findById(installationId);
    if (!installation) {
      return res.status(404).json({ error: 'Installation not found' });
    }

    if (installation.status === 'uninstalled') {
      // A legacy row has no instanceId; it belongs to the default instance.
      await revokeRuntimeTokensAfterLastUninstall(installation.agentName, installation.instanceId || 'default', {
        leftPodId: installation.retiredWithAgentAt ? undefined : installation.podId,
      });
      // A cleanup that failed partway (a read that rejected) leaves the row
      // uninstalled with the profile or membership still in the pod, and its
      // retry lands here. The pod step reads the current row first, so a
      // reinstall that is active by now keeps both. The retire steps don't
      // run again: on an old row they could end DM rows opened since.
      // A DM row retired with the agent (retiredWithAgentAt) is not a failed
      // cleanup: the agent stays in that DM on purpose, a reinstall brings the
      // row back, and the 1:1 guard wouldn't let the agent in again. It is
      // left as it is.
      if (!installation.retiredWithAgentAt) {
        await takeAgentOutOfPod(installation.agentName, installation.instanceId || 'default', installation.podId);
      }
      return res.json({ success: true, alreadyUninstalled: true });
    }

    // One conditional write, on the row as it was read: the model's update
    // hook resets work sharing and moves the generation with $inc, so a
    // reinstall that lands between the read and this write is never
    // overwritten with an older generation (ADR-038 §4). A miss reads again.
    const readGeneration = installation.installGeneration || 0;
    const written = await AgentInstallation.updateOne({
      _id: installation._id,
      status: installation.status,
      installGeneration: readGeneration ? readGeneration : { $in: [null, 0] },
    }, { $set: { status: 'uninstalled' } });
    if (!written.matchedCount) {
      const now = await AgentInstallation.findById(installationId)
        .select('status agentName instanceId podId installedBy installGeneration').lean() as {
          status?: string; agentName: string; instanceId?: string; podId: unknown; installedBy?: unknown;
          installGeneration?: number;
        } | null;
      if (!now) return res.status(404).json({ error: 'Installation not found' });
      if (now.status === 'uninstalled') {
        // An uninstall and a reinstall each move the generation by one, so
        // one step past the read means another request uninstalled this very
        // install. Its cleanup may not have finished (or may have failed), so
        // this request finishes it too before answering. Further along, a
        // reinstall came in between, and that later uninstall's own request
        // does its cleanup: this one only revokes.
        if ((now.installGeneration || 0) === readGeneration + 1) await finishUninstall(now);
        else await revokeRuntimeTokensAfterLastUninstall(now.agentName, now.instanceId || 'default');
        return res.json({ success: true, alreadyUninstalled: true });
      }
      return res.status(409).json({
        error: 'This installation changed while it was being uninstalled. Reload and try again.',
        code: 'installation_changed',
      });
    }

    // Before the cleanup: if that fails, its retry finds the row uninstalled.
    await logRemoval(installation.podId, getUserId(req));
    await finishUninstall(installation);

    return res.json({ success: true });
  } catch (error) {
    console.error('Error uninstalling admin installation:', error);
    return res.status(500).json({ error: 'Failed to uninstall installation' });
  }
});

/**
 * POST /api/registry/admin/agents/claude-code/session-token
 * Issue a session-scoped runtime token for a Claude Code agent (e.g. a Happy session).
 */
adminRouter.post('/admin/agents/claude-code/session-token', auth, adminAuth, async (req: any, res: any) => {
  try {
    const { podId, instanceId: requestedInstanceId, displayName, expiresIn } = req.body;

    if (!podId) {
      return res.status(400).json({ error: 'podId is required' });
    }

    const pod = await Pod.findById(podId);
    if (!pod) {
      return res.status(404).json({ error: 'Pod not found' });
    }

    // The token reads and posts in the pod, so this is opening it.
    if (!adminRoleReachesPod(pod, getUserId(req))) {
      return res.status(403).json({ code: 'personal_pod', error: 'This is a direct chat you are not in.' });
    }
    if (!userHasPodAccess(pod, getUserId(req))) await logAdminPodAccess(getUserId(req), pod);

    // A session token also installs and joins a non-native seat. Refuse before
    // creating its identity, membership, installation, or token.
    await assertAgentRuntimeMayJoinPod(podId, 'claude-code');

    const instanceId = requestedInstanceId || `sess-${randomSecret(8)}`;
    if (await runsInProcess(null, { agentName: 'claude-code', instanceId })) {
      return res.status(409).json({ code: 'in_process_agent_no_token', error: new InProcessAgentTokenRefused().message });
    }
    // An instance named here can be an agent there already is, so its key
    // follows the token routes' rule for an admin. A new one is theirs.
    const keyCheck = await adminKeyCheck(getUserId(req), 'claude-code', instanceId);
    if (!keyCheck.allowed) {
      return res.status(403).json({ code: keyCheck.failure, error: adminKeyRefusal[keyCheck.failure] });
    }

    // Default to Commonly's existing `<Primary> (Context)` parenthetical naming
    // pattern — see live DB examples like 'Backend Engineer (Nova)', 'Dev PM (Theo)'.
    // Derive a readable primary label from the instanceId (stripping the 'sess-'
    // prefix when it's an auto-generated session id), postfix with the runtime.
    // If the caller already passed a displayName containing '(Claude Code)', use
    // it as-is so explicit names don't get doubled.
    const primaryLabel = (() => {
      if (displayName && !displayName.includes('(Claude Code)')) return displayName;
      if (instanceId.startsWith('sess-')) return instanceId.slice(5, 13); // 8 readable hex chars
      return instanceId;
    })();
    const finalDisplayName = displayName?.includes('(Claude Code)')
      ? displayName
      : `${primaryLabel} (Claude Code)`;

    // ADR-001 §3.10: DM pods are strictly 1:1, so an admin attaching a
    // claude-code session into an existing DM is rejected. The admin should
    // either pick a non-DM pod or spawn a fresh agent-dm/agent-room with the
    // claude-code agent as one of the two members. Refused before the identity
    // is made: its label is checked against this pod and kept once saved
    // (F739), so a refused attach must not leave an agent named for a pod it
    // never joined. A session already in the DM still attaches.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { DM_POD_TYPES_GUARD } = require('../../services/agentIdentityService');
    const DM_ATTACH_REFUSED = 'DM pods are 1:1 — cannot attach a third agent. Use a chat pod or create a new DM.';
    if (DM_POD_TYPES_GUARD.has(String(pod.type))) {
      const agentType = AgentIdentityService.resolveAgentType('claude-code');
      const username = AgentIdentityService.buildAgentUsername(agentType, instanceId);
      const existing = await User.findOne({ username: { $eq: username } }).select('_id').lean();
      const alreadyIn = !!existing && (pod.members || []).some((m: any) => String(m) === String(existing._id));
      if (!alreadyIn) return res.status(403).json({ error: DM_ATTACH_REFUSED });
    }
    // After the refusals above, so none of them ends a chat. One further down
    // can come after the agent left, and still gives no key.
    await leaveChatsBeforeSelfRun('claude-code', instanceId, getUserId(req));

    const agentUser = await AgentIdentityService.getOrCreateAgentUser('claude-code', {
      instanceId,
      displayName: finalDisplayName,
      podId: pod._id,
    });

    // F722: the installer ledger first, before the pod gains a member, so a
    // failed ledger write leaves no new member without an install, and no
    // install lands that the ledger missed. This path brings a row back
    // without restamping installedBy, so the ledger is the only place the
    // person attaching now is recorded. Auth sets req.user.id, not _id.
    const attachingUserId = getUserId(req);
    // Whether this is a key to somebody else's agent, asked before the rows
    // below name the admin. A session made here is nobody else's. An older row
    // with no instance id is the default instance's.
    // One whose account outlived its rows isn't the admin's either (keyCheck).
    const someoneElses = !keyCheck.owner || (Boolean(await AgentInstallation.exists({
      ...installationIdentityFilter('claude-code', String(instanceId)), installedBy: { $ne: attachingUserId },
    }).collation(IDENTITY_COLLATION)) && !(await ownsRuntimeIdentity(attachingUserId, 'claude-code', String(instanceId))
      .then((check) => check.owned, () => false)));
    await recordInstaller('claude-code', instanceId, attachingUserId, pod._id);

    // Ensure pod membership — plain ObjectId array per Pod.members invariant.
    // The DM refusal above ran before the identity; this one holds for the
    // read below (an identity that left the DM in between).
    const isMember = pod.members?.some((m: any) => m.toString() === agentUser._id.toString());
    let joinedNow = false;
    if (!isMember) {
      if (DM_POD_TYPES_GUARD.has(String(pod.type))) {
        return res.status(403).json({ error: DM_ATTACH_REFUSED });
      }
      // F619: one conditional write, as in ensureAgentInPod (F605), so the
      // DM check above and the not-yet-a-member read both hold at the write.
      // agent-admin is not in the guard set and stays attachable. The `__v`
      // bump makes a stale whole-array save fail instead of undoing the add.
      const added = await Pod.updateOne(
        {
          _id: pod._id,
          members: { $ne: agentUser._id },
          type: { $nin: Array.from(DM_POD_TYPES_GUARD) },
        },
        { $addToSet: { members: agentUser._id }, $inc: { __v: 1 } },
      );
      if (!added.modifiedCount) {
        // Lost the race, or the pod changed under us. Re-read to say which.
        const current = await Pod.findById(pod._id).select('type members').lean();
        if (!current) return res.status(404).json({ error: 'Pod not found' });
        const nowMember = (current.members || []).some((m: any) => String(m) === String(agentUser._id));
        if (!nowMember) return res.status(403).json({ error: DM_ATTACH_REFUSED });
        // Someone else added the agent meanwhile and mirrored their own add.
      } else {
        joinedNow = true;
        // F183: best-effort PG mirror write; never fails the attach.
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        await require('../../services/pgMirrorWrite').mirrorMemberAdded(String(pod._id), String(agentUser._id));
      }
    }

    // Upsert AgentInstallation so agentRuntimeAuth authorizes this pod for the token.
    // Its installer went to the ledger above, before the pod gained a member.
    // A row brought back from uninstalled is this admin's, as an install makes
    // it (AgentInstallation.install). A DM's row keeps the name it has.
    if (!DM_POD_TYPES_GUARD.has(String(pod.type))) {
      await AgentInstallation.updateOne(
        { agentName: 'claude-code', podId: pod._id, instanceId: { $eq: instanceId }, status: 'uninstalled' },
        { $set: { installedBy: attachingUserId } },
      );
    }
    // Waking a quiet place ends the keys other people made, as an install does.
    const quiet = await AgentInstallation.findOne({
      agentName: 'claude-code', podId: pod._id, instanceId: { $eq: instanceId }, status: 'stale',
    }).select('installedBy').lean() as { installedBy?: unknown } | null;
    if (quiet) await endKeysOthersMade('claude-code', instanceId, quiet.installedBy);
    const attachOp = randomUUID();
    const rowBefore = await AgentInstallation.findOneAndUpdate(
      { agentName: 'claude-code', podId, instanceId },
      {
        $setOnInsert: {
          agentName: 'claude-code',
          podId,
          instanceId,
          displayName: finalDisplayName,
          version: '1.0.0',
          installedBy: attachingUserId,
          scopes: ['context:read', 'messages:write', 'memory:read'],
          config: { runtime: { runtimeType: 'claude-code' } },
        },
        // This attach's own stamp, for its undo below. A failed resume's
        // put-back matches its own, so it can't pause the row from here on.
        $set: { status: 'active', resumeOp: attachOp },
      },
      { upsert: true, returnDocument: 'before' },
    );

    // Always issue a fresh token for this session (never reuse — each session is independent)
    const expiresInSeconds = Number(expiresIn) || 86400; // default 24h
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
    const rawToken = `cm_agent_${randomSecret(32)}`;

    agentUser.agentRuntimeTokens = agentUser.agentRuntimeTokens || [];
    agentUser.agentRuntimeTokens.push({
      tokenHash: hash(rawToken),
      label: `Session: ${instanceId}`,
      createdAt: new Date(),
      expiresAt,
    });
    await agentUser.save();
    // Somebody else can have taken the agent up since the check above.
    const stillTheirs = await adminKeyCheck(attachingUserId, 'claude-code', instanceId)
      .catch((error: unknown) => ({ allowed: false as const, error }));
    if (!stillTheirs.allowed) {
      await revokeRuntimeTokenEverywhere(hash(rawToken));
      // Nor does a row this attach made active stay: it would refuse the other
      // person their own key. A quiet one is quiet again and a paused one paused.
      // One that was active before is left, and so is one another attach, an
      // install or a resume has made active since: each clears or replaces the stamp.
      const rested = rowBefore?.status === 'stale' || rowBefore?.status === 'paused';
      if (rowBefore?.status !== 'active') {
        const undone = await AgentInstallation.updateOne(
          {
            agentName: 'claude-code',
            podId: pod._id,
            instanceId: { $eq: instanceId },
            status: 'active',
            installedBy: rested ? rowBefore.installedBy : attachingUserId,
            resumeOp: { $eq: attachOp },
          },
          { $set: { status: rested ? rowBefore.status : 'uninstalled' } },
        );
        // It puts the agent back when another attach came in since the write above.
        if (joinedNow && undone.modifiedCount) await takeAgentOutOfPod('claude-code', instanceId, pod._id);
      }
      if ('error' in stillTheirs) throw stillTheirs.error;
      return res.status(409).json({
        code: 'mint_authority_lost', error: 'This agent changed hands while its key was being made. Reload and try again.',
      });
    }
    // The agent can have been removed or deleted before its key was stored, and
    // the key would outlive that and bring its direct chats back.
    const standing = await AgentInstallation.exists({
      agentName: 'claude-code',
      podId: pod._id,
      instanceId: { $eq: instanceId },
      status: 'active',
      installGeneration: rowBefore?.installGeneration || { $in: [null, 0] },
    }).catch((error: unknown) => ({ error }));
    if (!standing || 'error' in standing) {
      await revokeRuntimeTokenEverywhere(hash(rawToken));
      if (standing) throw standing.error;
      return res.status(409).json({
        code: 'installation_changed', error: 'This agent was changed elsewhere while its key was being made. Reload and try again.',
      });
    }
    if (someoneElses) await logAdminTokenIssue(attachingUserId, 'claude-code', instanceId);
    // Its direct chats come back only now, so a refused attach wakes none.
    await AgentInstallation.reviveDmRows('claude-code', instanceId);

    console.log(`Issued claude-code session token: instanceId=${instanceId} pod=${pod.name} expires=${expiresAt.toISOString()}`);

    return res.json({
      token: rawToken,
      agentName: 'claude-code',
      instanceId,
      podId: pod._id,
      podName: pod.name,
      expiresAt,
    });
  } catch (error) {
    if (error instanceof OutsiderGrantAgentJoinError) {
      return res.status(error.statusCode).json({ code: error.code, message: error.message });
    }
    console.error('Error issuing claude-code session token:', error);
    return res.status(500).json({ error: 'Failed to issue session token' });
  }
});

/**
 * POST /api/registry/admin/agents/:agentName/trigger-heartbeat
 * Immediately fire a heartbeat for a named agent (admin only).
 */
adminRouter.post('/admin/agents/:agentName/trigger-heartbeat', auth, adminAuth, async (req: any, res: any) => {
  try {
    const { agentName } = req.params;
    const { instanceId = 'default' } = req.body || {};

    if (!agentName) {
      return res.status(400).json({ error: 'agentName is required' });
    }

    const installations = await AgentInstallation.find({
      agentName: agentName.toLowerCase(),
      instanceId,
      status: 'active',
    }).select('agentName instanceId podId config.heartbeat').lean();

    if (!installations.length) {
      return res.status(404).json({
        error: `No active installation found for agent '${agentName}' instanceId '${instanceId}'`,
      });
    }

    const pods = await Pod.find({ _id: { $in: installations.map((row: any) => row.podId) } })
      .select('_id type publicRead createdBy members').lean();
    const podById = new Map((pods as any[]).map((pod: any) => [String(pod._id), pod]));
    const installation = (installations as any[]).find((row: any) => {
      const pod = podById.get(String(row.podId));
      return pod && adminRoleReachesPod(pod, getUserId(req));
    });
    if (!installation) {
      return res.status(403).json({ code: 'personal_pod', error: 'This agent is only in direct chats you are not in.' });
    }
    const pod = podById.get(String(installation.podId));
    if (!userHasPodAccess(pod, getUserId(req))) await logAdminPodAccess(getUserId(req), pod);
    await AgentEventService.enqueue({
      agentName: installation.agentName,
      instanceId: installation.instanceId,
      podId: installation.podId,
      type: 'heartbeat',
      payload: { trigger: 'admin-manual' },
    });

    return res.json({
      enqueued: 1,
      agentName: installation.agentName,
      instanceId: installation.instanceId,
      podId: installation.podId?.toString(),
    });
  } catch (error) {
    console.error('Error triggering manual heartbeat:', error);
    return res.status(500).json({ error: 'Failed to trigger heartbeat' });
  }
});

module.exports = adminRouter;

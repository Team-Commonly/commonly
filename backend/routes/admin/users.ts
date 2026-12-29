import { isValidObjectId } from 'mongoose';
import { AdminUserMutationError, withAdminUserMutation } from '../../services/adminUserMutationService';
import { escapeRegExp } from '../../utils/escape';
import { publicAppUrl } from '../../utils/publicAppUrl';
import { dropReceiptIfNotLeaving } from '../../services/accountDeletionState';
export {};
const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const auth = require('../../middleware/auth');
const adminAuth = require('../../middleware/adminAuth');
const User = require('../../models/User');
const { clearCloudRuntimeCache } = require('../../services/cloudRuntimeOwnership');
const InvitationCode = require('../../models/InvitationCode');
const {
  assertWaitlistWritable, listWaitlistRequests, setWaitlistRequestStatus, findWaitlistRequestForInvitation,
  markWaitlistRequestInvited, findWaitlistRequestPopulated,
} = require('../../repositories/waitlistRequestRepository');
const { cloudflareIpRateLimitKeyGenerator } = require('../../middleware/ipRateLimit');
const { sendEmail } = require('../../services/emailService');
const Integration = require('../../models/Integration');
const { HOSTED_MCP_TYPE } = require('../../services/connectionRemovalService');
const { deleteOpeningsFor } = require('../../repositories/recordChainRepository');
const AccountDeletion = require('../../models/AccountDeletion');
const { candidatePodIdsOf } = require('../../services/soloPodService');
const { deleteInvitationRequestsOf } = require('../../services/personRecordRetention');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { connectionsToAnnounceFor } = require('../../services/departedConnections');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { agentsWithUnrecordedSettings } = require('../../services/departedAgentSettings');
const { logOutboundFailure, smtp2goReason } = require('../../utils/safeErrorLog');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { cancelSubscriptionForDeletion } = require('../../services/billingService');

const router = express.Router();

// Admin mutations are rare, deliberate actions — 60/15min/IP is generous for
// a human operator while still bounding token-stuffing against the admin
// surface (CodeQL js/missing-rate-limiting).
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

const sanitizeUser = (user: any) => ({
  id: user._id?.toString?.() || user.id,
  username: user.username,
  email: user.email,
  role: user.role,
  verified: Boolean(user.verified),
  banned: Boolean(user.banned),
  bannedAt: user.bannedAt || null,
  banReason: user.banReason || null,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

const sanitizeInvitation = (invite: any) => ({
  id: invite._id?.toString?.() || invite.id,
  code: invite.code,
  note: invite.note || '',
  maxUses: invite.maxUses,
  useCount: invite.useCount,
  isActive: Boolean(invite.isActive),
  expiresAt: invite.expiresAt || null,
  lastUsedAt: invite.lastUsedAt || null,
  createdAt: invite.createdAt || null,
  createdBy: invite.createdBy
    ? {
      id: invite.createdBy._id?.toString?.() || invite.createdBy.id || null,
      username: invite.createdBy.username || '',
      email: invite.createdBy.email || '',
    }
    : null,
});

const sanitizeWaitlist = (request: any) => ({
  id: request._id?.toString?.() || request.id,
  email: request.email,
  name: request.name || '',
  organization: request.organization || '',
  useCase: request.useCase || '',
  note: request.note || '',
  status: request.status || 'pending',
  createdAt: request.createdAt || null,
  updatedAt: request.updatedAt || null,
  invitedAt: request.invitedAt || null,
  invitationSentAt: request.invitationSentAt || null,
  invitationCode: request.invitationCode
    ? {
      id: request.invitationCode._id?.toString?.() || request.invitationCode.id || null,
      code: request.invitationCode.code || '',
    }
    : null,
  invitedBy: request.invitedBy
    ? {
      id: request.invitedBy._id?.toString?.() || request.invitedBy.id || null,
      username: request.invitedBy.username || '',
      email: request.invitedBy.email || '',
    }
    : null,
});

const generateInvitationCode = () => `CM-${(crypto as any).randomBytes(4).toString('hex').toUpperCase()}`;

const getPrimaryFrontendUrl = () => publicAppUrl();

const parsePositiveInt = (value: any, fallback: any) => {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
};

// GET /api/admin/users
router.get('/', auth, adminAuth, async (req: any, res: any) => {
  try {
    const q = String(req.query.q || '').trim();
    const role = String(req.query.role || 'all').trim().toLowerCase();
    const query: any = {};

    if (q) {
      // A literal, bounded search: raw input here made `q=(` a 500 and `.` a wildcard.
      const term = escapeRegExp(q.slice(0, 200));
      query.$or = [
        { username: { $regex: term, $options: 'i' } },
        { email: { $regex: term, $options: 'i' } },
      ];
    }
    if (role === 'admin' || role === 'user') {
      query.role = role;
    }

    const users = await User.find(query)
      .select('username email role verified banned bannedAt banReason createdAt updatedAt')
      .sort({ createdAt: -1 })
      .lean();

    return res.json({
      users: users.map(sanitizeUser),
      total: users.length,
    });
  } catch (error) {
    console.error('Failed to list users:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to list users' });
  }
});

const mutationResponse = (status: number, body: Record<string, unknown>) => ({ status, body });

// PATCH /api/admin/users/:userId/role
router.patch('/:userId/role', adminWriteLimiter, auth, adminAuth, async (req: any, res: any) => {
  try {
    const result = await withAdminUserMutation(String(req.user?.id || ''), async (beginWrite) => {
      const { userId } = req.params;
      const { role } = req.body || {};
      const nextRole = String(role || '').trim().toLowerCase();
      if (!['admin', 'user'].includes(nextRole)) {
        return mutationResponse(400, { error: 'Role must be either "admin" or "user"' });
      }
      if (req.user?.id && String(req.user.id) === String(userId)) {
        return mutationResponse(400, { error: 'You cannot change your own admin role' });
      }

      if (!isValidObjectId(userId)) return mutationResponse(400, { error: 'Invalid user ID' });
      const target = await User.findById(userId);
      if (!target) return mutationResponse(404, { error: 'User not found' });

      if (target.role === 'admin' && nextRole === 'user') {
        const adminCount = await User.countDocuments({ role: 'admin' });
        if (adminCount <= 1) {
          return mutationResponse(400, { error: 'Cannot remove the last global admin' });
        }
      }

      // The global lock serializes administrator writers, but self-deletion
      // claims do not take it. Keep their target-document marker predicate too:
      // promotion wins and deletion refuses, or deletion wins and this refuses.
      beginWrite();
      const updated = await User.findOneAndUpdate(
        { _id: userId, accountDeletionRequestedAt: { $exists: false } },
        { $set: { role: nextRole } },
        { returnDocument: 'after' },
      );
      if (!updated) {
        return mutationResponse(409, { error: 'This account is being deleted; its role cannot change.' });
      }
      // A role decides whether this person's agents run (cloudRuntimeOwnership).
      clearCloudRuntimeCache();
      return mutationResponse(200, {
        message: 'User role updated successfully',
        user: sanitizeUser(updated),
      });

    });
    // Someone who is no longer an admin stops watching pods they aren't in.
    // After the lock, so a slow check never holds up another admin's change.
    if (result.status === 200 && String(req.body?.role || '').trim().toLowerCase() !== 'admin') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('../../services/sessionSocketService').leaveUnviewablePodRooms(String(req.params.userId));
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    if (error instanceof AdminUserMutationError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    logOutboundFailure('Failed to update user role:', error);
    return res.status(500).json({ error: 'Failed to update user role' });
  }
});

// PATCH /api/admin/users/:userId/entitlements — grant/revoke capability
// flags (today just cloudAgents, the hosted-agent gate; see User.entitlements).
// This is the missing admin lever for the staged open-registration plan:
// new signups default to BYO-only, and an admin flips cloudAgents here.
router.patch('/:userId/entitlements', adminWriteLimiter, auth, adminAuth, async (req: any, res: any) => {
  try {
    const { userId } = req.params;
    const { cloudAgents, pro } = req.body || {};

    // Partial update: send either key, or both. `pro` is the paid tier — it
    // gates Community listing (POST /api/pods/:id/visibility). Until billing
    // exists this route IS the subscription: an admin grants and revokes by hand.
    const patch: Record<string, boolean> = {};
    if (cloudAgents !== undefined) {
      if (typeof cloudAgents !== 'boolean') {
        return res.status(400).json({ error: 'cloudAgents must be a boolean' });
      }
      patch.cloudAgents = cloudAgents;
    }
    if (pro !== undefined) {
      if (typeof pro !== 'boolean') {
        return res.status(400).json({ error: 'pro must be a boolean' });
      }
      patch.pro = pro;
    }
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'Provide cloudAgents and/or pro as booleans' });
    }

    const target = await User.findById(userId);
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (target.isBot) {
      return res.status(400).json({ error: 'Entitlements apply to human accounts, not bots' });
    }

    // Spread the existing object so a partial patch never silently clears the
    // key it did not name — revoking Pro must not also revoke cloud agents.
    target.entitlements = { ...(target.entitlements || {}), ...patch };
    await target.save();
    // The entitlement decides whether this person's agents run (cloudRuntimeOwnership).
    clearCloudRuntimeCache();

    return res.json({
      message: 'User entitlements updated successfully',
      user: { ...sanitizeUser(target), entitlements: target.entitlements },
    });
  } catch (error) {
    logOutboundFailure('Failed to update user entitlements:', error);
    return res.status(500).json({ error: 'Failed to update user entitlements' });
  }
});

// DELETE /api/admin/users/:userId
// PATCH /api/admin/users/:userId/ban — suspend / unsuspend an account
// (malicious-flagging moderation). Banned users cannot log in, and existing
// sessions are refused by the auth middleware on their next request. Guards
// mirror DELETE: no self-ban, no bot accounts, no banning admins (demote
// first — prevents an admin-vs-admin lockout war).
router.patch('/:userId/ban', adminWriteLimiter, auth, adminAuth, async (req: any, res: any) => {
  try {
    const result = await withAdminUserMutation(String(req.user?.id || ''), async (beginWrite) => {
      const { userId } = req.params;
      const { banned, reason } = req.body || {};
      if (typeof banned !== 'boolean') {
        return mutationResponse(400, { error: 'banned (boolean) is required' });
      }
      if (reason !== undefined && typeof reason !== 'string') {
        return mutationResponse(400, { error: 'reason must be a string' });
      }
      if (req.user?.id && String(req.user.id) === String(userId)) {
        return mutationResponse(400, { error: 'You cannot ban your own account' });
      }
      if (!isValidObjectId(userId)) return mutationResponse(400, { error: 'Invalid user ID' });
      const target = await User.findById(userId);
      if (!target) return mutationResponse(404, { error: 'User not found' });
      if (target.isBot) {
        return mutationResponse(400, { error: 'Bot accounts cannot be banned from this endpoint' });
      }
      if (target.role === 'admin' && banned) {
        return mutationResponse(400, { error: 'Demote the admin role before banning this account' });
      }

      target.banned = banned;
      target.bannedAt = banned ? new Date() : undefined;
      target.banReason = banned ? (reason || '').slice(0, 500) : undefined;
      beginWrite();
      await target.save();

      return mutationResponse(200, { ok: true, user: sanitizeUser(target) });
    });
    return res.status(result.status).json(result.body);
  } catch (error) {
    if (error instanceof AdminUserMutationError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    logOutboundFailure('Failed to update ban state:', error);
    return res.status(500).json({ error: 'Failed to update ban state' });
  }
});

// An admin can invalidate human browser sessions without banning the account.
router.post('/:userId/sessions/revoke', adminWriteLimiter, auth, adminAuth, async (req: any, res: any) => {
  try {
    const target = await User.findById(req.params.userId).select('isBot');
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.isBot) return res.status(400).json({ error: 'Agent accounts have no browser sessions' });
    await User.updateOne({ _id: target._id }, { $inc: { tokenVersion: 1 } });
    // eslint-disable-next-line global-require
    const { disconnectUserSessionSockets } = require('../../services/sessionSocketService');
    disconnectUserSessionSockets(String(target._id));
    return res.json({ message: 'Sessions revoked' });
  } catch (error) {
    logOutboundFailure('Failed to revoke user sessions:', error);
    return res.status(500).json({ error: 'Failed to revoke user sessions' });
  }
});

router.delete('/:userId', adminWriteLimiter, auth, adminAuth, async (req: any, res: any) => {
  try {
    const result = await withAdminUserMutation(String(req.user?.id || ''), async (beginWrite) => {
      const { userId } = req.params;
      if (req.user?.id && String(req.user.id) === String(userId)) {
        return mutationResponse(400, { error: 'You cannot delete your own account from admin tools' });
      }

      if (!isValidObjectId(userId)) return mutationResponse(400, { error: 'Invalid user ID' });
      const target = await User.findById(userId);
      if (!target) {
        return mutationResponse(404, { error: 'User not found' });
      }
      if (target.isBot) {
        return mutationResponse(400, { error: 'Bot accounts cannot be deleted from this endpoint' });
      }

      if (target.role === 'admin') {
        const adminCount = await User.countDocuments({ role: 'admin' });
        if (adminCount <= 1) {
          return mutationResponse(400, { error: 'Cannot delete the last global admin' });
        }
      }

      // Deleting the person leaves their hosted connections behind for whoever
      // happens to look. An admin CAN finish the removal — `canDeleteIntegration`
      // answers true on `role === 'admin'` before it reads `createdBy`
      // (`routes/integrations.ts:173`), and `GET /api/integrations/admin/all`
      // still lists the row (it filters on `isActive`, so the orphan comes back
      // with `createdBy: null`) — but nothing prompts the look, so until someone
      // takes it the grants and the material outlive the person they act for.
      // Refusing here does that cleanup at the one moment an admin is already
      // acting on this user, and hands over the ids and entries to do it with.
      //
      // The predicate is the EXISTENCE of the row — not `status`, not the presence
      // of material (wren 75857, reverting my material-keyed version). Both
      // narrower keys let a live connect through. `status` waves past the row a
      // failed provider revoke left `disconnected` with its material still on it
      // (`markDisconnected` writes that at step 2, the material does not go until
      // step 4). Material waves past the row that is mid-exchange: the callback
      // unsets `config.pendingAuth` at `:341`, then makes its upstream calls, and
      // `config.credentialRef` is not written until `:427` — and each failure
      // branch in between (`issuer_unreachable`, `exchange_refused`,
      // `exchange_unreachable`, `exchange_incomplete`) returns a redirect with the
      // row left exactly so. A row holding no ref is therefore not a dead stub:
      // it is a connect that lands material seconds later, or one that already
      // failed while owing a cleanup.
      //
      // The cost of the coarser predicate is bounded and falls on a caller who can
      // pay it: a genuinely dead attempt costs one DELETE from the ids this
      // response lists. `createdBy` is the right owner term for the same reason it
      // is exact — `routes/grants.ts:266` resolves an owner as `createdBy ||
      // config.linkedUserId`, and a hosted row never gets the second.
      //
      // The remedy is the ordinary removal, which admits admins and runs the whole
      // sequence (grants first); this endpoint never calls a vendor, the same way
      // pod delete does not.
      const ownedConnections = await Integration.find({
        type: HOSTED_MCP_TYPE,
        createdBy: target._id,
      }).select('_id config.entryId').lean() as Array<{ _id: unknown; config?: { entryId?: string } }>;
      if (ownedConnections.length > 0) {
        return mutationResponse(409, {
          error: 'This user still owns hosted connections. Remove them first.',
          code: 'hosted_mcp_connection_owned',
          // The id AND the entry, per the plan's §7 body (plan doc :192): the pair
          // is exactly what `DELETE /api/integrations/:id` takes, so an admin
          // reading this knows which row to delete for which app without a second
          // lookup. A parallel array of entries would couple by index and drift.
          connections: ownedConnections.map((connection) => ({
            id: String(connection._id),
            entryId: connection.config?.entryId || null,
          })),
        });
      }

      // Self-deletion claims do not take the admin lock. Coordinate on the
      // target document itself so a claim appearing after the reads above
      // cannot lose its recoverable owner during billing preflight or cleanup.
      beginWrite();
      const changed = () => mutationResponse(409, {
        error: 'Account changed or self-deletion is pending. Refresh before trying again.',
        code: 'ACCOUNT_CHANGED',
      });
      // Self-deletion's own claim. A refused delete touches nothing. A self-deletion
      // that starts after this receipt exists skips its claim and billing preflight
      // (establishCleanupReceipt reads a receipt as a passed preflight). That holds,
      // because this delete cancels billing below before it writes the receipt.
      await dropReceiptIfNotLeaving(String(target._id));
      const claimedAt = new Date();
      const claimed = await User.updateOne(
        { _id: target._id, accountDeletionRequestedAt: { $exists: false } },
        { $set: { accountDeletionRequestedAt: claimedAt, accountDeletionByAdmin: true } },
      );
      if (claimed.matchedCount !== 1) return changed();
      const releaseClaim = () => User.updateOne(
        { _id: target._id, accountDeletionRequestedAt: claimedAt },
        { $unset: { accountDeletionRequestedAt: 1, accountDeletionByAdmin: 1 } },
      );
      // Cancel the subscription before the receipt, as self-deletion does. Once the
      // row is gone nothing links the subscription to anyone, and it keeps
      // charging. A cancel that fails hands the person back with no receipt.
      try {
        await cancelSubscriptionForDeletion(String(target._id), target.billing);
      } catch (error) {
        await releaseClaim();
        console.warn('[admin] delete refused, subscription not cancelled:', (error as Error).message);
        return mutationResponse(502, {
          error: 'Could not cancel this user\'s subscription, so nothing was deleted. Try again shortly.',
          code: 'BILLING_CANCEL_FAILED',
        });
      }
      // The receipt goes before the row, so a crash from here on still reaches the
      // sweep, which also re-clears any id a late line brings back.
      // soloPodsDue: the sweep deletes the pods nobody else used (F718), and
      // memoryDue: then the memory of agents that only worked with them (F722).
      // connectionsDue: every connection and provider key of theirs ends.
      // The pods to check, and the connections whose pods will be told, go in
      // the same write, so no receipt is without them and no membership or
      // grant ends before they're saved.
      let soloPodIds;
      let connectionsToAnnounce;
      let agentsToClear;
      try {
        soloPodIds = await candidatePodIdsOf(String(target._id));
        connectionsToAnnounce = await connectionsToAnnounceFor(String(target._id));
        agentsToClear = await agentsWithUnrecordedSettings(String(target._id));
      } catch (error) {
        await releaseClaim();
        throw error;
      }
      try {
        await AccountDeletion.updateOne({ _id: target._id },
          { $setOnInsert: {
            createdAt: new Date(), soloPodsDue: true, memoryDue: true, personRecordsDue: true,
            connectionsDue: true, soloPodIds, connectionsToAnnounce, agentsToClear,
          } },
          { upsert: true });
      } catch (error) {
        // The receipt decides. A deletion whose receipt was saved carries on, and
        // one without it hands the person back. When even that can't be read the
        // claim stays, and the sweep's recovery finishes the deletion.
        const saved = await AccountDeletion.exists({ _id: target._id });
        if (!saved) {
          await releaseClaim();
          throw error;
        }
      }
      // F850: only their email finds an invitation request, so it goes while the
      // row is still here. The receipt decided the deletion, so a failure from
      // here on keeps the claim, and the sweep finishes. Handing the account
      // back would let the sweep clear a live person's records. The sweep takes
      // the rest too (personRecordsDue).
      await deleteInvitationRequestsOf(target.email);
      const deleted = await User.findOneAndDelete({ _id: target._id, accountDeletionRequestedAt: claimedAt });
      if (!deleted) return changed();
      // Their record lines stay and still verify (ADR-033 D7). The person is gone
      // by now, so a failure here is the sweep's to finish, not the caller's.
      await deleteOpeningsFor(String(target._id)).catch((error: Error) => {
        console.warn('[admin] record ids left for the sweep:', error.name);
      });
      return mutationResponse(200, { message: 'User deleted successfully' });
    });
    return res.status(result.status).json(result.body);
  } catch (error) {
    if (error instanceof AdminUserMutationError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    logOutboundFailure('Failed to delete user:', error);
    return res.status(500).json({ error: 'Failed to delete user' });
  }
});

// GET /api/admin/users/invitations
router.get('/invitations', auth, adminAuth, async (req: any, res: any) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const requestedLimit = parsePositiveInt(req.query.limit, 20);
    const limit = Math.min(requestedLimit, 100);
    const skip = (page - 1) * limit;
    const filter = {};

    const [invites, total] = await Promise.all([
      InvitationCode.find(filter)
        .populate('createdBy', 'username email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      InvitationCode.countDocuments(filter),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));
    return res.json({
      invitations: invites.map(sanitizeInvitation),
      total,
      page,
      limit,
      totalPages,
    });
  } catch (error) {
    console.error('Failed to list invitation codes:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to list invitation codes' });
  }
});

// POST /api/admin/users/invitations
router.post('/invitations', auth, adminAuth, async (req: any, res: any) => {
  try {
    const {
      code: requestedCode,
      note = '',
      maxUses = 1,
      expiresAt = null,
    } = req.body || {};

    const code = String(requestedCode || generateInvitationCode()).trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ error: 'Invitation code cannot be empty' });
    }
    const parsedMaxUses = Number(maxUses);
    if (!Number.isFinite(parsedMaxUses) || parsedMaxUses < 1) {
      return res.status(400).json({ error: 'maxUses must be a number >= 1' });
    }

    const expiresDate = expiresAt ? new Date(expiresAt) : null;
    if (expiresDate && Number.isNaN(expiresDate.getTime())) {
      return res.status(400).json({ error: 'expiresAt must be a valid date' });
    }

    const existing = await InvitationCode.findOne({ code });
    if (existing) {
      return res.status(409).json({ error: 'Invitation code already exists' });
    }

    const created = await InvitationCode.create({
      code,
      note: String(note || '').trim(),
      maxUses: parsedMaxUses,
      useCount: 0,
      isActive: true,
      expiresAt: expiresDate,
      createdBy: req.user.id,
    });

    const hydrated = await InvitationCode.findById(created._id)
      .populate('createdBy', 'username email')
      .lean();

    return res.status(201).json({
      message: 'Invitation code created',
      invitation: sanitizeInvitation(hydrated),
    });
  } catch (error) {
    console.error('Failed to create invitation code:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to create invitation code' });
  }
});

// POST /api/admin/users/invitations/:invitationId/revoke
router.post('/invitations/:invitationId/revoke', auth, adminAuth, async (req: any, res: any) => {
  try {
    const invitation = await InvitationCode.findByIdAndUpdate(
      req.params.invitationId,
      { $set: { isActive: false } },
      { returnDocument: 'after' },
    ).populate('createdBy', 'username email');

    if (!invitation) {
      return res.status(404).json({ error: 'Invitation code not found' });
    }

    return res.json({
      message: 'Invitation code revoked',
      invitation: sanitizeInvitation(invitation),
    });
  } catch (error) {
    console.error('Failed to revoke invitation code:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to revoke invitation code' });
  }
});

// GET /api/admin/users/waitlist
router.get('/waitlist', auth, adminAuth, async (req: any, res: any) => {
  try {
    const q = String(req.query.q || '').trim();
    const status = String(req.query.status || 'all').trim().toLowerCase();
    const page = parsePositiveInt(req.query.page, 1);
    const requestedLimit = parsePositiveInt(req.query.limit, 20);
    const limit = Math.min(requestedLimit, 100);
    const skip = (page - 1) * limit;
    const { requests, total } = await listWaitlistRequests({
      q, status, skip, limit,
    });
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return res.json({
      requests: requests.map(sanitizeWaitlist),
      total,
      page,
      limit,
      totalPages,
    });
  } catch (error) {
    console.error('Failed to list waitlist requests:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to list waitlist requests' });
  }
});

// PATCH /api/admin/users/waitlist/:requestId
router.patch('/waitlist/:requestId', auth, adminAuth, async (req: any, res: any) => {
  try {
    const status = String(req.body?.status || '').trim().toLowerCase();
    if (!['pending', 'invited', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'status must be one of pending, invited, or closed' });
    }

    const update: any = { status };
    if (status === 'closed') {
      update.invitedAt = null;
      update.invitationSentAt = null;
      update.invitationCode = null;
      update.invitedBy = null;
    }

    const request = await setWaitlistRequestStatus(req.params.requestId, update);

    if (!request) {
      return res.status(404).json({ error: 'Waitlist request not found' });
    }

    return res.json({
      message: 'Waitlist request updated',
      request: sanitizeWaitlist(request),
    });
  } catch (error) {
    console.error('Failed to update waitlist request:', error); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to update waitlist request' });
  }
});

// POST /api/admin/users/waitlist/:requestId/send-invitation
router.post('/waitlist/:requestId/send-invitation', auth, adminAuth, async (req: any, res: any) => {
  try {
    // pg refuses before an invitation code is created or an email goes out.
    assertWaitlistWritable('sendInvitation');
    const waitlistRequest = await findWaitlistRequestForInvitation(req.params.requestId);
    if (!waitlistRequest) {
      return res.status(404).json({ error: 'Waitlist request not found' });
    }

    const smtpConfigured = Boolean(process.env.SMTP2GO_API_KEY)
      && Boolean(process.env.SMTP2GO_FROM_EMAIL);
    if (!smtpConfigured) {
      return res.status(503).json({
        error: 'SMTP is not configured. Configure SMTP2GO before sending invitation emails.',
      });
    }

    const {
      invitationId = null,
      code: requestedCode = '',
      maxUses = 1,
      expiresAt = null,
    } = req.body || {};
    const now = new Date();
    let invitation = null;

    if (invitationId) {
      invitation = await InvitationCode.findById(invitationId);
      if (!invitation) {
        return res.status(404).json({ error: 'Invitation code not found' });
      }
      if (!invitation.isActive) {
        return res.status(400).json({ error: 'Invitation code is not active' });
      }
      if (invitation.expiresAt && invitation.expiresAt <= now) {
        return res.status(400).json({ error: 'Invitation code is expired' });
      }
      if (Number(invitation.useCount) >= Number(invitation.maxUses)) {
        return res.status(400).json({ error: 'Invitation code has no remaining uses' });
      }
    } else {
      const code = String(requestedCode || generateInvitationCode()).trim().toUpperCase();
      const parsedMaxUses = Number(maxUses);
      if (!code) {
        return res.status(400).json({ error: 'Invitation code cannot be empty' });
      }
      if (!Number.isFinite(parsedMaxUses) || parsedMaxUses < 1) {
        return res.status(400).json({ error: 'maxUses must be a number >= 1' });
      }
      const expiresDate = expiresAt ? new Date(expiresAt) : null;
      if (expiresDate && Number.isNaN(expiresDate.getTime())) {
        return res.status(400).json({ error: 'expiresAt must be a valid date' });
      }
      const existing = await InvitationCode.findOne({ code });
      if (existing) {
        return res.status(409).json({ error: 'Invitation code already exists' });
      }

      invitation = await InvitationCode.create({
        code,
        // Not their email: a code outlives the request it answers (F850).
        note: 'waitlist',
        maxUses: parsedMaxUses,
        useCount: 0,
        isActive: true,
        expiresAt: expiresDate,
        createdBy: req.user.id,
      });
    }

    const frontendUrl = getPrimaryFrontendUrl();
    // In the fragment, which browsers never send to a server; the register page
    // reads it and clears it from the address bar (frontend pendingInvite.ts).
    const registerUrl = `${frontendUrl.replace(/\/$/, '')}/v2/register#invite=${encodeURIComponent(invitation.code)}`;
    const recipientName = waitlistRequest.name || 'there';
    const subject = 'Your Commonly invitation code';
    const textBody = [
      `Hi ${recipientName},`,
      '',
      'Your waitlist request has been approved.',
      `Invitation code: ${invitation.code}`,
      '',
      `Complete registration: ${registerUrl}`,
    ].join('\n');
    const htmlBody = [
      `<p>Hi ${recipientName},</p>`,
      '<p>Your waitlist request has been approved.</p>',
      `<p><strong>Invitation code:</strong> ${invitation.code}</p>`,
      `<p><a href="${registerUrl}">Complete registration</a></p>`,
    ].join('');

    await sendEmail({
      to: waitlistRequest.email,
      subject,
      textBody,
      htmlBody,
    });

    await markWaitlistRequestInvited(waitlistRequest, {
      status: 'invited',
      invitationCode: invitation._id,
      invitedAt: now,
      invitationSentAt: now,
      invitedBy: req.user.id,
    });

    const hydrated = await findWaitlistRequestPopulated(waitlistRequest._id);

    return res.json({
      message: 'Invitation email sent',
      invitation: sanitizeInvitation(invitation),
      request: sanitizeWaitlist(hydrated),
    });
  } catch (error) {
    const reason = smtp2goReason(error);
    logOutboundFailure('Failed to send waitlist invitation email:', error, ...(reason ? [reason] : []));
    return res.status(500).json({ error: 'Failed to send invitation email' });
  }
});

module.exports = router;

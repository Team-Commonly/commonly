import { podMemberPopulate } from '../services/podMemberPopulate';
import { logOutboundFailure } from '../utils/safeErrorLog';
import { HIGHLIGHT_KINDS, showHighlight, verifyHighlight } from '../services/inviteHighlight';
// Pod invite tokens — shareable URLs that let a user join a pod without
// going through the invite-only joinPolicy gate. Tokens are random
// (16-byte hex), DB-backed (PodInvite), and bound to a single pod by their
// creator. Authenticated users resolve + redeem; anonymous visitors get a
// minimal PREVIEW (pod name + member count only) so a shared link can show
// "you've been invited to X — sign up to join" instead of a blank login wall.
import express from 'express';
import crypto, { createHash } from 'crypto';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import { SharedRateLimitStore } from '../middleware/sharedRateLimitStore';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';
import User from '../models/User';
import { redeemPodInvite } from '../services/podInviteRedemption';
import { refuseIfPodClosed, PodClosedError } from '../services/podWriteFence';
const router = express.Router();
const auth = require('../middleware/auth');
const Pod = require('../models/Pod');
const { PodInvite, INVITE_SOURCES } = require('../models/PodInvite');

const getUserId = (req: any) => req.userId || req.user?.id || req.user?._id;

// Same token/IP keying as the messages-router limiters (#614). The preview
// endpoint is anonymous and DB-backed, so it gets a tight IP bucket — it's
// also the token-enumeration surface, and the limiter is the brake on that.
const inviteRateLimitKey = (req: any) => {
  const authHeader = req.get?.('authorization') || req.get?.('x-auth-token');
  if (authHeader) {
    return `tok:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
  }
  return cloudflareIpRateLimitKeyGenerator(req as never);
};

const inviteReadRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'pod-invite-read' }),
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: inviteRateLimitKey,
  handler: (_req: any, res: any) => res.status(429).json({ msg: 'rate limit exceeded: 60 invite reads per 60s' }),
});

const inviteWriteRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'pod-invite-write' }),
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: inviteRateLimitKey,
  handler: (_req: any, res: any) => res.status(429).json({ msg: 'rate limit exceeded: 20 invite writes per 60s' }),
});

// eslint-disable-next-line global-require
// TASK-166: the strict predicate — `createdBy` records who made the pod, not who
// may manage its invites once they have left it.
const { isListedPodMember } = require('../utils/isPodMember');

// POST /api/pods/:podId/invites — issue a fresh invite token. Caller must
// be a listed member. Body: { expiresInHours?, maxUses? } — both
// optional; null = unlimited.
router.post('/pods/:podId/invites', inviteWriteRateLimit, auth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
    const pod = await Pod.findById(req.params.podId);
    if (!pod) return res.status(404).json({ msg: 'Pod not found' });
    if (!isListedPodMember(pod, userId)) {
      return res.status(403).json({ msg: 'Only pod members can create invites' });
    }
    // F718: a pod being deleted makes no new invites. Once its owner's account
    // is gone, an agent left in it is still a listed member.
    try {
      await refuseIfPodClosed(pod._id);
    } catch (closedError) {
      if (!(closedError instanceof PodClosedError)) throw closedError;
      return closedError.code === 'pod_gone'
        ? res.status(404).json({ msg: 'Pod not found' })
        : res.status(409).json({
          code: closedError.code, msg: 'This pod is being deleted, so it makes no new invites.',
        });
    }
    const { expiresInHours, maxUses } = req.body || {};
    // Attribution is optional telemetry. Old clients still mint the same link.
    // Source is a closed UI label; the cohort is always read from User.
    const source = INVITE_SOURCES.find((candidate: string) => candidate === req.body?.source) || 'pod-menu';
    let inviterFirstSessionAt: Date | undefined;
    try {
      const inviter = await User.findById(userId).select('onboarding.podOpenedAt').lean();
      inviterFirstSessionAt = inviter?.onboarding?.podOpenedAt || undefined;
    } catch (error) {
      console.warn('[invite-funnel] cohort read failed:', (error as Error).message);
    }
    // F781: a highlight is stored only when it checks out against this pod
    // and this inviter; anything else is dropped, never an error.
    const highlight = req.body?.highlight
      ? await verifyHighlight(String(pod._id), String(userId), req.body.highlight)
      : null;
    const token = crypto.randomBytes(16).toString('hex');
    const expiresAt = expiresInHours && Number(expiresInHours) > 0
      ? new Date(Date.now() + Number(expiresInHours) * 3600 * 1000)
      : null;
    const invite = await PodInvite.create({
      token,
      podId: pod._id,
      createdBy: userId,
      source,
      ...(inviterFirstSessionAt ? { inviterFirstSessionAt } : {}),
      ...(highlight ? { highlight } : {}),
      expiresAt,
      maxUses: maxUses && Number(maxUses) > 0 ? Number(maxUses) : null,
    });
    return res.status(201).json({
      token: invite.token,
      podId: pod._id,
      expiresAt: invite.expiresAt,
      maxUses: invite.maxUses,
      createdAt: invite.createdAt,
      // F781: what was stored, so a card whose highlight was dropped stops
      // saying the invite names the work, and can reuse this link.
      highlight: highlight ? { kind: highlight.kind, refId: highlight.refId } : null,
    });
  } catch (err: any) {
    logOutboundFailure('Create invite failed:', err);
    return res.status(500).json({ msg: 'Failed to create invite' });
  }
});

// F781: how many of the caller's own highlighted links one list re-checks.
const MAX_HIGHLIGHT_RECHECKS = 5;
// The longest stored highlight ref (PodInvite's schema, inviteHighlight's REF_MAX).
const HIGHLIGHT_REF_MAX = 200;

/**
 * F781: the highlight a card reuses a link for, from the list read's
 * `?highlight=`: `<kind>:<refId>` for the work it names, or `none` for a card
 * that names none. Anything else, an array or object included, reads as no key
 * (undefined), so an old client keeps today's behaviour. The value is only
 * ever compared in memory, never put in a query.
 */
type ListHighlightKey = { kind: string; refId: string } | 'none' | undefined;
const listHighlightKey = (raw: unknown): ListHighlightKey => {
  if (typeof raw !== 'string') return undefined;
  if (raw === 'none') return 'none';
  const split = raw.indexOf(':');
  if (split < 0) return undefined;
  const kind = raw.slice(0, split);
  const refId = raw.slice(split + 1).trim();
  if (!(HIGHLIGHT_KINDS as readonly string[]).includes(kind)) return undefined;
  if (!refId || refId.length > HIGHLIGHT_REF_MAX) return undefined;
  return { kind, refId };
};

// GET /api/pods/:podId/invites — list the active invite links a pod member
// can manage. Revoked rows stay in the database for auditability but never
// return to the shell.
router.get('/pods/:podId/invites', inviteReadRateLimit, auth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
    const rawPodId = String(req.params.podId || '');
    if (!mongoose.Types.ObjectId.isValid(rawPodId)) {
      return res.status(404).json({ msg: 'Pod not found' });
    }
    const podId = new mongoose.Types.ObjectId(rawPodId);
    const pod = await Pod.findById(podId);
    if (!pod) return res.status(404).json({ msg: 'Pod not found' });
    if (!isListedPodMember(pod, userId)) {
      return res.status(403).json({ msg: 'Only pod members can manage invites' });
    }
    // The id breaks a tie in time, so which links make the re-check cap below
    // never depends on the order the database happens to return.
    const invites = await PodInvite.find({ podId: pod._id, revokedAt: null })
      .sort({ createdAt: -1, _id: -1 })
      .populate('createdBy', 'username profilePicture')
      .lean();
    // F781: the card reuses its own link only for the same highlight, and only
    // while that highlight still checks out, by the preview's own re-check. A
    // link someone else made, or one past its date, carries none: only its
    // maker's card reads it, and it reuses no expired link. Only the maker's
    // newest MAX_HIGHLIGHT_RECHECKS links a card could still reuse are
    // re-checked, so a long list costs a bounded number of reads; an older one
    // carries none and is not reused. A link that is used up, or (when the
    // card names its placement in `?source=`) made for another placement, is
    // never reused, so it neither takes a re-check nor a place under the cap.
    // Every own link made naming work says so (`highlighted`), whether or not
    // it checks out now, so a card that names no work never reuses one: the
    // line would come back if the work checked out again. When the card sends
    // the highlight it reuses a link for (`?highlight=`), only links stored
    // with that highlight are re-checked, none for `none`, so newer links for
    // other work never push its own past the cap.
    const now = Date.now();
    const wanted = listHighlightKey(req.query?.highlight);
    // A repeated `?source=` arrives as an array: that names no placement.
    const placement = typeof req.query?.source === 'string'
      ? INVITE_SOURCES.find((candidate: string) => candidate === req.query.source)
      : undefined;
    const creatorOf = (invite: any) => invite.createdBy?._id || invite.createdBy;
    const ownHighlighted = (invite: any) => Boolean(invite.highlight?.kind && invite.highlight.refId)
      && String(creatorOf(invite)) === String(userId);
    const reusable = (invite: any) => !(invite.expiresAt && new Date(invite.expiresAt).getTime() <= now)
      && !(invite.maxUses != null && (Number(invite.useCount) || 0) >= invite.maxUses)
      && (!placement || invite.source === placement);
    const cardWouldReuse = (invite: any) => wanted === undefined
      || (wanted !== 'none' && invite.highlight?.kind === wanted.kind && invite.highlight?.refId === wanted.refId);
    const rechecked = new Set(invites
      .map((invite: any, index: number) => ({ invite, index }))
      .filter(({ invite }: { invite: any }) => ownHighlighted(invite) && reusable(invite) && cardWouldReuse(invite))
      .slice(0, MAX_HIGHLIGHT_RECHECKS)
      .map(({ index }: { index: number }) => index));
    const highlights = await Promise.all(invites.map(async (invite: any, index: number) => {
      if (!rechecked.has(index)) return null;
      const shown = await showHighlight({ ...invite, createdBy: creatorOf(invite) }, { withTitle: false });
      return shown ? { kind: invite.highlight.kind, refId: invite.highlight.refId } : null;
    }));
    return res.json(invites.map((invite: any, index: number) => ({
      token: invite.token,
      createdBy: invite.createdBy,
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt,
      maxUses: invite.maxUses,
      uses: Number(invite.useCount) || 0,
      source: invite.source || null,
      highlight: highlights[index],
      ...(ownHighlighted(invite) ? { highlighted: true } : {}),
    })));
  } catch (err: any) {
    logOutboundFailure('List invites failed:', err);
    return res.status(500).json({ msg: 'Failed to list invites' });
  }
});

// DELETE /api/invites/:token — revoke an invite without deleting its audit
// row. Any pod member may revoke any link, matching the existing member-level
// permission to create links for that pod.
router.delete('/invites/:token', inviteWriteRateLimit, auth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
    const rawToken = req.params.token;
    if (typeof rawToken !== 'string') {
      return res.status(404).json({ msg: 'Invite not found' });
    }
    const safeToken = String(rawToken).toLowerCase().replace(/[^a-f0-9]/g, '');
    if (!safeToken || safeToken !== rawToken.toLowerCase() || !/^[a-f0-9]{32}$/.test(safeToken)) {
      return res.status(404).json({ msg: 'Invite not found' });
    }
    const invite = await PodInvite.findOne({ token: safeToken });
    if (!invite) return res.status(404).json({ msg: 'Invite not found' });
    const pod = await Pod.findById(invite.podId);
    if (!pod) return res.status(404).json({ msg: 'Pod not found' });
    if (!isListedPodMember(pod, userId)) {
      return res.status(403).json({ msg: 'Only pod members can manage invites' });
    }
    if (!invite.revokedAt) {
      invite.revokedAt = new Date();
      await invite.save();
    }
    return res.json({ ok: true });
  } catch (err: any) {
    logOutboundFailure('Revoke invite failed:', err);
    return res.status(500).json({ msg: 'Failed to revoke invite' });
  }
});

// GET /api/invites/:token/preview — ANONYMOUS, minimal disclosure. Lets the
// redeem page show "you've been invited to <pod>" to logged-out visitors so
// a shared link funnels into signup instead of a context-free login wall.
// Returns pod NAME + member count: no podId, no description, no member
// identities. An invite that names an agent's work (F781) adds that agent's
// display name and the kind of work, never its title. Invalid/expired/DM-pod
// invites all collapse to the same 404 so
// the endpoint can't be used to probe which tokens exist for what.
router.get('/invites/:token/preview', inviteReadRateLimit, async (req: any, res: any) => {
  try {
    const invite = await PodInvite.findOne({ token: req.params.token });
    if (!invite || !invite.isUsable()) {
      return res.status(404).json({ msg: 'Invite invalid or expired' });
    }
    const pod = await Pod.findById(invite.podId).select('_id name type members').lean();
    if (!pod) return res.status(404).json({ msg: 'Invite invalid or expired' });
    const { DM_POD_TYPES_GUARD } = require('../services/agentIdentityService');
    if (DM_POD_TYPES_GUARD.has(String(pod.type))) {
      // Not redeemable anyway — don't advertise the pod's existence.
      return res.status(404).json({ msg: 'Invite invalid or expired' });
    }
    // F781: anonymous, so the agent's name and the kind only, never a title.
    const highlight = await showHighlight(invite, { withTitle: false });
    return res.json({
      pod: {
        name: pod.name,
        memberCount: (pod.members || []).length,
      },
      ...(highlight ? { highlight } : {}),
      expiresAt: invite.expiresAt,
    });
  } catch (err: any) {
    console.error('Preview invite failed:', err.message);
    return res.status(500).json({ msg: 'Failed to preview invite' });
  }
});

// GET /api/invites/:token — resolve token to public pod info. Auth required
// (we don't reveal pod existence to anonymous callers).
router.get('/invites/:token', inviteReadRateLimit, auth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
    const invite = await PodInvite.findOne({ token: req.params.token });
    if (!invite || !invite.isUsable()) {
      return res.status(404).json({ msg: 'Invite invalid or expired' });
    }
    const pod = await Pod.findById(invite.podId)
      .select('_id name description type members createdBy createdAt')
      .lean();
    if (!pod) return res.status(404).json({ msg: 'Pod no longer exists' });
    const highlight = await showHighlight(invite, { withTitle: true });
    const alreadyMember = (pod.members || []).some(
      (m: any) => String(m?._id || m) === String(userId),
    );
    return res.json({
      token: invite.token,
      pod: {
        _id: pod._id,
        name: pod.name,
        description: pod.description,
        type: pod.type,
        memberCount: (pod.members || []).length,
      },
      alreadyMember,
      // The invite page must distinguish the owner's own workspace from one
      // shared by someone else. Keep the owner ID private; send only this fact.
      isOwner: String(pod.createdBy || '') === String(userId),
      // F781: signed in, so the title too.
      ...(highlight ? { highlight } : {}),
      expiresAt: invite.expiresAt,
    });
  } catch (err: any) {
    logOutboundFailure('Resolve invite failed:', err);
    return res.status(500).json({ msg: 'Failed to resolve invite' });
  }
});

// POST /api/invites/:token/redeem — add caller to pod members (idempotent).
// Increments useCount. Bypasses the pod's invite-only joinPolicy because
// the token IS the invite. Personal DM pods (agent-room/agent-dm) are
// strictly 1:1 and refuse — agent-admin stays invitable by design.
router.post('/invites/:token/redeem', inviteWriteRateLimit, auth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ msg: 'Unauthorized' });
    // Shared with email verification (F577), so both apply the same checks.
    const redeemed = await redeemPodInvite(req.params.token, userId);
    if (!redeemed.ok) return res.status(redeemed.status).json(redeemed.body);
    const { pod, alreadyMember } = redeemed;
    const updated = await Pod.findById(pod._id)
      .populate('createdBy', 'username profilePicture')
      .populate(podMemberPopulate('username profilePicture isBot'));
    return res.json({ ok: true, alreadyMember, pod: updated });
  } catch (err: any) {
    logOutboundFailure('Redeem invite failed:', err);
    return res.status(500).json({ msg: 'Failed to redeem invite' });
  }
});

module.exports = router;
export default router;

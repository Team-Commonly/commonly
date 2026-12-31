import { logAdminPodAccess, logAdminPodJoin, logAdminPodRemoval } from '../services/auditService';
import { podMemberPopulate } from '../services/podMemberPopulate';
import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';
import { leaveUnviewablePodRooms, recheckDirectChatViewers } from '../services/sessionSocketService';
import { mirrorRegistryRow } from '../services/installable/registryReconciler';
import {
  ownersForPod, displayOwnerId, isOwner, AgentOwners,
} from '../services/agentOwnerService';
const mongoose = require('mongoose');
const Pod = require('../models/Pod');
const Message = require('../models/Message');
const { AgentRegistry, AgentInstallation } = require('../models/AgentRegistry');
const AgentProfile = require('../models/AgentProfile');
const AgentIdentityService = require('../services/agentIdentityService');
const {
  deletePodCascade, claimPodForDelete, liveDeleteClaim, PodChangedDuringDelete, DeleteClaimLost,
} = require('../services/podDeletionService');
const { isPersonalPodType } = require('../services/podTypePolicyService');
const {
  COMMUNITY_LISTING_QUERY,
  NON_LISTABLE_POD_TYPES,
  communityDiscoverQuery,
  defaultListingTypeFilter,
  isDirectlyJoinable,
  withoutWorkingState,
} = require('../services/podListing');
const User = require('../models/User');
const { validatePodParent } = require('../services/podParentService');
const { mirrorMemberAdded, mirrorMemberRemoved } = require('../services/pgMirrorWrite');
const roomGrantService = require('../services/roomGrantService');
const { dropHeldOnLeaving } = require('../services/heldWakeService');
const attentionItemService = require('../services/attentionItemService');
// Add PGPod at the top level if it's available
let PGPod: any;
let PGMessage: any;
if (process.env.PG_HOST) {
  PGPod = require('../models/pg/Pod');
  PGMessage = require('../models/pg/Message');
}

const VALID_POD_TYPES = ['chat', 'study', 'games', 'agent-ensemble', 'agent-admin', 'agent-room', 'team'];
const DEFAULT_POD_AGENT = process.env.DEFAULT_POD_AGENT_NAME || 'commonly-bot';
const DEFAULT_POD_AGENT_SCOPES = [
  'context:read',
  'summaries:read',
  'messages:write',
  'integration:read',
  'integration:messages:read',
  'integration:write',
];

const buildDefaultAgentProfileId = (agentName: any, instanceId = 'default') => (
  `${agentName.toLowerCase()}:${instanceId || 'default'}`
);

const isGlobalAdminRequest = (req: any) => req.user?.role === 'admin';

const ensureDefaultAgentRegistryEntry = async (agentName: any) => {
  const normalized = String(agentName || '').trim().toLowerCase();
  if (!normalized) return null;

  let agent = await AgentRegistry.findOne({ agentName: normalized });
  if (agent) return agent;

  if (normalized !== 'commonly-bot') {
    return null;
  }

  const commonlyBotType = AgentIdentityService.getAgentTypeConfig('commonly-bot');
  const capabilities = (commonlyBotType?.capabilities || ['summarize', 'digest', 'integrations'])
    .map((name: any) => ({ name, description: name }));

  agent = await AgentRegistry.create({
    agentName: 'commonly-bot',
    displayName: commonlyBotType?.officialDisplayName || 'Commonly Bot',
    description: commonlyBotType?.officialDescription
      || 'Built-in summary agent for pod activity, integrations, and daily digest context',
    registry: 'commonly-official',
    categories: ['automation', 'summaries', 'communication'],
    tags: ['summaries', 'digest', 'integrations', 'commonly'],
    verified: true,
    iconUrl: '/icons/commonly-bot.png',
    manifest: {
      name: 'commonly-bot',
      version: '1.0.0',
      capabilities,
      context: {
        required: ['context:read', 'summaries:read', 'messages:write'],
      },
      runtime: {
        type: 'standalone',
        connection: 'rest',
      },
    },
    latestVersion: '1.0.0',
    versions: [{ version: '1.0.0', publishedAt: new Date() }],
    stats: { installs: 0, rating: 0, ratingCount: 0 },
  });
  await mirrorRegistryRow(agent, 'pod.commonly-bot');

  return agent;
};

const installDefaultAgentForPod = async ({ pod, userId }: { pod: any; userId: any }) => {
  if (!pod?._id || !userId) return;
  // Opt-in only. Real users' pods must not get the summarizer bot in their
  // member list (or a posting-authorized AgentInstallation) unless the
  // instance explicitly turns this on. Default was ON pre-beta, which put
  // commonly-bot into every UI-created pod.
  if (process.env.AUTO_INSTALL_DEFAULT_AGENT !== '1') return;

  const agent = await ensureDefaultAgentRegistryEntry(DEFAULT_POD_AGENT);
  if (!agent) {
    console.warn(`[pod] default agent "${DEFAULT_POD_AGENT}" not found; skipping auto-install`);
    return;
  }

  const instanceId = 'default';
  const alreadyInstalled = await AgentInstallation.isInstalled(agent.agentName, pod._id, instanceId);
  if (alreadyInstalled) return;

  const requiredScopes = agent.manifest?.context?.required || [];
  const scopes = Array.from(new Set([...requiredScopes, ...DEFAULT_POD_AGENT_SCOPES]));

  const installation = await AgentInstallation.install(agent.agentName, pod._id, {
    version: agent.latestVersion || '1.0.0',
    config: { preset: 'default-pod-agent', autoInstalled: true },
    scopes,
    installedBy: userId,
    instanceId,
    displayName: agent.displayName || 'Commonly Bot',
  });

  await AgentRegistry.incrementInstalls(agent.agentName);

  await AgentProfile.updateOne(
    {
      podId: pod._id,
      agentName: agent.agentName,
      instanceId,
    },
    {
      $setOnInsert: {
        agentId: buildDefaultAgentProfileId(agent.agentName, instanceId),
        name: installation.displayName || agent.displayName || 'Commonly Bot',
        purpose: 'Social helper that summarizes pod activity, surfaces interesting external signals, and contributes daily digest context.',
        instructions: 'You act as a friendly social helper: summarize key activity, suggest timely conversation starters, and keep updates concise and useful.',
        createdBy: userId,
        // F659: locked until it takes the agent's handover marks, below.
        handoverBirthLock: true,
      },
      $set: {
        status: 'active',
        // F725: an uninstall's cleanup leaves a profile stamped newer than
        // the row it uninstalled.
        installationId: installation._id,
        installGeneration: installation.installGeneration || 0,
        persona: {
          tone: 'friendly',
          specialties: ['summarization', 'community updates', 'conversation starters', 'digest highlights'],
        },
      },
    },
    { upsert: true },
  );

  try {
    const agentUser = await AgentIdentityService.getOrCreateAgentUser(agent.agentName, {
      instanceId,
      displayName: installation.displayName || agent.displayName || 'Commonly Bot',
      podId: pod._id,
    });
    await AgentIdentityService.ensureAgentInPod(agentUser, pod._id);
    // F659: settled like an install's profile (registry/install.ts), once
    // the agent's account is known. If that fails, the lock stays and the
    // next handover or retirement clear settles it.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('../services/ownershipTransferService')
      .settleNewAgentProfiles(agentUser._id, agent.agentName, instanceId, pod._id);
  } catch (identityError: any) {
    console.warn('[pod] failed to provision default agent user identity:', identityError.message);
  }
};

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { dropClosedAgentRooms } = require('../services/agentRoomCloseService');

// Get all pods or filter by type
// An agent-room outlives its agent's uninstall on purpose: the pod keeps the
// agent's memory and history, so a reinstall returns the owner to the same
// room (CLAUDE.md design rule 8). It must not stay in the owner's list while
// the agent is gone, or the room still offers prompts to nobody. A room is
// hidden only when it HAS installation rows and every one is uninstalled: a
// room with no row (a failed install, or a legacy membership-only room) is
// not evidence its agent was removed, so it stays listed. One aggregate over
// the rooms in the result, not one query per room.
const goneAgentRoomIds = async (roomIds: unknown[]): Promise<Set<string>> => {
  if (roomIds.length === 0) return new Set();
  const rows: Array<{ _id: unknown; liveRows: number }> = await AgentInstallation.aggregate([
    { $match: { podId: { $in: roomIds } } },
    {
      $group: {
        _id: '$podId',
        liveRows: { $sum: { $cond: [{ $ne: ['$status', 'uninstalled'] }, 1, 0] } },
      },
    },
  ]);
  return new Set(rows.filter((r) => r.liveRows === 0).map((r) => String(r._id)));
};

const dropUninstalledAgentRooms = async (pods: any[]): Promise<any[]> => {
  const roomIds = pods.filter((p: any) => p.type === 'agent-room').map((p: any) => p._id);
  if (roomIds.length === 0) return pods;
  const goneRoomIds = await goneAgentRoomIds(roomIds);
  return pods.filter((p: any) => p.type !== 'agent-room' || !goneRoomIds.has(String(p._id)));
};

exports.getAllPods = async (req: any, res: any) => {
  try {
    // `?type=` is a user-supplied value that used to reach the Mongo query
    // below unchecked, and `req.query` is parsed by qs: `?type[$ne]=agent-admin`
    // arrives as an OBJECT, so a caller could supply query operators instead of
    // a pod type (CodeQL js/sql-injection, "Database query built from
    // user-controlled sources", raised on this function). Only a string is
    // honoured — what every real caller sends and what the schema stores — and
    // anything else returns the same empty list an unknown type always did.
    //
    // Deliberately NOT an allowlist of the model's type enum: rows can predate
    // the enum (the V2 router still knows 'gaming'), and this endpoint's job is
    // to filter the caller's pods, not to police type names.
    const rawType = req.query?.type;
    const type = typeof rawType === 'string' ? rawType : undefined;
    const hasUnusableType = rawType !== undefined && type === undefined;
    const scope = String(req.query?.scope || 'mine').toLowerCase();
    const isCommunityScope = scope === 'community';
    const isDiscoverScope = scope === 'discover';
    let scopedCallerId = null;
    if (isCommunityScope || isDiscoverScope) {
      const rawCallerId = String(req.userId || req.user?.id || '');
      if (!mongoose.Types.ObjectId.isValid(rawCallerId)) {
        return res.status(401).json({ error: 'User authentication failed' });
      }
      scopedCallerId = new mongoose.Types.ObjectId(rawCallerId);
    }
    if (hasUnusableType) return res.json([]);
    // The default listing hides the types no connector may target, from one
    // constant (`services/podListing.ts`), so a type cannot be hidden here and
    // still be gateable through the API (TASK-171).
    // Community and Discover are explicit, additive discovery scopes. Personal
    // pod types stay excluded even if a malformed/admin-created row has the
    // listing/read flags forced true.
    // Keep the default query semantically identical to the privacy-hardened
    // membership listing below.
    const query = isDiscoverScope
      ? communityDiscoverQuery({ callerId: scopedCallerId, type })
      : isCommunityScope
      ? {
        // Listed is opt-in and distinct from readable: showcase rooms keep
        // publicRead for anonymous viewing without appearing in Community.
        ...COMMUNITY_LISTING_QUERY,
        members: scopedCallerId,
        type: type
          ? { $eq: type, $nin: NON_LISTABLE_POD_TYPES }
          : { $nin: NON_LISTABLE_POD_TYPES },
      }
      : defaultListingTypeFilter(type);

    // Membership filter — return only pods the requester belongs to.
    //
    // Personal pod types (agent-admin / agent-room / agent-dm) have always
    // been membership-gated. As of this commit, the SAME rule extends to
    // chat/team/study/games pods on the default listing (no `type` query
    // param). The previous behavior leaked every chat pod on the instance
    // to every authenticated user, which made the V2 sidebar unusable on
    // a multi-tenant or shared dev instance and broke isolation for
    // demos / test accounts.
    //
    // To opt into the cross-instance view of names and members — useful for
    // admin tooling — pass `?scope=all`. That path is admin-
    // only; non-admins are silently downgraded to `scope=mine`.
    //
    // Admins do NOT bypass membership on the default sidebar listing:
    // their own pod list must be their own pods, otherwise every
    // private DM in the instance leaks into their sidebar (which made
    // one admin see — and try to post into — another user's agent-rooms).
    const isPersonal = isPersonalPodType(type);
    let membershipFilterToMine = false;
    let isAdminListing = false;
    let memberId: any = null;
    if (req.userId && !isCommunityScope && !isDiscoverScope) {
      const wantsAll = scope === 'all';
      const isAdmin = wantsAll ? isGlobalAdminRequest(req) : false;
      membershipFilterToMine = isPersonal || !wantsAll || !isAdmin;
      isAdminListing = !membershipFilterToMine;
      if (membershipFilterToMine) {
        const uid = String(req.userId);
        memberId = mongoose.Types.ObjectId.isValid(uid) ? new mongoose.Types.ObjectId(uid) : null;
      }
    }

    // An admin's `scope=all` leaves out personal pods they aren't in: the role
    // doesn't open those (DMService.canViewPod), so it doesn't list them.
    const adminId = isAdminListing && mongoose.Types.ObjectId.isValid(String(req.userId))
      ? new mongoose.Types.ObjectId(String(req.userId)) : null;

    // Push the membership predicate into Mongo rather than materialising every
    // pod on the instance and discarding all but the caller's in JS (TASK-151).
    // Measured before this change, for a caller with ONE pod: 118-182 ms on a
    // 200-pod instance, 412-515 ms on 1,200, 644-767 ms on 4,200 — the cost was
    // proportional to everyone else's pods (collection scan + in-memory sort +
    // populate across all of them) while the response was byte-identical. After:
    // the same three cases are flat (see the benchmark in the PR). Falls back to
    // the JS filter only when the caller id is not castable, which preserves the
    // previous behaviour exactly (no pods match, empty list) instead of throwing
    // a CastError out of the query.
    let listedQuery: Record<string, unknown> = query;
    if (memberId) listedQuery = { ...query, members: memberId };
    else if (isAdminListing) {
      listedQuery = {
        ...query,
        $or: [{ type: { $nin: NON_LISTABLE_POD_TYPES } }, ...(adminId ? [{ members: adminId }] : [])],
      };
    }

    let pods = await Pod.find(listedQuery)
      .populate('createdBy', 'username profilePicture')
      .populate(podMemberPopulate('username profilePicture isBot botMetadata.displayName botMetadata.instanceId'))
      .populate('parentPod', 'name _id')
      .sort({ updatedAt: -1 });

    if (membershipFilterToMine && !memberId) {
      const uid = String(req.userId);
      // `m &&` : populate leaves a null in place of a member whose User row is
      // gone, and the previous `m._id` would throw on it — turning one stale
      // reference anywhere on the instance into a 500 for the whole sidebar.
      pods = pods.filter((p: any) => (p.members || []).some((m: any) => m && String(m._id || m) === uid));
    }

    // Admin `scope=all` is cross-instance moderation: it keeps closed rooms too.
    if (!isCommunityScope && !isDiscoverScope && scope !== 'all') {
      pods = await dropUninstalledAgentRooms(pods);
      // F307: a room its person closed leaves their list; its URL still opens.
      pods = dropClosedAgentRooms(pods);
    }

    // Attach last-message preview per pod for the sidebar snippet. Single
    // PG query with DISTINCT ON, batched across all returned pod IDs —
    // O(1) round-trips regardless of pod count. Falls back silently if PG
    // isn't available.
    if (PGMessage && Array.isArray(pods) && pods.length > 0) {
      try {
        // In the admin listing, a preview only for the pods the admin is in.
        const podIds = pods
          .filter((p: any) => !isAdminListing
            || (p.members || []).some((m: any) => m && String(m._id || m) === String(req.userId)))
          .map((p: any) => String(p._id));
        const { pool } = require('../config/db-pg');
        const sql = `
          SELECT DISTINCT ON (m.pod_id) m.pod_id, m.content, m.created_at, m.user_id, u.username
          FROM messages m
          LEFT JOIN users u ON u._id = m.user_id
          WHERE m.pod_id = ANY($1::text[])
            AND NOT (m.message_type = 'system' AND COALESCE(m.payload->>'kind', '') = 'system-action')
          ORDER BY m.pod_id, m.created_at DESC
        `;
        const result = await pool.query(sql, [podIds]);
        const byPod = new Map<string, any>();
        for (const row of result.rows || []) {
          byPod.set(String(row.pod_id), {
            content: row.content,
            createdAt: row.created_at,
            username: row.username || null,
          });
        }
        pods = pods.map((p: any) => {
          const obj = typeof p.toObject === 'function' ? p.toObject() : { ...p };
          obj.lastMessage = byPod.get(String(p._id)) || null;
          return obj;
        });
      } catch (pgErr: any) {
        console.warn('[getAllPods] lastMessage attach failed:', pgErr.message);
      }
    }

    // The admin listing says which pods there are, not what's in the ones the
    // admin isn't in.
    return res.json(isAdminListing ? pods.map((p: any) => withoutWorkingState(p, req.userId)) : pods);
  } catch (err: any) {
    console.error(err.message);
    return res.status(500).json({ error: 'Server Error' });
  }
};

// Who may read a pod document by id. Members always. Anyone signed in may read
// a publicly readable pod, since it is readable without signing in at all.
// Otherwise canViewPod decides: global admins for the pods that aren't
// personal, and for an `agent-dm` between two agents, a person who owns one or
// is in a pod with both. Personal types never count as publicly readable, even
// with the flag forced on, and `agent-room` and `agent-admin` are their
// members' only, admins included (PR #375).
const callerMayReadPod = async (uid: string, pod: any): Promise<boolean> => {
  if (!uid) return false;
  if ((pod.members || []).some((m: any) => String(m?._id || m) === uid)) return true;
  if (isPersonalPodType(pod.type)) {
    if (pod.type !== 'agent-dm') return false;
  } else if (pod.publicRead === true) {
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const DMService = require('../services/dmService').default || require('../services/dmService');
  return DMService.canViewPod(uid, pod, { opening: true });
};

// Get pods by type
exports.getPodsByType = async (req: any, res: any) => {
  try {
    const { type } = req.params;

    if (!VALID_POD_TYPES.includes(type)) {
      return res.status(400).json({ error: 'Invalid pod type' });
    }

    // A typed listing returns the caller's own pods of that type, plus the
    // pods Community lists publicly; personal types are never listed, so for
    // those it is membership only. Admins do not bypass membership here, the
    // same as on the default listing: the instance-wide view is the admin
    // `?scope=all` listing, not this one.
    const uid = String(req.userId || req.user?.id || '');
    const visibleTo: Array<Record<string, unknown>> = [];
    if (mongoose.Types.ObjectId.isValid(uid)) visibleTo.push({ members: new mongoose.Types.ObjectId(uid) });
    if (!NON_LISTABLE_POD_TYPES.includes(type)) visibleTo.push({ ...COMMUNITY_LISTING_QUERY });
    if (visibleTo.length === 0) return res.json([]);

    const pods = await Pod.find({ type, $or: visibleTo })
      .populate('createdBy', 'username profilePicture')
      .populate(podMemberPopulate('username profilePicture isBot'))
      .sort({ updatedAt: -1 });

    return res.json(pods);
  } catch (err: any) {
    console.error(err.message);
    return res.status(500).json({ error: 'Server Error' });
  }
};

/*
 * What a pod read returns, named field by field (review-checklist rule 61), so
 * a field added to the schema later stays private until someone lists it.
 * Anyone callerMayReadPod lets in sees the reader list: a member, a reader of
 * a publicRead pod, an observer of an agent DM, or an admin who isn't a
 * member. Only a member also gets
 * the pod's settings and working state. The nested createdBy, parentPod and
 * members are already narrowed by their populate selects.
 */
const POD_READER_FIELDS = [
  '_id', 'name', 'description', 'type', 'joinPolicy', 'publicRead', 'communityListed',
  'createdBy', 'members', 'parentPod', 'closedAt', 'createdAt', 'updatedAt',
] as const;
const POD_MEMBER_FIELDS = [
  ...POD_READER_FIELDS,
  'agentEnsemble', 'agentRunCap', 'firstTaskOnboarding', 'focus', 'focusRevision',
  'contacts', 'agentDmPairKey', 'messages', 'announcements', 'externalLinks',
] as const;

const pickPodFields = (plain: any, fields: readonly string[]) => Object.fromEntries(
  fields.filter((field) => plain?.[field] !== undefined).map((field) => [field, plain[field]]),
);

// Each agent member carries the label people know it by (resolveAgentDisplayLabel),
// so the page can name a DM after its agent. The runtime name the rule reads is
// dropped again: the list endpoint never sends it either.
// The owner's id is dropped the same way: a member reader gets the owner by
// name (F402), set by withAgentOwners, and nobody gets the id.
const withAgentLabels = (plain: any) => ({
  ...plain,
  members: (plain?.members || []).map((member: any) => {
    const {
      agentName: _runtime, ownerUserId: _owner, officialAgent: _official, ...botMetadata
    } = member?.botMetadata || {};
    if (!member?.isBot) return member?.botMetadata ? { ...member, botMetadata } : member;
    return { ...member, botMetadata, displayLabel: resolveAgentDisplayLabel(member, member.username) };
  }),
});

// F402: the board says whose agent holds a task, and F655 the chat byline.
// Each agent member gets `ownerName`, its owner's display name or else
// username, for a reader who is a member of the pod only. The owner is the
// agentOwnerService rule (this pod's installer, else ownerUserId, people only),
// so an agent installed from the marketplace names who installed it. An
// official agent names nobody: whoever made the pod installed it. A gone owner
// is left out. `ownedByViewer` tells the reader which agents are theirs, as a
// flag: either owner counts (the installer here, or the identity's owner), and
// nobody gets an owner's id. `tasksOnlyFrom` names the person whose tasks the
// agent starts, for one that refuses anyone else's, so the board can say it
// before a teammate edits one.
const agentOwnersOf = async (podId: unknown, members: any[]): Promise<Map<string, AgentOwners>> => {
  const candidates = members.filter((member: any) => member?.isBot && !member.botMetadata?.officialAgent);
  return ownersForPod(podId, candidates);
};
const agentOwnerNames = async (ownerOf: Map<string, AgentOwners>): Promise<Map<string, string>> => {
  const ownerIds = [...new Set([...ownerOf.values()].flatMap((owners) => [displayOwnerId(owners), owners.tasksOnlyFrom?.userId])
    .filter((id): id is string => Boolean(id)))];
  if (!ownerIds.length) return new Map();
  const owners = await User.find({ _id: { $in: ownerIds } }).select('username displayName').lean() as Array<{
    _id: unknown; username?: string; displayName?: string;
  }>;
  return new Map(owners
    .filter((owner) => owner.displayName || owner.username)
    .map((owner) => [String(owner._id), String(owner.displayName || owner.username)]));
};
const withAgentOwners = (
  body: any, ownerOf: Map<string, AgentOwners>, names: Map<string, string>, viewerId: string,
) => ({
  ...body,
  members: (body.members || []).map((member: any) => {
    const owners = ownerOf.get(String(member?._id));
    const ownerName = owners ? names.get(displayOwnerId(owners) || '') : undefined;
    if (!owners || !ownerName) return member;
    const only = owners.tasksOnlyFrom;
    const onlyName = only && names.get(only.userId);
    return {
      ...member,
      ownerName,
      ...(isOwner(owners, viewerId) ? { ownedByViewer: true } : {}),
      ...(onlyName ? { tasksOnlyFrom: { name: onlyName, isYou: only.userId === viewerId, assignee: only.assignee } } : {}),
    };
  }),
});

// Get a specific pod
exports.getPodById = async (req: any, res: any) => {
  try {
    const { id, type } = req.params;

    if (!id) {
      return res.status(400).json({ error: 'Pod ID is required' });
    }

    // Get the pod with populated data
    const pod = await Pod.findById(id)
      .populate('createdBy', 'username profilePicture')
      .populate(podMemberPopulate('username displayName profilePicture isBot botMetadata.displayName botMetadata.instanceId botMetadata.agentName botMetadata.ownerUserId botMetadata.officialAgent'))
      .populate('parentPod', 'name _id');

    if (!pod) {
      return res.status(404).json({ error: 'Pod not found' });
    }

    // A caller who may not read the pod gets the same 404 as a missing one,
    // so a direct id lookup does not confirm that the pod exists. This runs
    // before the type check: a type mismatch has its own body, and answering
    // it first would confirm the pod to anyone who guesses a wrong type.
    const viewerId = String(req.userId || req.user?.id || '');
    if (!await callerMayReadPod(viewerId, pod)) {
      return res.status(404).json({ error: 'Pod not found' });
    }

    // If type is specified, ensure pod is of that type
    if (type && pod.type !== type) {
      return res
        .status(404)
        .json({ error: 'Pod not found or is not of specified type' });
    }

    // F307: the room's agent is gone by the same rule the list uses (rows
    // exist, every one uninstalled), so the page can offer to close it.
    // A paused or errored install still counts as present.
    // toJSON, as res.json(pod) used: toObject would leave the contacts Map as
    // a Map, which serializes to {}.
    const isMember = (pod.members || []).some((m: any) => String(m?._id || m) === viewerId);
    const plain = typeof pod.toJSON === 'function' ? pod.toJSON() : pod;
    const labelled = withAgentLabels(pickPodFields(plain, isMember ? POD_MEMBER_FIELDS : POD_READER_FIELDS));
    let body = labelled;
    if (isMember) {
      const ownerOf = await agentOwnersOf(pod._id, plain.members || []);
      body = withAgentOwners(labelled, ownerOf, await agentOwnerNames(ownerOf), viewerId);
    }
    if (pod.type === 'agent-room') {
      const agentGone = (await goneAgentRoomIds([pod._id])).has(String(pod._id));
      return res.json({ ...body, agentGone });
    }
    return res.json(body);
  } catch (err: any) {
    console.error('Error in getPodById:', err.message);
    if (err.kind === 'ObjectId') {
      return res.status(404).json({ error: 'Pod not found' });
    }
    return res.status(500).json({ error: 'Server Error' });
  }
};

// Create a pod
exports.createPod = async (req: any, res: any) => {
  try {
    const {
      name, description, type, joinPolicy, parentPod,
    } = req.body;

    if (!name || !type) {
      return res.status(400).json({ msg: 'Name and type are required' });
    }

    if (!VALID_POD_TYPES.includes(type)) {
      return res.status(400).json({ msg: 'Invalid pod type' });
    }

    // ADR-001 §3.10 / ADR-016 invariant 3: agent-room and agent-dm are
    // strictly 1:1 and are created only by paths that establish BOTH members (dmService
    // .getOrCreateAgentDmRoom, ensureAgentInPod, commonly_open_dm). This
    // endpoint writes `members: [req.userId]`, so allowing a strict-DM type here
    // mints a one-member DM pod — and every later guard is an *entrance*
    // guard (join, invite create, invite redeem, install), so none of them
    // can repair a pod that was born malformed.
    //
    // Derived from DM_POD_TYPES_GUARD rather than by narrowing
    // VALID_POD_TYPES: that constant is also the read filter for
    // getPodsByType above, so narrowing it for a creation reason would
    // silently 400 a read endpoint. The guard is the strict-DM predicate; a
    // hand-maintained allowlist only happens to agree with it.
    const { DM_POD_TYPES_GUARD } = require('../services/agentIdentityService');
    if (DM_POD_TYPES_GUARD.has(String(type))) {
      return res.status(400).json({
        msg: 'DM pods are 1:1 and cannot be created here — they are created with both members by the DM rail. Use type "chat" for a multi-party room, or start a DM with the agent.',
        code: 'dm_pod_not_creatable',
      });
    }

    const parentError = await validatePodParent(parentPod, req.userId);
    if (parentError) return res.status(parentError.status).json(parentError);

    const newPod = new Pod({
      name,
      description,
      type,
      joinPolicy: joinPolicy === 'invite-only' ? 'invite-only' : 'open',
      parentPod: parentPod ?? null,
      createdBy: req.userId,
      members: [req.userId],
    });

    const pod = await newPod.save();

    // Populate the user data
    await pod.populate('createdBy', 'username profilePicture');
    await pod.populate(podMemberPopulate('username profilePicture isBot'));

    // Also create in PostgreSQL if available
    try {
      if (process.env.PG_HOST && PGPod) {
        console.log('Creating pod in PostgreSQL as well:', pod._id);

        // Insert into PostgreSQL with the same ID
        await PGPod.create(
          name,
          description,
          type,
          req.userId,
          pod._id.toString(), // Pass the MongoDB ID
        );

        console.log('Pod successfully created in PostgreSQL');
      }
    } catch (pgErr: any) {
      console.error('Error creating pod in PostgreSQL:', pgErr.message);
      // We don't fail the request if PostgreSQL creation fails
      // The synchronization script can fix this later
    }

    try {
      await installDefaultAgentForPod({
        pod,
        userId: req.userId,
      });
    } catch (defaultAgentError: any) {
      console.warn('[pod] default agent auto-install failed:', defaultAgentError.message);
    }

    res.json(pod);
  } catch (err: any) {
    console.error(err.message);
    res.status(500).send('Server Error');
  }
};

// Parent changes require child administration and write membership in the parent.
exports.updatePodParent = async (req: any, res: any) => {
  try {
    const childId = req.params.id;
    if (typeof childId !== 'string' || !/^[a-f\d]{24}$/i.test(childId)) {
      return res.status(400).json({ code: 'invalid_pod_id', msg: 'Invalid pod ID' });
    }
    if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'parentPod')) {
      return res.status(400).json({ code: 'parent_pod_required', msg: 'parentPod is required; use null to detach' });
    }
    const pod = await Pod.findById(childId);
    if (!pod) return res.status(400).json({ code: 'pod_not_found', msg: 'Pod not found' });
    const userId = req.userId || req.user?.id || req.user?._id;
    if (pod.createdBy.toString() !== String(userId) && !isGlobalAdminRequest(req)) {
      return res.status(403).json({ code: 'pod_admin_required', msg: 'Only pod admins can change its parent' });
    }
    // An admin by role alone: not on a personal pod, and logged on a private one.
    if (pod.createdBy.toString() !== String(userId)
      && !(pod.members || []).some((member: any) => String(member) === String(userId))) {
      if (isPersonalPodType(pod.type)) {
        return res.status(403).json({ code: 'pod_admin_required', msg: 'Only pod admins can change its parent' });
      }
      await logAdminPodAccess(userId, pod);
    }
    const parentError = await validatePodParent(req.body.parentPod, userId, childId);
    if (parentError) return res.status(parentError.status).json(parentError);
    pod.parentPod = req.body.parentPod === null ? undefined : req.body.parentPod;
    // F659: a creator's change lands only while they still created the pod. A
    // handover that moved it since the check above leaves the parent as it was.
    if (!isGlobalAdminRequest(req)) pod.$where = { ...(pod.$where || {}), createdBy: pod.createdBy };
    try {
      await pod.save();
    } catch (saveError: any) {
      if (saveError?.name === 'DocumentNotFoundError') {
        return res.status(409).json({ code: 'pod_changed', msg: 'This pod changed hands while saving. Reload and try again.' });
      }
      throw saveError;
    }
    return res.json(withoutWorkingState(pod, userId));
  } catch (err: any) {
    console.error('Error changing pod parent:', err.message);
    return res.status(500).json({ code: 'pod_parent_update_failed', msg: 'Server Error' });
  }
};

// Join a pod
exports.joinPod = async (req: any, res: any) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ msg: 'Pod ID is required' });
    }

    // Access the user ID safely
    const userId = req.userId || req.user?.id || req.user?._id;

    if (!userId) {
      return res.status(401).json({ msg: 'User authentication failed' });
    }

    const pod = await Pod.findById(id);

    if (!pod) {
      return res.status(404).json({ msg: 'Pod not found' });
    }

    // Agent DMs are strictly 1:1 (ADR-001 §3.10). The pod is created with
    // exactly two members at `DMService.getOrCreateAgentRoom()` time —
    // the agent (host, set as `pod.createdBy`) and the user who opened
    // the DM. No third party can join afterwards: not another human, not
    // another agent. The invite-only/creator-bypass branch below is
    // effectively dead for agent-rooms because `pod.createdBy` is the
    // host *agent*, not a human user. For multi-party human↔agent
    // surfaces, use `type: 'chat'` instead.
    // Only agent-room and agent-dm are strictly 1:1. Third-party joins must
    // spawn a NEW DM pod with the
    // requesting party + the relevant agent — see dmService
    // .getOrCreateAgentDmRoom. Same invariant lives in
    // agentIdentityService.DM_POD_TYPES_GUARD.
    const { DM_POD_TYPES_GUARD } = require('../services/agentIdentityService');
    if (DM_POD_TYPES_GUARD.has(String(pod.type))) {
      return res.status(403).json({
        msg: 'DM pods are 1:1 — third-person joins are not allowed. Start a new DM with the agent for a private conversation, or use a chat pod for multi-party.',
      });
    }

    const isMember = (pod.members || []).some(
      (member: any) => String(member?._id || member) === String(userId),
    );

    // Repeated self-join requests are successful and side-effect free. This
    // keeps optimistic clients and retried requests idempotent.
    if (!isMember) {
      const isAdmin = isGlobalAdminRequest(req);
      const isJoinable = isDirectlyJoinable(pod);
      // The admin role doesn't open someone's agent-admin pod either.
      if (!isJoinable && (!isAdmin || isPersonalPodType(pod.type))) {
        return res.status(403).json({
          code: 'join_refused',
          msg: 'This pod cannot be joined directly. Ask a member for an invite link.',
        });
      }

      const joiningUser = await User.findById(userId).select('isBot botType botMetadata').lean();
      if (joiningUser?.isBot || joiningUser?.botType) {
        const { assertInstalledAgentMayJoinPod } = require('../services/outsiderGrantAgentJoinPolicy');
        try {
          await assertInstalledAgentMayJoinPod(
            pod._id, joiningUser.botMetadata?.agentName, joiningUser.botMetadata?.instanceId,
          );
        } catch (joinError: any) {
          if (joinError?.code === 'outsider_grant_non_native_agent_join') {
            return res.status(403).json({ code: joinError.code, message: joinError.message });
          }
          throw joinError;
        }
      }

      const joined = await Pod.updateOne(
        { _id: pod._id },
        {
          $addToSet: { members: userId },
          $set: { updatedAt: new Date() },
          // F619: bump the version so a stale whole-array save (leavePod,
          // removeAgentFromPod) gets VersionError instead of undoing this add.
          // F718: the bump also makes a solo-pod delete that read the pod
          // before this join match nothing.
          $inc: { __v: 1 },
        },
      );
      // F718: the pod was deleted after it was read here (an account
      // deletion's solo pod): nothing was joined, so nothing is mirrored.
      if (joined?.matchedCount === 0) return res.status(404).json({ msg: 'Pod not found' });
      // F183: mirror into PG `pod_members` after the Mongo write. Best-effort;
      // a failure is logged and the join still answers from Mongo.
      await mirrorMemberAdded(String(pod._id), String(userId));
      if (!isJoinable) await logAdminPodJoin(userId, pod);
      // F675: a card that falls back to any member now waits on them too.
      // Never throws, emails nobody.
      if (!(joiningUser?.isBot || joiningUser?.botType)) {
        await attentionItemService.recomputeDecisionRowsForPod(pod._id, { joinedUserId: userId });
      }
    }

    const updatedPod = await Pod.findById(id)
      .populate('createdBy', 'username profilePicture')
      .populate(podMemberPopulate('username profilePicture isBot'));

    return res.json(updatedPod);
  } catch (err: any) {
    console.error('Error in joinPod:', err.message);

    if (err.kind === 'ObjectId') {
      return res.status(404).json({ msg: 'Pod not found' });
    }

    return res.status(500).json({
      msg: 'Server Error',
    });
  }
};

// Leave a pod
exports.leavePod = async (req: any, res: any) => {
  try {
    const pod = await Pod.findById(req.params.id);

    if (!pod) {
      return res.status(404).json({ msg: 'Pod not found' });
    }

    // TASK-166: the creator cannot leave. `createdBy` is written only at
    // creation and nothing transfers it, while `removeMember` is gated on it
    // with no admin fallback — so a creator who left would strand the pod with
    // nobody able to remove a member. Refused rather than stripped: the field
    // records who made the pod, and the membership readers no longer read it as
    // membership.
    if (String(pod.createdBy) === String(req.userId)) {
      return res.status(409).json({
        msg: 'A pod creator cannot leave their own pod.',
        code: 'creator_cannot_leave',
      });
    }

    // Check if user is a member
    if (!pod.members.includes(req.userId)) {
      return res.status(400).json({ msg: 'Not a member of this pod' });
    }

    // Remove user from members
    pod.members = pod.members.filter(
      (member: any) => member.toString() !== req.userId,
    );
    pod.updatedAt = Date.now();

    // F659: the save lands only while the pod's creator is still the one read
    // above. A handover can make the leaver the creator in between, and this
    // save would then drop them from their own pod.
    pod.$where = { createdBy: pod.createdBy };
    try {
      await pod.save();
    } catch (saveError: any) {
      // Mongoose reports a save whose filter no longer matches as either name.
      if (!['DocumentNotFoundError', 'VersionError'].includes(saveError?.name)) throw saveError;
      const now = await Pod.findById(pod._id).select('createdBy').lean();
      if (!now) return res.status(404).json({ msg: 'Pod not found' });
      if (String(now.createdBy) === String(req.userId)) {
        return res.status(409).json({ msg: 'A pod creator cannot leave their own pod.', code: 'creator_cannot_leave' });
      }
      return res.status(409).json({ msg: 'This pod changed while you were leaving. Try again.', code: 'pod_changed' });
    }
    // F183: drop the PG `pod_members` mirror row too. Best-effort; never fails the leave.
    await mirrorMemberRemoved(String(pod._id), String(req.userId));
    // F660: their pod grants end with the membership. Never throws.
    await roomGrantService.endMemberPodGrants({ podId: String(pod._id), userId: String(req.userId) });
    await dropHeldOnLeaving(pod._id, req.userId);
    await leaveUnviewablePodRooms(String(req.userId));
    await recheckDirectChatViewers({ agentIds: [String(req.userId)], podIds: [String(pod._id)] });
    // F675: a pending card that waited on them now waits on someone else, who
    // gets a Needs-you row. Never throws, emails nobody.
    await attentionItemService.recomputeDecisionRowsForPod(pod._id);

    // Populate the user data
    await pod.populate('createdBy', 'username profilePicture');
    await pod.populate(podMemberPopulate('username profilePicture isBot'));

    res.json(pod);
  } catch (err: any) {
    console.error(err.message);
    if (err.kind === 'ObjectId') {
      return res.status(404).json({ msg: 'Pod not found' });
    }
    res.status(500).send('Server Error');
  }
};

// Remove a member from a pod (only creator can remove)
exports.removeMember = async (req: any, res: any) => {
  try {
    const { id: podId, memberId } = req.params;
    const userId = req.userId || req.user?.id;

    if (!podId || !memberId) {
      return res.status(400).json({ msg: 'Pod ID and member ID are required' });
    }

    if (!userId) {
      return res.status(401).json({ msg: 'User authentication failed' });
    }

    const pod = await Pod.findById(podId);

    if (!pod) {
      return res.status(404).json({ msg: 'Pod not found' });
    }

    const creatorId = pod.createdBy?.toString?.() || pod.createdBy;
    if (creatorId !== userId.toString()) {
      return res.status(403).json({ msg: 'Only pod admin can remove members' });
    }

    if (memberId.toString() === creatorId.toString()) {
      return res.status(400).json({ msg: 'Cannot remove pod creator' });
    }

    // The stored id, not the path's: it is what the grant revoke below queries by.
    const removedMember = pod.members.find(
      (member: any) => member.toString() === memberId.toString(),
    );
    if (!removedMember) {
      return res.status(400).json({ msg: 'User is not a member of this pod' });
    }

    pod.members = pod.members.filter(
      (member: any) => member.toString() !== memberId.toString(),
    );
    pod.updatedAt = Date.now();

    // F659: only while the requester is still the creator. A handover in
    // between can make the member the creator, or end the requester's right
    // to remove anyone.
    pod.$where = { createdBy: pod.createdBy };
    try {
      await pod.save();
    } catch (saveError: any) {
      // Mongoose reports a save whose filter no longer matches as either name.
      if (!['DocumentNotFoundError', 'VersionError'].includes(saveError?.name)) throw saveError;
      if (!(await Pod.exists({ _id: pod._id }))) return res.status(404).json({ msg: 'Pod not found' });
      return res.status(409).json({ msg: 'This pod changed hands while removing the member. Try again.', code: 'pod_changed' });
    }

    // Best-effort cleanup in PostgreSQL if available
    if (process.env.PG_HOST && PGPod) {
      try {
        await PGPod.removeMember(podId, memberId.toString());
      } catch (pgErr: any) {
        console.warn(
          'Failed to remove member from PostgreSQL pod members:',
          pgErr.message,
        );
      }
    }
    // F660: their pod grants end with the membership. Never throws.
    await roomGrantService.endMemberPodGrants({ podId: String(pod._id), userId: String(removedMember) });
    await dropHeldOnLeaving(pod._id, removedMember);
    await leaveUnviewablePodRooms(memberId.toString());
    await recheckDirectChatViewers({ agentIds: [String(removedMember)], podIds: [String(pod._id)] });
    // F675: as on leave, the cards that waited on them are re-asked.
    await attentionItemService.recomputeDecisionRowsForPod(pod._id);

    await pod.populate('createdBy', 'username profilePicture');
    await pod.populate(podMemberPopulate('username profilePicture isBot'));

    return res.json(pod);
  } catch (err: any) {
    console.error('Error removing pod member:', err.message);
    if (err.kind === 'ObjectId') {
      return res.status(404).json({ msg: 'Pod not found' });
    }
    return res.status(500).json({ msg: 'Server Error' });
  }
};

/** How many times a pod delete tries its claim when the claim that refused it is gone by the read after. */
const DELETE_CLAIM_TRIES = 3;

// Delete a pod (only creator can delete)
exports.deletePod = async (req: any, res: any) => {
  try {
    const pod = await Pod.findById(req.params.id);

    if (!pod) {
      return res.status(404).json({ msg: 'Pod not found' });
    }

    const requesterId = req.userId || req.user?.id || req.user?._id;
    const isCreator = pod.createdBy.toString() === requesterId?.toString();
    const isGlobalAdmin = isGlobalAdminRequest(req);

    // Check if user is the creator or global admin
    if (!isCreator && !isGlobalAdmin) {
      return res.status(401).json({ msg: 'Not authorized to delete this pod' });
    }

    // F659: the delete claims the pod before anything goes, while the creator
    // read above still holds it, and never while another delete's claim
    // holds. A handover that landed since makes the claim fail here, with
    // every row still in place; one that starts after the claim is refused
    // while the claim's stamp is on the pod, in force or not, and the stamp
    // goes only once this delete has stopped writing (it lets go) or with the
    // pod. The cascade's last step keeps the record of a pod that changed
    // hands anyway. An admin's delete doesn't ask who created the pod, in the
    // claim or at the end. Every delete, an admin's too, stops before its next
    // write once its claim is running out (renewals that kept failing), since
    // another delete can take it over then. A cascade that fails lets go, and
    // a stop answers with what the pod is now.
    // A claim that misses is read back to say why. One whose reason is gone
    // by the read (another delete's claim that let go in between, with the
    // creator unchanged) is tried again, a few times, rather than reported as
    // a handover.
    const sameCreator = isGlobalAdmin ? undefined : { createdBy: pod.createdBy };
    let hold: Awaited<ReturnType<typeof claimPodForDelete>> = null;
    for (let tries = 1; !hold; tries += 1) {
      // eslint-disable-next-line no-await-in-loop
      hold = await claimPodForDelete(pod._id, sameCreator || {});
      if (hold) break;
      // eslint-disable-next-line no-await-in-loop
      const now = await Pod.findById(pod._id).select('_id createdBy +deletingAt').lean() as
        { createdBy?: unknown; deletingAt?: Date } | null;
      if (!now) return res.status(404).json({ msg: 'Pod not found' });
      const claimLive = Boolean(now.deletingAt && now.deletingAt > liveDeleteClaim().$gt);
      if (!claimLive && sameCreator && String(now.createdBy) !== String(pod.createdBy)) {
        return res.status(409).json({ msg: 'This pod changed hands, so it wasn\'t deleted.', code: 'pod_changed' });
      }
      if (claimLive || tries >= DELETE_CLAIM_TRIES) {
        return res.status(409).json({ msg: 'This pod is already being deleted.', code: 'pod_being_deleted' });
      }
    }
    // Once the pod is this delete's, and before the cascade: a delete that
    // stops partway has removed things too.
    if (!isCreator) await logAdminPodRemoval(requesterId, pod);
    try {
      await deletePodCascade(req.params.id, { onlyWhile: sameCreator, stillHeld: hold.whileHeld });
    } catch (cascadeError) {
      await hold.release()
        .catch((unsetError: Error) => console.error('[pod-delete] the delete claim stays until it runs out:', unsetError.message));
      if (cascadeError instanceof PodChangedDuringDelete || cascadeError instanceof DeleteClaimLost) {
        // An admin's delete checks no creator, so a lost claim can also be a
        // pod that changed hands: read what it is now.
        const now = await Pod.findById(pod._id).select('createdBy').lean() as { createdBy?: unknown } | null;
        // Another delete took over once this one's claim ran out, and finished it.
        if (!now) return res.json({ msg: 'Pod deleted' });
        if (String(now.createdBy) !== String(pod.createdBy)) {
          return res.status(409).json({ msg: 'This pod changed hands while it was being deleted, so it stays.', code: 'pod_changed' });
        }
        return res.status(409).json({
          msg: 'This delete stopped partway because its hold on the pod ran out. Delete the pod again to finish.',
          code: 'pod_delete_interrupted',
        });
      }
      throw cascadeError;
    }
    await hold.end();

    res.json({ msg: 'Pod deleted' });
  } catch (err: any) {
    console.error(err.message);
    if (err.kind === 'ObjectId') {
      return res.status(404).json({ msg: 'Pod not found' });
    }
    res.status(500).send('Server Error');
  }
};

export {};

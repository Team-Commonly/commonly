/**
 * F788: the agent's ownership and access page, as one viewer may read it
 * (GET /api/agent-card/:agentName/:instanceId; docs/agents/agent-record-page.md).
 *
 * Every part is limited to the pods listed for this viewer:
 *   - a pod is listed when the agent has an installation there that isn't uninstalled, and
 *     DMService.canViewPod admits the viewer, without the admin bypass unless
 *     the admin asked for `scope=all`. Someone else's agent-room or agent-admin
 *     is never listed, only counted in hiddenPods. No listed pod answers
 *     agent_not_found, so the page never shows that an agent exists.
 *   - who decided an approval, and whose connection a grant uses, follow the
 *     record's rule (recordRedaction.personIdFor), and only for a viewer in
 *     the pod: an admin reading a pod they aren't in never sees a person.
 *   - the computer's name, the own-key setting and work sharing go only to the
 *     owner and to an instance admin.
 *
 * The owner is F659's owner of record: botMetadata.ownerUserId, else the one
 * person who installed it, counted over its non-DM rows.
 */
import { Types } from 'mongoose';
import { IDENTITY_COLLATION, OLDEST_FIRST, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { DM_POD_TYPES_GUARD } from './agentIdentityService';
import { classifyRuntime } from './agentStateService';
import { readRuntimeConfig } from './hostedRuntimeService';
import { hostedRunsNative } from './hostedEngine';
import { personIdFor } from './recordRedaction';
import { maskGrantPeople, projectGrant } from './grantProjection';
import { findProviderKey } from '../repositories/agentProviderKeyRepository';
import * as reviews from '../repositories/agentReviewRepository';
import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';
import RoomGrant from '../models/RoomGrant';
import Machine from '../models/Machine';
import ApprovalAction from '../models/ApprovalAction';

/* eslint-disable @typescript-eslint/no-require-imports */
const User = require('../models/User');
const Pod = require('../models/Pod');
const DecisionRequest = require('../models/DecisionRequest');
const DMService = require('./dmService');
const { hadAnotherPerson } = require('./agentHolder');
const AgentIdentityService = require('./agentIdentityService');
const { AgentInstallation } = require('../models/AgentRegistry');
/* eslint-enable @typescript-eslint/no-require-imports */

export class AgentCardError extends Error {
  status: number;

  code: string;

  constructor(status: number, code: string, message?: string) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const notFound = () => new AgentCardError(404, 'agent_not_found', 'Agent not found');

/** Pods whose other people's rooms the page never lists, only counts. */
const PRIVATE_POD_TYPES = new Set(['agent-room', 'agent-admin']);
const APPROVALS_SHOWN = 10;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type Id = string;
type PodRow = {
  _id: unknown; name?: string; type?: string; members?: unknown[]; createdBy?: unknown;
  publicRead?: unknown; communityListed?: unknown; joinPolicy?: unknown;
};
type InstallRow = {
  _id: unknown; podId: unknown; installedBy?: unknown; status: string;
  config?: Record<string, any>; workSharing?: { mode?: string };
};
type Bot = {
  _id: unknown; username?: string; profilePicture?: string;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string; ownerUserId?: unknown; machineId?: string };
};
type Person = { _id: unknown; username?: string; displayName?: string };

const idOf = (value: unknown): Id => (value == null ? '' : String((value as { _id?: unknown })?._id ?? value));
const memberIds = (pod: PodRow): Id[] => (pod.members || []).map(idOf);
const isMember = (pod: PodRow, viewerId: Id): boolean => memberIds(pod).includes(viewerId);
/** The people the record names anyone to at all: the pod's members and its creator. */
const inPod = (pod: PodRow, viewerId: Id): boolean => isMember(pod, viewerId) || idOf(pod.createdBy) === viewerId;
const iso = (value: unknown): string | null => {
  if (!value) return null;
  const date = new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** A person's id as this viewer may see it on this pod: the record's rule, members only. */
const personFor = (pod: PodRow, viewerId: Id, id: unknown): Id | null => {
  const person = idOf(id);
  if (!person || !inPod(pod, viewerId)) return null;
  return personIdFor(pod, viewerId, person);
};

/** F659's lookup: the identity's User row by username, kept only when it is this identity. */
const findAgent = async (agentName: string, instanceId: string): Promise<Bot | null> => {
  const type = AgentIdentityService.resolveAgentType(agentName);
  const bot = await User.findOne({ username: AgentIdentityService.buildAgentUsername(type, instanceId), isBot: true })
    .select('_id username profilePicture botMetadata').lean() as Bot | null;
  if (!bot) return null;
  const stored = bot.botMetadata || {};
  if (stored.agentName && AgentIdentityService.resolveAgentType(String(stored.agentName)) !== type) return null;
  if (stored.instanceId && String(stored.instanceId).toLowerCase() !== instanceId) return null;
  return bot;
};

/** F659's owner: botMetadata.ownerUserId, else the one person who installed it outside DMs. */
const ownerOf = (bot: Bot, rows: InstallRow[], typeOf: Map<Id, string>): Id | null => {
  if (bot.botMetadata?.ownerUserId) return idOf(bot.botMetadata.ownerUserId);
  const installers = [...new Set(rows
    .filter((row) => !DM_POD_TYPES_GUARD.has(String(typeOf.get(idOf(row.podId)) || '')))
    .map((row) => idOf(row.installedBy))
    .filter((id) => id && id !== idOf(bot._id)))];
  return installers.length === 1 ? installers[0] : null;
};

const peopleById = async (ids: Id[]): Promise<Map<Id, Person>> => {
  const wanted = [...new Set(ids.filter((id) => Types.ObjectId.isValid(id)))];
  if (!wanted.length) return new Map();
  const users = await User.find({ _id: { $in: wanted } }).select('_id username displayName').lean() as Person[];
  return new Map(users.map((user) => [idOf(user._id), user]));
};

type RunsKind = 'hosted' | 'computer' | 'webhook' | 'native' | 'cloud' | 'unknown';
const COMPUTER_RUNTIMES = new Set(['wrapper', 'local-cli', 'claude-code', 'codex']);
const CLOUD_RUNTIMES = new Set(['managed-agents', 'cloud-codex', 'moltbot']);

/** Where it runs, from the installation's runtime and whether a computer is bound. */
const runsKindOf = (row: InstallRow | undefined, machineId: string | undefined): RunsKind => {
  if (!row) return 'unknown';
  const runtimeType = String(readRuntimeConfig(row).runtimeType || '').trim().toLowerCase();
  if (runtimeType === 'hosted') return 'hosted';
  const { isNative, isPushWebhook, isByo } = classifyRuntime(row as never);
  if (isPushWebhook) return 'webhook';
  if (isNative || runtimeType === 'internal') return 'native';
  if (isByo || machineId || COMPUTER_RUNTIMES.has(runtimeType)) return 'computer';
  if (runtimeType === 'webhook') return 'webhook';
  if (CLOUD_RUNTIMES.has(runtimeType)) return 'cloud';
  return 'unknown';
};

/** Whose model key or account it runs on, as a class only. */
const keySourceOf = (kind: RunsKind, ownKeySet: boolean): 'commonly' | 'owner' | 'unknown' => {
  if (ownKeySet) return 'owner';
  if (kind === 'hosted' || kind === 'native' || kind === 'cloud') return 'commonly';
  if (kind === 'computer' || kind === 'webhook') return 'owner';
  return 'unknown';
};

/**
 * The model it runs on. A native turn, and a hosted one on the native engine,
 * runs on what nativeRuntimeService maps the pin to (F91: with the
 * deployment's model set, any pin it doesn't offer runs on that model), so
 * the card names that, not the stored pin. Every other runtime names its own.
 */
const modelOf = (row: InstallRow | undefined, kind: RunsKind): string | null => {
  if (!row) return null;
  const hostedNative = kind === 'hosted' && hostedRunsNative(row);
  if (kind === 'native' || hostedNative) {
    // Lazy: the runtime module is large and loads the tool set.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const { effectiveNativeModel } = require('./nativeRuntimeService') as typeof import('./nativeRuntimeService');
    // A hosted run config names no model (hostedNativeRunConfig).
    return effectiveNativeModel(hostedNative ? undefined : row.config?.model);
  }
  const config = row.config || {};
  const model = typeof config.model === 'string' && config.model.trim()
    ? config.model : readRuntimeConfig(row).model;
  return typeof model === 'string' && model.trim() ? model.trim() : null;
};

export const todayUtc = (now = new Date()): string => now.toISOString().slice(0, 10);

type ReviewView = {
  reviewBy: string | null;
  setBy: { userId: Id; username: string | null } | null;
  setAt: string | null;
  due: boolean;
  dueReason: 'passed' | 'owner_changed' | null;
};

const reviewView = async (record: reviews.AgentReviewRecord | null, ownerId: Id | null, now = new Date()): Promise<ReviewView> => {
  if (!record) return { reviewBy: null, setBy: null, setAt: null, due: false, dueReason: null };
  const setter = record.setBy ? (await peopleById([record.setBy])).get(record.setBy) : undefined;
  // A setter id with no User behind it reads as no setter: a save that landed
  // after its person's account deletion had cleared their rows names someone gone.
  const setById = setter ? record.setBy : null;
  let dueReason: ReviewView['dueReason'] = null;
  if (record.reviewBy && record.reviewBy < todayUtc(now)) dueReason = 'passed';
  // A setter who is gone never matches, even an agent with no owner.
  else if (record.reviewBy && (!setById || setById !== ownerId)) dueReason = 'owner_changed';
  return {
    reviewBy: record.reviewBy,
    setBy: setter && setById ? { userId: setById, username: setter.username ?? null } : null,
    setAt: iso(record.setAt),
    due: dueReason !== null,
    dueReason,
  };
};

type Viewer = { id: Id; role: 'owner' | 'admin' | 'member' };

/** The agent, its live rows, the pods this viewer may see, and who owns it. */
const identityOf = (input: { agentName: string; instanceId: string }): { name: string; instance: string } => {
  const raw = String(input.agentName || '').trim();
  if (!raw) throw notFound();
  return {
    name: String(AgentIdentityService.resolveAgentType(raw) || raw).toLowerCase(),
    instance: String(input.instanceId || 'default').trim().toLowerCase() || 'default',
  };
};

const loadContext = async (input: { agentName: string; instanceId: string; viewerId: Id; scopeAll?: boolean }) => {
  const { name, instance } = identityOf(input);
  const bot = await findAgent(name, instance);
  if (!bot) throw notFound();
  const rows = await AgentInstallation.find({
    ...installationIdentityFilterForNames(AgentIdentityService.identityNames(name), instance),
    status: { $ne: 'uninstalled' },
  }).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST)
    .select('_id podId installedBy status config workSharing').lean() as InstallRow[];
  const podIds = [...new Set(rows.map((row) => idOf(row.podId)))].filter((id) => Types.ObjectId.isValid(id));
  const pods = await Pod.find({ _id: { $in: podIds } })
    .select('_id name type members createdBy publicRead communityListed joinPolicy').lean() as PodRow[];
  const typeOf = new Map(pods.map((pod) => [idOf(pod._id), String(pod.type || '')]));
  const soleHolder = ownerOf(bot, rows, typeOf);
  // Whoever is left of a copy another person had isn't its owner.
  const ownerId = soleHolder && !bot.botMetadata?.ownerUserId && await hadAnotherPerson(soleHolder, name, instance)
    ? null : soleHolder;

  const viewerUser = await User.findById(input.viewerId).select('_id role').lean() as { role?: string } | null;
  const isAdmin = viewerUser?.role === 'admin';
  const role: Viewer['role'] = ownerId && ownerId === input.viewerId ? 'owner' : (isAdmin ? 'admin' : 'member');
  // canViewPod lets an instance admin read any pod that isn't personal. The page is a listing, so
  // an admin gets what anyone else would (the listing set) unless they ask for all.
  const listingSet = isAdmin && input.scopeAll ? null : new Set(await DMService.listPodIdsForListing(input.viewerId));
  const listed: PodRow[] = [];
  for (const pod of pods) {
    const podId = idOf(pod._id);
    if (PRIVATE_POD_TYPES.has(String(pod.type)) && !isMember(pod, input.viewerId)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (!await DMService.canViewPod(input.viewerId, pod)) continue;
    if (listingSet && !listingSet.has(podId)) continue;
    listed.push(pod);
  }
  if (!listed.length) throw notFound();
  return {
    name, instance, bot, rows, pods, listed, ownerId, viewer: { id: input.viewerId, role } as Viewer,
  };
};

type Context = Awaited<ReturnType<typeof loadContext>>;

const approvalsFor = async (ctx: Context) => {
  const listedById = new Map(ctx.listed.map((pod) => [idOf(pod._id), pod]));
  const listedIds = [...listedById.keys()].map((id) => new Types.ObjectId(id));
  const botId = idOf(ctx.bot._id);
  const names = AgentIdentityService.identityNames(ctx.name) as string[];
  const [actions, rulings] = await Promise.all([
    ApprovalAction.find({
      podId: { $in: listedIds },
      status: 'resolved',
      $or: [{ agentUserId: botId }, { agentName: { $in: names }, instanceId: ctx.instance }],
    }).collation(IDENTITY_COLLATION).sort({ resolvedAt: -1, _id: -1 }).limit(APPROVALS_SHOWN)
      .select('_id podId actionType summary decision resolvedBy resolvedAt decidedBy updatedAt').lean(),
    DecisionRequest.find({ podId: { $in: listedIds }, status: 'ruled', agentUserId: ctx.bot._id })
      .sort({ 'ruling.at': -1, _id: -1 }).limit(APPROVALS_SHOWN)
      .select('_id podId title ruling').lean(),
  ]);
  // decision is a closed set the page can word: approved or declined for an
  // approval card (resolved when it closed without either), ruled for a
  // decision card, whose chosen value (the card's own text) is the detail.
  type Line = { id: Id; kind: 'tool_call' | 'action' | 'ruling'; summary: string;
    decision: 'approved' | 'declined' | 'resolved' | 'ruled'; detail: string | null;
    decidedAt: string | null; podId: Id; deciderId: Id };
  const lines: Line[] = [
    ...(actions as any[]).map((row) => ({
      id: idOf(row._id),
      kind: (row.actionType === 'tool_call' ? 'tool_call' : 'action') as Line['kind'],
      summary: String(row.summary || ''),
      decision: (row.decision === 'approved' || row.decision === 'declined' ? row.decision : 'resolved') as Line['decision'],
      detail: null,
      decidedAt: iso(row.resolvedAt || row.updatedAt),
      podId: idOf(row.podId),
      // A broker call records whose credential decided it, and 'policy' is
      // nobody. A row from before that field names whoever resolved it.
      deciderId: row.decidedBy === 'policy' ? ''
        : row.decidedBy && Types.ObjectId.isValid(String(row.decidedBy)) ? String(row.decidedBy) : idOf(row.resolvedBy),
    })),
    ...(rulings as any[]).map((row) => ({
      id: idOf(row._id),
      kind: 'ruling' as const,
      summary: String(row.title || ''),
      decision: 'ruled' as const,
      detail: row.ruling?.value ? String(row.ruling.value) : null,
      decidedAt: iso(row.ruling?.at),
      podId: idOf(row.podId),
      deciderId: idOf(row.ruling?.byUserId),
    })),
  ].sort((a, b) => String(b.decidedAt || '').localeCompare(String(a.decidedAt || ''))).slice(0, APPROVALS_SHOWN);
  // An admin shown a private pod's approvals by the role alone has opened it.
  await Promise.all([...new Set(lines.map((line) => line.podId))]
    .map((podId) => DMService.canViewPod(ctx.viewer.id, listedById.get(podId)!, { opening: true })));
  const shown = lines.map((line) => personFor(listedById.get(line.podId)!, ctx.viewer.id, line.deciderId));
  const people = await peopleById(shown.filter(Boolean) as Id[]);
  return lines.map((line, index) => {
    const decider = shown[index];
    return {
      id: line.id,
      kind: line.kind,
      summary: line.summary,
      decision: line.decision,
      detail: line.detail,
      decidedAt: line.decidedAt,
      podId: line.podId,
      podName: listedById.get(line.podId)?.name || '',
      decidedBy: decider ? { userId: decider, username: people.get(decider)?.username ?? null } : null,
    };
  });
};

const grantsFor = async (ctx: Context, owner: Person | undefined) => {
  const listedById = new Map(ctx.listed.map((pod) => [idOf(pod._id), pod]));
  const botId = idOf(ctx.bot._id);
  const grants = await RoomGrant.find({
    'target.kind': 'pod',
    'target.id': { $in: [...listedById.keys()] },
    audience: botId,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  }).sort({ createdAt: -1 }).lean();
  const rows = grants.map((grant) => {
    const pod = listedById.get(String(grant.target.id))!;
    const projected = projectGrant(grant as never, memberIds(pod), grant.ownerId || null);
    return { grant, pod, projected };
  }).filter(({ projected }) => projected.effectiveAudience.includes(botId));
  const granters = rows.map(({ grant, pod, projected }) => {
    if (ctx.ownerId && grant.ownerId && String(grant.ownerId) === ctx.ownerId) return null;
    if (!inPod(pod, ctx.viewer.id)) return null;
    return maskGrantPeople(projected, pod, ctx.viewer.id).grantedBy;
  });
  const people = await peopleById(granters.filter(Boolean) as Id[]);
  return rows.map(({ grant, pod, projected }, index) => {
    const usesOwners = Boolean(ctx.ownerId && grant.ownerId && String(grant.ownerId) === ctx.ownerId);
    const granter = granters[index];
    let connection: { kind: 'owner' | 'person' | 'hidden'; userId: Id | null; username: string | null };
    if (usesOwners) connection = { kind: 'owner', userId: ctx.ownerId, username: owner?.username ?? null };
    else if (granter) connection = { kind: 'person', userId: granter, username: people.get(granter)?.username ?? null };
    else connection = { kind: 'hidden', userId: null, username: null };
    return {
      id: projected.grantId,
      podId: idOf(pod._id),
      podName: pod.name || '',
      connector: projected.connector?.label || '',
      tools: projected.tools,
      writeMode: projected.writeMode ?? null,
      endsAt: iso(projected.expiresAt),
      connection,
    };
  });
};

/** The page's GET body for this viewer (contract: f788-contract.md). */
export const buildAgentCard = async (input: {
  agentName: string; instanceId: string; viewerId: Id; scopeAll?: boolean; now?: Date;
}) => {
  const ctx = await loadContext(input);
  const { bot, listed, viewer, ownerId } = ctx;
  const privileged = viewer.role === 'owner' || viewer.role === 'admin';
  const listedIds = new Set(listed.map((pod) => idOf(pod._id)));
  const listedRows = ctx.rows.filter((row) => listedIds.has(idOf(row.podId)));
  const podName = new Map(listed.map((pod) => [idOf(pod._id), pod.name || '']));

  const installerIds = [...new Set(listedRows.map((row) => idOf(row.installedBy))
    .filter((id) => id && id !== ownerId && id !== idOf(bot._id)))];
  const people = await peopleById([...(ownerId ? [ownerId] : []), ...installerIds]);
  const owner = ownerId ? people.get(ownerId) : undefined;

  const primary = listedRows[0];
  const machineId = bot.botMetadata?.machineId || undefined;
  const kind = runsKindOf(primary, machineId);
  type KeyRow = { secretRef?: unknown; setAt?: unknown } | null;
  const providerKey: KeyRow = ownerId
    ? await (findProviderKey({ agentUserId: bot._id, ownerUserId: ownerId }) as Promise<KeyRow>).catch(() => null)
    : null;
  const ownKeySet = Boolean(providerKey?.secretRef);
  let machineName: string | null = null;
  if (privileged && machineId) {
    const machine = await Machine.findOne({ machineId }).select('name').lean() as { name?: string } | null;
    machineName = machine?.name || null;
  }

  const [approvals, grants, record] = await Promise.all([
    approvalsFor(ctx),
    grantsFor(ctx, owner),
    reviews.getReview(idOf(bot._id)),
  ]);

  // The oldest active row per pod carries the pod's work-sharing consent
  // (OLDEST_FIRST), as the settings API reads and writes it; a pod with no
  // active row reads off, as it does there.
  const consent = new Map<Id, string>();
  const decided = new Set<Id>();
  listedRows.forEach((row) => {
    const podId = idOf(row.podId);
    if (!consent.has(podId)) consent.set(podId, 'off');
    if (row.status !== 'active' || decided.has(podId)) return;
    decided.add(podId);
    consent.set(podId, row.workSharing?.mode || 'off');
  });

  return {
    agent: {
      agentName: ctx.name,
      instanceId: ctx.instance,
      displayName: resolveAgentDisplayLabel(bot as never, ctx.name),
      avatarUrl: bot.profilePicture && bot.profilePicture !== 'default' ? bot.profilePicture : null,
      userId: idOf(bot._id),
    },
    viewer: { role: viewer.role, canSetReview: viewer.role === 'owner' },
    owner: owner ? { userId: ownerId, username: owner.username || '', displayName: owner.displayName || owner.username || '' } : null,
    installers: listedRows
      .filter((row) => installerIds.includes(idOf(row.installedBy)))
      .map((row) => ({
        podId: idOf(row.podId),
        podName: podName.get(idOf(row.podId)) || '',
        userId: idOf(row.installedBy),
        username: people.get(idOf(row.installedBy))?.username || '',
      })),
    runs: {
      kind,
      runtimeType: primary ? (String(readRuntimeConfig(primary).runtimeType || '') || null) : null,
      model: modelOf(primary, kind),
      keySource: keySourceOf(kind, ownKeySet),
      machineName,
      ownKey: privileged && ownerId ? { set: ownKeySet, setAt: ownKeySet ? iso(providerKey?.setAt) : null } : null,
    },
    grants,
    workSharing: privileged
      ? [...consent.entries()].map(([podId, mode]) => ({ podId, podName: podName.get(podId) || '', mode }))
      : null,
    approvals,
    review: await reviewView(record, ownerId, input.now),
    pods: listed.map((pod) => ({ podId: idOf(pod._id), name: pod.name || '', type: String(pod.type || '') })),
    hiddenPods: ctx.pods.length - listed.length,
  };
};

/** A real calendar day, today (UTC) or later, at most two years out. */
export const isValidReviewDate = (value: unknown, now = new Date()): value is string => {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
  const today = todayUtc(now);
  const limit = new Date(`${today}T00:00:00Z`);
  limit.setUTCFullYear(limit.getUTCFullYear() + 2);
  return value >= today && value <= todayUtc(limit);
};

const reviewChanged = () => new AgentCardError(409, 'review_changed', 'The review date changed while this was saving');

/**
 * The owner sets or clears the date. Anyone else who can see the agent is refused.
 *
 * The owner is read from Mongo and the date written to Postgres, so no one
 * statement can check both. The row's revision is read first, before the
 * owner check, and the write lands only over that revision: if the agent
 * changed hands and the new owner saved while this request sat between its
 * check and its write, the write misses and answers 409 review_changed.
 * Reading the revision after the owner check would let it pick up the new
 * owner's row and overwrite it.
 */
export const setAgentReview = async (input: {
  agentName: string; instanceId: string; viewerId: Id; reviewBy: unknown; now?: Date;
}): Promise<ReviewView> => {
  const { name, instance } = identityOf(input);
  const found = await findAgent(name, instance);
  const before = found ? await reviews.getReview(idOf(found._id)) : null;
  const ctx = await loadContext({ agentName: input.agentName, instanceId: input.instanceId, viewerId: input.viewerId });
  if (ctx.viewer.role !== 'owner') throw new AgentCardError(403, 'not_owner', 'Only the agent\'s owner sets its review date');
  if (input.reviewBy !== null && !isValidReviewDate(input.reviewBy, input.now)) {
    throw new AgentCardError(400, 'invalid_review_date', 'Pick a date from today to two years out');
  }
  const agentUserId = idOf(ctx.bot._id);
  // The revision was read for this same agent row; anything else is a change.
  if (!found || idOf(found._id) !== agentUserId) throw reviewChanged();
  const record = await reviews.setReview(agentUserId, input.reviewBy as string | null, input.viewerId, before ? before.revision : null);
  if (!record) throw reviewChanged();
  return reviewView(record, ctx.ownerId, input.now);
};

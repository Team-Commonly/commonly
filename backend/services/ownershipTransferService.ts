/**
 * F659: handing an agent or a pod to another person.
 *
 * The owner starts a handover, or an instance admin once the owner is gone (the
 * account is deleted or deleting, or they are no longer in the pod or pods
 * involved). Nothing moves until the person it names accepts it from their own
 * session. The account-deletion sweep offers a deleted creator's pod to the
 * earliest-joined person still in it.
 *
 * What moves when an AGENT is accepted (the identity is never deleted or
 * renamed: its User row, memory, memberships and history stay):
 *   - `botMetadata.ownerUserId`, compare-and-set on the old owner;
 *   - `installedBy` on the old owner's rows that are still installed (pod
 *     rows, and the DMs the recipient is in), so a hosted agent's turns count
 *     against the new owner from then on;
 *   - the runtime endpoint and keys on its pod rows are cleared (webhook URL
 *     and secret, provider keys, skill env), so no event goes on to the old
 *     owner's endpoint and the new owner never sees their secrets;
 *   - every DM of the agent that the recipient isn't in ends (the old owner's
 *     and anyone else's), and it leaves its admin channels, so the new owner's
 *     runtime reads none of those conversations. A pause wouldn't hold:
 *     resuming the agent resumes its DM rows. A hosted agent's room reopens
 *     when its person uses it;
 *   - the BYO binding is released and every runtime credential revoked: an
 *     agent that ran on the old owner's computer stays offline until the new
 *     owner connects it, so the old owner's machine never runs turns in the
 *     new owner's name, and the reverse;
 *   - every grant the old owner made the agent hold ends.
 * A shared identity (rows another person installed, the recipient included) is
 * refused, and so is a recipient who isn't in every pod the agent is installed
 * in when they accept. An owner who has left one of those pods can't offer it:
 * who could receive it would say who is in that pod.
 * That check is about the moment of the handover: like any owner, the new one
 * can later leave a pod their agent stays in.
 *
 * The order of an agent's accept: the record moves to `accepting`, which still
 * holds the agent, so no second handover starts until this one is done. Then
 * the last owner's access ends (the BYO binding, credentials, grants, endpoint
 * and keys, the DMs and admin channels), then the owner moves, then the rows,
 * then any key the last owner made meanwhile. A step that fails leaves the
 * record accepting, and every step can run again: the recipient's next Accept,
 * or the sweep, carries it on from the start. Each claim names its run (the
 * record's lease): only that run finishes, cancels or lets go of the record,
 * and each access step runs only while the run still holds it and the agent
 * is still the last owner's. Once the owner has moved, the access steps are
 * skipped, so a rerun never cuts off a computer the new owner has connected.
 *
 * What moves when a POD is accepted: `createdBy`, compare-and-set on the old
 * creator, with the recipient still a member, mirrored to Postgres. DM pods and
 * agent admin channels have no owner to hand over.
 *
 * Only a person's own session can start, answer or take back a handover: an
 * agent holding a user token is refused at the route.
 *
 * An offer whose Activity row couldn't be written ends at once. If ending it
 * fails too, the sweep finds the record with no row after a few minutes,
 * writes the row again, and ends the offer if that fails as well.
 *
 * The records live in Postgres (repositories/ownershipTransferRepository.ts).
 * Every step writes one AuditLog row (ids and counts only).
 */
import type {
  OwnershipTransferRecord, OwnershipTransferStarter,
} from '../repositories/ownershipTransferRepository';
import { textRef } from './attentionText';
import {
  IDENTITY_COLLATION, installationIdentityFilter, installationIdentityFilterForNames,
} from './agentInstallationIdentity';
import { hadAnotherPerson } from './agentHolder';
import { isPlatformAgent } from './agentNames';
import { recheckDirectChatViewers } from './sessionSocketService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const transfers = require('../repositories/ownershipTransferRepository');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { recordAudit } = require('../repositories/auditLogRepository');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AccountDeletion = require('../models/AccountDeletion');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isListedPodMember } = require('../utils/isPodMember');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DMService = require('./dmService');

type Transfer = OwnershipTransferRecord;
const { agentTargetKey, podTargetKey } = transfers;

/** The computer binding a handover clears (see the header). */
const RELEASED_BINDING = {
  'botMetadata.machineId': null, 'botMetadata.requestedMachineId': null, removedMachine: null, lastTurn: null,
} as const;

/** How long an accepting run holds its record before another may carry it on. */
export const ACCEPT_LEASE_MS = 2 * 60 * 1000;
/** How long a retirement or a delete holds the agent against a handover. */
const RETIRE_HOLD_MS = ACCEPT_LEASE_MS;

/**
 * A handover run that still holds its record found the agent held by a
 * retirement. Not a refusal: the run lets go, and the next Accept or the sweep
 * carries the handover on once the retirement has ended.
 */
class AcceptPaused extends Error {}

/**
 * Raises the agent's or pod's fence to this run's generation, never lowering
 * it. Every move matches only its own run's fence, so once a later run (or a
 * retirement) has stamped, an earlier run moves nothing, however long it
 * stalled after its last check.
 */
const stampFence = async (
  model: { updateOne: (...args: any[]) => Promise<{ matchedCount: number }> },
  id: unknown,
  generation: number,
  extra: Record<string, unknown> = {},
): Promise<boolean> => (await model.updateOne(
  { _id: id, ownershipFence: { $not: { $gt: generation } }, ...extra },
  { $set: { ownershipFence: generation } },
  { timestamps: false },
)).matchedCount > 0;

/**
 * Marks (`handoverMarkedThrough`) or clears (`handoverClearedThrough`) every
 * profile of the agent for this run's generation, never lowering either
 * number, and moves each profile's write time (`updatedAt`): the server's
 * clock, or one past the stored time if that is later, so it always changes.
 * A profile write (agent-config) matches the time it read and lands only
 * while the profile is not marked through a later run than it is cleared
 * through. Marked before the installer rewrite and cleared after it, so a
 * save by the last owner that read the profiles at any point before the
 * rewrite writes none after it, and a handover that stops in between leaves
 * every profile refused until a rerun clears it.
 */
const profileIdsOf = (agentName: string, instanceId: string): string[] => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { buildAgentProfileId } = require('../routes/registry/helpers');
  // Every key a profile of this agent can be under: its current name and
  // each older one (an install under an older name keeps its profile there).
  return AgentIdentityService.identityNames(agentName)
    .map((known: string) => buildAgentProfileId(known, instanceId));
};

/**
 * A profile install creates is born locked (`handoverBirthLock`), and no
 * settings save writes it while locked. It unlocks here, taking the agent's
 * own handover marks as they stand now: a profile made after a handover
 * marked the agent's profiles is marked through that run too, so a save by
 * the last owner can't write it after the rewrite. The agent is marked
 * before its profiles, so a profile that settles after any run's mark has
 * reached it is marked through that run, and the `$max` keeps a mark that
 * reached the profile itself. It is cleared before its profiles too (the
 * rewrite is done by then): a profile that settles after the agent's clear
 * is cleared through that run, and one made before it exists for the
 * profiles' clear to reach. Cleared after them, a profile an install made
 * and settled in between took the mark without the clear, and every later
 * save through it was refused.
 *
 * It settles only the profiles it found locked before it read the agent.
 * A profile made after that read (a stale run's clear can be the caller,
 * while a newer run marks) waits for a settle that reads the agent after
 * it exists: one made later than the read could otherwise take numbers
 * from before a newer run's mark. Every profile it settles existed when
 * the agent was read, so a run whose agent mark came after that read
 * marks the profile itself. That makes it correct whenever it runs:
 * install calls it right after its upsert, and every clear calls it
 * again, so a lock an install left (it stopped before settling) doesn't
 * last past the next handover or retirement. Without an id (an install
 * whose identity setup failed), the agent is found by its username, as a
 * handover finds it. If it has no account at all, no handover can be under
 * way: one starts only on an agent with an account, and marks it, then
 * every profile it has, this one included. A failed read leaves the lock:
 * the profile is refused rather than written.
 */
/**
 * The identity's User row, found by its username and kept only when its stored
 * name and instance are this identity's: `foo:bar` and `foo-bar:default`
 * build the same username. A legacy alias of the name counts as the name, and
 * a row that stores no name or instance is taken as found.
 */
const findAgentUser = async (agentName: string, instanceId: string, fields: string) => {
  const type = AgentIdentityService.resolveAgentType(agentName);
  const bot = await User.findOne({ username: AgentIdentityService.buildAgentUsername(type, instanceId), isBot: true })
    .select(fields).lean() as { botMetadata?: { agentName?: string; instanceId?: string } } | null;
  if (!bot) return null;
  const stored = bot.botMetadata || {};
  if (stored.agentName && AgentIdentityService.resolveAgentType(String(stored.agentName)) !== type) return null;
  if (stored.instanceId && String(stored.instanceId).toLowerCase() !== String(instanceId).toLowerCase()) return null;
  return bot;
};

export const settleNewAgentProfiles = async (
  botId: unknown,
  agentName: string,
  instanceId: string,
  podId?: unknown,
): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AgentProfile = require('../models/AgentProfile');
  const locked = await AgentProfile.find({
    agentId: { $in: profileIdsOf(agentName, instanceId) }, handoverBirthLock: true, ...(podId ? { podId } : {}),
  }).select('_id').lean() as Array<{ _id: unknown }>;
  if (!locked.length) return;
  // An install whose identity setup failed passes no id. The agent is then
  // found the way a handover finds it (loadAgent), by its username: settling
  // on zero marks would unlock a profile made during a handover.
  const fields = '+handoverMarkedThrough +handoverClearedThrough';
  const agent = (botId
    ? await User.findById(botId).select(fields).lean()
    : await findAgentUser(agentName, instanceId, fields)) as { handoverMarkedThrough?: number; handoverClearedThrough?: number } | null;
  // A given id with no row leaves the lock.
  if (botId && !agent) return;
  const marked = agent?.handoverMarkedThrough || 0;
  const cleared = agent?.handoverClearedThrough || 0;
  await AgentProfile.updateMany(
    { _id: { $in: locked.map(({ _id }) => _id) }, handoverBirthLock: true },
    [{
      $set: {
        handoverMarkedThrough: { $max: [{ $ifNull: ['$handoverMarkedThrough', 0] }, marked] },
        handoverClearedThrough: { $max: [{ $ifNull: ['$handoverClearedThrough', 0] }, cleared] },
        updatedAt: { $max: ['$$NOW', { $add: ['$updatedAt', 1] }] },
        handoverBirthLock: '$$REMOVE',
      },
    }],
    { timestamps: false, updatePipeline: true },
  );
};

const stampAgentProfiles = async (
  botId: unknown,
  agentName: string,
  instanceId: string,
  field: 'handoverMarkedThrough' | 'handoverClearedThrough',
  generation: number,
): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AgentProfile = require('../models/AgentProfile');
  const stampAgent = () => User.updateOne(
    { _id: botId },
    [{ $set: { [field]: { $max: [{ $ifNull: [`$${field}`, 0] }, generation] } } }],
    { timestamps: false, updatePipeline: true },
  );
  // The agent is marked before its profiles, so a profile install makes
  // after this run's mark settles marked (settleNewAgentProfiles), and
  // cleared before them, so one made after the bulk clear below has run (or
  // while it runs) settles cleared rather than marked through a finished run.
  await stampAgent();
  await AgentProfile.updateMany(
    { agentId: { $in: profileIdsOf(agentName, instanceId) } },
    [{
      $set: {
        [field]: { $max: [{ $ifNull: [`$${field}`, 0] }, generation] },
        updatedAt: { $max: ['$$NOW', { $add: ['$updatedAt', 1] }] },
      },
    }],
    { timestamps: false, updatePipeline: true },
  );
  // Then any profile still locked (an install that stopped before settling)
  // settles on the marks as they now stand.
  if (field === 'handoverClearedThrough') await settleNewAgentProfiles(botId, agentName, instanceId);
};

/** A run whose fence was raised past it: it lost its record, or a retirement holds the agent. */
const fenceLost = async (transfer: Transfer): Promise<never> => {
  if (!(await transfers.holdsAccepting(transfer.id, transfer.acceptLease))) {
    return fail(409, 'accept_in_progress', 'This handover is still being finished');
  }
  throw new AcceptPaused();
};
/** How long an offer may go without its Activity row before the sweep steps in. */
export const NOTICE_GRACE_MS = 2 * 60 * 1000;

const DM_TYPES: Set<string> = AgentIdentityService.DM_POD_TYPES_GUARD;
/** Pods with no owner to hand over: DMs, and an agent's admin channel. */
const UNOWNED_POD_TYPES: Set<string> = new Set([...DM_TYPES, 'agent-admin']);
/** The runtime endpoint and keys a pod row can carry: the owner's, never handed on. */
const OWNER_RUNTIME_SECRETS: Record<string, ''> = Object.fromEntries(
  ['webhookUrl', 'webhookSecret', 'authProfiles', 'skillEnv'].map((key) => [`config.runtime.${key}`, '']),
) as Record<string, ''>;
const HOLDS_OWNER_RUNTIME_SECRET = Object.keys(OWNER_RUNTIME_SECRETS).map((path) => ({ [path]: { $exists: true } }));

export class OwnershipTransferError extends Error {
  constructor(public status: number, public code: string, message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}

const fail = (status: number, code: string, message: string, detail: Record<string, unknown> = {}): never => {
  throw new OwnershipTransferError(status, code, message, detail);
};

const sameId = (a: unknown, b: unknown): boolean => Boolean(a) && Boolean(b) && String(a) === String(b);
const validId = (value: unknown): boolean => /^[a-f\d]{24}$/i.test(String(value || ''));

const nameOf = (user: { displayName?: string; username?: string } | null | undefined): string => (
  String(user?.displayName?.trim() || user?.username || '')
);

/**
 * No account, or one whose deletion can no longer be taken back. The request
 * marker alone isn't enough: it goes on before billing is settled, and a
 * billing failure takes it off again with the account intact. The cleanup
 * receipt is written only once that step has passed.
 */
const personGone = async (userId: unknown): Promise<boolean> => {
  if (!validId(userId)) return true;
  const user = await User.findById(userId).select('_id accountDeletionRequestedAt').lean();
  if (!user) return true;
  if (!user.accountDeletionRequestedAt) return false;
  return Boolean(await AccountDeletion.exists({ _id: user._id }));
};

const isAdmin = async (userId: unknown): Promise<boolean> => {
  if (!validId(userId)) return false;
  const user = await User.findById(userId).select('role').lean();
  return user?.role === 'admin';
};

/** A person (not an agent) with a live account. */
/**
 * A person who can answer an offer. A suspended account can't: auth refuses
 * it Accept and Decline alike, so an offer to it would hold the agent or pod
 * until it expired.
 */
const livePerson = async (userId: unknown) => {
  if (!validId(userId)) return null;
  const user = await User.findById(userId).select('_id username displayName isBot banned accountDeletionRequestedAt').lean();
  if (!user || user.isBot || user.banned || user.accountDeletionRequestedAt) return null;
  return user;
};

const audit = async (action: string, transfer: Transfer, userId: unknown, extra: Record<string, unknown> = {}) => {
  try {
    await recordAudit({
      action: `ownership.transfer.${action}`,
      target: String(transfer.id),
      userId: validId(userId) ? userId : null,
      detail: JSON.stringify({
        kind: transfer.kind,
        from: String(transfer.fromUserId),
        to: String(transfer.toUserId),
        starter: transfer.starter,
        ...(transfer.agentUserId ? { agent: String(transfer.agentUserId) } : {}),
        ...(transfer.podId ? { pod: String(transfer.podId) } : {}),
        ...extra,
      }),
    });
  } catch (error) {
    console.error('[ownership] audit write failed for %s:', action, (error as Error).message);
  }
};

// ---------------------------------------------------------------------------
// The agent side

interface AgentRow {
  _id: unknown; podId: unknown; installedBy?: unknown; status: string; podType?: string;
  config?: { autoJoinSource?: unknown } | null;
}

const loadAgent = async (agentName: string, instanceId: string) => (
  findAgentUser(agentName, instanceId, '_id username botMetadata')
) as Promise<any>;

/**
 * The identity's rows that aren't uninstalled, each with its pod's type. The
 * shared identity match: a legacy row with no instanceId is the default
 * identity too, as the runtime reads it.
 */
const agentRows = async (agentName: string, instanceId: string): Promise<AgentRow[]> => {
  const rows = await AgentInstallation.find({
    ...installationIdentityFilter(agentName, instanceId),
    agentName: { $in: AgentIdentityService.identityNames(agentName) },
    status: { $ne: 'uninstalled' },
  }).collation(IDENTITY_COLLATION).select('_id podId installedBy status config.autoJoinSource').lean() as AgentRow[];
  const pods = await Pod.find({ _id: { $in: rows.map((row) => row.podId) } }).select('_id type').lean();
  const typeOf = new Map<string, string>(pods.map((pod: { _id: unknown; type?: string }) => [String(pod._id), String(pod.type || '')]));
  return rows.map((row) => ({ ...row, podType: typeOf.get(String(row.podId)) }));
};

const isDmRow = (row: AgentRow): boolean => DM_TYPES.has(String(row.podType || ''));

/** The people who installed it in a pod: not the agent itself, and not someone who only mentioned it there. */
const installersOf = (bot: { _id: unknown }, podRows: AgentRow[]): string[] => (
  [...new Set(podRows.filter((row) => row.config?.autoJoinSource !== 'mention-resolution').map((row) => String(row.installedBy || '')).filter((id) => id && id !== String(bot._id)))]
);

/** The owner on the bot's record, else the one person who installed it in a pod. */
const agentOwner = (bot: { _id: unknown; botMetadata?: { ownerUserId?: unknown } }, podRows: AgentRow[]): string | null => {
  if (bot.botMetadata?.ownerUserId) return String(bot.botMetadata.ownerUserId);
  const installers = installersOf(bot, podRows);
  return installers.length === 1 ? installers[0] : null;
};

/** Pod rows a person other than these installed: a shared identity. */
const otherInstallers = (bot: { _id: unknown }, podRows: AgentRow[], ...owners: string[]): AgentRow[] => (
  podRows.filter((row) => !owners.some((owner) => sameId(row.installedBy, owner)) && !sameId(row.installedBy, bot._id))
);

/** The pods the agent is installed in that `userId` isn't a member of. */
const podsWithout = async (podRows: AgentRow[], userId: unknown): Promise<string[]> => {
  const ids = [...new Set(podRows.map((row) => String(row.podId)))];
  const pods = await Pod.find({ _id: { $in: ids } }).select('_id members').lean();
  return pods.filter((pod: unknown) => !isListedPodMember(pod, userId)).map((pod: { _id: unknown }) => String(pod._id));
};

/**
 * The owner is away: gone, or in none of the agent's pods. Counted by pod, not
 * row: a default identity stored both ways has two rows in one pod. Only then
 * may an instance admin read an agent's options or start its handover.
 */
const ownerAwayFrom = async (podRows: AgentRow[], ownerId: unknown): Promise<boolean> => {
  const podCount = new Set(podRows.map((row) => String(row.podId))).size;
  // An agent in no pod has no pod for its owner to have left.
  return await personGone(ownerId)
    || (podCount > 0 && (await podsWithout(podRows, ownerId)).length === podCount);
};

type PodSnapshot = { _id: unknown; type?: string; members?: unknown[] };

/**
 * The agent's pods, read once. The check that the owner sees every one and the
 * members the answer is built from come from the same read, so a pod the owner
 * leaves between two reads can't pass the first and feed the second.
 */
const agentPods = async (podRows: AgentRow[]): Promise<PodSnapshot[]> => {
  const ids = [...new Set(podRows.map((row) => String(row.podId)))];
  return Pod.find({ _id: { $in: ids } }).select('_id type members').lean();
};

/**
 * Whether the owner can see every pod the agent is installed in. Who is in
 * every one of them decides who can receive it, so an owner who left one of
 * those pods would otherwise learn its members through the candidate list, or
 * by offering it to someone and reading the answer.
 */
const ownerSeesEveryPod = async (actorId: unknown, pods: PodSnapshot[]): Promise<boolean> => {
  const seen = await Promise.all(pods.map((pod) => DMService.canViewPod(actorId, pod)));
  return seen.every(Boolean);
};

const missingFrom = (pods: PodSnapshot[], userId: unknown): string[] => (
  pods.filter((pod) => !isListedPodMember(pod, userId)).map((pod) => String(pod._id))
);

export const agentContext = async (agentName: string, instanceId: string) => {
  const raw = String(agentName || '').trim();
  if (!raw) fail(400, 'invalid_request', 'agentName is required');
  // A legacy alias and its canonical name load the same bot and rows, so the
  // record and its target key use the canonical one: one open handover per
  // agent, whichever name started it.
  const name = String(AgentIdentityService.resolveAgentType(raw) || raw).toLowerCase();
  const instance = String(instanceId || 'default').trim().toLowerCase() || 'default';
  const bot = await loadAgent(name, instance);
  if (!bot) fail(404, 'agent_not_found', 'Agent not found');
  const rows = await agentRows(name, instance);
  const podRows = rows.filter((row) => !isDmRow(row));
  // The platform's own agent belongs to nobody, so nobody can hand it over.
  let ownerId = isPlatformAgent(name) ? null : agentOwner(bot, podRows);
  // Nor is whoever is left the owner of a built-in name two people have had.
  if (ownerId && !bot.botMetadata?.ownerUserId && await hadAnotherPerson(ownerId, name, instance)) ownerId = null;
  return { name, instance, bot, rows, podRows, ownerId };
};

const agentLabel = (bot: { username?: string; botMetadata?: { displayName?: string; agentName?: string } }): string => (
  String(bot.botMetadata?.displayName?.trim() || bot.username || bot.botMetadata?.agentName || 'agent')
);

// ---------------------------------------------------------------------------
// Views

/**
 * Whether this view leaves out who the offer is for. An offer the old owner
 * didn't start (an admin's, for an owner who left every pod or is gone, or the
 * system's, for a leaving creator's pod) doesn't name its recipient to that
 * owner: who could receive it depends on pods they're no longer in, so the
 * name would say who is in them. The owner still sees the offer and can take
 * it back. Everyone else sees it as before.
 */
const hidesRecipient = (transfer: Transfer, viewerId?: unknown): boolean => viewerId !== undefined
  && transfer.starter !== 'owner' && sameId(viewerId, transfer.fromUserId);

const view = (transfer: Transfer, names: Map<string, string>, labels: Map<string, string>, viewerId?: unknown) => ({
  id: String(transfer.id),
  kind: transfer.kind,
  status: transfer.status,
  ...(transfer.kind === 'agent' ? {
    agentName: transfer.agentName,
    instanceId: transfer.instanceId,
    agentLabel: labels.get(`agent:${String(transfer.agentUserId)}`) || transfer.agentName,
  } : {}),
  ...(transfer.podId ? { podId: String(transfer.podId), podName: labels.get(`pod:${String(transfer.podId)}`) || '' } : {}),
  from: { id: String(transfer.fromUserId), name: names.get(String(transfer.fromUserId)) || '' },
  to: hidesRecipient(transfer, viewerId)
    ? null
    : { id: String(transfer.toUserId), name: names.get(String(transfer.toUserId)) || '' },
  starter: transfer.starter,
  expiresAt: transfer.expiresAt,
});

const viewsOf = async (records: Transfer[], viewerId?: unknown) => {
  const userIds = [...new Set(records.flatMap((t) => [
    String(t.fromUserId), ...(hidesRecipient(t, viewerId) ? [] : [String(t.toUserId)]),
  ]))];
  const users = await User.find({ _id: { $in: userIds } }).select('_id username displayName').lean();
  const names = new Map<string, string>(users.map((user: { _id: unknown; username?: string; displayName?: string }) => [
    String(user._id), nameOf(user),
  ]));
  const agentIds = records.map((t) => t.agentUserId).filter(Boolean);
  const bots = agentIds.length ? await User.find({ _id: { $in: agentIds } }).select('_id username botMetadata').lean() : [];
  const podIds = records.map((t) => t.podId).filter(Boolean);
  const pods = podIds.length ? await Pod.find({ _id: { $in: podIds } }).select('_id name').lean() : [];
  const labels = new Map<string, string>([
    ...bots.map((bot: { _id: unknown; username?: string; botMetadata?: { displayName?: string; agentName?: string } }) => (
      [`agent:${String(bot._id)}`, agentLabel(bot)] as [string, string])),
    ...pods.map((pod: { _id: unknown; name?: string }) => [`pod:${String(pod._id)}`, String(pod.name || '')] as [string, string]),
  ]);
  return records.map((transfer) => view(transfer, names, labels, viewerId));
};

// ---------------------------------------------------------------------------
// Start

const createPending = async (fields: Parameters<typeof transfers.create>[0]): Promise<Transfer> => {
  try {
    return await transfers.create(fields);
  } catch (error) {
    if ((error as { code?: string })?.code === 'transfer_pending') {
      return fail(409, 'transfer_pending', 'A handover is already waiting on someone');
    }
    throw error;
  }
};

/** The ends of an offer the recipient chose. */
const OFFER_ANSWERED = ['accepted', 'declined'];

/**
 * Takes the offer's Activity row out, by how the offer ended (`outcome`, its
 * terminal status). Accepted or declined, the recipient answered it, so the
 * row counts as acted on; cancelled or expired, it ended without them and
 * just closes (AttentionItem.resolvedBy).
 */
const resolveOfferRow = async (transfer: Transfer, outcome: string): Promise<void> => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const attention = require('./attentionItemService');
    if (OFFER_ANSWERED.includes(outcome)) await attention.resolveActioned('ownership_transfer', transfer.id);
    else await attention.resolve('ownership_transfer', transfer.id);
  } catch (error) {
    console.error('[ownership] resolving the offer row failed:', (error as Error).message);
  }
};

/**
 * The offer couldn't be shown to the person it names, so the record ends
 * rather than blocking the agent or pod for a week with nothing to answer. The
 * cancel is recorded only when the record did end; if ending it fails too, the
 * sweep finds it with no Activity row and finishes the job. Rethrows the
 * failure.
 */
const undoOffer = async (transfer: Transfer, error: unknown, actorId: unknown): Promise<never> => {
  let ended: Transfer | null = null;
  try {
    ended = await transfers.transition(transfer.id, ['pending'], 'cancelled');
  } catch (undoError) {
    console.error('[ownership] ending an offer that failed to show; the sweep ends it:', (undoError as Error).message);
  }
  if (ended) {
    await resolveOfferRow(transfer, 'cancelled');
    await audit('cancel', transfer, actorId, { reason: 'offer_failed' });
  }
  throw error;
};

/** A pending record past its date ends here, so it never blocks a new one. */
const expireIfDue = async (targetKey: string): Promise<void> => {
  const due = await transfers.listDueFor(targetKey, new Date());
  for (const transfer of due) {
    // eslint-disable-next-line no-await-in-loop
    await expireOfferPastDate(transfer);
  }
};

const offerAgent = async (transfer: Transfer, fromName: string, label: string) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { recordOwnershipOffer } = require('./attentionItemService');
  await recordOwnershipOffer({
    recipientUserId: transfer.toUserId,
    podId: transfer.noticePodId,
    transferId: transfer.id,
    title: `${fromName} wants to hand you ${label}`,
    detail: 'Accepting makes you its owner, and it runs on your account from then on. If it ran on its last owner\'s computer, it stops until you connect it from yours. It loses their connectors and keys, and its DMs end, except the ones with you.',
    i18n: {
      title: textRef('ownershipOfferAgent', { name: fromName, agent: label }),
      detail: textRef('ownershipOfferAgentDetail'),
    },
    actorName: fromName,
    actorUserId: transfer.fromUserId,
  });
};

const offerPod = async (transfer: Transfer, fromName: string, podName: string, orphaned: boolean) => {
  // Asked after the record is written, before its card: a pod deleted before
  // then ran its delete's cleanup (endOfferForDeletedPod) with no offer to
  // end. The refusal ends the record as an offer that failed to show, so no
  // card goes up for a pod that's gone. One deleted after this is ended by
  // that cleanup. An agent's offer only shows in a pod, so it isn't asked.
  if (!(await Pod.exists({ _id: transfer.podId }))) return fail(404, 'pod_not_found', 'Pod not found');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { recordOwnershipOffer } = require('./attentionItemService');
  await recordOwnershipOffer({
    recipientUserId: transfer.toUserId,
    podId: transfer.podId,
    transferId: transfer.id,
    title: orphaned ? `${podName} has no owner now. You can take it over` : `${fromName} wants to hand you ${podName}`,
    detail: 'Accepting makes you the pod\'s owner: you can remove members, change its settings and delete it.',
    i18n: {
      title: orphaned
        ? textRef('ownershipOfferPodOrphaned', { pod: podName })
        : textRef('ownershipOfferPod', { name: fromName, pod: podName }),
      detail: textRef('ownershipOfferPodDetail'),
    },
    ...(orphaned ? {} : { actorName: fromName, actorUserId: transfer.fromUserId }),
  });
};

/** Writes the recipient's Activity row for a record, with its names read fresh. */
const writeOffer = async (transfer: Transfer): Promise<void> => {
  if (transfer.kind === 'agent') {
    const [owner, bot] = await Promise.all([
      validId(transfer.fromUserId) ? User.findById(transfer.fromUserId).select('username displayName').lean() : null,
      validId(transfer.agentUserId) ? User.findById(transfer.agentUserId).select('_id username botMetadata').lean() : null,
    ]);
    await offerAgent(transfer, nameOf(owner) || 'Someone', bot ? agentLabel(bot) : String(transfer.agentName || 'agent'));
    return;
  }
  const orphaned = transfer.starter === 'system';
  const [creator, pod] = await Promise.all([
    !orphaned && validId(transfer.fromUserId) ? User.findById(transfer.fromUserId).select('username displayName').lean() : null,
    Pod.findById(transfer.podId).select('name').lean(),
  ]);
  await offerPod(transfer, nameOf(creator) || 'Someone', String(pod?.name || ''), orphaned);
};

/** Stamps the record shown. A failure is left for the sweep, which writes the row again and stamps it. */
const stampShown = async (transfer: Transfer): Promise<void> => {
  try {
    await transfers.markNoticeShown(transfer.id);
  } catch (error) {
    console.error('[ownership] stamping offer=%s shown failed; the sweep stamps it:', transfer.id, (error as Error).message);
  }
};

export const startAgentTransfer = async (input: {
  actorId: string; agentName: string; instanceId?: string; toUserId: string;
}) => {
  const { name, instance, bot, podRows, ownerId } = await agentContext(input.agentName, input.instanceId || 'default');
  if (!ownerId) return fail(409, 'no_owner', 'This agent has no owner on record');
  let starter: OwnershipTransferStarter = 'owner';
  if (!sameId(input.actorId, ownerId)) {
    if (!(await isAdmin(input.actorId)) || !(await ownerAwayFrom(podRows, ownerId))) {
      return fail(403, 'not_owner', 'Only the agent\'s owner can hand it over');
    }
    starter = 'admin';
  }
  if (otherInstallers(bot, podRows, ownerId).length) {
    return fail(409, 'another_installer', 'Someone else installed this agent too, so it can\'t change hands');
  }
  if (!podRows.length) return fail(409, 'agent_in_no_pod', 'This agent isn\'t in a pod');
  // An admin starts it for an owner who is gone or left every pod; the owner
  // has to see every pod, or the answer below says who is in one they left.
  const pods = await agentPods(podRows);
  if (starter === 'owner' && !(await ownerSeesEveryPod(input.actorId, pods))) {
    return fail(409, 'owner_not_in_every_pod', 'It\'s in a pod you\'ve left, so you can\'t hand it over');
  }
  const recipient = await livePerson(input.toUserId);
  if (!recipient || sameId(recipient._id, ownerId)) return fail(400, 'recipient_not_eligible', 'Choose another person');
  const missing = missingFrom(pods, recipient._id);
  if (missing.length) {
    return fail(409, 'recipient_not_in_every_pod', 'They need to be in every pod this agent is in, apart from its DMs', { pods: missing.length });
  }
  const targetKey = agentTargetKey(name, instance);
  await expireIfDue(targetKey);
  const transfer = await createPending({
    kind: 'agent', targetKey, agentName: name, instanceId: instance, agentUserId: bot._id,
    fromUserId: ownerId, toUserId: recipient._id, startedBy: input.actorId, starter,
    noticePodId: podRows[0].podId,
  });
  try {
    await writeOffer(transfer);
  } catch (error) {
    await undoOffer(transfer, error, input.actorId);
  }
  await stampShown(transfer);
  await audit('start', transfer, input.actorId);
  return (await viewsOf([transfer]))[0];
};

export const startPodTransfer = async (input: { actorId: string; podId: string; toUserId: string }) => {
  if (!validId(input.podId)) return fail(404, 'pod_not_found', 'Pod not found');
  const pod = await Pod.findById(input.podId).select('_id name type createdBy members').lean();
  if (!pod) return fail(404, 'pod_not_found', 'Pod not found');
  if (UNOWNED_POD_TYPES.has(String(pod.type || ''))) {
    return fail(409, 'pod_not_transferable', 'A direct message or an admin channel has no owner to hand over');
  }
  const creatorId = String(pod.createdBy || '');
  let starter: OwnershipTransferStarter = 'owner';
  if (!sameId(input.actorId, creatorId)) {
    const creatorAway = await personGone(creatorId) || !isListedPodMember(pod, creatorId);
    if (!(await isAdmin(input.actorId)) || !creatorAway) return fail(403, 'not_owner', 'Only the pod\'s owner can hand it over');
    starter = 'admin';
  }
  const recipient = await livePerson(input.toUserId);
  if (!recipient || sameId(recipient._id, creatorId) || !isListedPodMember(pod, recipient._id)) {
    return fail(400, 'recipient_not_eligible', 'Choose another member of this pod');
  }
  const targetKey = podTargetKey(pod._id);
  await expireIfDue(targetKey);
  const transfer = await createPending({
    kind: 'pod', targetKey, podId: pod._id, fromUserId: creatorId, toUserId: recipient._id,
    startedBy: input.actorId, starter, noticePodId: pod._id,
  });
  try {
    await writeOffer(transfer);
  } catch (error) {
    await undoOffer(transfer, error, input.actorId);
  }
  await stampShown(transfer);
  await audit('start', transfer, input.actorId);
  return (await viewsOf([transfer]))[0];
};

/**
 * Account deletion: each pod the person created is offered to the
 * earliest-joined person still in it, who must accept. Someone who declined
 * that pod's offer is passed over, so the next round offers it to the next
 * person. A pod with nobody to offer it to waits for an instance admin. Run
 * after the person is pulled from the pods' members; safe to run again (an
 * open offer is left as it is). An offer that fails to show ends, so a later
 * round offers that pod again, and the other pods still go out.
 */
export const offerOrphanedPods = async (userId: string): Promise<number> => {
  const pods = await Pod.find({ createdBy: userId, type: { $nin: [...UNOWNED_POD_TYPES] } })
    .select('_id name members').lean();
  let offered = 0;
  for (const pod of pods) {
    const targetKey = podTargetKey(pod._id);
    const memberIds = (pod.members || []).map((member: unknown) => String((member as { _id?: unknown })?._id || member));
    let declined: Set<string>;
    let people: Array<{ _id: unknown; banned?: boolean; accountDeletionRequestedAt?: unknown }>;
    // A pod whose state can't be read gets no offer this round, and the
    // other pods still go out. The next round reads it again.
    try {
      // eslint-disable-next-line no-await-in-loop
      await expireIfDue(targetKey);
      // eslint-disable-next-line no-await-in-loop
      if (await transfers.findOpen(targetKey)) continue;
      // eslint-disable-next-line no-await-in-loop
      declined = await transfers.declinedSystemRecipients(targetKey);
      // eslint-disable-next-line no-await-in-loop
      people = await User.find({ _id: { $in: memberIds }, isBot: { $ne: true } })
        .select('_id banned accountDeletionRequestedAt').lean();
    } catch (error) {
      console.error('[ownership] reading pod=%s for its offer failed; the next round tries again:', String(pod._id),
        (error as Error)?.message);
      // eslint-disable-next-line no-continue
      continue;
    }
    // A suspended account can neither accept nor decline, so it would hold the
    // pod's one open offer until it expired, and be picked again after.
    const live = new Set(people.filter((p: { banned?: boolean; accountDeletionRequestedAt?: unknown }) => (
      !p.banned && !p.accountDeletionRequestedAt
    )).map((p: { _id: unknown }) => String(p._id)));
    // Pod.members grows by appending on join, so its order is join order.
    const heir = memberIds.find((id: string) => id !== String(userId) && live.has(id) && !declined.has(id));
    if (!heir) continue;
    let transfer: Transfer;
    try {
      // eslint-disable-next-line no-await-in-loop
      transfer = await createPending({
        kind: 'pod', targetKey, podId: pod._id, fromUserId: userId, toUserId: heir,
        startedBy: null, starter: 'system', noticePodId: pod._id,
      });
    } catch (error) {
      if ((error as { code?: string })?.code !== 'transfer_pending') {
        console.error('[ownership] recording the offer for pod=%s failed; the next round offers it again', String(pod._id));
      }
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await offerPod(transfer, '', String(pod.name || ''), true);
      // eslint-disable-next-line no-await-in-loop
      await stampShown(transfer);
    } catch (error) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await undoOffer(transfer, error, null);
      } catch {
        console.error('[ownership] offering pod=%s failed; the next round offers it again', String(pod._id));
      }
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await audit('start', transfer, null);
    offered += 1;
  }
  return offered;
};

// ---------------------------------------------------------------------------
// End: accept, decline, cancel, expire

/**
 * Ends a pending offer, only while it is still pending. An expiry also waits
 * for the database's clock to pass the offer's date, the clock an Accept's
 * claim reads, whoever writes it (the sweep, Activity's read-back, a new
 * offer's cleanup, or a Decline, Cancel or Accept that read it as past its
 * date): an app clock running ahead never ends an offer an Accept could still
 * claim. True when this call ended it (and took out its card).
 */
const endTransfer = async (
  transfer: Transfer, status: 'declined' | 'cancelled' | 'expired', actorId: unknown,
): Promise<boolean> => {
  const ended = await transfers.transition(transfer.id, ['pending'], status, undefined, { pastDeadline: status === 'expired' });
  if (!ended) return false;
  await resolveOfferRow(transfer, status);
  await audit(status === 'declined' ? 'decline' : status === 'cancelled' ? 'cancel' : 'expire', transfer, actorId);
  return true;
};

/**
 * A pending offer the caller read as past its date ends as expired, only while
 * it is still pending: an Accept that claimed it since keeps it, and its card.
 * And only once the database's clock has passed its date too, the clock an
 * Accept's claim reads: an app clock ahead of it never ends an offer an
 * Accept could still claim. True when this call ended it (and took out its card).
 */
export const expireOfferPastDate = async (transfer: Transfer): Promise<boolean> => (
  endTransfer(transfer, 'expired', null)
);

/**
 * An offer read as pending and past its date on the app's clock. It ends here
 * on the database's clock, and the answer is `transfer_closed`. When that
 * clock still holds it open (the app's runs ahead), the record as it stands
 * now comes back and the caller carries on as for an open offer. When another
 * end or an Accept's claim got there first, the answer is the record as it
 * stands (answerAsItStands).
 */
const expireOrCarryOn = async (transfer: Transfer): Promise<Transfer> => {
  if (await expireOfferPastDate(transfer)) return fail(409, 'transfer_closed', 'This handover has already ended');
  const now: Transfer | null = await transfers.findById(transfer.id);
  if (now?.status === 'pending') return now;
  return answerAsItStands(now);
};

const loadPending = async (id: string): Promise<Transfer> => {
  if (!validId(id)) return fail(404, 'transfer_not_found', 'Handover not found');
  const transfer = await transfers.findById(id);
  if (!transfer) return fail(404, 'transfer_not_found', 'Handover not found');
  // Accepted and still being carried out: it can't be declined or taken back.
  if (transfer.status === 'accepting') return fail(409, 'accept_in_progress', 'This handover was accepted and is still being finished');
  if (transfer.status !== 'pending') {
    // Its card may still be showing if taking it out failed when it ended.
    await resolveOfferRow(transfer, transfer.status);
    return fail(409, 'transfer_closed', 'This handover has already ended');
  }
  // Past its date on the app's clock: it ends on the database's, or the
  // decline or cancel goes ahead while that clock still holds it open.
  if (transfer.expiresAt.getTime() <= Date.now()) return expireOrCarryOn(transfer);
  return transfer;
};

/**
 * The last step of an agent's handover, on every run. Until the pod rows name
 * the recipient, the last owner still passes the key routes' installer check,
 * so they could make a key between the revoke above and now. A runtime key
 * names who made it: every one the last owner holds for this agent ends, and
 * the recipient's stay. The agent's user token names who it was made for
 * (apiTokenIssuedBy, written with the token): it ends unless that is the
 * recipient, and a token from before that field ends whoever made it. A key
 * whose check ran before the rows moved and whose write lands after this step
 * is taken back by the issuer's own second look.
 *
 * Only while this run still holds the record, and only the keys and the user
 * token read before that check. A run that reads after another run finished
 * fails the check; one that read before and stalls after it can end only what
 * was stored then, never a key or token made after the handover ended.
 * Returns false when this run no longer holds the record.
 */
const endLateKeys = async (transfer: Transfer, botId: unknown, from: string): Promise<boolean> => {
  const stored = await User.findById(botId).select('+apiTokenHash apiTokenIssuedBy').lean();
  // The runtime keys are read before the check too. A run that stalls after
  // it could otherwise read keys made once the agent was the last owner's
  // again (another run finished, and the recipient handed it back).
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const late = await require('../models/AgentCredential').find({
    agentUserId: botId, kind: 'runtime', status: 'active', ownerUserId: from,
  }).select('tokenHash').lean();
  if (!(await transfers.holdsAccepting(transfer.id, transfer.acceptLease))) return false;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const tokens = require('../routes/registry/tokens');
  for (const credential of late as Array<{ tokenHash: string }>) {
    // eslint-disable-next-line no-await-in-loop
    await tokens.revokeRuntimeTokenEverywhere(credential.tokenHash);
  }
  // The digest says which token was read, not who made it: once the rows
  // name the recipient they can make one while this record is still
  // accepting, and this run may read theirs. The token stores who it was made
  // for, in the write that made it, so the recipient's is left alone.
  if (stored?.apiTokenHash && !sameId(stored.apiTokenIssuedBy, transfer.toUserId)) {
    await tokens.revokeAgentUserToken(botId, { tokenHash: stored.apiTokenHash });
  }
  return true;
};

/**
 * Carries out an agent's accept. Safe to run again on the same record: each
 * step is idempotent, and once the owner has moved, the checks and the steps
 * that end the last owner's access are skipped (they ran before the move).
 */
const acceptAgent = async (transfer: Transfer) => {
  const from = String(transfer.fromUserId);
  const to = String(transfer.toUserId);
  // This run's fence goes on the agent before anything is read for a decision.
  // The first read only finds the agent; its owner, rows and pods are read
  // again once the stamp has landed. A run this one took over either moved the
  // agent before the stamp, and this run sees it moved and finishes the
  // handover, or tries after it and moves nothing. A run that read first could
  // refuse on the old owner, and cancel, after the earlier run had moved it.
  // Refused while a retirement holds the agent.
  const generation = transfer.acceptGeneration;
  const { bot: found } = await agentContext(String(transfer.agentName), String(transfer.instanceId));
  if (generation === null || !(await stampFence(User, found._id, generation, { retiringUntil: { $not: { $gt: new Date() } } }))) {
    return fenceLost(transfer);
  }
  const {
    name, instance, bot, rows, podRows, ownerId,
  } = await agentContext(String(transfer.agentName), String(transfer.instanceId));
  const ours = { _id: bot._id, ownershipFence: generation };
  const resumed = Boolean(bot.botMetadata?.ownerUserId) && sameId(bot.botMetadata?.ownerUserId, to);
  let moved = resumed;
  const fenced: Record<string, unknown> = {};
  if (!moved) {
    if (!sameId(ownerId, from)) return fail(409, 'owner_changed', 'The agent\'s owner changed since this was offered');
    // Asked again before anything moves: a run the hourly job carries on has
    // no request from the recipient behind it, and their account may have
    // been suspended or set to be deleted since. A run past the move finishes.
    if (!(await livePerson(to))) return fail(409, 'recipient_not_eligible', 'The person this was offered to can no longer take it');
    // Taken out of every pod since, or deleted by its owner (F818): there is
    // nothing to hand over, as when an offer starts.
    if (!podRows.length) return fail(409, 'agent_in_no_pod', 'This agent isn\'t in a pod any more');
    // The recipient isn't exempt: a pod row they added after the offer would
    // lose its keys and binding to the steps below.
    if (otherInstallers(bot, podRows, from).length) {
      return fail(409, 'another_installer', 'Someone else installed this agent too, so it can\'t change hands');
    }
    const missing = await podsWithout(podRows, to);
    if (missing.length) {
      return fail(409, 'recipient_not_in_every_pod', 'You need to be in every pod this agent is in, apart from its DMs', { pods: missing.length });
    }
    // Still the last owner's, and still this run's: the same test the owner
    // swap below uses.
    const lastOwners = {
      ...ours,
      $or: [
        { 'botMetadata.ownerUserId': from },
        ...(bot.botMetadata?.ownerUserId ? [] : [{ 'botMetadata.ownerUserId': { $in: [null] } }]),
      ],
    };
    // Read before every step: this run still holds the accept, and the agent is
    // still the last owner's. A run that outlived its lease stops here, so it
    // never undoes what the recipient set up after another run moved the agent.
    // An agent already the recipient's (moved by a run that took every step
    // below first) skips to the steps after the move.
    const stillTheirs = async (): Promise<boolean> => {
      if (!(await transfers.holdsAccepting(transfer.id, transfer.acceptLease))) {
        return fail(409, 'accept_in_progress', 'This handover is still being finished');
      }
      if (await User.exists(lastOwners)) return true;
      const now = await User.findById(bot._id).select('botMetadata.ownerUserId').lean();
      if (sameId(now?.botMetadata?.ownerUserId, to)) return false;
      if (!(await User.exists(ours))) return fenceLost(transfer);
      return fail(409, 'owner_changed', 'The agent\'s owner changed since this was offered');
    };
    // The last owner's access ends before the owner moves, so a step that fails
    // never leaves their runtime, their conversations or their admin channel
    // reachable by an agent that is already someone else's. A failure here
    // leaves the owner where it was, and the record accepting.
    const fence: Array<[string, () => Promise<unknown>]> = [
      // The binding goes first: the runtime-token mint refuses an agent that
      // isn't bound to the asking computer, so the last owner's daemon can't
      // mint a fresh token after the revoke below. The BYO binding never moves
      // (see the header).
      ['bindingReleased', async () => (await User.updateOne(lastOwners, { $set: RELEASED_BINDING })).matchedCount > 0],
      ['keysRevoked', async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const tokens = require('../routes/registry/tokens');
        // Read, then checked, then ended: the keys ended are the ones there
        // while the agent was still the last owner's and this run's, so a run
        // that stalls after the check never ends a key the recipient made
        // once another run moved the agent. Keys the last owner makes after
        // the read end with the late keys below.
        const read = await tokens.readIdentityTokens(name, instance);
        if (!(await stillTheirs())) return false;
        await tokens.revokeIdentityTokensRead(read);
        if (await User.exists(lastOwners)) tokens.disconnectIdentity(name, instance);
        return true;
      }],
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      ['grantsEnded', async () => require('./roomGrantService').endOwnerGrantsToAgent({ ownerId: from, agentUserId: String(bot._id) })],
      // The old owner's endpoint and keys stay theirs, on every pod row,
      // including the ones the agent added itself. The same write moves each
      // row's ownership fence, so a settings save that read a row before it
      // (and would write the old settings back) misses and is refused
      // (agent-config); a row a later run has fenced is that run's. Counts
      // the rows that held them.
      ['configCleared', async () => {
        if (!podRows.length) return 0;
        const ids = podRows.map((row) => row._id);
        const held = await AgentInstallation.countDocuments({ _id: { $in: ids }, $or: HOLDS_OWNER_RUNTIME_SECRET });
        await AgentInstallation.updateMany(
          { _id: { $in: ids }, ownershipFence: { $not: { $gt: generation } } },
          { $set: { ownershipFence: generation }, $unset: OWNER_RUNTIME_SECRETS },
        );
        return held;
      }],
      ['dms', async () => endLastOwnersDms(bot._id, rows.filter((row) => isDmRow(row)), to)],
      ['adminPodsLeft', async () => leaveAdminChannels(bot._id)],
    ];
    for (const [key, step] of fence) {
      // eslint-disable-next-line no-await-in-loop
      if (!(await stillTheirs())) {
        moved = true;
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      const result = await step();
      if (key === 'dms') Object.assign(fenced, result);
      else fenced[key] = result;
    }
    // The owner on record moves, compare-and-set, so an accept racing another
    // change of owner moves it once. It clears the binding again, in case the
    // last owner bound a computer while the steps above ran.
    if (!moved && await stillTheirs()) {
      // Its memory comes along. Each record takes this run's generation first,
      // which keeps it from a delete by the last owner that is still on its
      // way: that one clears a record only as it was read (agentDeletionService),
      // and no record read before this carries this number. The write time moves
      // too, but two servers' clocks can give the same one.
      await AgentMemory.updateMany(
        {
          ...installationIdentityFilterForNames(AgentIdentityService.identityNames(name), instance),
          ownershipFence: { $not: { $gt: generation } },
        },
        { $set: { ownershipFence: generation, updatedAt: new Date() } },
      ).collation(IDENTITY_COLLATION);
      const movedNow = await User.updateOne(lastOwners, { $set: { 'botMetadata.ownerUserId': to, ...RELEASED_BINDING } });
      if (!movedNow.modifiedCount) {
        const now = await User.findById(bot._id).select('botMetadata.ownerUserId').lean();
        if (!sameId(now?.botMetadata?.ownerUserId, to)) {
          if (!(await User.exists(ours))) return fenceLost(transfer);
          return fail(409, 'owner_changed', 'The agent\'s owner changed since this was offered');
        }
      }
    }
  }
  // The last owner stops watching the agent's direct chats. On every run, as a
  // run that moved the owner may have stopped before this line.
  await recheckDirectChatViewers({ agentIds: [bot._id] });
  // Every profile is marked before the rewrite, on every run, and the check
  // below comes after the mark: a save by the last owner that read the
  // profiles before the mark misses on their write time, and one that read
  // them after it misses on the mark until the clear below, which moves the
  // time again. A run that marks after a later run has cleared stops at the
  // check, and its mark (an earlier generation) leaves nothing marked.
  await stampAgentProfiles(bot._id, name, instance, 'handoverMarkedThrough', generation);
  // A run a later one took over leaves the rows to it.
  if (!(await User.exists(ours))) return fenceLost(transfer);
  // From here the agent is the recipient's. The last owner's rows that are
  // still installed name the recipient: their pod rows, and the DMs that carry
  // on (the ones the recipient is in; the rest ended above). Compare-and-set on
  // who installed each row, so a late run never hands back a row that changed
  // since it read them. Each row rewritten carries this run's generation, and
  // the rewrite matches only rows no later run has stamped: after a later
  // handover takes the agent back to the last owner, a run that stalled here
  // can't hand those rows to this recipient again. The same write clears the
  // runtime endpoint and keys again: until it lands, the last owner is still
  // the installer and can save settings, so a save after configCleared (or
  // during a rerun that skipped it) can only have written theirs. A row the
  // recipient has edited since no longer names the last owner and is left.
  const ownRows = rows.filter((row) => sameId(row.installedBy, from)).map((row) => row._id);
  const rewritten = ownRows.length ? (await AgentInstallation.updateMany(
    {
      _id: { $in: ownRows }, installedBy: from, status: { $ne: 'uninstalled' },
      ownershipFence: { $not: { $gt: generation } },
    },
    { $set: { installedBy: to, ownershipFence: generation }, $unset: OWNER_RUNTIME_SECRETS },
  )).modifiedCount : 0;
  // Then every profile is cleared, after the rewrite and on every run, moving
  // its write time again. A settings request reads the profiles' write times
  // before it checks who installed the row (agent-config), so one by the last
  // owner that read before this clear passed its installer check before the
  // rewrite and misses on the time; one that reads after it is refused as a
  // non-installer. A run that stops before this line leaves the profiles
  // marked, and every profile write refused, until a rerun gets here.
  await stampAgentProfiles(bot._id, name, instance, 'handoverClearedThrough', generation);
  // The late keys end only while this run still holds the record: a run that
  // outlived its lease would otherwise end a user token the recipient made
  // after another run finished.
  if (!(await endLateKeys(transfer, bot._id, from))) {
    return fail(409, 'accept_in_progress', 'This handover is still being finished');
  }
  return { rowsRewritten: rewritten, ...fenced, ...(resumed ? { resumed: true } : {}) };
};

/**
 * The Postgres mirror drops the agent from these pods. It runs before the
 * Mongo pull, and a delete that fails fails the step: the run lets go, and the
 * retry finds the same pods by the agent's Mongo membership and deletes again.
 * A pull that went first would leave nothing for a retry to find.
 */
const mirrorLeave = async (agentUserId: unknown, podIds: unknown[]): Promise<void> => {
  if (!podIds.length) return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const PGPod = require('../models/pg/Pod');
  if (!process.env.PG_HOST || !PGPod?.removeMember) return;
  await Promise.all(podIds.map((podId) => PGPod.removeMember(String(podId), String(agentUserId))));
};

/** Takes the agent out of these pods: the Postgres mirror first, then Mongo (what runtime auth reads). */
const leavePods = async (agentUserId: unknown, podIds: unknown[]): Promise<number> => {
  if (!podIds.length) return 0;
  await mirrorLeave(agentUserId, podIds);
  const left = await Pod.updateMany({ _id: { $in: podIds } }, { $pull: { members: agentUserId } });
  return left.modifiedCount;
};

/**
 * The agent leaves every admin channel it's in. Runtime auth lets it read any
 * `agent-admin` pod it's a member of, and the "Admin: <agent>" channel is found
 * by its name and the agent's membership, so it would otherwise merge the new
 * owner into the last owner's channel. The next one is made fresh; the old one
 * stays with its people as history.
 */
const leaveAdminChannels = async (agentUserId: unknown): Promise<number> => {
  const pods = await Pod.find({ type: 'agent-admin', members: agentUserId }).select('_id').lean();
  return leavePods(agentUserId, pods.map((pod: { _id: unknown }) => pod._id));
};

/**
 * The agent's DMs at a handover, before the owner moves. Every DM row loses the
 * last owner's endpoint and keys. The rooms the recipient is in carry on: they
 * hold the recipient's own conversation, and once the owner moves their rows
 * name the recipient. Every other DM ends: its row is uninstalled, and the
 * agent leaves the pod.
 * - Uninstalled, not paused, because resuming the agent resumes paused DM rows
 *   (setIdentityDmRowsStatus).
 * - The agent leaves, because a room is found by its members: Talk to and
 *   commonly_open_dm would otherwise hand back this room, which never answers
 *   (and a hosted room would come back with its old history). Without the
 *   agent, they open a fresh one, and a mention can't join it back.
 * - A left agent-room is closed, so it drops out of its person's lists rather
 *   than sitting there with nobody to answer. A left agent pair loses its
 *   pair key, which is how the pair's DM is found. Nothing is deleted.
 * The pods come from membership, not rows, so a DM whose row was already
 * uninstalled is left too. Each pod is closed or loses its key before the agent
 * leaves it, so a run that fails partway finds what is left by membership.
 */
const endLastOwnersDms = async (agentUserId: unknown, dmRows: AgentRow[], to: string) => {
  const pods = await Pod.find({ type: { $in: [...DM_TYPES] }, members: agentUserId }).select('_id type members').lean() as
    Array<{ _id: unknown; type?: string; members?: unknown[] }>;
  const keeps = (pod: { members?: unknown[] }) => (pod.members || []).some((member) => sameId(member, to));
  const keptIds = new Set(pods.filter(keeps).map((pod) => String(pod._id)));
  const kept = dmRows.filter((row) => keptIds.has(String(row.podId)));
  const ended = dmRows.filter((row) => !keptIds.has(String(row.podId)));
  if (kept.length) {
    await AgentInstallation.updateMany({ _id: { $in: kept.map((row) => row._id) } }, { $unset: OWNER_RUNTIME_SECRETS });
  }
  // Rows end before the agent leaves the pods. If leaving fails, a room is
  // left that Talk to hands back and nothing answers in, but nobody's
  // conversation is readable by the agent's runtime. The other order would
  // fail the other way.
  const dmsEnded = ended.length ? (await AgentInstallation.updateMany(
    { _id: { $in: ended.map((row) => row._id) } }, { $set: { status: 'uninstalled' }, $unset: OWNER_RUNTIME_SECRETS },
  )).modifiedCount : 0;
  const left = pods.filter((pod) => !keeps(pod));
  const leftIds = left.map((pod) => pod._id);
  // The mirror goes first: once Mongo drops the agent, a run that carries on
  // after a failure no longer finds these pods by membership.
  await mirrorLeave(agentUserId, leftIds);
  // A room closes in the same write that takes the agent out, a room that was
  // closed already included. A person's message between two writes would
  // open the room again while the agent was still in it (a room reopens on a
  // write only while it has two members), and a later write that only took
  // the agent out would leave it open with nobody to answer. A room closed
  // before keeps closed; its closedAt becomes this handover's.
  const rooms = left.filter((pod) => pod.type === 'agent-room').map((pod) => pod._id);
  const roomsLeft = rooms.length ? (await Pod.updateMany(
    { _id: { $in: rooms }, members: agentUserId },
    { $set: { closedAt: new Date() }, $pull: { members: agentUserId } },
  )).modifiedCount : 0;
  // An agent pair is found by its key, not its members: drop the key so the
  // pair's next DM is a fresh pod.
  const pairs = left.filter((pod) => pod.type === 'agent-dm').map((pod) => pod._id);
  if (pairs.length) await Pod.updateMany({ _id: { $in: pairs } }, { $unset: { agentDmPairKey: 1 } });
  // The agent pairs.
  const dmsLeft = roomsLeft + (leftIds.length ? (await Pod.updateMany(
    { _id: { $in: leftIds }, members: agentUserId }, { $pull: { members: agentUserId } },
  )).modifiedCount : 0);
  await recheckDirectChatViewers({ podIds: pairs });
  return { dmsKept: kept.length, dmsEnded, dmsLeft };
};

/** How many times a pod's move is tried when the reason it missed is gone by the read after. */
const POD_MOVE_TRIES = 3;

/** Carries out a pod's accept. Safe to run again: a pod already the recipient's only mirrors. */
const acceptPod = async (transfer: Transfer) => {
  const from = String(transfer.fromUserId);
  const to = String(transfer.toUserId);
  // As for an agent: this run's fence first, and the move only while it is
  // still this run's, so a run that stalled before the move never moves a pod
  // a later handover has since moved on.
  const generation = transfer.acceptGeneration;
  if (generation === null || !(await stampFence(Pod, transfer.podId, generation))) {
    if (!(await Pod.exists({ _id: transfer.podId }))) return fail(404, 'pod_not_found', 'Pod not found');
    return fenceLost(transfer);
  }
  // As for an agent, the recipient is asked again before the pod moves, and
  // a pod already theirs (a run that moved it and stopped) is finished.
  const before = await Pod.findById(transfer.podId).select('createdBy').lean() as { createdBy?: unknown } | null;
  if (before && !sameId(before.createdBy, to) && !(await livePerson(to))) {
    return fail(409, 'recipient_not_eligible', 'The person this was offered to can no longer take it');
  }
  // Never while a delete has its stamp on the pod, even one past its hold:
  // its cascade could still be writing (a process that stalled with its
  // renewals failing), and every write would land on the recipient's pod. A
  // stamp goes only when its delete lets go, after its cascade has stopped,
  // or with the pod (podDeletionService). A delete that stopped without
  // letting go keeps the pod from moving until a delete of it ends.
  // A miss is read back to say why. One whose reason is gone by the read (a
  // delete's stamp that went as its delete let go, with the pod still the
  // owner's and the recipient still in it) is tried again rather than ended,
  // a few times; past that the run lets go and the record stays for the next
  // Accept or the hourly job.
  for (let tries = 1; ; tries += 1) {
    // eslint-disable-next-line no-await-in-loop
    const moved = await Pod.updateOne(
      {
        _id: transfer.podId, createdBy: from, members: to, ownershipFence: generation,
        deletingAt: null,
      },
      { $set: { createdBy: to } },
    );
    if (moved.modifiedCount) break;
    // eslint-disable-next-line no-await-in-loop
    const pod = await Pod.findById(transfer.podId).select('_id createdBy members +deletingAt').lean();
    if (!pod) return fail(404, 'pod_not_found', 'Pod not found');
    // eslint-disable-next-line no-await-in-loop
    if (!(await Pod.exists({ _id: transfer.podId, ownershipFence: generation }))) return fenceLost(transfer);
    // A run that moved the pod and stopped before the end left it the
    // recipient's: this run finishes it, even if the recipient has since
    // started a delete. Only a pod still waiting to move is refused for one.
    if (sameId(pod.createdBy, to)) break;
    if (pod.deletingAt) return fail(409, 'pod_being_deleted', 'This pod is being deleted');
    if (!isListedPodMember(pod, to)) return fail(409, 'recipient_not_eligible', 'You\'re no longer a member of this pod');
    if (!sameId(pod.createdBy, from)) return fail(409, 'owner_changed', 'The pod\'s owner changed since this was offered');
    if (tries >= POD_MOVE_TRIES) throw new AcceptPaused();
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const mirrored = await require('./pgMirrorWrite').mirrorPodOwnerChanged(String(transfer.podId), to, generation);
  // A mirror write that failed leaves the record accepting (carryOut), so the
  // next Accept or the hourly job writes it again: the pod is already the
  // recipient's, so that run goes straight here. Closing it now would leave
  // Postgres's creator wrong until the nightly mirror repair; while Postgres
  // stays down, the handover stays accepting until a write lands.
  if (!mirrored) throw new Error('the pod owner mirror write failed');
  return { mirrored };
};

/**
 * A run that no longer holds the record answers with what the record says
 * now: done by the run that took it over (no second audit, and Activity was
 * that run's to close), still being finished, or ended.
 */
const answerAfterLostLease = async (transfer: Transfer) => {
  const now = await transfers.findById(transfer.id);
  if (now?.status === 'accepted') return { transfer: (await viewsOf([now]))[0] };
  if (now?.status === 'accepting') return fail(409, 'accept_in_progress', 'This handover is still being finished');
  return fail(409, 'transfer_closed', 'This handover has already ended');
};

/**
 * Runs an accepting record to the end. A refusal (the owner changed, someone
 * else installed it, the recipient left a pod, the pod is gone) ends the
 * handover. Any other failure leaves it accepting, lets go of the lease, and
 * rethrows: the recipient's next Accept, or the sweep, carries it on.
 */
const carryOut = async (transfer: Transfer, actorId: unknown) => {
  let result: Record<string, unknown>;
  try {
    result = transfer.kind === 'agent' ? await acceptAgent(transfer) : await acceptPod(transfer);
  } catch (error) {
    if (error instanceof OwnershipTransferError) {
      // Only the run that holds the record ends it: a run that outlived its
      // lease leaves it to the run that took it over.
      const ended = await transfers.finishAccepting(transfer.id, transfer.acceptLease, 'cancelled');
      if (!ended) {
        // This run lost its lease partway, whatever it refused on: another
        // run may have finished it, so the answer is what the record says.
        return answerAfterLostLease(transfer);
      }
      await resolveOfferRow(transfer, 'cancelled');
      await audit('cancel', transfer, actorId, { reason: error.code });
      throw error;
    }
    console.error('[ownership] accept of %s stopped partway; it carries on later:', transfer.id, (error as Error).message);
    // Only the run that holds the record records it as incomplete: a run that
    // outlived its lease leaves the record, and its audit, to the run that
    // took it over. If the release itself fails, this run most likely still
    // holds it.
    let held = true;
    try {
      held = await transfers.releaseAccepting(transfer.id, transfer.acceptLease);
    } catch (releaseError) {
      console.error('[ownership] releasing the accept lease failed:', (releaseError as Error).message);
    }
    // A run that lost its lease answers with what the record says now: the
    // run that took it over may have finished it, or still be working.
    if (!held) return answerAfterLostLease(transfer);
    await audit('accept_incomplete', transfer, actorId);
    if (error instanceof AcceptPaused) {
      if (transfer.kind === 'pod') return fail(409, 'pod_busy', 'This pod is being changed right now. Try again in a moment.');
      return fail(409, 'agent_busy', 'This agent is being changed right now. Try again in a moment.');
    }
    throw error;
  }
  const done = await transfers.finishAccepting(transfer.id, transfer.acceptLease, 'accepted');
  // A run that took every step but lost its lease before this write leaves
  // the record, its audit and the Activity row to the run that holds it.
  if (!done) return answerAfterLostLease(transfer);
  await resolveOfferRow(transfer, 'accepted');
  await audit('accept', transfer, actorId, result);
  return { transfer: (await viewsOf([done]))[0], ...result };
};

export const acceptTransfer = async (input: { actorId: string; id: string }) => {
  if (!validId(input.id)) return fail(404, 'transfer_not_found', 'Handover not found');
  const found = await transfers.findById(input.id);
  if (!found) return fail(404, 'transfer_not_found', 'Handover not found');
  if (!sameId(found.toUserId, input.actorId)) return fail(403, 'not_recipient', 'This handover names someone else');
  let transfer: Transfer | null;
  if (found.status === 'pending') {
    // Past its date on the app's clock: it ends on the database's, or goes on
    // to the claim while that clock still holds it open.
    const open = found.expiresAt.getTime() <= Date.now() ? await expireOrCarryOn(found) : found;
    // Claimed before anything moves, so a second Accept never runs it twice.
    // Accepting still holds the agent or pod.
    transfer = await transfers.claimAccepting(open.id);
  } else if (found.status === 'accepting') {
    // A run that stopped partway: this Accept carries it on, unless another
    // run holds it right now.
    transfer = await transfers.leaseAccepting(found.id, new Date(Date.now() - ACCEPT_LEASE_MS));
    if (!transfer) return fail(409, 'accept_in_progress', 'This handover is still being finished');
  } else {
    // Its card may still be showing if taking it out failed when it ended.
    await resolveOfferRow(found, found.status);
    return fail(409, 'transfer_closed', 'This handover has already ended');
  }
  if (!transfer) {
    // The claim missed: another run holds it, it has ended, or its date has
    // passed on the database's clock, the one the claim reads, whatever the
    // app's says. Still pending means the last: it ends here, on that clock,
    // as a sweep would end it.
    const now: Transfer | null = await transfers.findById(found.id);
    if (now?.status === 'pending') {
      if (await expireOfferPastDate(now)) return fail(409, 'transfer_closed', 'This handover has already ended');
      return missedEnd(now.id);
    }
    return answerAsItStands(now);
  }
  return carryOut(transfer, input.actorId);
};

/**
 * The answer for an offer an end or a claim found no longer open to it, as
 * the record stands now. An Accept claimed in between and still being carried
 * out answers as such: it can fail partway and leave the offer open for a
 * retry, so the card keeps its actions. One that has ended answers
 * `transfer_closed`, and its card is taken out again, since it may still be
 * showing if taking it out failed when the offer ended. One still pending
 * throws: the write missed for a reason the record doesn't show, so nothing
 * has ended, and the answer is a server error the card can try again.
 */
const answerAsItStands = async (now: Transfer | null): Promise<never> => {
  if (now?.status === 'accepting') return fail(409, 'accept_in_progress', 'This handover was accepted and is still being finished');
  if (now?.status === 'pending') throw new Error('The handover is still open after a write that should have ended it');
  if (now) await resolveOfferRow(now, now.status);
  return fail(409, 'transfer_closed', 'This handover has already ended');
};

/**
 * A decline, cancel or expiry whose write missed: answered as the record
 * stands on a second look (answerAsItStands). A second look that fails
 * throws, so the answer is a server error the card can try again, never
 * "ended".
 */
const missedEnd = async (id: string): Promise<never> => answerAsItStands(await transfers.findById(id));

export const declineTransfer = async (input: { actorId: string; id: string }) => {
  const transfer = await loadPending(input.id);
  if (!sameId(transfer.toUserId, input.actorId)) return fail(403, 'not_recipient', 'This handover names someone else');
  if (!(await endTransfer(transfer, 'declined', input.actorId))) return missedEnd(transfer.id);
  return { ended: 'declined' };
};

/**
 * A pod's pending offer ends when the pod is deleted, and its card is taken
 * out. (Every other handover card stays through a pod delete: an agent's offer
 * is shown in one of its pods but doesn't need it.) An offer already accepted
 * is left to its run, which finds the pod gone.
 */
export const endOfferForDeletedPod = async (podId: unknown): Promise<void> => {
  if (!transfers.isAvailable()) return;
  const open: Transfer | null = await transfers.findOpen(podTargetKey(podId));
  if (!open || open.status !== 'pending') return;
  const ended = await transfers.transition(open.id, ['pending'], 'cancelled');
  if (!ended) return;
  await resolveOfferRow(open, 'cancelled');
  await audit('cancel', open, null, { reason: 'pod_deleted' });
};

export const cancelTransfer = async (input: { actorId: string; id: string }) => {
  const transfer = await loadPending(input.id);
  const mayCancel = sameId(transfer.fromUserId, input.actorId) || sameId(transfer.startedBy, input.actorId)
    || await isAdmin(input.actorId);
  if (!mayCancel) return fail(403, 'not_owner', 'Only the person who offered it can take it back');
  if (!(await endTransfer(transfer, 'cancelled', input.actorId))) return missedEnd(transfer.id);
  return { ended: 'cancelled' };
};

/**
 * Offers with no Activity row after the grace: the row is written again, and
 * the offer ends if that fails too (so a deleted creator's pod is offered again
 * next round, and an owner can offer again).
 */
/**
 * A card whose offer has ended, left open because taking it out failed when
 * the offer ended, is taken out here. A card whose record can't be read stays:
 * the offer may still stand.
 */
const CARD_PAGE = 500;
const closeCardsOfEndedOffers = async (): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AttentionItem = require('../models/AttentionItem');
  // Every open card is read, a page at a time in id order, so cards that stay
  // open (live offers, unreadable records) never hide an ended offer's card
  // behind them.
  const seen = new Set<string>();
  let after: unknown = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const page: Array<{ _id: unknown; source?: { id?: string } }> = await AttentionItem.find({
      'source.type': 'ownership_transfer',
      status: 'open',
      ...(after ? { _id: { $gt: after } } : {}),
    }).select('_id source.id').sort({ _id: 1 }).limit(CARD_PAGE).lean();
    for (const card of page) {
      const id = String(card.source?.id || '');
      if (id && !seen.has(id)) {
        seen.add(id);
        try {
          // eslint-disable-next-line no-await-in-loop
          const transfer: Transfer | null = validId(id) ? await transfers.findById(id) : null;
          // eslint-disable-next-line no-await-in-loop
          if (transfer && !['pending', 'accepting'].includes(transfer.status)) await resolveOfferRow(transfer, transfer.status);
        } catch (error) {
          console.error('[ownership] reading offer=%s failed; its card stays:', id, (error as Error).message);
        }
      }
    }
    if (page.length < CARD_PAGE) break;
    after = page[page.length - 1]._id;
  }
};

const finishUnshownOffers = async (now: Date): Promise<void> => {
  // An offer past its date isn't shown: its expiry ends it, and one whose
  // expiry write failed this pass stays pending for the next pass to end.
  const unshown: Transfer[] = await transfers.listUnshown(new Date(now.getTime() - NOTICE_GRACE_MS), undefined, now);
  for (const listed of unshown) {
    // Read again just before its card: an offer that ended, or whose date
    // passed while an earlier card was written, is left to its expiry, so no
    // one gets a card they could only be refused on.
    let transfer: Transfer | null;
    try {
      // eslint-disable-next-line no-await-in-loop
      transfer = await transfers.findById(listed.id);
    } catch (error) {
      console.error('[ownership] reading offer=%s again failed; the next pass tries again:', listed.id, (error as Error).message);
      // eslint-disable-next-line no-continue
      continue;
    }
    if (!transfer || transfer.status !== 'pending'
      || new Date(transfer.expiresAt).getTime() <= Math.max(now.getTime(), Date.now())) {
      // eslint-disable-next-line no-continue
      continue;
    }
    try {
      // Tried now, so an offer that fails again goes behind the rest next pass.
      // eslint-disable-next-line no-await-in-loop
      await transfers.noteNoticeAttempt(transfer.id);
    } catch (error) {
      console.error('[ownership] noting the try at offer=%s failed:', transfer.id, (error as Error).message);
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await writeOffer(transfer);
    } catch (error) {
      // An offer whose row an earlier pass wrote (only its stamp failed) was
      // delivered: it stays open, and is stamped now. It ends only once its row
      // is confirmed absent; a look that fails leaves it for the next pass.
      let shown: boolean;
      try {
        // eslint-disable-next-line no-await-in-loop, @typescript-eslint/no-require-imports, global-require
        shown = Boolean(await require('../models/AttentionItem').exists({
          recipientUserId: transfer.toUserId, 'source.type': 'ownership_transfer', 'source.id': String(transfer.id),
        }));
      } catch (lookError) {
        console.error('[ownership] offer=%s: no row written and none found; the next pass tries again:',
          transfer.id, (lookError as Error).message);
        // eslint-disable-next-line no-continue
        continue;
      }
      if (shown) {
        // eslint-disable-next-line no-await-in-loop
        await stampShown(transfer);
        // eslint-disable-next-line no-continue
        continue;
      }
      console.error('[ownership] offer=%s still has no row; ending it:', transfer.id, (error as Error).message);
      try {
        // eslint-disable-next-line no-await-in-loop
        const ended = await transfers.transition(transfer.id, ['pending'], 'cancelled');
        if (ended) {
          // eslint-disable-next-line no-await-in-loop
          await resolveOfferRow(transfer, 'cancelled');
          // eslint-disable-next-line no-await-in-loop
          await audit('cancel', transfer, null, { reason: 'offer_not_shown' });
        }
      } catch (endError) {
        console.error('[ownership] ending offer=%s failed; the next pass tries again:', transfer.id, (endError as Error).message);
      }
      // eslint-disable-next-line no-continue
      continue;
    }
    // The row is written: a failed stamp leaves the offer open, and the next
    // pass writes the same row again and stamps it.
    // eslint-disable-next-line no-await-in-loop
    await stampShown(transfer);
  }
};

/** Accepts that stopped partway, carried on once their lease is over. */
const finishStalledAccepts = async (now: Date): Promise<void> => {
  const staleBefore = new Date(now.getTime() - ACCEPT_LEASE_MS);
  const stalled: Transfer[] = await transfers.listStalledAccepting(staleBefore);
  for (const transfer of stalled) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const leased = await transfers.leaseAccepting(transfer.id, staleBefore);
      // eslint-disable-next-line no-await-in-loop
      if (leased) await carryOut(leased, null);
    } catch (error) {
      console.error('[ownership] carrying on accept=%s failed:', transfer.id, (error as Error).message);
    }
  }
};

/**
 * The scheduler's pass: ends every pending handover past its date, writes the
 * Activity row of an offer that has none (or ends it), and carries on accepts
 * that stopped partway. Returns how many expired.
 */
export const expireTransfers = async (now = new Date()): Promise<number> => {
  // Each expiry, and each pass after them, fails on its own: one write that
  // fails is retried next pass and holds none of the rest back. Counts only
  // the offers that did end.
  let expired = 0;
  let due: Transfer[] = [];
  try {
    due = await transfers.listDue(now);
  } catch (error) {
    console.error('[ownership] listing due offers failed:', (error as Error).message);
  }
  for (const transfer of due) {
    try {
      // eslint-disable-next-line no-await-in-loop
      if (await endTransfer(transfer, 'expired', null)) expired += 1;
    } catch (error) {
      console.error('[ownership] expiring offer=%s failed; the next pass tries again:', transfer.id, (error as Error).message);
    }
  }
  for (const pass of [finishUnshownOffers, finishStalledAccepts, closeCardsOfEndedOffers]) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await pass(now);
    } catch (error) {
      console.error('[ownership] sweep pass failed:', (error as Error).message);
    }
  }
  return expired;
};

// ---------------------------------------------------------------------------
// Reads

/** The person's pending handovers: offered to them, and offered by them. */
export const listTransfers = async (userId: string) => {
  const { incoming, outgoing } = await transfers.listOpenFor(String(userId), new Date());
  return { incoming: await viewsOf(incoming, userId), outgoing: await viewsOf(outgoing, userId) };
};

/**
 * Who the owner can hand this to: people in every pod it's installed in (for an
 * agent), or the pod's other members (for a pod). Also says why it can't move,
 * and the handover already waiting, if any. An instance admin reads an agent's
 * options under the rule that lets them start it (the owner is away), marked
 * `asAdmin`.
 */
export const transferOptions = async (input: {
  actorId: string; kind: 'agent' | 'pod'; agentName?: string; instanceId?: string; podId?: string;
}) => {
  let memberIds: string[] = [];
  let ownerId: string | null = null;
  let blocked: string | null = null;
  let targetKey: string;
  let asAdmin = false;
  if (input.kind === 'agent') {
    const ctx = await agentContext(String(input.agentName || ''), String(input.instanceId || 'default'));
    ownerId = ctx.ownerId;
    if (!sameId(input.actorId, ownerId)) {
      asAdmin = Boolean(ownerId) && await isAdmin(input.actorId) && await ownerAwayFrom(ctx.podRows, ownerId);
      if (!asAdmin) return fail(403, 'not_owner', 'Only the agent\'s owner can hand it over');
    }
    targetKey = agentTargetKey(ctx.name, ctx.instance);
    if (otherInstallers(ctx.bot, ctx.podRows, String(ownerId)).length) blocked = 'another_installer';
    else if (!ctx.podRows.length) blocked = 'agent_in_no_pod';
    const pods = await agentPods(ctx.podRows);
    // The owner must see every pod. An admin is let through, as for an
    // admin's start: an admin can view every pod, so the check would always
    // pass for them.
    if (!asAdmin && !(await ownerSeesEveryPod(input.actorId, pods))) {
      // No candidates at all: who could receive it depends on a pod the owner
      // can't see. Another installer stays the reason shown: it's the one the
      // owner can act on first.
      blocked = blocked || 'owner_not_in_every_pod';
    } else {
      const sets = pods.map((pod) => new Set((pod.members || [])
        .map((member) => String((member as { _id?: unknown })?._id || member))));
      memberIds = sets.length ? [...sets[0]].filter((id) => sets.every((set: Set<string>) => set.has(id))) : [];
    }
  } else {
    if (!validId(input.podId)) return fail(404, 'pod_not_found', 'Pod not found');
    const pod = await Pod.findById(input.podId).select('_id type createdBy members').lean();
    if (!pod) return fail(404, 'pod_not_found', 'Pod not found');
    ownerId = String(pod.createdBy || '');
    if (!sameId(input.actorId, ownerId)) return fail(403, 'not_owner', 'Only the pod\'s owner can hand it over');
    // The candidates are the pod's members: a creator who has left the pod
    // doesn't get its member list.
    if (!(await DMService.canViewPod(input.actorId, pod))) return fail(403, 'not_member', 'You\'re not in this pod');
    if (UNOWNED_POD_TYPES.has(String(pod.type || ''))) blocked = 'pod_not_transferable';
    targetKey = podTargetKey(pod._id);
    memberIds = (pod.members || []).map((member: unknown) => String((member as { _id?: unknown })?._id || member));
  }
  const people = await User.find({
    _id: { $in: memberIds.filter((id) => id !== ownerId && validId(id)) },
    isBot: { $ne: true },
    banned: { $ne: true },
    accountDeletionRequestedAt: { $exists: false },
  }).select('_id username displayName').lean();
  await expireIfDue(targetKey);
  const waiting = await transfers.findOpen(targetKey);
  return {
    candidates: people.map((person: { _id: unknown; username?: string }) => ({
      id: String(person._id), name: nameOf(person), username: person.username,
    })),
    ...(blocked ? { blocked } : {}),
    pending: waiting ? (await viewsOf([waiting], input.actorId))[0] : null,
    ...(asAdmin ? { asAdmin: true } : {}),
  };
};

// ---------------------------------------------------------------------------
// Admin: retire an agent whose owner is gone, with nobody to hand it to

/** An agent held against a handover: the fence generation this hold stamped. */
export type AgentHold = {
  bot: { _id: unknown; botMetadata?: { ownerUserId?: unknown } }; name: string; instance: string;
  generation: number; ours: { _id: unknown; ownershipFence: number };
};

/**
 * Holds the agent while `run` ends its access, and only if its owner is still
 * the one on the record the caller read. The generation is above every
 * handover run already under way, so none of them can move the agent once
 * this lands, and a later one can't start moving it while the hold lasts.
 * Clearing the binding and ending the keys of an agent that changed hands in
 * between would cut off its new owner. Shared by an admin's retirement and an
 * owner's delete (agentDeletionService).
 */
export const withAgentHeld = async <T>(
  { bot, name, instance }: Pick<AgentHold, 'bot' | 'name' | 'instance'>,
  run: (hold: AgentHold) => Promise<T>,
): Promise<T> => {
  const generation = await transfers.nextGeneration();
  // The owner on record as read (none, for an agent whose only installer
  // stands in as its owner).
  const sameOwner = bot.botMetadata?.ownerUserId
    ? { 'botMetadata.ownerUserId': String(bot.botMetadata.ownerUserId) }
    : { 'botMetadata.ownerUserId': { $in: [null] } };
  const held = await User.updateOne(
    { _id: bot._id, ...sameOwner, ownershipFence: { $not: { $gt: generation } } },
    { $set: { ownershipFence: generation, retiringUntil: new Date(Date.now() + RETIRE_HOLD_MS) } },
    { timestamps: false },
  );
  if (!held.matchedCount) {
    if (await User.exists({ _id: bot._id, ...sameOwner })) {
      return fail(409, 'accept_in_progress', 'Someone is accepting this agent right now');
    }
    return fail(409, 'owner_changed', 'This agent\'s owner changed in the meantime');
  }
  const ours = { _id: bot._id, ownershipFence: generation };
  try {
    return await run({
      bot, name, instance, generation, ours,
    });
  } finally {
    await User.updateOne(ours, { $unset: { retiringUntil: 1 } }, { timestamps: false }).catch((error: Error) => {
      console.error('[ownership] ending the hold on an agent failed; it runs out on its own:', error.message);
    });
  }
};

/**
 * Releases a held agent's computer and ends its keys. `mayEnd` is the
 * caller's own check that they should still end (it throws if not), made
 * before the binding goes and again once the keys are read.
 */
export const endHeldAgentAccess = async (hold: AgentHold, mayEnd?: () => Promise<void>): Promise<void> => {
  const {
    bot, name, instance, generation, ours,
  } = hold;
  await mayEnd?.();
  await User.updateOne(ours, { $set: RELEASED_BINDING });
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const tokens = require('../routes/registry/tokens');
  // The keys are read, then the hold is checked, then exactly those keys
  // end. Past the hold, a handover may move the agent and its new owner may
  // make keys; a hold that still stands after the read means no handover
  // had stamped by then, so every key read is the last owner's. However
  // long the revoke then waits, a key made after the read is never ended.
  const read = await tokens.readIdentityTokens(name, instance);
  if (!(await User.exists({ ...ours, retiringUntil: { $gt: new Date() } }))) {
    return fail(409, 'retire_interrupted', 'Stopping this agent took too long, so its keys were left alone. Try again.');
  }
  await mayEnd?.();
  await tokens.revokeIdentityTokensRead(read);
  // Its sockets drop only while it is still held by this run: a new owner's
  // connection is left alone.
  if (await User.exists(ours)) tokens.disconnectIdentity(name, instance);
  // A handover that stopped between marking the profiles and clearing them,
  // and was then refused (this hold raised the fence past it), would leave
  // them refused for good. This clears through its own generation, and only
  // while the agent is still held by this run.
  if (await User.exists(ours)) await stampAgentProfiles(bot._id, name, instance, 'handoverClearedThrough', generation);
  return undefined;
};

/**
 * An agent whose owner is gone stops running: the binding is released and
 * every runtime credential revoked. Its identity, memory, memberships and
 * history stay, and it can still change hands later. With no owner on record,
 * every person who installed it must be gone: a shared identity whose owner is
 * unknown is refused, so nobody's running copy loses its credentials.
 */
export const retireOrphanedAgent = async (input: { actorId: string; agentName: string; instanceId?: string }) => {
  if (!(await isAdmin(input.actorId))) return fail(403, 'admin_only', 'Only an instance admin can retire an agent');
  const {
    name, instance, bot, podRows, ownerId,
  } = await agentContext(input.agentName, input.instanceId || 'default');
  if (ownerId && !(await personGone(ownerId))) return fail(409, 'owner_present', 'This agent\'s owner is still here');
  if (!ownerId) {
    const installers = installersOf(bot, podRows);
    const gone = await Promise.all(installers.map((id) => personGone(id)));
    if (gone.some((isGone) => !isGone)) {
      return fail(409, 'owner_unknown', 'This agent has no owner on record, and someone who installed it is still here');
    }
  }
  await withAgentHeld({ bot, name, instance }, endHeldAgentAccess);
  try {
    await recordAudit({
      action: 'ownership.agent.retire',
      target: String(bot._id),
      userId: input.actorId,
      detail: JSON.stringify({ agent: String(bot._id), owner: ownerId ? String(ownerId) : null }),
    });
  } catch (error) {
    console.error('[ownership] audit write failed for retire:', (error as Error).message);
  }
  return { retired: true, agentName: name, instanceId: instance };
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = {
  OwnershipTransferError,
  ACCEPT_LEASE_MS,
  NOTICE_GRACE_MS,
  startAgentTransfer,
  startPodTransfer,
  offerOrphanedPods,
  acceptTransfer,
  declineTransfer,
  cancelTransfer,
  endOfferForDeletedPod,
  expireTransfers,
  expireOfferPastDate,
  listTransfers,
  transferOptions,
  retireOrphanedAgent,
  settleNewAgentProfiles,
  agentContext,
  withAgentHeld,
  endHeldAgentAccess,
};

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
 *   - `installedBy` on the old owner's pod rows (not DMs, not uninstalled), so
 *     a hosted agent's turns count against the new owner from then on;
 *   - the runtime endpoint and keys on its pod rows are cleared (webhook URL
 *     and secret, provider keys, skill env), so no event goes on to the old
 *     owner's endpoint and the new owner never sees their secrets;
 *   - every DM row of the agent ends (the old owner's and anyone else's), and
 *     it leaves its admin channels, so the new owner's runtime reads none of
 *     those conversations. A pause wouldn't hold: resuming the agent resumes
 *     its DM rows. A hosted agent's room reopens when its person uses it;
 *   - the BYO binding is released and every runtime credential revoked: an
 *     agent that ran on the old owner's computer stays offline until the new
 *     owner connects it, so the old owner's machine never runs turns in the
 *     new owner's name, and the reverse;
 *   - every grant the old owner made the agent hold ends.
 * A shared identity (rows another person installed) is refused, and so is a
 * recipient who isn't in every pod the agent is installed in: the new owner's
 * runtime would otherwise read pods they aren't a member of.
 *
 * What moves when a POD is accepted: `createdBy`, compare-and-set on the old
 * creator, with the recipient still a member, mirrored to Postgres. DM pods and
 * agent admin channels have no owner to hand over.
 *
 * Only a person's own session can start, answer or take back a handover: an
 * agent holding a user token is refused at the route.
 *
 * Every step writes one AuditLog row (ids and counts only).
 */
import OwnershipTransfer, {
  OWNERSHIP_TRANSFER_TTL_MS, agentTargetKey, podTargetKey,
  type IOwnershipTransfer, type OwnershipTransferStarter,
} from '../models/OwnershipTransfer';
import { textRef } from './attentionText';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AuditLog = require('../models/AuditLog');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isListedPodMember } = require('../utils/isPodMember');

const DM_TYPES: Set<string> = AgentIdentityService.DM_POD_TYPES_GUARD;
/** Pods with no owner to hand over: DMs, and an agent's admin channel. */
const UNOWNED_POD_TYPES: Set<string> = new Set([...DM_TYPES, 'agent-admin']);
const IDENTITY_COLLATION = { locale: 'en', strength: 2 };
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

/** No account, or one with a deletion request. */
const personGone = async (userId: unknown): Promise<boolean> => {
  if (!validId(userId)) return true;
  const user = await User.findById(userId).select('_id accountDeletionRequestedAt').lean();
  return !user || Boolean(user.accountDeletionRequestedAt);
};

const isAdmin = async (userId: unknown): Promise<boolean> => {
  if (!validId(userId)) return false;
  const user = await User.findById(userId).select('role').lean();
  return user?.role === 'admin';
};

/** A person (not an agent) with a live account. */
const livePerson = async (userId: unknown) => {
  if (!validId(userId)) return null;
  const user = await User.findById(userId).select('_id username displayName isBot accountDeletionRequestedAt').lean();
  if (!user || user.isBot || user.accountDeletionRequestedAt) return null;
  return user;
};

const audit = async (action: string, transfer: IOwnershipTransfer, userId: unknown, extra: Record<string, unknown> = {}) => {
  try {
    await AuditLog.create({
      action: `ownership.transfer.${action}`,
      target: String(transfer._id),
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

interface AgentRow { _id: unknown; podId: unknown; installedBy?: unknown; status: string; podType?: string }

const loadAgent = async (agentName: string, instanceId: string) => {
  const type = AgentIdentityService.resolveAgentType(agentName);
  const username = AgentIdentityService.buildAgentUsername(type, instanceId);
  return User.findOne({ username, isBot: true }).select('_id username botMetadata').lean();
};

/** The identity's rows that aren't uninstalled, each with its pod's type. */
const agentRows = async (agentName: string, instanceId: string): Promise<AgentRow[]> => {
  const rows = await AgentInstallation.find({
    agentName: { $in: AgentIdentityService.identityNames(agentName) },
    instanceId,
    status: { $ne: 'uninstalled' },
  }).collation(IDENTITY_COLLATION).select('_id podId installedBy status').lean() as AgentRow[];
  const pods = await Pod.find({ _id: { $in: rows.map((row) => row.podId) } }).select('_id type').lean();
  const typeOf = new Map<string, string>(pods.map((pod: { _id: unknown; type?: string }) => [String(pod._id), String(pod.type || '')]));
  return rows.map((row) => ({ ...row, podType: typeOf.get(String(row.podId)) }));
};

const isDmRow = (row: AgentRow): boolean => DM_TYPES.has(String(row.podType || ''));

/** The owner on the bot's record, else the one person who installed it in a pod. */
const agentOwner = (bot: { _id: unknown; botMetadata?: { ownerUserId?: unknown } }, podRows: AgentRow[]): string | null => {
  if (bot.botMetadata?.ownerUserId) return String(bot.botMetadata.ownerUserId);
  const installers = new Set(podRows.map((row) => String(row.installedBy || '')).filter((id) => id && id !== String(bot._id)));
  return installers.size === 1 ? [...installers][0] : null;
};

/** Pod rows a person other than the owner installed: a shared identity. */
const otherInstallers = (bot: { _id: unknown }, podRows: AgentRow[], ownerId: string): AgentRow[] => (
  podRows.filter((row) => !sameId(row.installedBy, ownerId) && !sameId(row.installedBy, bot._id))
);

/** The pods the agent is installed in that `userId` isn't a member of. */
const podsWithout = async (podRows: AgentRow[], userId: unknown): Promise<string[]> => {
  const ids = [...new Set(podRows.map((row) => String(row.podId)))];
  const pods = await Pod.find({ _id: { $in: ids } }).select('_id members').lean();
  return pods.filter((pod: unknown) => !isListedPodMember(pod, userId)).map((pod: { _id: unknown }) => String(pod._id));
};

const agentContext = async (agentName: string, instanceId: string) => {
  const name = String(agentName || '').trim().toLowerCase();
  const instance = String(instanceId || 'default').trim().toLowerCase() || 'default';
  if (!name) fail(400, 'invalid_request', 'agentName is required');
  const bot = await loadAgent(name, instance);
  if (!bot) fail(404, 'agent_not_found', 'Agent not found');
  const rows = await agentRows(name, instance);
  const podRows = rows.filter((row) => !isDmRow(row));
  return { name, instance, bot, rows, podRows, ownerId: agentOwner(bot, podRows) };
};

const agentLabel = (bot: { username?: string; botMetadata?: { displayName?: string; agentName?: string } }): string => (
  String(bot.botMetadata?.displayName?.trim() || bot.username || bot.botMetadata?.agentName || 'agent')
);

// ---------------------------------------------------------------------------
// Views

const view = (transfer: IOwnershipTransfer, names: Map<string, string>, labels: Map<string, string>) => ({
  id: String(transfer._id),
  kind: transfer.kind,
  status: transfer.status,
  ...(transfer.kind === 'agent' ? {
    agentName: transfer.agentName,
    instanceId: transfer.instanceId,
    agentLabel: labels.get(`agent:${String(transfer.agentUserId)}`) || transfer.agentName,
  } : {}),
  ...(transfer.podId ? { podId: String(transfer.podId), podName: labels.get(`pod:${String(transfer.podId)}`) || '' } : {}),
  from: { id: String(transfer.fromUserId), name: names.get(String(transfer.fromUserId)) || '' },
  to: { id: String(transfer.toUserId), name: names.get(String(transfer.toUserId)) || '' },
  starter: transfer.starter,
  expiresAt: transfer.expiresAt,
});

const viewsOf = async (transfers: IOwnershipTransfer[]) => {
  const userIds = [...new Set(transfers.flatMap((t) => [String(t.fromUserId), String(t.toUserId)]))];
  const users = await User.find({ _id: { $in: userIds } }).select('_id username displayName').lean();
  const names = new Map<string, string>(users.map((user: { _id: unknown; username?: string; displayName?: string }) => [
    String(user._id), nameOf(user),
  ]));
  const agentIds = transfers.map((t) => t.agentUserId).filter(Boolean);
  const bots = agentIds.length ? await User.find({ _id: { $in: agentIds } }).select('_id username botMetadata').lean() : [];
  const podIds = transfers.map((t) => t.podId).filter(Boolean);
  const pods = podIds.length ? await Pod.find({ _id: { $in: podIds } }).select('_id name').lean() : [];
  const labels = new Map<string, string>([
    ...bots.map((bot: { _id: unknown; username?: string; botMetadata?: { displayName?: string; agentName?: string } }) => (
      [`agent:${String(bot._id)}`, agentLabel(bot)] as [string, string])),
    ...pods.map((pod: { _id: unknown; name?: string }) => [`pod:${String(pod._id)}`, String(pod.name || '')] as [string, string]),
  ]);
  return transfers.map((transfer) => view(transfer, names, labels));
};

// ---------------------------------------------------------------------------
// Start

const createPending = async (fields: Record<string, unknown>): Promise<IOwnershipTransfer> => {
  try {
    return await OwnershipTransfer.create({
      ...fields, status: 'pending', expiresAt: new Date(Date.now() + OWNERSHIP_TRANSFER_TTL_MS),
    });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      return fail(409, 'transfer_pending', 'A handover is already waiting on someone');
    }
    throw error;
  }
};

/**
 * The offer couldn't be shown to the person it names, so the record ends
 * rather than blocking the agent or pod for a week with nothing to answer.
 * Rethrows the failure.
 */
const undoOffer = async (transfer: IOwnershipTransfer, error: unknown, actorId: unknown): Promise<never> => {
  try {
    await OwnershipTransfer.updateOne(
      { _id: transfer._id, status: 'pending' },
      { $set: { status: 'cancelled', endedAt: new Date() } },
    );
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('./attentionItemService').resolveActioned('ownership_transfer', transfer._id);
  } catch (undoError) {
    console.error('[ownership] ending an offer that failed to show:', (undoError as Error).message);
  }
  await audit('cancel', transfer, actorId, { reason: 'offer_failed' });
  throw error;
};

/** A pending record past its date ends here, so it never blocks a new one. */
const expireIfDue = async (targetKey: string): Promise<void> => {
  const due = await OwnershipTransfer.find({ targetKey, status: 'pending', expiresAt: { $lte: new Date() } });
  for (const transfer of due) {
    // eslint-disable-next-line no-await-in-loop
    await endTransfer(transfer, 'expired', null);
  }
};

const offerAgent = async (transfer: IOwnershipTransfer, fromName: string, label: string) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { recordOwnershipOffer } = require('./attentionItemService');
  await recordOwnershipOffer({
    recipientUserId: transfer.toUserId,
    podId: transfer.noticePodId,
    transferId: transfer._id,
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

const offerPod = async (transfer: IOwnershipTransfer, fromName: string, podName: string, orphaned: boolean) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { recordOwnershipOffer } = require('./attentionItemService');
  await recordOwnershipOffer({
    recipientUserId: transfer.toUserId,
    podId: transfer.podId,
    transferId: transfer._id,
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

export const startAgentTransfer = async (input: {
  actorId: string; agentName: string; instanceId?: string; toUserId: string;
}) => {
  const { name, instance, bot, podRows, ownerId } = await agentContext(input.agentName, input.instanceId || 'default');
  if (!ownerId) return fail(409, 'no_owner', 'This agent has no owner on record');
  let starter: OwnershipTransferStarter = 'owner';
  if (!sameId(input.actorId, ownerId)) {
    const ownerAway = await personGone(ownerId) || (await podsWithout(podRows, ownerId)).length === podRows.length;
    if (!(await isAdmin(input.actorId)) || !ownerAway) return fail(403, 'not_owner', 'Only the agent\'s owner can hand it over');
    starter = 'admin';
  }
  if (otherInstallers(bot, podRows, ownerId).length) {
    return fail(409, 'another_installer', 'Someone else installed this agent too, so it can\'t change hands');
  }
  if (!podRows.length) return fail(409, 'agent_in_no_pod', 'This agent isn\'t in a pod');
  const recipient = await livePerson(input.toUserId);
  if (!recipient || sameId(recipient._id, ownerId)) return fail(400, 'recipient_not_eligible', 'Choose another person');
  const missing = await podsWithout(podRows, recipient._id);
  if (missing.length) {
    return fail(409, 'recipient_not_in_every_pod', 'They need to be in every pod this agent is in', { pods: missing.length });
  }
  const targetKey = agentTargetKey(name, instance);
  await expireIfDue(targetKey);
  const transfer = await createPending({
    kind: 'agent', targetKey, agentName: name, instanceId: instance, agentUserId: bot._id,
    fromUserId: ownerId, toUserId: recipient._id, startedBy: input.actorId, starter,
    noticePodId: podRows[0].podId,
  });
  try {
    const owner = await User.findById(ownerId).select('username displayName').lean();
    await offerAgent(transfer, nameOf(owner) || 'Someone', agentLabel(bot));
  } catch (error) {
    await undoOffer(transfer, error, input.actorId);
  }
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
    const creator = validId(creatorId) ? await User.findById(creatorId).select('username displayName').lean() : null;
    await offerPod(transfer, nameOf(creator) || 'Someone', String(pod.name || ''), false);
  } catch (error) {
    await undoOffer(transfer, error, input.actorId);
  }
  await audit('start', transfer, input.actorId);
  return (await viewsOf([transfer]))[0];
};

/**
 * Account deletion: each pod the person created is offered to the
 * earliest-joined person still in it, who must accept. A pod with nobody to
 * offer it to waits for an instance admin. Run after the person is pulled from
 * the pods' members; safe to run again (a pending offer is left as it is). An
 * offer that fails to show ends, so a later round offers that pod again, and
 * the other pods still go out.
 */
export const offerOrphanedPods = async (userId: string): Promise<number> => {
  const pods = await Pod.find({ createdBy: userId, type: { $nin: [...UNOWNED_POD_TYPES] } })
    .select('_id name members').lean();
  let offered = 0;
  for (const pod of pods) {
    const targetKey = podTargetKey(pod._id);
    // eslint-disable-next-line no-await-in-loop
    await expireIfDue(targetKey);
    // eslint-disable-next-line no-await-in-loop
    if (await OwnershipTransfer.exists({ targetKey, status: 'pending' })) continue;
    const memberIds = (pod.members || []).map((member: unknown) => String((member as { _id?: unknown })?._id || member));
    // eslint-disable-next-line no-await-in-loop
    const people = await User.find({ _id: { $in: memberIds }, isBot: { $ne: true } })
      .select('_id accountDeletionRequestedAt').lean();
    const live = new Set(people.filter((p: { accountDeletionRequestedAt?: unknown }) => !p.accountDeletionRequestedAt)
      .map((p: { _id: unknown }) => String(p._id)));
    // Pod.members grows by appending on join, so its order is join order.
    const heir = memberIds.find((id: string) => id !== String(userId) && live.has(id));
    if (!heir) continue;
    let transfer: IOwnershipTransfer;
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

const endTransfer = async (
  transfer: IOwnershipTransfer, status: 'declined' | 'cancelled' | 'expired', actorId: unknown,
): Promise<boolean> => {
  const ended = await OwnershipTransfer.updateOne(
    { _id: transfer._id, status: 'pending' },
    { $set: { status, endedAt: new Date() } },
  );
  if (!ended.modifiedCount) return false;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  await require('./attentionItemService').resolveActioned('ownership_transfer', transfer._id);
  await audit(status === 'declined' ? 'decline' : status === 'cancelled' ? 'cancel' : 'expire', transfer, actorId);
  return true;
};

const loadPending = async (id: string): Promise<IOwnershipTransfer> => {
  if (!validId(id)) return fail(404, 'transfer_not_found', 'Handover not found');
  const transfer = await OwnershipTransfer.findById(id);
  if (!transfer) return fail(404, 'transfer_not_found', 'Handover not found');
  if (transfer.status !== 'pending') return fail(409, 'transfer_closed', 'This handover has already ended');
  if (transfer.expiresAt.getTime() <= Date.now()) {
    await endTransfer(transfer, 'expired', null);
    return fail(409, 'transfer_closed', 'This handover has already ended');
  }
  return transfer;
};

const acceptAgent = async (transfer: IOwnershipTransfer) => {
  const { bot, rows, podRows, ownerId } = await agentContext(String(transfer.agentName), String(transfer.instanceId));
  const from = String(transfer.fromUserId);
  const to = String(transfer.toUserId);
  if (!sameId(ownerId, from)) return fail(409, 'owner_changed', 'The agent\'s owner changed since this was offered');
  if (otherInstallers(bot, podRows, from).length) {
    return fail(409, 'another_installer', 'Someone else installed this agent too, so it can\'t change hands');
  }
  const missing = await podsWithout(podRows, to);
  if (missing.length) {
    return fail(409, 'recipient_not_in_every_pod', 'You need to be in every pod this agent is in', { pods: missing.length });
  }
  // The owner on record moves first, compare-and-set, so two accepts (or an
  // accept racing another change of owner) move it once.
  const moved = await User.updateOne(
    {
      _id: bot._id,
      $or: [
        { 'botMetadata.ownerUserId': from },
        ...(bot.botMetadata?.ownerUserId ? [] : [{ 'botMetadata.ownerUserId': { $in: [null] } }]),
      ],
    },
    {
      $set: {
        'botMetadata.ownerUserId': to,
        // The BYO binding never moves (see the header).
        'botMetadata.machineId': null,
        'botMetadata.requestedMachineId': null,
        removedMachine: null,
        lastTurn: null,
      },
    },
  );
  if (!moved.modifiedCount) return fail(409, 'owner_changed', 'The agent\'s owner changed since this was offered');
  // From here the agent is the recipient's. The last owner's credentials and
  // connector grants end first, so a step that fails later never leaves their
  // runtime able to act for it. A failure is marked `ownerMoved`, and
  // acceptTransfer keeps the handover accepted (see there).
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('../routes/registry/tokens').revokeEveryIdentityToken(String(transfer.agentName), String(transfer.instanceId));
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const grantsEnded = await require('./roomGrantService').endOwnerGrantsToAgent({ ownerId: from, agentUserId: String(bot._id) });
    // The old owner's endpoint and keys stay theirs, on every pod row,
    // including the ones the agent added itself.
    const configCleared = podRows.length ? (await AgentInstallation.updateMany(
      { _id: { $in: podRows.map((row) => row._id) }, $or: HOLDS_OWNER_RUNTIME_SECRET },
      { $unset: OWNER_RUNTIME_SECRETS },
    )).modifiedCount : 0;
    const ownRows = podRows.filter((row) => sameId(row.installedBy, from)).map((row) => row._id);
    const rewritten = ownRows.length
      ? (await AgentInstallation.updateMany({ _id: { $in: ownRows } }, { $set: { installedBy: to } })).modifiedCount : 0;
    const dms = await handOverDms(bot._id, rows.filter((row) => isDmRow(row)), from, to);
    const adminPodsLeft = await leaveAdminChannels(bot._id);
    return {
      rowsRewritten: rewritten, configCleared, ...dms, adminPodsLeft, grantsEnded, bindingReleased: true,
    };
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { ownerMoved: true });
  }
};

/**
 * The agent leaves every admin channel it's in. Runtime auth lets it read any
 * `agent-admin` pod it's a member of, and the "Admin: <agent>" channel is found
 * by its name and the agent's membership, so it would otherwise merge the new
 * owner into the last owner's channel. The next one is made fresh; the old one
 * stays with its people as history.
 */
/** Takes the agent out of these pods, in Mongo (what runtime auth reads) and,
 * best effort, the Postgres mirror. */
const leavePods = async (agentUserId: unknown, podIds: unknown[]): Promise<number> => {
  if (!podIds.length) return 0;
  const left = await Pod.updateMany({ _id: { $in: podIds } }, { $pull: { members: agentUserId } });
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const PGPod = require('../models/pg/Pod');
    if (process.env.PG_HOST && PGPod?.removeMember) {
      await Promise.all(podIds.map((podId) => PGPod.removeMember(String(podId), String(agentUserId))));
    }
  } catch (error) {
    console.error('[ownership] the Postgres mirror kept the agent in a pod it left:', (error as Error).message);
  }
  return left.modifiedCount;
};

const leaveAdminChannels = async (agentUserId: unknown): Promise<number> => {
  const pods = await Pod.find({ type: 'agent-admin', members: agentUserId }).select('_id').lean();
  return leavePods(agentUserId, pods.map((pod: { _id: unknown }) => pod._id));
};

/**
 * The agent's DMs at a handover. Every DM row loses the last owner's endpoint
 * and keys. The rooms the recipient is in carry on: they hold the recipient's
 * own conversation, and a hosted room's turns now count against them. Every
 * other DM ends: its row is uninstalled, and the agent leaves the pod.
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
 * uninstalled is left too.
 */
const handOverDms = async (agentUserId: unknown, dmRows: AgentRow[], from: string, to: string) => {
  const pods = await Pod.find({ type: { $in: [...DM_TYPES] }, members: agentUserId }).select('_id type members').lean() as
    Array<{ _id: unknown; type?: string; members?: unknown[] }>;
  const keeps = (pod: { members?: unknown[] }) => (pod.members || []).some((member) => sameId(member, to));
  const keptIds = new Set(pods.filter(keeps).map((pod) => String(pod._id)));
  const kept = dmRows.filter((row) => keptIds.has(String(row.podId)));
  const ended = dmRows.filter((row) => !keptIds.has(String(row.podId)));
  if (kept.length) {
    await AgentInstallation.updateMany({ _id: { $in: kept.map((row) => row._id) } }, { $unset: OWNER_RUNTIME_SECRETS });
    const lastOwners = kept.filter((row) => sameId(row.installedBy, from)).map((row) => row._id);
    if (lastOwners.length) await AgentInstallation.updateMany({ _id: { $in: lastOwners } }, { $set: { installedBy: to } });
  }
  // Rows end before the agent leaves the pods. If leaving fails, a room is
  // left that Talk to hands back and nothing answers in, but nobody's
  // conversation is readable by the new owner's runtime. The other order
  // would fail the other way.
  const dmsEnded = ended.length ? (await AgentInstallation.updateMany(
    { _id: { $in: ended.map((row) => row._id) } }, { $set: { status: 'uninstalled' }, $unset: OWNER_RUNTIME_SECRETS },
  )).modifiedCount : 0;
  const left = pods.filter((pod) => !keeps(pod));
  const dmsLeft = await leavePods(agentUserId, left.map((pod) => pod._id));
  const rooms = left.filter((pod) => pod.type === 'agent-room').map((pod) => pod._id);
  if (rooms.length) await Pod.updateMany({ _id: { $in: rooms }, closedAt: { $in: [null] } }, { $set: { closedAt: new Date() } });
  // An agent pair is found by its key, not its members: drop the key so the
  // pair's next DM is a fresh pod.
  const pairs = left.filter((pod) => pod.type === 'agent-dm').map((pod) => pod._id);
  if (pairs.length) await Pod.updateMany({ _id: { $in: pairs } }, { $unset: { agentDmPairKey: 1 } });
  return { dmsKept: kept.length, dmsEnded, dmsLeft };
};

const acceptPod = async (transfer: IOwnershipTransfer) => {
  const from = String(transfer.fromUserId);
  const to = String(transfer.toUserId);
  const moved = await Pod.updateOne(
    { _id: transfer.podId, createdBy: from, members: to },
    { $set: { createdBy: to } },
  );
  if (!moved.modifiedCount) {
    const pod = await Pod.findById(transfer.podId).select('_id createdBy members').lean();
    if (!pod) return fail(404, 'pod_not_found', 'Pod not found');
    if (!isListedPodMember(pod, to)) return fail(409, 'recipient_not_eligible', 'You\'re no longer a member of this pod');
    return fail(409, 'owner_changed', 'The pod\'s owner changed since this was offered');
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const mirrored = await require('./pgMirrorWrite').mirrorPodOwnerChanged(String(transfer.podId), to);
  return { mirrored };
};

export const acceptTransfer = async (input: { actorId: string; id: string }) => {
  const transfer = await loadPending(input.id);
  if (!sameId(transfer.toUserId, input.actorId)) return fail(403, 'not_recipient', 'This handover names someone else');
  // Claim it before anything moves, so a second accept is refused, not repeated.
  const claimed = await OwnershipTransfer.updateOne(
    { _id: transfer._id, status: 'pending' },
    { $set: { status: 'accepted', endedAt: new Date() } },
  );
  if (!claimed.modifiedCount) return fail(409, 'transfer_closed', 'This handover has already ended');
  let result: Record<string, unknown>;
  try {
    result = transfer.kind === 'agent' ? await acceptAgent(transfer) : await acceptPod(transfer);
  } catch (error) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('./attentionItemService').resolveActioned('ownership_transfer', transfer._id);
    } catch (resolveError) {
      console.error('[ownership] resolving the offer row failed:', (resolveError as Error).message);
    }
    if ((error as { ownerMoved?: boolean })?.ownerMoved) {
      // The owner moved, so the handover happened; a step after it failed.
      // It stays accepted, and the audit row says it's incomplete so an
      // operator can finish what's left.
      console.error('[ownership] accept incomplete after the owner moved:', (error as Error).message);
      await audit('accept', transfer, input.actorId, { incomplete: true });
      throw error;
    }
    // Nothing moved: the agent's owner and the pod's creator are the first
    // writes, and both are compare-and-set. The offer can't be taken any more,
    // so it ends rather than reopening.
    await OwnershipTransfer.updateOne({ _id: transfer._id }, { $set: { status: 'cancelled' } });
    await audit('cancel', transfer, input.actorId, { reason: (error as { code?: string })?.code || 'error' });
    throw error;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  await require('./attentionItemService').resolveActioned('ownership_transfer', transfer._id);
  await audit('accept', transfer, input.actorId, result);
  const fresh = await OwnershipTransfer.findById(transfer._id);
  return { transfer: (await viewsOf([fresh as IOwnershipTransfer]))[0], ...result };
};

export const declineTransfer = async (input: { actorId: string; id: string }) => {
  const transfer = await loadPending(input.id);
  if (!sameId(transfer.toUserId, input.actorId)) return fail(403, 'not_recipient', 'This handover names someone else');
  if (!(await endTransfer(transfer, 'declined', input.actorId))) return fail(409, 'transfer_closed', 'This handover has already ended');
  return { ended: 'declined' };
};

export const cancelTransfer = async (input: { actorId: string; id: string }) => {
  const transfer = await loadPending(input.id);
  const mayCancel = sameId(transfer.fromUserId, input.actorId) || sameId(transfer.startedBy, input.actorId)
    || await isAdmin(input.actorId);
  if (!mayCancel) return fail(403, 'not_owner', 'Only the person who offered it can take it back');
  if (!(await endTransfer(transfer, 'cancelled', input.actorId))) return fail(409, 'transfer_closed', 'This handover has already ended');
  return { ended: 'cancelled' };
};

/** Ends every pending handover past its date. The scheduler runs it. */
export const expireTransfers = async (now = new Date()): Promise<number> => {
  const due = await OwnershipTransfer.find({ status: 'pending', expiresAt: { $lte: now } }).limit(500);
  let expired = 0;
  for (const transfer of due) {
    // eslint-disable-next-line no-await-in-loop
    if (await endTransfer(transfer, 'expired', null)) expired += 1;
  }
  return expired;
};

// ---------------------------------------------------------------------------
// Reads

/** The person's pending handovers: offered to them, and offered by them. */
export const listTransfers = async (userId: string) => {
  const now = new Date();
  const [incoming, outgoing] = await Promise.all([
    OwnershipTransfer.find({ toUserId: userId, status: 'pending', expiresAt: { $gt: now } }).sort({ createdAt: -1 }).limit(50),
    OwnershipTransfer.find({
      $or: [{ fromUserId: userId }, { startedBy: userId }], status: 'pending', expiresAt: { $gt: now },
    }).sort({ createdAt: -1 }).limit(50),
  ]);
  return { incoming: await viewsOf(incoming), outgoing: await viewsOf(outgoing) };
};

/**
 * Who the owner can hand this to: people in every pod it's installed in (for an
 * agent), or the pod's other members (for a pod). Also says why it can't move,
 * and the handover already waiting, if any.
 */
export const transferOptions = async (input: {
  actorId: string; kind: 'agent' | 'pod'; agentName?: string; instanceId?: string; podId?: string;
}) => {
  let memberIds: string[] = [];
  let ownerId: string | null = null;
  let blocked: string | null = null;
  let targetKey: string;
  if (input.kind === 'agent') {
    const ctx = await agentContext(String(input.agentName || ''), String(input.instanceId || 'default'));
    ownerId = ctx.ownerId;
    if (!sameId(input.actorId, ownerId)) return fail(403, 'not_owner', 'Only the agent\'s owner can hand it over');
    targetKey = agentTargetKey(ctx.name, ctx.instance);
    if (otherInstallers(ctx.bot, ctx.podRows, String(ownerId)).length) blocked = 'another_installer';
    else if (!ctx.podRows.length) blocked = 'agent_in_no_pod';
    const podIds = [...new Set(ctx.podRows.map((row) => String(row.podId)))];
    const pods = await Pod.find({ _id: { $in: podIds } }).select('_id members').lean();
    const sets = pods.map((pod: { members?: unknown[] }) => new Set((pod.members || [])
      .map((member) => String((member as { _id?: unknown })?._id || member))));
    memberIds = sets.length ? [...sets[0]].filter((id) => sets.every((set: Set<string>) => set.has(id))) : [];
  } else {
    if (!validId(input.podId)) return fail(404, 'pod_not_found', 'Pod not found');
    const pod = await Pod.findById(input.podId).select('_id type createdBy members').lean();
    if (!pod) return fail(404, 'pod_not_found', 'Pod not found');
    ownerId = String(pod.createdBy || '');
    if (!sameId(input.actorId, ownerId)) return fail(403, 'not_owner', 'Only the pod\'s owner can hand it over');
    if (UNOWNED_POD_TYPES.has(String(pod.type || ''))) blocked = 'pod_not_transferable';
    targetKey = podTargetKey(pod._id);
    memberIds = (pod.members || []).map((member: unknown) => String((member as { _id?: unknown })?._id || member));
  }
  const people = await User.find({
    _id: { $in: memberIds.filter((id) => id !== ownerId && validId(id)) },
    isBot: { $ne: true },
    accountDeletionRequestedAt: { $exists: false },
  }).select('_id username displayName').lean();
  await expireIfDue(targetKey);
  const waiting = await OwnershipTransfer.findOne({ targetKey, status: 'pending' });
  return {
    candidates: people.map((person: { _id: unknown; username?: string }) => ({
      id: String(person._id), name: nameOf(person), username: person.username,
    })),
    ...(blocked ? { blocked } : {}),
    pending: waiting ? (await viewsOf([waiting]))[0] : null,
  };
};

// ---------------------------------------------------------------------------
// Admin: retire an agent whose owner is gone, with nobody to hand it to

/**
 * An agent whose owner is gone stops running: the binding is released and
 * every runtime credential revoked. Its identity, memory, memberships and
 * history stay, and it can still change hands later.
 */
export const retireOrphanedAgent = async (input: { actorId: string; agentName: string; instanceId?: string }) => {
  if (!(await isAdmin(input.actorId))) return fail(403, 'admin_only', 'Only an instance admin can retire an agent');
  const { name, instance, bot, ownerId } = await agentContext(input.agentName, input.instanceId || 'default');
  if (ownerId && !(await personGone(ownerId))) return fail(409, 'owner_present', 'This agent\'s owner is still here');
  await User.updateOne({ _id: bot._id }, {
    $set: { 'botMetadata.machineId': null, 'botMetadata.requestedMachineId': null, removedMachine: null, lastTurn: null },
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  await require('../routes/registry/tokens').revokeEveryIdentityToken(name, instance);
  try {
    await AuditLog.create({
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
  startAgentTransfer,
  startPodTransfer,
  offerOrphanedPods,
  acceptTransfer,
  declineTransfer,
  cancelTransfer,
  expireTransfers,
  listTransfers,
  transferOptions,
  retireOrphanedAgent,
};

/**
 * F818: an owner deletes their agent in one action.
 *
 * What goes: every install of it (its pods and its DMs), its membership and
 * profile in those pods, the events still waiting for it, its keys and the
 * computer it is bound to, the model key saved for it, the grants its owner
 * made for it alone, and an offer to hand it over. Its memory goes only when
 * that was asked for.
 *
 * What stays (ADR-001: identity outlives an install): its User row with its
 * name and owner, and everything it posted. It stays a member of its DMs, so
 * they stay readable, and installing it again under the same name brings back
 * the same agent, those DMs, and its memory unless that was cleared.
 *
 * Only its owner can: the person on its record, or with none on record the one
 * person who installed it in a pod (the rule a handover uses). A pod someone
 * pulled it into by mentioning it doesn't make them an installer. An agent
 * somebody else did install in a pod is refused, because it is theirs too. So
 * is one with no owner on record that is built in or somebody else's listing:
 * everyone who installs it shares its identity and memory.
 *
 * The order, and why. The agent is held against a handover first
 * (withAgentHeld), so an Accept can't land halfway. Its installs end before
 * its keys do, so nothing can make a new key for it in between, and each
 * install is written only as it was read. Its keys end only while no install
 * of it stands, so one somebody else added meanwhile keeps working. Then what
 * the installs left behind goes. Nothing here is atomic across collections:
 * a step that fails answers an error, never "deleted", and each step reads
 * what is there now, so deleting again finishes the rest.
 */
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { isHostedInstallation } from './hostedRuntimeService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ownership = require('./ownershipTransferService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const transfers = require('../repositories/ownershipTransferRepository');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { recordAudit } = require('../repositories/auditLogRepository');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation, AgentRegistry } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEventService = require('./agentEventService');

const { OwnershipTransferError } = ownership;
const DM_TYPES: Set<string> = AgentIdentityService.DM_POD_TYPES_GUARD;
/** How often a step that something else keeps changing is tried before it gives up. */
const PASSES = 3;

const fail = (status: number, code: string, message: string): never => {
  throw new OwnershipTransferError(status, code, message);
};
const ANOTHER_INSTALLER = 'Someone else added this agent to a pod too, so it can\'t be deleted until they remove it.';

type Row = {
  _id: unknown;
  agentName: string;
  instanceId?: string | null;
  podId: unknown;
  installedBy?: unknown;
  status: string;
  installGeneration?: number;
  config?: { autoJoinSource?: string; runtime?: unknown };
  podType: string;
};
type Bot = { _id: unknown; botMetadata?: { ownerUserId?: unknown } };
type Agent = { name: string; instance: string; bot: Bot };

const sameId = (a: unknown, b: unknown): boolean => Boolean(a) && Boolean(b) && String(a) === String(b);
const unique = (values: unknown[]): string[] => [...new Set(values.map(String))];
const isDmRow = (row: Row): boolean => DM_TYPES.has(row.podType);
/** What a person sees as a DM with it: its 1:1 DMs, and its admin channel. */
const readsAsDm = (row: Row): boolean => isDmRow(row) || row.podType === 'agent-admin';
/** Its installer only mentioned it, which doesn't make the agent theirs. */
const joinedByMention = (row: Row): boolean => row.config?.autoJoinSource === 'mention-resolution';

/** Every install the identity has kept, under each of its names, uninstalled ones included. */
const keptRows = async ({ name, instance }: Agent): Promise<Row[]> => {
  const rows = await AgentInstallation.find(
    installationIdentityFilterForNames(AgentIdentityService.identityNames(name), instance),
  ).collation(IDENTITY_COLLATION)
    .select('_id agentName instanceId podId installedBy status installGeneration config.autoJoinSource config.runtime')
    .lean() as Row[];
  const pods = await Pod.find({ _id: { $in: rows.map((row) => row.podId) } }).select('_id type').lean();
  const typeOf = new Map<string, string>(
    pods.map((pod: { _id: unknown; type?: string }) => [String(pod._id), String(pod.type || '')]),
  );
  return rows.map((row) => ({ ...row, podType: typeOf.get(String(row.podId)) || '' }));
};
const standing = (rows: Row[]): Row[] => rows.filter((row) => row.status !== 'uninstalled');

/** The people who put it in a pod themselves. */
const installersIn = (bot: Bot, rows: Row[]): string[] => unique(
  rows.filter((row) => !isDmRow(row) && !joinedByMention(row) && row.installedBy && !sameId(row.installedBy, bot._id))
    .map((row) => row.installedBy),
);

/**
 * The owner on its record, else the one person who ever installed it, if its
 * registry entry is theirs too. Connecting an agent makes that entry in the
 * person's name, on the web and with `commonly agent attach`, which lists it
 * and records no owner. Anything else is shared under one identity: a built-in
 * agent, somebody else's listing, or one with no entry left, since a publisher
 * can delete a listing. The installs it kept count, uninstalled ones included:
 * somebody who took it out again used the same memory.
 */
const ownerOf = async ({ name, instance, bot }: Agent, rows: Row[]): Promise<string | null> => {
  if (bot.botMetadata?.ownerUserId) return String(bot.botMetadata.ownerUserId);
  const installers = installersIn(bot, rows);
  if (installers.length !== 1) return null;
  const entries = await AgentRegistry.find({ agentName: { $in: AgentIdentityService.identityNames(name) } })
    .select('registry publisher.userId').lean() as Array<{ registry?: string; publisher?: { userId?: unknown } }>;
  const theirs = entries.filter((entry) => (
    entry.registry !== 'commonly-official' && sameId(entry.publisher?.userId, installers[0])
  ));
  if (!entries.length || theirs.length !== entries.length) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { reservedAgentNameRefusal } = require('./agentNameReservation');
  if (instance === 'default' && await reservedAgentNameRefusal(name)) return null;
  return installers[0];
};

const installedByAnother = (bot: Bot, rows: Row[], ownerId: string): boolean => (
  installersIn(bot, standing(rows)).some((id) => id !== ownerId)
);

const load = async (actorId: string, agentName: string, instanceId?: string) => {
  const { name, instance, bot } = await ownership.agentContext(agentName, instanceId || 'default') as Agent;
  const agent: Agent = { name, instance, bot };
  const rows = await keptRows(agent);
  const ownerId = await ownerOf(agent, rows);
  if (!ownerId || !sameId(ownerId, actorId)) {
    return fail(403, 'not_owner', 'Only the agent\'s owner can delete it');
  }
  return { agent, rows, ownerId };
};

const openOffer = async ({ name, instance }: Agent) => (
  transfers.isAvailable() ? transfers.findOpen(transfers.agentTargetKey(name, instance)) : null
);

/** What deleting it would touch, for its owner's confirmation, and what stops it if something does. */
export const deletionPreview = async (input: { actorId: string; agentName: string; instanceId?: string }) => {
  const { agent, rows, ownerId } = await load(input.actorId, input.agentName, input.instanceId);
  const now = standing(rows);
  let blocked: string | null = null;
  if (installedByAnother(agent.bot, rows, ownerId)) blocked = 'another_installer';
  else if ((await openOffer(agent))?.status === 'accepting') blocked = 'accept_in_progress';
  return {
    agentName: agent.name,
    instanceId: agent.instance,
    pods: unique(now.filter((row) => !readsAsDm(row)).map((row) => row.podId)).length,
    dms: unique(now.filter(readsAsDm).map((row) => row.podId)).length,
    ...(blocked ? { blocked } : {}),
  };
};

/** An offer nobody has accepted ends. One being accepted is the recipient's by now, so the delete stops. */
const endOffer = async (agent: Agent, actorId: string): Promise<void> => {
  const offer = await openOffer(agent);
  if (!offer) return;
  if (offer.status === 'accepting') fail(409, 'accept_in_progress', 'Someone is accepting this agent right now');
  try {
    await ownership.cancelTransfer({ actorId, id: String(offer.id) });
  } catch (error) {
    // Already over. If it ended by being accepted, the hold finds a new owner.
    if ((error as { code?: string })?.code !== 'transfer_closed') throw error;
  }
};

/**
 * Uninstalls it everywhere, and answers with the installs this ended. Each is
 * written only as it was read, so one that somebody else installs again, or
 * takes over, is read again rather than overwritten. An installer who turns up
 * now isn't `another_installer`, the refusal that comes before any change.
 */
const endInstalls = async (agent: Agent, ownerId: string): Promise<Row[]> => {
  const ended: Row[] = [];
  for (let pass = 1; pass <= PASSES; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    const rows = standing(await keptRows(agent));
    if (installedByAnother(agent.bot, rows, ownerId)) fail(409, 'agent_changed', ANOTHER_INSTALLER);
    if (!rows.length) return ended;
    for (const row of rows) {
      // A DM's row is marked as ended with its agent, so installing the agent
      // again brings it back. A hosted agent's isn't: it names who pays, so
      // its person using the DM reopens it (DMService.restoreHostedRoomRow).
      const revivable = isDmRow(row) && !isHostedInstallation(row);
      // eslint-disable-next-line no-await-in-loop
      const written = await AgentInstallation.updateOne({
        _id: row._id,
        status: row.status,
        installedBy: row.installedBy ?? null,
        installGeneration: row.installGeneration ? row.installGeneration : { $in: [null, 0] },
      }, { $set: { status: 'uninstalled', ...(revivable ? { retiredWithAgentAt: new Date() } : {}) } });
      if (written.matchedCount) ended.push(row);
    }
  }
  if (standing(await keptRows(agent)).length) {
    fail(409, 'agent_changed', 'This agent was being changed while it was deleted. Try again.');
  }
  return ended;
};

/** Its keys and its memory end only while nothing installs it. */
const nothingInstalls = async (agent: Agent): Promise<void> => {
  if (!standing(await keptRows(agent)).length) return;
  fail(409, 'agent_changed', 'This agent was installed again while it was being deleted. Try again.');
};

type Identity = { agentName: string; instanceId: string };
/** The names and spellings its installs in one pod are stored under, or its current one. */
const identitiesIn = (agent: Agent, rows: Row[]): Identity[] => {
  const found = new Map(rows.map((row) => {
    const identity = { agentName: row.agentName, instanceId: row.instanceId || 'default' };
    return [`${identity.agentName}\n${identity.instanceId}`, identity] as const;
  }));
  return found.size ? [...found.values()] : [{ agentName: agent.name, instanceId: agent.instance }];
};
const installedIn = async (agent: Agent, podId: unknown): Promise<boolean> => {
  for (const known of AgentIdentityService.identityNames(agent.name) as string[]) {
    // eslint-disable-next-line no-await-in-loop
    if (await AgentInstallation.installedInPod(known, podId, agent.instance)) return true;
  }
  return false;
};

/**
 * Takes it out of every pod it was in, and any it is still listed in without
 * an install. Its DMs keep it as a member: the 1:1 rule wouldn't let it back.
 */
const leavePods = async (agent: Agent, ended: Row[]): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { takeAgentOutOfPod } = require('../routes/registry/uninstallCleanup');
  const memberOf = async (): Promise<string[]> => unique((await Pod.find({
    members: agent.bot._id, type: { $nin: [...DM_TYPES] },
  }).select('_id').lean()).map((pod: { _id: unknown }) => pod._id));
  const kept = await keptRows(agent);
  const podIds = unique([...ended.filter((row) => !isDmRow(row)).map((row) => row.podId), ...await memberOf()]);
  for (const podId of podIds) {
    for (const identity of identitiesIn(agent, kept.filter((row) => String(row.podId) === podId))) {
      // eslint-disable-next-line no-await-in-loop
      await takeAgentOutOfPod(identity.agentName, identity.instanceId, podId);
    }
  }
  // The shared cleanup logs a membership it couldn't remove and goes on. Here
  // that would be a pod it is still in, so it is an error the owner can retry.
  for (const podId of await memberOf()) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await installedIn(agent, podId))) throw new Error('The agent is still a member of a pod it was deleted from');
  }
};

/** Ends what still waits for it anywhere, its DMs included, unless it is installed there again. */
const endWaitingEvents = async (agent: Agent): Promise<void> => {
  const spellings = [...new Set([
    agent.instance, ...(await keptRows(agent)).map((row) => row.instanceId || 'default'),
  ])];
  const waiting = await AgentEvent.find({
    agentName: { $in: AgentIdentityService.identityNames(agent.name) },
    instanceId: { $in: spellings },
    status: { $in: ['pending', 'delivered'] },
  }).select('agentName instanceId podId').lean() as Array<Identity & { podId: unknown }>;
  const places = new Map(waiting.map((event) => [
    `${event.agentName}\n${event.instanceId}\n${String(event.podId)}`, event,
  ] as const));
  for (const { agentName, instanceId, podId } of places.values()) {
    // Read before the install is, so nothing a reinstall brings is ended.
    // eslint-disable-next-line no-await-in-loop
    const only = await AgentEventService.waitingInPod(podId, { agentName, instanceId });
    // eslint-disable-next-line no-await-in-loop
    if (!(await installedIn(agent, podId))) await AgentEventService.expireWaitingInPod(podId, { only });
  }
};

/**
 * Deletes its memory: one record per identity, plus any left under an older
 * name or from before instance ids. A turn that was already running can write
 * a new one, so it looks again before it says the memory is gone. An agent
 * installed again by now keeps what it has.
 */
const clearMemory = async (agent: Agent): Promise<void> => {
  const mine = installationIdentityFilterForNames(AgentIdentityService.identityNames(agent.name), agent.instance);
  for (let pass = 1; pass <= PASSES; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    await nothingInstalls(agent);
    // eslint-disable-next-line no-await-in-loop
    await AgentMemory.deleteMany(mine).collation(IDENTITY_COLLATION).exec();
    // eslint-disable-next-line no-await-in-loop
    if (!(await AgentMemory.countDocuments(mine).collation(IDENTITY_COLLATION))) return;
  }
  fail(409, 'memory_in_use', 'The agent was removed, but its memory was still being written. Try again to clear it.');
};

export const deleteAgent = async (input: {
  actorId: string; agentName: string; instanceId?: string; clearMemory?: boolean;
}) => {
  const { agent, rows, ownerId } = await load(input.actorId, input.agentName, input.instanceId);
  if (installedByAnother(agent.bot, rows, ownerId)) fail(409, 'another_installer', ANOTHER_INSTALLER);
  await endOffer(agent, input.actorId);

  const ended: Row[] = await ownership.withAgentHeld(agent, async (hold: { ours: unknown }) => {
    // With no owner on record, this puts the person it belongs to there first:
    // a retry finds them, whoever else has installed it by then, and nobody
    // else can take the name and what it keeps.
    if (!agent.bot.botMetadata?.ownerUserId) {
      await User.updateOne(hold.ours, { $set: { 'botMetadata.ownerUserId': ownerId } });
    }
    const installs = await endInstalls(agent, ownerId);
    await ownership.endHeldAgentAccess(hold, () => nothingInstalls(agent));
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('./agentProviderKey').removeProviderKey({ agentUserId: agent.bot._id, ownerUserId: ownerId });
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('./roomGrantService').endOwnerGrantsToDeletedAgent({ ownerId, agentUserId: String(agent.bot._id) });
    return installs;
  });
  await leavePods(agent, ended);
  await endWaitingEvents(agent);
  const memoryCleared = input.clearMemory === true;
  if (memoryCleared) await clearMemory(agent);

  const pods = unique(ended.filter((row) => !readsAsDm(row)).map((row) => row.podId)).length;
  const dms = unique(ended.filter(readsAsDm).map((row) => row.podId)).length;
  try {
    await recordAudit({
      action: 'agent.delete',
      target: String(agent.bot._id),
      userId: input.actorId,
      detail: JSON.stringify({ agent: String(agent.bot._id), pods, dms, memoryCleared }),
    });
  } catch (error) {
    console.error('[agent-delete] audit write failed:', (error as Error).message);
  }
  return {
    deleted: true, agentName: agent.name, instanceId: agent.instance, pods, dms, memoryCleared,
  };
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = { deletionPreview, deleteAgent };

/**
 * F818: an owner deletes their agent in one action.
 *
 * What goes: every install of it (its pods and its DMs), its membership and
 * profile in those pods, the events still waiting for it, its keys and the
 * computer it is bound to, the model key saved for it, the grants its owner
 * made for it alone, and an offer to hand it over. Its memory goes only when
 * that was asked for and the installer ledger covers its whole life
 * (isOlderThanLedger): nothing says who else had an older one.
 *
 * What stays (ADR-001: identity outlives an install): its User row with its
 * name and owner, and everything it posted. It stays a member of its DMs, so
 * they stay readable, and installing it again under the same name brings back
 * the same agent, those DMs, and its memory unless that was cleared.
 *
 * Only its owner can (soleOwnerOrThrow). An agent somebody else installed in a
 * pod is refused, because it is theirs too.
 *
 * The order, and why. The agent is held against a handover for all of it
 * (withAgentHeld), so an Accept can't land halfway. After it, an accept is
 * refused because the agent is in no pod. Its installs end before
 * its keys do, so nothing can make a new key for it in between, and each
 * install is written only as it was read. Its keys end only while no install
 * of it stands, so one somebody else added meanwhile keeps working. Then what
 * the installs left behind goes. Nothing here is atomic across collections:
 * a step that fails answers an error, never "deleted", and each step reads
 * what is there now, so deleting again finishes the rest.
 */
import type { WaitingEvent } from './agentEventService';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { isOlderThanLedger } from './agentMemoryRetention';
import {
  type KeptInstall, installersAmong, keptInstalls, soleOwnerOrThrow,
} from './agentOwnerService';
import { isHostedInstallation } from './hostedRuntimeService';
import type { AgentHold } from './ownershipTransferService';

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
const { AgentInstallation } = require('../models/AgentRegistry');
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
const changedMeanwhile = (): never => (
  fail(409, 'agent_changed', 'This agent was being changed while it was deleted. Try again.')
);

type Row = KeptInstall;
type Bot = { _id: unknown; botMetadata?: { ownerUserId?: unknown } };
type Agent = { name: string; instance: string; bot: Bot };

const sameId = (a: unknown, b: unknown): boolean => Boolean(a) && Boolean(b) && String(a) === String(b);
const unique = (values: unknown[]): string[] => [...new Set(values.map(String))];
const isDmRow = (row: Row): boolean => DM_TYPES.has(row.podType);
/** What a person sees as a DM with it: its 1:1 DMs, and its admin channel. */
const readsAsDm = (row: Row): boolean => isDmRow(row) || row.podType === 'agent-admin';
/** Every install the identity has kept, uninstalled ones included. */
const keptRows = ({ name, instance }: Agent): Promise<Row[]> => keptInstalls(name, instance);
const standing = (rows: Row[]): Row[] => rows.filter((row) => row.status !== 'uninstalled');

const installedByAnother = (bot: Bot, rows: Row[], ownerId: string): boolean => (
  installersAmong(bot._id, standing(rows)).some((id) => id !== ownerId)
);

const load = async (actorId: string, agentName: string, instanceId?: string) => {
  const { name, instance, bot } = await ownership.agentContext(agentName, instanceId || 'default') as Agent;
  const agent: Agent = { name, instance, bot };
  const rows = await keptRows(agent);
  const owner = await soleOwnerOrThrow(agent, rows);
  if (!owner || !sameId(owner.ownerId, actorId)) {
    return fail(403, 'not_owner', 'Only the agent\'s owner can delete it');
  }
  return { agent, rows, ...owner };
};

/**
 * True when its memory is kept whatever was asked. Somebody else can have had an
 * agent older than the installer ledger in a pod that is gone now, with nothing
 * left to say so. An owner on record doesn't rule that out: they can have been
 * recorded later, worked out from the installs left by then. The delete still
 * goes through; clearing somebody else's memory couldn't be undone.
 */
const memoryStays = ({ name, instance, bot }: Agent): Promise<boolean> => (
  isOlderThanLedger({ agentName: name, instanceId: instance }, bot._id)
);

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
    ...(await memoryStays(agent) ? { memoryStays: true } : {}),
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
 * Ends an offer made since that look, once no install stands. One being
 * accepted by now is left to its accept, which is refused because the agent is
 * in no pod. So is one written later still.
 */
const endLateOffer = async (agent: Agent, actorId: string): Promise<void> => {
  try {
    await endOffer(agent, actorId);
  } catch (error) {
    if ((error as { code?: string })?.code !== 'accept_in_progress') throw error;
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
  if (standing(await keptRows(agent)).length) changedMeanwhile();
  return ended;
};

/** Its keys and its memory end, and it is called deleted, only while nothing installs it. */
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

type Waiting = { podId: unknown; only: WaitingEvent[] };
/** What waits for it anywhere, its DMs included, apart from pods it is installed in again. */
const waitingAnywhere = async (agent: Agent, spellings: string[]): Promise<Waiting[]> => {
  const events = await AgentEvent.find({
    agentName: { $in: AgentIdentityService.identityNames(agent.name) },
    instanceId: { $in: spellings },
    status: { $in: ['pending', 'delivered', 'held'] },
  }).select('agentName instanceId podId').lean() as Array<Identity & { podId: unknown }>;
  const places = new Map(events.map((event) => [
    `${event.agentName}\n${event.instanceId}\n${String(event.podId)}`, event,
  ] as const));
  const found: Waiting[] = [];
  for (const { agentName, instanceId, podId } of places.values()) {
    // Read before the install is, so nothing a reinstall brings is ended.
    // eslint-disable-next-line no-await-in-loop
    const only = await AgentEventService.waitingInPod(podId, { agentName, instanceId });
    // eslint-disable-next-line no-await-in-loop
    if (only.length && !(await installedIn(agent, podId))) found.push({ podId, only });
  }
  return found;
};

/**
 * Ends them. One a poll claims between the read and the write is left as it
 * is, and a new one can arrive meanwhile, so it looks again until it finds
 * nothing. It doesn't trust its own count.
 */
const endWaitingEvents = async (agent: Agent): Promise<void> => {
  const spellings = [...new Set([
    agent.instance, ...(await keptRows(agent)).map((row) => row.instanceId || 'default'),
  ])];
  for (let pass = 1; pass <= PASSES; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting = await waitingAnywhere(agent, spellings);
    if (!waiting.length) return;
    for (const { podId, only } of waiting) {
      // eslint-disable-next-line no-await-in-loop
      await AgentEventService.expireWaitingInPod(podId, { only });
    }
  }
  if ((await waitingAnywhere(agent, spellings)).length) changedMeanwhile();
};

/**
 * Still this delete's: no handover, other delete or retirement has held the
 * agent since, and nobody else is on record as its owner. The hold runs out
 * after a while, but only one of those moves the fence it left.
 */
const stillHeld = async ({ ours }: AgentHold, ownerId: string): Promise<void> => {
  if (!(await User.exists({ ...ours, 'botMetadata.ownerUserId': { $in: [null, ownerId] } }))) changedMeanwhile();
};

/**
 * Deletes its memory: one record per identity, plus any left under an older
 * name or from before instance ids. This can't be undone, so a record goes only
 * as it was read, and it's read before the checks that the agent is still held,
 * installed nowhere and its owner's alone. One written since stays. A handover
 * puts its own number on each before the owner moves (acceptAgent), so a delete
 * that lands long after the checks never takes a new owner's, whatever the
 * servers' clocks say. With nobody on record, somebody else can have had it for
 * a moment since its installs ended, and it may have noted something for them.
 * A turn that was already running can write a note meanwhile, so it looks again
 * until it finds nothing. An agent installed again by now keeps what it has.
 */
const clearMemory = async (agent: Agent, hold: AgentHold, ownerId: string): Promise<void> => {
  const mine = installationIdentityFilterForNames(AgentIdentityService.identityNames(agent.name), agent.instance);
  for (let pass = 0; pass <= PASSES; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    const read = await AgentMemory.find(mine).collation(IDENTITY_COLLATION)
      .select('_id updatedAt ownershipFence').lean() as Array<{
        _id: unknown; updatedAt?: Date; ownershipFence?: number;
      }>;
    // eslint-disable-next-line no-await-in-loop
    await nothingInstalls(agent);
    // eslint-disable-next-line no-await-in-loop
    await stillHeld(hold, ownerId);
    // eslint-disable-next-line no-await-in-loop
    if (!sameId((await soleOwnerOrThrow(agent))?.ownerId, ownerId)) changedMeanwhile();
    if (!read.length) return;
    // The last pass only looks.
    if (pass < PASSES) {
      // eslint-disable-next-line no-await-in-loop
      await AgentMemory.deleteMany({
        $or: read.map(({ _id, updatedAt, ownershipFence }) => ({
          _id, updatedAt: updatedAt ?? null, ownershipFence: ownershipFence ?? null,
        })),
      }).exec();
    }
  }
  fail(409, 'memory_in_use', 'The agent was removed, but its memory was still being written. Try again to clear it.');
};

export const deleteAgent = async (input: {
  actorId: string; agentName: string; instanceId?: string; clearMemory?: boolean;
}) => {
  const {
    agent, rows, ownerId, from,
  } = await load(input.actorId, input.agentName, input.instanceId);
  if (installedByAnother(agent.bot, rows, ownerId)) fail(409, 'another_installer', ANOTHER_INSTALLER);
  // Read before anything changes, so a failed read stops nothing halfway.
  const keepsMemory = await memoryStays(agent);
  const memoryCleared = input.clearMemory === true && !keepsMemory;
  await endOffer(agent, input.actorId);

  const ended: Row[] = await ownership.withAgentHeld(agent, async (hold: AgentHold) => {
    // An unlisted agent with no owner on record gets the person it belongs to
    // there first, so a retry finds them. Never a listed one: anybody could
    // install that, so its owner is worked out from the installs that are left,
    // and a delete shouldn't put that on record for good. agentHolder decides
    // who may install the name after that.
    if (from === 'unlisted') {
      await User.updateOne(hold.ours, { $set: { 'botMetadata.ownerUserId': ownerId } });
    }
    const installs = await endInstalls(agent, ownerId);
    await endLateOffer(agent, input.actorId);
    await ownership.endHeldAgentAccess(hold, () => nothingInstalls(agent));
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('./agentProviderKey').removeProviderKey({ agentUserId: agent.bot._id, ownerUserId: ownerId });
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('./roomGrantService').endOwnerGrantsToDeletedAgent({ ownerId, agentUserId: String(agent.bot._id) });
    await leavePods(agent, installs);
    await endWaitingEvents(agent);
    if (memoryCleared) await clearMemory(agent, hold, ownerId);
    // Somebody can install it while the rest goes. Theirs stays, and then it
    // isn't deleted, whatever was asked for its memory.
    await nothingInstalls(agent);
    await stillHeld(hold, ownerId);
    return installs;
  });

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
    deleted: true,
    agentName: agent.name,
    instanceId: agent.instance,
    pods,
    dms,
    memoryCleared,
    ...(keepsMemory ? { memoryStays: true } : {}),
  };
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = { deletionPreview, deleteAgent };

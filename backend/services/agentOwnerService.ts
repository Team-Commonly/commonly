/**
 * agentOwnerService: whose agent is this, in this pod (F655).
 *
 * An agent has up to two owner sources, and each counts only when it names a
 * person:
 *   1. the installer of its installation in this pod (`installedBy`), which is
 *      the only source for a marketplace agent, whose User row is shared;
 *   2. its identity's `botMetadata.ownerUserId`, set for a self-serve agent.
 * ADR-004 C1: `installedBy` can be the agent itself, which is not a person,
 * so it is dropped. When one name is shown, the installer comes first.
 *
 * Every reader of "whose agent, in this pod" uses this one rule: the chat
 * byline, the board, and the owner stamped on an agent's message. Whose agent
 * it is wherever it is installed is soleOwnerOrThrow (F818). Lookups never
 * throw, unless named so: a failure answers nobody, and each caller keeps its
 * old behaviour.
 */
import mongoose from 'mongoose';
import {
  IDENTITY_COLLATION, OLDEST_FIRST, installationIdentityFilter, installationIdentityFilterForNames,
} from './agentInstallationIdentity';
import { boardNameOf } from './taskAssigneeService';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { AgentInstallation, AgentRegistry } = require('../models/AgentRegistry');

export interface AgentOwners {
  installedBy: string | null;
  ownerUserId: string | null;
  /**
   * The one person whose tasks this agent starts here, when it last refused
   * anyone else's (ownerTaskWakeService.noteTaskWakeAnswer), and the name tasks
   * are assigned to it by. For display only.
   */
  tasksOnlyFrom?: { userId: string; assignee: string };
}

type AgentLike = {
  _id?: unknown;
  username?: string;
  isBot?: boolean;
  botMetadata?: { agentName?: string; instanceId?: string; ownerUserId?: unknown } | null;
} | null | undefined;

const NOBODY: AgentOwners = Object.freeze({ installedBy: null, ownerUserId: null }) as AgentOwners;
const OBJECT_ID = /^[a-f\d]{24}$/i;
const LIVE_INSTALL = { $ne: 'uninstalled' };

const idOf = (value: unknown): string => {
  const id = value == null ? '' : String((value as { _id?: unknown })?._id ?? value);
  return OBJECT_ID.test(id) ? id : '';
};

// The installation key an agent row answers to, as the other installer reads
// spell it (attentionItemService.lookupInstaller): the name and instance the
// caller declares come first, then the identity's own.
const installKey = (
  agent: AgentLike, declared: { agentName?: unknown; instanceId?: unknown } = {},
): { agentName: string; instanceId: string } | null => {
  if (!declared.agentName && !agent?.isBot) return null;
  const agentName = String(declared.agentName || agent?.botMetadata?.agentName || agent?.username || '').toLowerCase();
  if (!agentName) return null;
  return { agentName, instanceId: String(declared.instanceId || agent?.botMetadata?.instanceId || 'default') };
};

const peopleAmong = async (ids: string[]): Promise<Set<string>> => {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Set();
  const users = await User.find({ _id: { $in: wanted } }).select('_id isBot').lean() as Array<{
    _id: unknown; isBot?: boolean;
  }>;
  return new Set(users.filter((user) => !user.isBot).map((user) => String(user._id)));
};

type OwnerLookup = {
  podId: unknown;
  agentUser?: AgentLike;
  agentUserId?: unknown;
  /** The installation key the caller declares, read before the identity's own. */
  agentName?: unknown;
  instanceId?: unknown;
};

/**
 * resolveAgentOwners for a permission check: a failed read throws instead of
 * answering nobody. Who may rule an approval card (F655) can't be decided on
 * an empty answer that only means the database didn't reply.
 */
export const resolveAgentOwnersOrThrow = async (input: OwnerLookup): Promise<AgentOwners> => {
  const podId = idOf(input.podId);
  let agent = input.agentUser;
  if (!agent && idOf(input.agentUserId)) {
    agent = await User.findById(idOf(input.agentUserId)).select('_id username isBot botMetadata').lean();
  }
  const key = installKey(agent, { agentName: input.agentName, instanceId: input.instanceId });
  if (!podId || !key) return { ...NOBODY };
  // The row the caller named, exactly. Failing that, the identity's rows the
  // way every other reader matches them (rowInPod, the mention map): case
  // apart, since an asker's instance reaches here lowercased and a legacy row
  // can be stored mixed case ('ReviewSeat'), and with the default instance
  // also matching a row from before instance ids were stored (missing or
  // null). The unique index is case-sensitive, so several spellings can be
  // live in one pod: this takes the exact row, else the oldest case variant,
  // which is what rowInPod and the mention map take.
  const exact = { podId, agentName: key.agentName, instanceId: key.instanceId, status: LIVE_INSTALL };
  const identity = {
    podId, status: LIVE_INSTALL, ...installationIdentityFilter(key.agentName, key.instanceId.toLowerCase()),
  };
  const installation = (await AgentInstallation.findOne(exact).select('installedBy').lean()
    || await AgentInstallation.findOne(identity).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST)
      .select('installedBy').lean()) as { installedBy?: unknown } | null;
  const installedBy = idOf(installation?.installedBy);
  const ownerUserId = idOf(agent?.botMetadata?.ownerUserId);
  const agentId = idOf(agent?._id);
  const people = await peopleAmong([installedBy, ownerUserId].filter((id) => id && id !== agentId));
  return {
    installedBy: people.has(installedBy) ? installedBy : null,
    ownerUserId: people.has(ownerUserId) ? ownerUserId : null,
  };
};

/** Both owner sources of one agent in one pod, each null unless it names a person. Never throws. */
export const resolveAgentOwners = async (input: OwnerLookup): Promise<AgentOwners> => {
  try {
    return await resolveAgentOwnersOrThrow(input);
  } catch (error) {
    console.warn('[agent-owner] owner lookup failed; answering nobody:', (error as Error).message);
    return { ...NOBODY };
  }
};

/** The one owner a reader is shown: the installer, else ownerUserId. */
export const displayOwnerId = (owners: AgentOwners): string | null => owners.installedBy || owners.ownerUserId || null;

/** True when this person is either of the agent's owners. */
export const isOwner = (owners: AgentOwners, userId: unknown): boolean => {
  const id = idOf(userId);
  return Boolean(id) && (owners.installedBy === id || owners.ownerUserId === id);
};

/** An install an identity has kept, uninstalled ones included, with its pod's type ('' for a deleted pod). */
export type KeptInstall = {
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

/** Every install of one identity, under each of its names. */
export const keptInstalls = async (name: string, instance: string): Promise<KeptInstall[]> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const Pod = require('../models/Pod');
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentIdentityService = require('./agentIdentityService');
  const rows = await AgentInstallation.find(
    installationIdentityFilterForNames(AgentIdentityService.identityNames(name), instance),
  ).collation(IDENTITY_COLLATION)
    .select('_id agentName instanceId podId installedBy status installGeneration config.autoJoinSource config.runtime')
    .lean() as KeptInstall[];
  const pods = await Pod.find({ _id: { $in: rows.map((row) => row.podId) } }).select('_id type').lean();
  const typeOf = new Map<string, string>(
    pods.map((pod: { _id: unknown; type?: string }) => [String(pod._id), String(pod.type || '')]),
  );
  return rows.map((row) => ({ ...row, podType: typeOf.get(String(row.podId)) || '' }));
};

const isDmRow = (row: KeptInstall): boolean => (
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  (require('./agentIdentityService').DM_POD_TYPES_GUARD as Set<string>).has(row.podType)
);

/**
 * True when the row was uninstalled once and installed again. Both move its
 * generation (AgentRegistry), so it is 1 on a row that was only taken out.
 * Coming back can replace who installed it, or mark it as a mention's.
 */
const cameBack = (row: KeptInstall): boolean => (row.installGeneration || 0) > (row.status === 'uninstalled' ? 1 : 0);

/**
 * True when the row was made well after the ledger first saw the agent
 * installed in that pod: an earlier row there is gone, and so is who installed
 * it. The ledger is written just before the row, so an hour covers a slow or
 * retried install, and the nightly cleanup that ran until 2026-12 deleted a row
 * only after days.
 */
const REMADE_AFTER_MS = 60 * 60 * 1000;
const remade = (row: KeptInstall, firstInstalledAt: Map<string, Date>): boolean => {
  const first = firstInstalledAt.get(String(row.podId));
  // The id carries when the row was inserted: only the staging seed sets its own.
  return Boolean(first)
    && new mongoose.Types.ObjectId(String(row._id)).getTimestamp().getTime() - first!.getTime() > REMADE_AFTER_MS;
};

/** The people who put it in a pod themselves: not by a DM with it, nor by a mention that pulled it in. */
export const installersAmong = (botId: unknown, rows: KeptInstall[]): string[] => (
  [...new Set(rows
    .filter((row) => !isDmRow(row) && row.config?.autoJoinSource !== 'mention-resolution')
    .map((row) => idOf(row.installedBy))
    .filter((id) => id && id !== idOf(botId)))]
);

/**
 * `from`: where the answer came from. 'unlisted' and 'listed' mean nobody is
 * on record. Anybody could install a listed agent, so a 'listed' owner is
 * worked out from the installs that are left. Don't put it on record from here.
 */
export type SoleOwner = { ownerId: string; from: 'record' | 'unlisted' | 'listed' };

/**
 * Whose agent this is wherever it is installed, or null when it is nobody's
 * alone. The owner on its record, else the one person who ever installed it,
 * if its registry entry is theirs too. Connecting an agent makes that entry in
 * the person's name, on the web and with `commonly agent attach`, which lists
 * it. Anything else is shared under one identity: a built-in agent, somebody
 * else's listing, or one with no entry left, since a publisher can delete a
 * listing. Uninstalled copies count, because whoever took it out again used the
 * same memory.
 *
 * Anybody can install a listed agent, and its rows can be gone by now, so that
 * one also asks the installer ledger, which outlives them. The ledger names
 * people who only messaged or mentioned it too, and doesn't say who installed
 * it where. So somebody else it names is passed over only when they still have
 * a row (a DM or a mention, or they'd be counted above), every pod the ledger
 * lists has one, and no pod's row came back from uninstalled or was made again
 * after an earlier one was deleted, since both can lose who put it there first.
 * That refuses some agents only one person installed. It can't see installs
 * from before the ledger, nor which pod one was in from the day before the
 * ledger's pod list began.
 *
 * A failed read throws, so an error is never taken for "nobody".
 */
export const soleOwnerOrThrow = async (
  { name, instance, bot }: { name: string; instance: string; bot: NonNullable<AgentLike> }, kept?: KeptInstall[],
): Promise<SoleOwner | null> => {
  if (bot.botMetadata?.ownerUserId) return { ownerId: String(bot.botMetadata.ownerUserId), from: 'record' };
  const rows = kept || await keptInstalls(name, instance);
  const installers = installersAmong(bot._id, rows);
  if (installers.length !== 1) return null;
  const [ownerId] = installers;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const names: string[] = require('./agentIdentityService').identityNames(name);
  const entries = await AgentRegistry.find({ agentName: { $in: names } })
    .select('registry ephemeral publisher.userId').lean() as Array<{
      registry?: string; ephemeral?: boolean; publisher?: { userId?: unknown };
    }>;
  if (!entries.length || entries.some((entry) => (
    entry.registry === 'commonly-official' || idOf(entry.publisher?.userId) !== ownerId
  ))) return null;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { reservedAgentNameRefusal } = require('./agentNameReservation');
  if (instance === 'default' && await reservedAgentNameRefusal(name)) return null;
  if (entries.every((entry) => entry.ephemeral === true)) return { ownerId, from: 'unlisted' };
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { installersOf } = require('../repositories/agentInstallerRepository');
  const ledger = await installersOf(names, instance) as {
    installers: string[]; pods: string[]; firstInstalledAt: Map<string, Date>;
  } | null;
  const others = (ledger?.installers || []).filter((id) => id !== ownerId && id !== idOf(bot._id));
  if (others.length) {
    const people = new Set(rows.map((row) => idOf(row.installedBy)));
    const pods = new Set(rows.map((row) => String(row.podId)));
    if (others.some((id) => !people.has(id)) || ledger!.pods.some((id) => !pods.has(id))
      || rows.some((row) => !isDmRow(row) && (cameBack(row) || remade(row, ledger!.firstInstalledAt)))) return null;
  }
  return { ownerId, from: 'listed' };
};

/** The people listed in a pod's members (Pod.members only, never createdBy). */
export const humanMemberIds = async (pod: { members?: unknown[] } | null | undefined): Promise<string[]> => {
  const ids = [...new Set((pod?.members || []).map((member) => idOf(member)).filter(Boolean))];
  return [...await peopleAmong(ids)];
};

/**
 * True when every person in the pod is one of the agent's owners: a solo pod,
 * a 1:1 agent room, or a pod whose only people are the installer and the
 * ownerUserId. False when the agent has no human owner.
 */
export const everyPersonIsOwner = (personIds: string[], owners: AgentOwners): boolean => (
  personIds.length > 0 && personIds.every((id) => isOwner(owners, id))
);

/** everyPersonIsOwner, read from the pod's current members. */
export const ownerIsOnlyHuman = async (
  pod: { members?: unknown[] } | null | undefined, owners: AgentOwners,
): Promise<boolean> => everyPersonIsOwner(await humanMemberIds(pod), owners);

/**
 * Both owners of every agent among a pod's members, in two reads: the pod's
 * live installations, then which candidate ids are people. Members that are
 * people, or agents with no human owner, are left out of the map.
 */
export const ownersForPod = async (podId: unknown, members: AgentLike[]): Promise<Map<string, AgentOwners>> => {
  const owners = new Map<string, AgentOwners>();
  try {
    const pod = idOf(podId);
    const agents = (members || []).filter((member) => installKey(member) && idOf(member?._id));
    if (!pod || !agents.length) return owners;
    const installs = await AgentInstallation.find({
      podId: new mongoose.Types.ObjectId(pod),
      agentName: { $in: [...new Set(agents.map((agent) => installKey(agent)!.agentName))] },
      status: LIVE_INSTALL,
    }).select('agentName instanceId installedBy config.runtime.tasksOnlyFrom').lean() as Array<{
      agentName: string; instanceId?: string; installedBy?: unknown; config?: { runtime?: { tasksOnlyFrom?: string } };
    }>;
    const installOf = new Map(installs.map((row) => [`${row.agentName}:${row.instanceId || 'default'}`, row]));
    const candidates = agents.map((agent) => {
      const key = installKey(agent)!;
      const install = installOf.get(`${key.agentName}:${key.instanceId}`);
      return {
        agentId: idOf(agent?._id),
        installedBy: idOf(install?.installedBy),
        tasksOnlyFrom: { userId: idOf(install?.config?.runtime?.tasksOnlyFrom), assignee: boardNameOf(key) },
        ownerUserId: idOf(agent?.botMetadata?.ownerUserId),
      };
    });
    const people = await peopleAmong(candidates.flatMap((row) => [row.installedBy, row.ownerUserId]
      .filter((id) => id && id !== row.agentId)));
    const person = (id: string, agentId: string) => (id && id !== agentId && people.has(id) ? id : null);
    candidates.forEach((row) => {
      const found = { installedBy: person(row.installedBy, row.agentId), ownerUserId: person(row.ownerUserId, row.agentId) };
      if (found.installedBy || found.ownerUserId) {
        owners.set(row.agentId, { ...found, ...(row.tasksOnlyFrom.userId ? { tasksOnlyFrom: row.tasksOnlyFrom } : {}) });
      }
    });
  } catch (error) {
    console.warn('[agent-owner] pod owner lookup failed; naming nobody:', (error as Error).message);
  }
  return owners;
};

/** The shown owner of every agent among a pod's members (ownersForPod, then displayOwnerId). */
export const displayOwnersForPod = async (podId: unknown, members: AgentLike[]): Promise<Map<string, string>> => {
  const shown = new Map<string, string>();
  (await ownersForPod(podId, members)).forEach((owners, agentId) => {
    const id = displayOwnerId(owners);
    if (id) shown.set(agentId, id);
  });
  return shown;
};

export default {
  resolveAgentOwners, resolveAgentOwnersOrThrow, displayOwnerId, isOwner, ownersForPod, displayOwnersForPod,
  humanMemberIds, everyPersonIsOwner, ownerIsOnlyHuman, keptInstalls, installersAmong, soleOwnerOrThrow,
};

// CJS compat: let require() return the default export directly
module.exports = exports.default; Object.assign(module.exports, exports);

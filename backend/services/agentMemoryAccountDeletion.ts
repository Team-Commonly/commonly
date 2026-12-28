/**
 * F775 §A9: what account deletion does to agent notes. Its own module so the
 * sweep step stays one line beside F722's memory step.
 *
 * - Every note kept in the person's own DM with an agent goes (the solo test
 *   usually deletes that pod already; this catches the ones it keeps), found
 *   by the person the note names, or by the room when it is theirs alone.
 * - Every pending note they caused, in any pod, goes.
 * - A confirmed note they caused stays with the pod, its source now "a
 *   deleted account": their id leaves the note, its history and its writers.
 * - When they are an agent's sole owner, its owner-private notes go. A shared
 *   identity's are untouched. Their own pods are deleted first, and that
 *   removes the installation rows, so an agent that lived only in their pods
 *   is found through the list the deletion receipt saved when they asked and
 *   through the installer ledger (a pod deleted before they asked had already
 *   taken its rows, so the receipt's list can miss it), and its notes go
 *   unless someone else has installed it.
 * - A sole owner by install rows is judged on those rows alone: they already
 *   leave out other people's DM rooms, and the ledger can't tell a DM room's
 *   opener from an installer, so checking it would keep their notes.
 *
 * Idempotent: every sweep round runs it again. Runs after revokeOwnedAccess is
 * attempted (the sweep goes on even if pausing their installations failed);
 * paused rows still count as theirs. A note a still-active runtime adds
 * meanwhile goes in the next round.
 */
import { Types } from 'mongoose';
import { ownsIdentityCountingPaused } from './runtimeIdentityOwnership';
import { installationIdentityFilter, IDENTITY_COLLATION } from './agentInstallationIdentity';
import { identitiesInstalledBy, installersOf } from '../repositories/agentInstallerRepository';
import AccountDeletion from '../models/AccountDeletion';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');

const NOTE = { type: 'agent-note' };

type Identity = { agentName: string; instanceId: string };
const keyOf = (identity: Identity) => (
  `${String(identity.agentName)}:${String(identity.instanceId || 'default')}`.toLowerCase()
);

/**
 * The identities this person is now the sole owner of (paused rows count as
 * theirs). A stored instance id can be mixed-case, and the ownership check
 * reads rows with none only for a lower-case `default`, so it is lower-cased
 * first: otherwise another person's older row goes unseen.
 */
export const soleOwnedIdentitiesOf = async (userId: string): Promise<Identity[]> => {
  if (!Types.ObjectId.isValid(userId)) return [];
  const rows = await AgentInstallation.aggregate([
    { $match: { installedBy: new Types.ObjectId(userId) } },
    { $group: { _id: { agentName: '$agentName', instanceId: { $toLower: { $ifNull: ['$instanceId', 'default'] } } } } },
  ]) as Array<{ _id: Identity }>;
  const owned: Identity[] = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const { _id: identity } of rows) {
    // eslint-disable-next-line no-await-in-loop
    if ((await ownsIdentityCountingPaused(userId, identity.agentName, identity.instanceId)).owned) {
      owned.push({ agentName: String(identity.agentName).toLowerCase(), instanceId: identity.instanceId });
    }
  }
  return owned;
};

/**
 * Clear an identity's owner-private memory (ADR-003 §A1): the owner's DM
 * notes, what a CAP driver saved in the owner's DM, what a client in several
 * pods saved with no pod, and the cycles it saved with no pod. Agent-wide
 * memory (soul, runtime_meta), held legacy memory and pod notes stay. Held
 * legacy memory includes what placement couldn't place: it keeps it in
 * owner_notes (`via: 'placement'`), and those entries stay too.
 * Matched as install rows match an identity (IDENTITY_COLLATION), so a record
 * cased differently isn't missed. Idempotent. Used when a sole owner's account
 * goes and when the agent is handed to someone else.
 */
export const clearOwnerPrivateMemory = async (identity: Identity): Promise<void> => {
  const record = { agentName: String(identity.agentName).toLowerCase(), instanceId: identity.instanceId || 'default' };
  await AgentMemory.updateMany(record, {
    $unset: { 'sections.owner_dm': '', 'sections.nopod': '' },
    $pull: {
      'sections.owner_notes.entries': { via: { $ne: 'placement' } },
      'sections.cycles.entries': { noPod: true },
    },
  }).collation(IDENTITY_COLLATION);
  // With nothing held left in it, owner_notes goes whole, as it did before.
  await AgentMemory.updateMany({
    ...record,
    'sections.owner_notes': { $exists: true },
    $or: [{ 'sections.owner_notes.entries': { $size: 0 } }, { 'sections.owner_notes.entries': { $exists: false } }],
  }, { $unset: { 'sections.owner_notes': '' } }).collation(IDENTITY_COLLATION);
};

/** Anyone but this person on an install row (any status, or none recorded) or in the ledger. */
const someoneElseInstalled = async (identity: Identity, userId: string): Promise<boolean> => {
  const agentName = String(identity.agentName).toLowerCase();
  const instanceId = String(identity.instanceId || 'default').toLowerCase();
  const otherRow = await AgentInstallation.exists({
    ...installationIdentityFilter(agentName, instanceId),
    installedBy: { $ne: new Types.ObjectId(userId) },
  }).collation(IDENTITY_COLLATION);
  if (otherRow) return true;
  const ledger = await installersOf([agentName], instanceId);
  return Boolean(ledger?.installers.some((installer) => installer !== userId));
};

/**
 * The agent-rooms whose only person is this one (DM membership is kept as
 * history when an account goes, so the rooms still list them). A room with
 * anyone else who isn't a bot isn't theirs alone, and keeps its rows.
 */
const theirOwnAgentRooms = async (person: Types.ObjectId, among?: string[]): Promise<Types.ObjectId[]> => {
  const rooms = await Pod.find({
    type: 'agent-room', members: person, ...(among ? { _id: { $in: among } } : {}),
  }).select('_id members').lean() as
    Array<{ _id: Types.ObjectId; members?: unknown[] }>;
  const others = [...new Set(rooms.flatMap((room) => (room.members || []).map(String)))]
    .filter((id) => id !== String(person) && Types.ObjectId.isValid(id));
  const people = new Set((await User.find({ _id: { $in: others }, isBot: { $ne: true } }).select('_id').lean() as
    Array<{ _id: unknown }>).map((user) => String(user._id)));
  return rooms
    .filter((room) => !(room.members || []).some((member) => people.has(String(member))))
    .map((room) => room._id);
};

/**
 * The cycles and exchanges an identity logged in this person's own rooms
 * with it, under each of its names. A handover clears them with the rest of
 * the last owner's private memory: account deletion gets the same result by
 * deleting the room. The rooms come from the pods the records name, so a
 * room the agent has already left is still found. Idempotent.
 */
export const clearRoomLogsOf = async (agentNames: string[], instanceId: string, userId: string): Promise<void> => {
  if (!Types.ObjectId.isValid(userId) || !agentNames.length) return;
  const records = { agentName: { $in: agentNames.map((name) => String(name).toLowerCase()) }, instanceId: instanceId || 'default' };
  const found = await AgentMemory.find(records).collation(IDENTITY_COLLATION)
    .select('sections.cycles.entries.podId sections.system_exchanges.entries.surfacePodId').lean() as
    Array<{ sections?: { cycles?: { entries?: Array<{ podId?: unknown }> }; system_exchanges?: { entries?: Array<{ surfacePodId?: unknown }> } } }>;
  const named = [...new Set(found.flatMap((record) => [
    ...(record.sections?.cycles?.entries || []).map((entry) => entry.podId),
    ...(record.sections?.system_exchanges?.entries || []).map((entry) => entry.surfacePodId),
  ]).filter(Boolean).map(String))].filter((id) => Types.ObjectId.isValid(id));
  if (!named.length) return;
  const rooms = (await theirOwnAgentRooms(new Types.ObjectId(userId), named)).map(String);
  if (!rooms.length) return;
  // Pod ids are stored as strings on both entries.
  await AgentMemory.updateMany(records, {
    $pull: {
      'sections.cycles.entries': { podId: { $in: rooms } },
      'sections.system_exchanges.entries': { surfacePodId: { $in: rooms } },
    },
  }).collation(IDENTITY_COLLATION);
};

export const deleteAgentNotesFor = async (userId: string): Promise<void> => {
  if (!Types.ObjectId.isValid(userId)) return;
  const person = new Types.ObjectId(userId);

  await PodAsset.deleteMany({ ...NOTE, 'note.dmPersonId': person });
  // A row saved in their agent-room before rows named the person (a CAP
  // driver's sections did not): every agent row in a room that is theirs alone.
  const rooms = await theirOwnAgentRooms(person);
  if (rooms.length) await PodAsset.deleteMany({ ...NOTE, podId: { $in: rooms } });
  await PodAsset.deleteMany({ ...NOTE, 'note.causedBy': person, 'note.status': { $ne: 'current' } });
  await PodAsset.updateMany(
    { ...NOTE, 'note.history.by': person },
    { $set: { 'note.history.$[entry].by': null } },
    { arrayFilters: [{ 'entry.by': person }] },
  );
  // Confirmed notes only: a pending note a turn adds after the delete above
  // keeps their id, so the next round's delete still finds it.
  await PodAsset.updateMany(
    { ...NOTE, 'note.causedBy': person, 'note.status': 'current' },
    { $set: { 'note.causedBy': null, 'note.causedByKind': 'deleted' }, $pull: { writers: person } },
  );

  const goes = new Map<string, Identity>();
  (await soleOwnedIdentitiesOf(userId)).forEach((identity) => goes.set(keyOf(identity), identity));
  // What they owned when they asked, saved before their pods (and those pods'
  // install rows) went, and everything the ledger says they installed: a pod
  // deleted before they asked took its rows, so the receipt's list misses it.
  // Each still goes only if nobody else is on record.
  const receipt = await AccountDeletion.findById(userId).select('ownedIdentities').lean();
  const recorded: Identity[] = [...(receipt?.ownedIdentities ?? []), ...await identitiesInstalledBy(userId)];
  // eslint-disable-next-line no-restricted-syntax
  for (const identity of recorded) {
    // eslint-disable-next-line no-await-in-loop
    if (!goes.has(keyOf(identity)) && !await someoneElseInstalled(identity, userId)) {
      goes.set(keyOf(identity), { agentName: String(identity.agentName).toLowerCase(), instanceId: identity.instanceId || 'default' });
    }
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const identity of goes.values()) {
    // eslint-disable-next-line no-await-in-loop
    await clearOwnerPrivateMemory(identity);
  }
};

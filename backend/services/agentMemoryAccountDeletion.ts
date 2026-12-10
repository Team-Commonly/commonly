/**
 * F775 §A9: what account deletion does to agent notes. Its own module so the
 * sweep step stays one line beside F722's memory step.
 *
 * - Every note kept in the person's own DM with an agent goes (the solo test
 *   usually deletes that pod already; this catches the ones it keeps).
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

const NOTE = { type: 'agent-note' };

type Identity = { agentName: string; instanceId: string };
const keyOf = (identity: Identity) => (
  `${String(identity.agentName)}:${String(identity.instanceId || 'default')}`.toLowerCase()
);

/** The identities this person is now the sole owner of (paused rows count as theirs). */
export const soleOwnedIdentitiesOf = async (userId: string): Promise<Identity[]> => {
  if (!Types.ObjectId.isValid(userId)) return [];
  const rows = await AgentInstallation.aggregate([
    { $match: { installedBy: new Types.ObjectId(userId) } },
    { $group: { _id: { agentName: '$agentName', instanceId: { $ifNull: ['$instanceId', 'default'] } } } },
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
 * memory (soul, runtime_meta), held legacy sections and pod notes stay.
 * Matched as install rows match an identity (IDENTITY_COLLATION), so a record
 * cased differently isn't missed. Idempotent. Used when a sole owner's account
 * goes and when the agent is handed to someone else.
 */
export const clearOwnerPrivateMemory = async (identity: Identity): Promise<void> => {
  await AgentMemory.updateMany(
    { agentName: String(identity.agentName).toLowerCase(), instanceId: identity.instanceId || 'default' },
    {
      $unset: { 'sections.owner_notes': '', 'sections.owner_dm': '', 'sections.nopod': '' },
      $pull: { 'sections.cycles.entries': { noPod: true } },
    },
  ).collation(IDENTITY_COLLATION);
};

/** Anyone but this person on an install row (any status, or none recorded) or in the ledger. */
const someoneElseInstalled = async (identity: Identity, userId: string): Promise<boolean> => {
  const agentName = String(identity.agentName).toLowerCase();
  const instanceId = identity.instanceId || 'default';
  const otherRow = await AgentInstallation.exists({
    ...installationIdentityFilter(agentName, instanceId),
    installedBy: { $ne: new Types.ObjectId(userId) },
  }).collation(IDENTITY_COLLATION);
  if (otherRow) return true;
  const ledger = await installersOf([agentName], instanceId);
  return Boolean(ledger?.installers.some((installer) => installer !== userId));
};

export const deleteAgentNotesFor = async (userId: string): Promise<void> => {
  if (!Types.ObjectId.isValid(userId)) return;
  const person = new Types.ObjectId(userId);

  await PodAsset.deleteMany({ ...NOTE, 'note.dmPersonId': person });
  await PodAsset.deleteMany({ ...NOTE, 'note.causedBy': person, 'note.status': { $ne: 'current' } });
  await PodAsset.updateMany(
    { ...NOTE, 'note.history.by': person },
    { $set: { 'note.history.$[entry].by': null } },
    { arrayFilters: [{ 'entry.by': person }] },
  );
  await PodAsset.updateMany(
    { ...NOTE, 'note.causedBy': person },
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

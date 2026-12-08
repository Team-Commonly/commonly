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
 *   identity's are untouched.
 *
 * Idempotent: every sweep round runs it again. Runs after revokeOwnedAccess,
 * which pauses their installations; paused rows still count as theirs.
 */
import { Types } from 'mongoose';
import { ownsIdentityCountingPaused } from './runtimeIdentityOwnership';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');

const NOTE = { type: 'agent-note' };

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

  const identities = await AgentInstallation.aggregate([
    { $match: { installedBy: person } },
    { $group: { _id: { agentName: '$agentName', instanceId: { $ifNull: ['$instanceId', 'default'] } } } },
  ]) as Array<{ _id: { agentName: string; instanceId: string } }>;
  // eslint-disable-next-line no-restricted-syntax
  for (const { _id: identity } of identities) {
    // eslint-disable-next-line no-await-in-loop
    const owned = await ownsIdentityCountingPaused(userId, identity.agentName, identity.instanceId);
    if (owned.owned) {
      // eslint-disable-next-line no-await-in-loop
      await AgentMemory.updateOne(
        { agentName: String(identity.agentName).toLowerCase(), instanceId: identity.instanceId },
        // All three are owner-private (ADR-003 §A1): the owner's DM notes, what
        // a CAP driver saved in the owner's DM, and what a client in several
        // pods saved with no pod.
        { $unset: { 'sections.owner_notes': '', 'sections.owner_dm': '', 'sections.nopod': '' } },
      );
    }
  }
};

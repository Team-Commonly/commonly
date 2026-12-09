import mongoose, { Document, Schema, Types } from 'mongoose';

// Minimal durable deletion intent. Retain the opaque identity after User is
// gone so an upload already in flight cannot strand bytes on a cleanup error.
// No email, profile, password or token material belongs on this record.
interface IAccountDeletion extends Document {
  _id: Types.ObjectId;
  createdAt: Date;
  lastSweptAt?: Date;
  // F718: set only on receipts written since F718, so the pass that deletes
  // the pods only this person used never runs for an earlier deletion. Those
  // are a separate, gated backfill.
  soloPodsDue?: boolean;
  // The pods the pass found, saved before it deletes any, so a retry works from
  // this list rather than memberships that may be gone by then. Each pod comes
  // off as it's deleted (or turns out to be gone, or used by someone else).
  soloPodIds?: string[];
  // When the list ran out. Later rounds skip the pass, so a pod someone else
  // used stays shared after they leave.
  soloPodsDeletedAt?: Date;
  // When a closed pod on the list is next due its final scan. The sweep takes
  // due receipts before its rotation, which comes round to a receipt only
  // every (receipts / batch) minutes; a close left that long runs out of time
  // and starts over.
  soloPodsCheckAt?: Date;
  // F659: when the sweep last started this person's pod offers. The offers
  // pass takes the round's receipts least recently tried first, so one whose
  // offer keeps using the round's whole bound never keeps the rest waiting.
  podOffersTriedAt?: Date;
  // F722: set only on receipts written since F722, whose pass writes down
  // each pod it deletes (soloPodsDeleted). Only those receipts take an agent's
  // memory with the person; earlier ones keep every agent's memory.
  memoryDue?: boolean;
  // Each pod the pass deleted, written once its record is gone. A pod the
  // memory pass finds gone and not on this list went some other way.
  soloPodsDeleted?: string[];
  // When the memory pass last deleted memory, found a record written while
  // it ran, or first ran. The pass is marked done only by a later round, at
  // least soloPodSettle after this, that finds nothing to delete, so a write
  // already under way when the runtimes paused has landed and been judged.
  memoryCleanAt?: Date;
  // When the memory pass finished, after the pods. Later rounds skip it.
  memoryCheckedAt?: Date;
  // F775: the agent identities they were the sole owner of when they asked,
  // saved before their pods go. Deleting a pod removes its installation rows,
  // so an agent that lived only in their pods can't be found by them later,
  // and its owner-private notes must still go (agentMemoryAccountDeletion).
  ownedIdentities?: Array<{ agentName: string; instanceId: string }>;
}
const schema = new Schema<IAccountDeletion>({
  _id: { type: Schema.Types.ObjectId, required: true },
  createdAt: { type: Date, default: Date.now },
  lastSweptAt: { type: Date },
  soloPodsDue: { type: Boolean },
  // No default: an absent list means the pass hasn't looked yet.
  soloPodIds: { type: [String], default: undefined },
  soloPodsDeletedAt: { type: Date },
  soloPodsCheckAt: { type: Date },
  podOffersTriedAt: { type: Date },
  memoryDue: { type: Boolean },
  soloPodsDeleted: { type: [String], default: undefined },
  memoryCleanAt: { type: Date },
  memoryCheckedAt: { type: Date },
  // No default: an absent list means a receipt from before F775.
  ownedIdentities: {
    type: [new Schema({ agentName: { type: String, required: true }, instanceId: { type: String, required: true } }, { _id: false })],
    default: undefined,
  },
});
schema.index({ lastSweptAt: 1, _id: 1 });
schema.index({ soloPodsCheckAt: 1, _id: 1 });
export default mongoose.model<IAccountDeletion>('AccountDeletion', schema);
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);

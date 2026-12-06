import mongoose, { Document, Schema, Types } from 'mongoose';

// Minimal durable deletion intent. Retain the opaque identity after User is
// gone so an upload already in flight cannot strand bytes on a cleanup error.
// No email, profile, password or token material belongs on this record.
interface IAccountDeletion extends Document {
  _id: Types.ObjectId;
  createdAt: Date;
  lastSweptAt?: Date;
  // F718: when a pass deleted the pods only this person used. Later rounds
  // skip that step, so a pod someone else used stays shared after they leave.
  soloPodsDeletedAt?: Date;
}
const schema = new Schema<IAccountDeletion>({
  _id: { type: Schema.Types.ObjectId, required: true },
  createdAt: { type: Date, default: Date.now },
  lastSweptAt: { type: Date },
  soloPodsDeletedAt: { type: Date },
});
schema.index({ lastSweptAt: 1, _id: 1 });
export default mongoose.model<IAccountDeletion>('AccountDeletion', schema);
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);

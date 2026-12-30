import mongoose, { Document, Model, Schema } from 'mongoose';
import { dualStorePlugin } from '../repositories/dualStore';

/** What an event asks for, without a word anyone wrote in it (services/githubDeliveryService.ts). */
export interface GithubDeliveryWork {
  /** The pod that followed the repository when the event came. */
  podId: string;
  eventType: string;
  payload: { action: string; pull_request?: { merged: true }; review?: { state: string } };
  location: { installationId: string; owner: string; repo: string; number: string };
  receivedAt: Date;
  /** When the last run began, and how many came after the first. */
  startedAt: Date;
  tries: number;
  /** A merge's tasks are finished, so a later run leaves tasks alone. */
  tasksDone?: boolean;
}

/** Permanent replay receipt: a delivery can be sent again by hand days later. */
interface IGithubGigDelivery extends Document {
  deliveryId: string;
  bodyHash: string;
  /** What the event still asks for. Gone once that's done. */
  work?: GithubDeliveryWork;
  createdAt: Date;
}

const GithubGigDeliverySchema = new Schema<IGithubGigDelivery>({
  deliveryId: { type: String, required: true, unique: true },
  bodyHash: { type: String, required: true },
  work: { type: Schema.Types.Mixed },
}, { timestamps: { createdAt: true, updatedAt: false } });

// Older receipts may predate body hashing. Index only new receipts so an
// upgrade does not collide on their missing bodyHash field.
GithubGigDeliverySchema.index({ bodyHash: 1 }, {
  unique: true, partialFilterExpression: { bodyHash: { $type: 'string' } },
});
// Sparse: only the few that aren't done.
GithubGigDeliverySchema.index({ 'work.startedAt': 1 }, { sparse: true });
// ADR-034 step 2: the repair markers (pgVersion, pgPending, pgDeleted) and their sparse index.
dualStorePlugin(GithubGigDeliverySchema);

export const GithubGigDelivery: Model<IGithubGigDelivery> = mongoose.model<IGithubGigDelivery>('GithubGigDelivery', GithubGigDeliverySchema);
export default GithubGigDelivery;
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

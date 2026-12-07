/**
 * F659: a handover of an agent or a pod from one person to another.
 *
 * The owner (or an instance admin, once the owner is gone) starts one, and
 * nothing moves until the person it names accepts it. Accepting moves billing
 * (a hosted agent's caps follow `installedBy`), approval duty and the pod
 * creator's powers, so it is never done for them. A record is pending until it
 * is accepted, declined, cancelled or past `expiresAt`. At most one is pending
 * per agent or pod, enforced by the partial unique index below.
 */
import mongoose, { Document, Schema, Types } from 'mongoose';

export type OwnershipTransferKind = 'agent' | 'pod';
export type OwnershipTransferStatus = 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
/** Who started it: the owner, an instance admin, or the server (a deleted creator's pod). */
export type OwnershipTransferStarter = 'owner' | 'admin' | 'system';

export const OWNERSHIP_TRANSFER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface IOwnershipTransfer extends Document {
  kind: OwnershipTransferKind;
  /** `agent:<name>:<instance>` or `pod:<id>`: one pending record per key. */
  targetKey: string;
  agentName?: string;
  instanceId?: string;
  agentUserId?: Types.ObjectId;
  podId?: Types.ObjectId;
  fromUserId: Types.ObjectId;
  toUserId: Types.ObjectId;
  startedBy?: Types.ObjectId | null;
  starter: OwnershipTransferStarter;
  status: OwnershipTransferStatus;
  expiresAt: Date;
  endedAt?: Date;
  /** The pod the recipient's Needs-you row sits in. */
  noticePodId?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ownershipTransferSchema = new Schema<IOwnershipTransfer>({
  kind: { type: String, enum: ['agent', 'pod'], required: true },
  targetKey: { type: String, required: true },
  agentName: { type: String },
  instanceId: { type: String },
  agentUserId: { type: Schema.Types.ObjectId, ref: 'User' },
  podId: { type: Schema.Types.ObjectId, ref: 'Pod' },
  fromUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  toUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  startedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  starter: { type: String, enum: ['owner', 'admin', 'system'], required: true },
  status: {
    type: String, enum: ['pending', 'accepted', 'declined', 'cancelled', 'expired'], default: 'pending', required: true,
  },
  expiresAt: { type: Date, required: true },
  endedAt: { type: Date },
  noticePodId: { type: Schema.Types.ObjectId, ref: 'Pod' },
}, { timestamps: true });

ownershipTransferSchema.index({ targetKey: 1 }, { unique: true, partialFilterExpression: { status: 'pending' } });
ownershipTransferSchema.index({ toUserId: 1, status: 1 });
ownershipTransferSchema.index({ fromUserId: 1, status: 1 });
ownershipTransferSchema.index({ status: 1, expiresAt: 1 });

export const agentTargetKey = (agentName: string, instanceId: string): string => (
  `agent:${agentName.toLowerCase()}:${(instanceId || 'default').toLowerCase()}`
);
export const podTargetKey = (podId: unknown): string => `pod:${String(podId)}`;

export default mongoose.model<IOwnershipTransfer>('OwnershipTransfer', ownershipTransferSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

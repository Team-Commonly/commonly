import mongoose, { Schema, Document, Types, Model } from 'mongoose';

export const INVITE_SOURCES = ['pod-menu', 'first-agent-post', 'scout-first-session', 'solo-pod', 'workspace-own-agent'] as const;

interface IPodInvite extends Document {
  token: string;
  podId: Types.ObjectId;
  createdBy: Types.ObjectId;
  expiresAt?: Date | null;
  maxUses?: number | null;
  useCount: number;
  revokedAt?: Date | null;
  lastUsedAt?: Date | null;
  source?: typeof INVITE_SOURCES[number];
  /** Snapshot of the inviter's first observed workspace session, never client-set. */
  inviterFirstSessionAt?: Date;
  /** First distinct outside human joining; repeated uses and bots never set it. */
  firstTeammateJoinedAt?: Date;
  /**
   * F781: one thing the inviter's agent did here, checked on create and on
   * every read (services/inviteHighlight). Never display text.
   */
  highlight?: { kind: 'task-done' | 'file-shared'; refId: string; agentUserId: Types.ObjectId } | null;
  createdAt: Date;
  updatedAt: Date;
  isUsable(): boolean;
}

const PodInviteSchema = new Schema<IPodInvite>(
  {
    token: { type: String, required: true, unique: true, index: true },
    podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    expiresAt: { type: Date, default: null },
    maxUses: { type: Number, default: null },
    useCount: { type: Number, default: 0 },
    revokedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    source: { type: String, enum: INVITE_SOURCES },
    inviterFirstSessionAt: { type: Date },
    firstTeammateJoinedAt: { type: Date },
    highlight: {
      type: new Schema({
        kind: { type: String, enum: ['task-done', 'file-shared'], required: true },
        refId: { type: String, required: true, maxlength: 200 },
        agentUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true },
);

// Account deletion ends every link a person made.
PodInviteSchema.index({ createdBy: 1 });

PodInviteSchema.methods.isUsable = function isUsable(this: IPodInvite): boolean {
  if (this.revokedAt) return false;
  if (this.expiresAt && this.expiresAt.getTime() < Date.now()) return false;
  if (this.maxUses != null && this.useCount >= this.maxUses) return false;
  return true;
};

export const PodInvite: Model<IPodInvite> = mongoose.models.PodInvite
  || mongoose.model<IPodInvite>('PodInvite', PodInviteSchema);

export default PodInvite;

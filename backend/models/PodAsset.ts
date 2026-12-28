import mongoose, { Document, Schema, Types } from 'mongoose';

type PodAssetType =
  | 'summary'
  | 'integration-summary'
  | 'skill'
  | 'memory'
  | 'daily-log'
  | 'message'
  | 'thread'
  | 'file'
  | 'doc'
  | 'link'
  // F775: one note an agent kept in this pod, or (kind 'envelope') the
  // sections a CAP driver wrote for this pod. metadata.scope is 'agent'.
  | 'agent-note';

type PodAssetCreatedByType = 'system' | 'user' | 'agent';
type PodAssetStatus = 'active' | 'archived';

/** F775 (ADR-003 amendment §A2): what the server knows about one agent note. */
export interface IAgentNote {
  kind: 'note' | 'envelope';
  /** kind 'envelope': the CAP sections written for this pod (AgentMemory's shape). */
  sections?: Record<string, unknown>;
  status: 'current' | 'pending' | 'superseded';
  label: 'stays' | 'may-share' | 'private';
  causedBy?: Types.ObjectId | null;
  causedByKind: 'owner' | 'person' | 'agent' | 'unknown' | 'deleted';
  /** The one person of a non-owner's agent-room, for account deletion. */
  dmPersonId?: Types.ObjectId | null;
  runtime?: string;
  via?: string;
  /** kind 'envelope': /memory/sync idempotency for this scope (ADR-003 invariant 6). */
  syncKey?: string;
  /** kind 'envelope': new on every write (nextSyncVersion), so a sync sees what landed since it read (invariant 8). */
  syncVersion?: number;
  /** Placed from memory written before F775 (scripts/place-legacy-memory.js apply): one key per old note. */
  placementKey?: string;
  // Owner controls, used from F786; declared here so they need no schema change.
  reviewAt?: Date;
  supersededBy?: Types.ObjectId | null;
  supersededAt?: Date;
  derivedFrom?: Types.ObjectId[];
  confirmedBy?: Types.ObjectId | null;
  confirmedAt?: Date;
  history?: { at: Date; action: string; by?: Types.ObjectId | null; guard?: string }[];
}

interface IPodAsset extends Document {
  podId: Types.ObjectId;
  type: PodAssetType;
  title: string;
  content: string;
  tags: string[];
  sourceType?: string | null;
  sourceRef: {
    summaryId?: Types.ObjectId | null;
    integrationId?: Types.ObjectId | null;
    messageId?: string | null;
  };
  metadata: Record<string, unknown>;
  createdBy?: Types.ObjectId | null;
  createdByType: PodAssetCreatedByType;
  /** Everyone who wrote to it through an authenticated route (F724). */
  writers?: Types.ObjectId[];
  status: PodAssetStatus;
  note?: IAgentNote;
  createdAt: Date;
  updatedAt: Date;
}

const PodAssetSchema = new Schema<IPodAsset>(
  {
    podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true, index: true },
    type: {
      type: String,
      enum: ['summary', 'integration-summary', 'skill', 'memory', 'daily-log', 'message', 'thread', 'file', 'doc', 'link', 'agent-note'],
      required: true,
      index: true,
    },
    title: { type: String, required: true, trim: true },
    content: { type: String, default: '' },
    tags: { type: [String], default: [], index: true },
    sourceType: { type: String, default: null },
    sourceRef: {
      summaryId: { type: Schema.Types.ObjectId, ref: 'Summary', default: null },
      integrationId: { type: Schema.Types.ObjectId, ref: 'Integration', default: null },
      messageId: { type: String, default: null },
    },
    metadata: { type: Schema.Types.Mixed, default: {} },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    createdByType: {
      type: String,
      enum: ['system', 'user', 'agent'],
      default: 'system',
      index: true,
    },
    // F724: everyone who wrote to the asset through an authenticated route,
    // its creator included, added with $addToSet. The solo check
    // (soloPodService) reads it, so a person's edit of an asset an agent made
    // counts as theirs. No default: a row loaded without it and saved whole
    // must not write an empty list over a writer added meanwhile.
    writers: { type: [Schema.Types.ObjectId], ref: 'User', default: undefined },
    status: { type: String, enum: ['active', 'archived'], default: 'active', index: true },
    // F775: only on type 'agent-note'. No default, so no other asset gains it.
    note: {
      type: new Schema({
        kind: { type: String, enum: ['note', 'envelope'], required: true },
        sections: { type: Schema.Types.Mixed, default: undefined },
        status: { type: String, enum: ['current', 'pending', 'superseded'], required: true },
        label: { type: String, enum: ['stays', 'may-share', 'private'], required: true },
        causedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        causedByKind: { type: String, enum: ['owner', 'person', 'agent', 'unknown', 'deleted'], required: true },
        dmPersonId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        runtime: { type: String },
        via: { type: String },
        syncKey: { type: String },
        syncVersion: { type: Number },
        placementKey: { type: String },
        reviewAt: { type: Date },
        supersededBy: { type: Schema.Types.ObjectId, default: null },
        supersededAt: { type: Date },
        derivedFrom: { type: [Schema.Types.ObjectId], default: undefined },
        confirmedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        confirmedAt: { type: Date },
        history: {
          type: [new Schema({
            at: { type: Date, required: true },
            action: { type: String, required: true },
            by: { type: Schema.Types.ObjectId, default: null },
            guard: { type: String },
          }, { _id: false })],
          default: undefined,
        },
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true },
);

PodAssetSchema.index({ podId: 1, createdAt: -1 });
PodAssetSchema.index({ podId: 1, tags: 1, createdAt: -1 });
// F775: an agent's notes in a pod, and the account-deletion reads by source.
PodAssetSchema.index(
  {
    podId: 1, 'metadata.agentName': 1, 'metadata.instanceId': 1, 'note.kind': 1, 'note.status': 1, createdAt: 1,
  },
  { partialFilterExpression: { type: 'agent-note' } },
);
PodAssetSchema.index({ 'note.causedBy': 1, 'note.status': 1 }, { partialFilterExpression: { type: 'agent-note' } });
PodAssetSchema.index({ 'note.dmPersonId': 1 }, { partialFilterExpression: { type: 'agent-note' } });
PodAssetSchema.index({ 'note.placementKey': 1 }, { unique: true, partialFilterExpression: { type: 'agent-note', 'note.placementKey': { $exists: true } } });
// One CAP section row per agent per pod, so two upserts can't make two.
PodAssetSchema.index(
  { podId: 1, 'metadata.agentName': 1, 'metadata.instanceId': 1 },
  { unique: true, partialFilterExpression: { type: 'agent-note', 'note.kind': 'envelope' } },
);
PodAssetSchema.index(
  { title: 'text', content: 'text', tags: 'text' },
  { weights: { title: 5, tags: 4, content: 1 } },
);

export default mongoose.model<IPodAsset>('PodAsset', PodAssetSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

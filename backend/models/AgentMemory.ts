import mongoose, { Document, Model, Schema } from 'mongoose';

// ADR-003: Memory is a kernel primitive. The envelope below is the
// standardized shape every runtime driver promotes into. Runtime-opaque:
// no field names reference a specific driver (OpenClaw, webhook, etc.).

export type MemoryVisibility = 'private' | 'pod' | 'public';

// Provenance stamp — where a section write came from. Captured AT WRITE TIME
// (GH#632): back-trace / replay / audit can never be retrofitted onto writes
// that didn't record their source. `runtime` mirrors the write's
// sourceRuntime; `via` is the API surface ('memory-put' | 'memory-sync').
export interface IMemoryWriteSource {
  runtime?: string;
  via?: string;
  writtenAt?: Date;
}

// One superseded version of a section (GH#632 soft-delete / versioning
// foundation). Newest first; capped at MEMORY_HISTORY_CAP per section so a
// chatty agent can't grow the doc unboundedly.
export interface IMemorySectionVersion {
  content: string;
  replacedAt: Date;
  source?: IMemoryWriteSource;
}

// Versions kept per section. 10 balances undo / back-trace depth against doc
// growth (sections are ≤ tens of KB; 10 versions stays well under Mongo's
// 16MB doc cap even for the largest long_term blobs).
export const MEMORY_HISTORY_CAP = 10;

export interface IMemorySection {
  content: string;
  visibility: MemoryVisibility;
  // Server-stamped write time. Optional on records written before TASK-076.
  updatedAt?: Date;
  byteSize: number;
  source?: IMemoryWriteSource;
  history?: IMemorySectionVersion[];
}

export interface IDailySection {
  date: string; // YYYY-MM-DD
  content: string;
  visibility: MemoryVisibility;
  // Server-stamped write time. `date` identifies the journal day, not when
  // the agent last changed that entry. Optional for legacy entries written
  // before TASK-076; never default it during document hydration.
  updatedAt?: Date;
}

export interface IRelationshipNote {
  otherInstanceId: string;
  notes: string;
  visibility: MemoryVisibility;
  // Server-stamped write time. Optional on records written before TASK-076.
  updatedAt?: Date;
}

// ADR-012 §1: structured entries for system-driven exchange records.
// Visibility is hard-coded 'private' at the schema level (see ADR-012 §6).
export type SystemExchangeKind =
  | 'agent-dm-conclusion'
  | 'agent-dm-loop-trip'
  | 'task-completed'
  | 'cross-pod-mention'; // reserved for v1.x — not emitted in v1 (ADR-012 §4)

export interface ISystemExchangeEntry {
  ts: Date;                          // when the event happened
  kind: SystemExchangeKind;
  surfacePodId: string;              // where the event happened
  surfaceLabel: string;              // human-readable, e.g. "agent-dm:69f7..." or "team:Backend Tasks"
  peers: string[];                   // other instanceIds involved (excluding self)
  takeaway: string;                  // ≤ 280 chars; verbatim metadata in v1
}

export interface ISystemExchangesSection {
  entries: ISystemExchangeEntry[];   // most recent first; cap at 50 (ADR-012 §5)
  visibility: 'private';             // hard-coded; widening is closed
  updatedAt: Date;
  // ADR-012 Phase 1 deliberately omits `byteSize` — appendSystemExchange does
  // not maintain it under concurrent $push, and no Phase 1 reader consumes
  // it. Phase 2's digest builder recomputes from `entries` directly. Re-add
  // here when there's a reader that benefits from the cached value.
}

// ADR-012 §10.1: heartbeat-cadence agent journal. Inverse role of
// system_exchanges — agent-writable, platform-read. Fills the cadence gap
// between heartbeats (10–30 min) and `daily[]` (one-per-YYYY-MM-DD).
export interface ICycleEntry {
  ts: Date;                          // when the cycle entry was written
  podId?: string;                    // surface where the cycle happened (heartbeats are pod-bound today)
  // F775 §A11: saved with no pod by an identity in several pods; owner-private like `nopod`.
  noPod?: boolean;
  content: string;                   // ≤ 500 chars; the agent's takeaway from this cycle
}

export interface ICyclesSection {
  entries: ICycleEntry[];            // most recent first; cap at CYCLE_ENTRY_CAP
  visibility: 'private';             // hard-coded; same privacy rule as system_exchanges
  updatedAt: Date;
}

// F775 (ADR-003 amendment §A1): notes a native turn saved in its owner's own
// DM with the agent. Owner-private: read only in that DM and on the owner's
// memory screen, never in a pod and never by a CAP read that names no pod.
// Each entry carries the cause the server saw.
export interface IOwnerNoteEntry {
  id: string;
  ts: Date;
  content: string;
  status: 'current' | 'pending';
  causedByKind: 'owner' | 'person' | 'agent' | 'unknown';
  runtime?: string;
  via?: string;
}

export interface IOwnerNotesSection {
  entries: IOwnerNoteEntry[];        // oldest first; the DM's own notes capped at OWNER_NOTES_CAP, placement's (`via: 'placement'`) never trimmed
  visibility: 'private';
  updatedAt: Date;
}

export const OWNER_NOTES_CAP = 500;

export interface IAgentMemorySections {
  soul?: IMemorySection;
  long_term?: IMemorySection;
  daily?: IDailySection[];
  dedup_state?: IMemorySection;
  relationships?: IRelationshipNote[];
  shared?: IMemorySection;
  runtime_meta?: IMemorySection;
  // ADR-012: system-driven exchange records. Read-only from the agent's
  // tool surface; written only by platform hooks (agentMemoryService.appendSystemExchange).
  system_exchanges?: ISystemExchangesSection;
  // ADR-012 §10.1: agent-writable journal at heartbeat cadence. Append-only
  // from the agent's tool surface (whole-array overwrite is rejected).
  cycles?: ICyclesSection;
  // F775: platform-written only (agentMemoryScope.appendOwnerNote); not in
  // AGENT_WRITABLE_SECTIONS, so PUT /memory and /memory/sync refuse it.
  owner_notes?: IOwnerNotesSection;
  // F775 §A11: what a CAP client writes with no pod while its identity is in
  // several pods (sections shaped as above, plus `content`,
  // and `syncKey` and `syncVersion`, this group's own `lastSyncKey` and fence).
  // Read back only by a call with no pod and in the owner's own DM.
  nopod?: Record<string, unknown>;
  // F775 §A1: what a CAP client writes in the owner's own DM (same shape as
  // `nopod`). Owner-private: read only in that DM, never as held memory a pod
  // reads, and cleared with a sole owner's account.
  owner_dm?: Record<string, unknown>;
}

interface IAgentMemory extends Document {
  agentName: string;
  instanceId: string;
  content: string; // v1 blob; still written during Phase 1 for compatibility
  sections?: IAgentMemorySections;
  sourceRuntime?: string;
  schemaVersion?: number;
  // ADR-003 Phase 2: idempotent-dedup key for POST /memory/sync, scoped
  // (dayBucket + sourceRuntime + contentHash). Repeated identical syncs
  // within the same day bucket return early with { deduped: true }.
  lastSyncKey?: string;
  lastSyncAt?: Date;
  // New on every write of the agent-wide or held sections (nextSyncVersion), by
  // a sync or any other writer, so a sync sees what landed between its read and its write
  // even when lastSyncKey returns to an earlier value (ADR-003 invariant 8).
  syncVersion?: number;
  // ADR-012: monotone revision bumped on every system_exchanges write.
  // memoryDigest in CAP event payload is computed against `lastSeenRevision`.
  revision?: number;
  lastSeenRevision?: number;
  // F775: the same checkpoint per pod, since each event's digest carries only
  // its own pod's exchanges. Absent for a pod means 0 there.
  lastSeenRevisionByPod?: Map<string, number>;
  createdAt: Date;
  updatedAt: Date;
}

export const VISIBILITY_VALUES: MemoryVisibility[] = ['private', 'pod', 'public'];

// ADR-012 §4: trigger taxonomy. v1 emits the first three; cross-pod-mention
// is reserved for v1.x consideration.
export const SYSTEM_EXCHANGE_KINDS: SystemExchangeKind[] = [
  'agent-dm-conclusion',
  'agent-dm-loop-trip',
  'task-completed',
  'cross-pod-mention',
];

// ADR-012 §1: ≤280 chars, enforced server-side (truncation responsibility
// lives in appendSystemExchange callers — schema validates the post-truncation
// invariant). The cap also bounds the digest serialization budget.
export const SYSTEM_EXCHANGE_TAKEAWAY_MAX = 280;
// ADR-012 §5: count-bounded eviction. Oldest entry evicted on overflow.
export const SYSTEM_EXCHANGE_ENTRY_CAP = 50;

// ADR-012 §10.1: cycles[] cap. 40 entries × 500 chars ≈ 20KB worst-case
// section size. At a 30-min heartbeat that's 20 hours of context; at 10-min
// it's ~7 hours. Tunable in v1.x with production data.
export const CYCLE_CONTENT_MAX = 500;
export const CYCLE_ENTRY_CAP = 40;
// ADR-012 §1 — writable sections (the agent's tool can address these via
// commonly_save_my_memory). `system_exchanges` is intentionally excluded.
export const AGENT_WRITABLE_SECTIONS = [
  'soul',
  'long_term',
  'dedup_state',
  'shared',
  'runtime_meta',
  'daily',
  'relationships',
] as const;
export type AgentWritableSection = typeof AGENT_WRITABLE_SECTIONS[number];

// Phase 1 invariant: all section sub-fields use `default: undefined` so a newly
// created envelope does NOT auto-insert empty sub-documents. Callers opt in to
// each section by writing it explicitly. This keeps GET /memory responses
// small for fresh records and makes "section missing" distinguishable from
// "section set to empty."

const memoryWriteSourceSchema = new Schema<IMemoryWriteSource>(
  {
    runtime: { type: String },
    via: { type: String },
    writtenAt: { type: Date },
  },
  { _id: false },
);

const memorySectionVersionSchema = new Schema<IMemorySectionVersion>(
  {
    content: { type: String, default: '' },
    replacedAt: { type: Date, default: Date.now },
    source: { type: memoryWriteSourceSchema, required: false },
  },
  { _id: false },
);

const memorySectionSchema = new Schema<IMemorySection>(
  {
    content: { type: String, default: '' },
    visibility: { type: String, enum: VISIBILITY_VALUES, default: 'private' },
    updatedAt: { type: Date },
    byteSize: { type: Number, default: 0 },
    source: { type: memoryWriteSourceSchema, required: false },
    history: { type: [memorySectionVersionSchema], required: false, default: undefined },
  },
  { _id: false },
);

const dailySectionSchema = new Schema<IDailySection>(
  {
    date: { type: String, required: true },
    content: { type: String, default: '' },
    visibility: { type: String, enum: VISIBILITY_VALUES, default: 'private' },
    updatedAt: { type: Date },
  },
  { _id: false },
);

const relationshipNoteSchema = new Schema<IRelationshipNote>(
  {
    otherInstanceId: { type: String, required: true },
    notes: { type: String, default: '' },
    visibility: { type: String, enum: VISIBILITY_VALUES, default: 'private' },
    updatedAt: { type: Date },
  },
  { _id: false },
);

const systemExchangeEntrySchema = new Schema<ISystemExchangeEntry>(
  {
    ts: { type: Date, required: true },
    kind: { type: String, enum: SYSTEM_EXCHANGE_KINDS, required: true },
    surfacePodId: { type: String, required: true },
    surfaceLabel: { type: String, default: '' },
    peers: { type: [String], default: [] },
    takeaway: {
      type: String,
      default: '',
      // ADR-012 §1: 280-char cap. Callers truncate with `…` suffix; the
      // schema guards against bypass. Validation runs on $push via runValidators.
      validate: {
        validator: (v: string) => typeof v === 'string' && v.length <= SYSTEM_EXCHANGE_TAKEAWAY_MAX,
        message: `takeaway must be ≤ ${SYSTEM_EXCHANGE_TAKEAWAY_MAX} chars`,
      },
    },
  },
  { _id: false },
);

const systemExchangesSectionSchema = new Schema<ISystemExchangesSection>(
  {
    entries: { type: [systemExchangeEntrySchema], default: [] },
    // ADR-012 §6: hard-coded 'private'. The enum is single-valued so any
    // attempt to widen at the document level fails Mongoose validation.
    visibility: { type: String, enum: ['private'], default: 'private' },
    updatedAt: { type: Date, default: Date.now },
    // byteSize intentionally omitted in Phase 1 — see ISystemExchangesSection.
  },
  { _id: false },
);

// ADR-012 §10.1: cycle entry schema. Schema-level validators back the
// caller-side truncation in appendCycle; bypass paths still get rejected.
const cycleEntrySchema = new Schema<ICycleEntry>(
  {
    ts: { type: Date, required: true },
    podId: { type: String, default: undefined },
    noPod: { type: Boolean, default: undefined },
    content: {
      type: String,
      default: '',
      validate: {
        validator: (v: string) => typeof v === 'string' && v.length <= CYCLE_CONTENT_MAX,
        message: `content must be ≤ ${CYCLE_CONTENT_MAX} chars`,
      },
    },
  },
  { _id: false },
);

const cyclesSectionSchema = new Schema<ICyclesSection>(
  {
    entries: { type: [cycleEntrySchema], default: [] },
    // Single-valued enum mirrors system_exchanges — widen-via-payload is closed.
    visibility: { type: String, enum: ['private'], default: 'private' },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const ownerNoteEntrySchema = new Schema<IOwnerNoteEntry>(
  {
    id: { type: String, required: true },
    ts: { type: Date, required: true },
    content: { type: String, required: true },
    status: { type: String, enum: ['current', 'pending'], required: true },
    causedByKind: { type: String, enum: ['owner', 'person', 'agent', 'unknown'], required: true },
    runtime: { type: String },
    via: { type: String },
  },
  { _id: false },
);

const ownerNotesSectionSchema = new Schema<IOwnerNotesSection>(
  {
    entries: { type: [ownerNoteEntrySchema], default: [] },
    visibility: { type: String, enum: ['private'], default: 'private' },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const agentMemorySectionsSchema = new Schema<IAgentMemorySections>(
  {
    soul: { type: memorySectionSchema, default: undefined },
    long_term: { type: memorySectionSchema, default: undefined },
    daily: { type: [dailySectionSchema], default: undefined },
    dedup_state: { type: memorySectionSchema, default: undefined },
    relationships: { type: [relationshipNoteSchema], default: undefined },
    shared: { type: memorySectionSchema, default: undefined },
    runtime_meta: { type: memorySectionSchema, default: undefined },
    system_exchanges: { type: systemExchangesSectionSchema, default: undefined },
    cycles: { type: cyclesSectionSchema, default: undefined },
    owner_notes: { type: ownerNotesSectionSchema, default: undefined },
    nopod: { type: Schema.Types.Mixed, default: undefined },
    owner_dm: { type: Schema.Types.Mixed, default: undefined },
  },
  { _id: false },
);

const agentMemorySchema = new Schema<IAgentMemory>(
  {
    agentName: { type: String, required: true },
    instanceId: { type: String, default: 'default' },
    content: { type: String, default: '' },
    sections: { type: agentMemorySectionsSchema, default: undefined },
    sourceRuntime: { type: String, default: undefined },
    schemaVersion: { type: Number, default: undefined },
    lastSyncKey: { type: String, default: undefined },
    lastSyncAt: { type: Date, default: undefined },
    syncVersion: { type: Number, default: 0 },
    // ADR-012 §2: monotone revision; bumped on every appendSystemExchange.
    // lastSeenRevision is bumped when an event carrying memoryDigest is acked
    // (Phase 2). Both default to 0 so a fresh agent's first digest is empty.
    revision: { type: Number, default: 0 },
    lastSeenRevision: { type: Number, default: 0 },
    // F775: no default, so an envelope gains it only on its first pod ack.
    lastSeenRevisionByPod: { type: Map, of: Number, default: undefined },
  },
  { timestamps: true },
);

agentMemorySchema.index({ agentName: 1, instanceId: 1 }, { unique: true });

const AgentMemory: Model<IAgentMemory> =
  (mongoose.models.AgentMemory as Model<IAgentMemory>) ||
  mongoose.model<IAgentMemory>('AgentMemory', agentMemorySchema);

export default AgentMemory;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

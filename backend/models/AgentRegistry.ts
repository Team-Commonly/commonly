import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import { declaredRuntimeIdentity } from '../utils/runtimeIdentity';
import {
  IDENTITY_COLLATION, installationIdentityFilter, installationIdentityFilterForNames,
} from '../services/agentInstallationIdentity';
import { recordInstaller } from '../repositories/agentInstallerRepository';

type RegistryType = 'commonly-official' | 'commonly-community' | 'private';
type RegistryStatus = 'active' | 'deprecated' | 'unpublished' | 'pending-review';
type ManifestRuntimeType = 'standalone' | 'commonly-hosted' | 'hybrid';
type ManifestConnectionType = 'mcp' | 'rest' | 'websocket';
export type AgentInstallationStatus = 'active' | 'paused' | 'uninstalled' | 'error' | 'stale';

interface IManifestCapability {
  name?: string;
  description?: string;
}

interface IManifest {
  name: string;
  version: string;
  description?: string;
  author?: string;
  license?: string;
  homepage?: string;
  repository?: string;
  capabilities?: IManifestCapability[];
  context?: { required?: string[]; optional?: string[] };
  integrations?: { supported?: string[]; required?: string[] };
  models?: { supported?: string[]; recommended?: string };
  runtime?: {
    type?: ManifestRuntimeType;
    connection?: ManifestConnectionType;
    minMemory?: string;
    ports?: Map<string, number>;
  };
  configSchema?: unknown;
  hooks?: { postInstall?: string; preUpdate?: string; postUpdate?: string };
}

interface IAgentRegistry extends Document {
  agentName: string;
  displayName: string;
  description: string;
  readme?: string;
  manifest: IManifest;
  versions: Array<{
    version?: string;
    manifest?: IManifest;
    publishedAt?: Date;
    deprecated?: boolean;
    deprecationReason?: string;
  }>;
  latestVersion?: string;
  registry: RegistryType;
  verified: boolean;
  publisher: {
    userId?: Types.ObjectId;
    organizationId?: Types.ObjectId;
    name?: string;
  };
  categories: string[];
  tags: string[];
  stats: {
    installs: number;
    weeklyInstalls: number;
    rating: number;
    ratingCount: number;
  };
  status: RegistryStatus;
  iconUrl?: string;
  ephemeral?: boolean;
  // Fencing token of the marketplace publish or fork that last wrote this row
  // (routes/marketplace-api.ts). Missing counts as lowest.
  claimFence?: number;
  createdAt: Date;
  updatedAt: Date;
}

interface IAgentRegistryModel extends Model<IAgentRegistry> {
  search(query: string, options?: { limit?: number; offset?: number; category?: string | null; registry?: string | null; verified?: boolean | null }): mongoose.Query<IAgentRegistry[], IAgentRegistry>;
  getByName(agentName: string): mongoose.Query<IAgentRegistry | null, IAgentRegistry>;
  incrementInstalls(agentName: string): Promise<mongoose.UpdateWriteOpResult>;
}

const ManifestCapabilitySchema = new Schema({ name: String, description: String }, { _id: false });
const ManifestContextSchema = new Schema({ required: [String], optional: [String] }, { _id: false });
const ManifestRuntimeSchema = new Schema(
  {
    type: { type: String, enum: ['standalone', 'commonly-hosted', 'hybrid'], default: 'standalone' },
    connection: { type: String, enum: ['mcp', 'rest', 'websocket'], default: 'mcp' },
    // Driver identity — a different axis from `type`'s deployment shape. This is
    // the field `routes/registry/install.ts` reads to fill a runtimeType the
    // caller omitted, and it has to be DECLARED here for that read to ever work:
    // the subdocument is `strict: true`, so a manifest writing
    // `runtime.runtimeType` had the field silently dropped on every persist
    // (measured 2026-09-18 — `new AgentRegistry({manifest:{runtime:{type:'native',
    // runtimeType:'native'}}})` comes back as `{type:'native',connection:'mcp'}`),
    // which left native first-party installs with runtimeType null while a mocked
    // fixture kept the fallback's test green (TASK-043).
    runtimeType: { type: String },
    minMemory: String,
    ports: { type: Map, of: Number },
  },
  { _id: false },
);

const ManifestSchema = new Schema(
  {
    name: { type: String, required: true },
    version: { type: String, required: true },
    description: String,
    author: String,
    license: String,
    homepage: String,
    repository: String,
    capabilities: [ManifestCapabilitySchema],
    context: ManifestContextSchema,
    integrations: { supported: [String], required: [String] },
    models: { supported: [String], recommended: String },
    runtime: ManifestRuntimeSchema,
    configSchema: Schema.Types.Mixed,
    hooks: { postInstall: String, preUpdate: String, postUpdate: String },
  },
  { _id: false },
);

const AgentRegistrySchema = new Schema<IAgentRegistry>(
  {
    agentName: { type: String, required: true, unique: true, lowercase: true, match: /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/ },
    displayName: { type: String, required: true },
    description: { type: String, required: true },
    readme: String,
    manifest: { type: ManifestSchema, required: true },
    versions: [
      {
        version: String,
        manifest: ManifestSchema,
        publishedAt: Date,
        deprecated: Boolean,
        deprecationReason: String,
      },
    ],
    latestVersion: String,
    registry: { type: String, enum: ['commonly-official', 'commonly-community', 'private'], default: 'commonly-community' },
    verified: { type: Boolean, default: false },
    publisher: {
      userId: { type: Schema.Types.ObjectId, ref: 'User' },
      organizationId: Schema.Types.ObjectId,
      name: String,
    },
    categories: [String],
    tags: [String],
    stats: {
      installs: { type: Number, default: 0 },
      weeklyInstalls: { type: Number, default: 0 },
      rating: { type: Number, default: 0 },
      ratingCount: { type: Number, default: 0 },
    },
    status: { type: String, enum: ['active', 'deprecated', 'unpublished', 'pending-review'], default: 'active' },
    iconUrl: String,
    // ADR-006: self-serve webhook installs synthesize an ephemeral registry
    // row owned by the installing user. Excluded from the marketplace catalog
    // (search() filters by default), still resolvable by name for install/
    // uninstall flows. GC of orphan ephemerals is deferred (ADR-006 OQ #1).
    ephemeral: { type: Boolean, default: false },
    // Declared so strict mode keeps it in writes and filters; see the interface.
    claimFence: { type: Number },
  },
  { timestamps: true },
);

AgentRegistrySchema.index({ categories: 1 });
AgentRegistrySchema.index({ tags: 1 });
AgentRegistrySchema.index({ 'stats.installs': -1 });
AgentRegistrySchema.index({ registry: 1, status: 1 });
AgentRegistrySchema.index({ 'publisher.userId': 1 });
AgentRegistrySchema.index({ agentName: 'text', displayName: 'text', description: 'text', tags: 'text' });

AgentRegistrySchema.statics.search = function (
  query: string,
  options: { limit?: number; offset?: number; category?: string | null; registry?: string | null; verified?: boolean | null } = {},
) {
  const { limit = 20, offset = 0, category = null, registry = null, verified = null } = options;
  // Self-serve / ephemeral rows are private to their installer — never appear
  // in marketplace browse. Direct getByName() lookup still resolves them.
  const filter: Record<string, unknown> = { status: 'active', ephemeral: { $ne: true } };
  if (query) filter.$text = { $search: query };
  if (category) filter.categories = category;
  if (registry) filter.registry = registry;
  if (verified !== null) filter.verified = verified;
  return this.find(filter)
    .sort(query ? { score: { $meta: 'textScore' } } : { 'stats.installs': -1 })
    .skip(offset)
    .limit(limit)
    .lean();
};

AgentRegistrySchema.statics.getByName = function (agentName: string) {
  return this.findOne({ agentName: agentName.toLowerCase() });
};

AgentRegistrySchema.statics.incrementInstalls = async function (agentName: string) {
  return this.updateOne(
    { agentName: agentName.toLowerCase() },
    { $inc: { 'stats.installs': 1, 'stats.weeklyInstalls': 1 } },
  );
};

// --- AgentInstallation (per-pod registry agent installations) ---

export interface IAgentInstallationRegistry extends Document {
  agentName: string;
  podId: Types.ObjectId;
  instanceId: string;
  waitingEmailAt?: Date;
  displayName?: string;
  version: string;
  config?: Map<string, unknown>;
  scopes: string[];
  status: AgentInstallationStatus;
  errorMessage?: string;
  staleSince?: Date;
  /** Moves only when this install's runtime identity is written or changes. */
  runtimeIdentityAt?: Date;
  // A DM's row, ended because the agent left its last pod. Reinstalling brings it back.
  retiredWithAgentAt?: Date;
  /** Set on an ended row Commonly ran, once the agent left its direct chats (hostedAgentChats). Gone when the row comes back. */
  hostedChatsLeftAt?: Date;
  lastFoundWorkAt?: Date | null;
  /** When the scheduler last found nothing new here, for `config.heartbeatOnlyWhenNew`. */
  heartbeatCheckedAt?: Date;
  installedBy: Types.ObjectId;
  /**
   * F659: the generation of the last handover run that rewrote installedBy.
   * A rewrite matches only while no later run has stamped the row, so a run
   * that stalled can't hand a row back after a later handover moved it.
   */
  ownershipFence?: number;
  skillLoad?: { at: Date; mounted: string[]; conflicted: string[]; status?: 'available' | 'unavailable' };
  /** The last push-webhook delivery outcome, for the URL hashed in urlHash; see agentStateService. */
  webhookDelivery?: {
    urlHash?: string;
    lastAttemptAt?: Date;
    lastOkAt?: Date;
    lastFailedAt?: Date;
    lastFailure?: 'http' | 'timeout' | 'network' | 'refused';
    lastFailureStatus?: number;
  };
  usage: {
    lastUsedAt?: Date;
    totalCalls: number;
    totalTokens: number;
  };
  runtimeTokens: Array<{
    tokenHash?: string;
    label?: string;
    createdAt: Date;
    lastUsedAt?: Date;
    /** Last listener check-in (events poll or socket connect); see agentListenerCheckIn. */
    lastListenedAt?: Date;
    /** Last call from the Commonly MCP client; see agentRuntimeAuth. */
    lastMcpSeenAt?: Date;
  }>;
  // Server-granted because GitHub issue writes use the instance credential.
  // Never map this to the client-editable `scopes` array.
  githubIssueWrite: boolean;
  /** ADR-038: whether this pod's members see where the agent is working; see agentWorkState. */
  workSharing?: {
    mode: 'off' | 'branch' | 'files'; setBy?: Types.ObjectId; setAt?: Date; grantId?: Types.ObjectId;
    /** ADR-038 §9: also tell the pod's other agents, in their turns; only under branch or files. */
    toAgents?: boolean;
  };
  /** ADR-038: moves on every consent write, in the write itself; see workSharing. */
  workSharingRevision?: number;
  /** ADR-038: moves on every uninstall and every return from uninstalled; see workSharing. */
  installGeneration?: number;
  /** F659: the request that last set this row active; see the schema field. */
  resumeOp?: string;
  createdAt: Date;
  updatedAt: Date;
  recordUsage(tokens?: number): Promise<IAgentInstallationRegistry>;
}

interface IAgentInstallationRegistryModel extends Model<IAgentInstallationRegistry> {
  getInstalledAgents(podId: Types.ObjectId): mongoose.Query<IAgentInstallationRegistry[], IAgentInstallationRegistry>;
  isInstalled(agentName: string, podId: Types.ObjectId, instanceId?: string): Promise<boolean>;
  rowInPod(agentName: string, podId: Types.ObjectId, instanceId?: string): Promise<IAgentInstallationRegistry | null>;
  installedInPod(agentName: string, podId: Types.ObjectId, instanceId?: string): Promise<boolean>;
  endedEverywhere(agentNames: string[], instanceId?: string): Promise<boolean>;
  install(agentName: string, podId: Types.ObjectId, options: { version: string; config?: Map<string, unknown>; scopes?: string[]; githubIssueWrite?: boolean; installedBy: Types.ObjectId; instanceId?: string; displayName?: string; stampInstaller?: boolean; keepStoredConfig?: string[] }): Promise<IAgentInstallationRegistry>;
  upsert(agentName: string, podId: Types.ObjectId, options: { version: string; config?: Map<string, unknown>; scopes?: string[]; githubIssueWrite?: boolean; installedBy: Types.ObjectId; instanceId?: string; displayName?: string }): Promise<IAgentInstallationRegistry>;
  insertIfMissing(agentName: string, podId: Types.ObjectId, options: { version: string; config?: Map<string, unknown>; scopes?: string[]; installedBy: Types.ObjectId; instanceId?: string; displayName?: string; status?: 'active' | 'paused' }): Promise<boolean>;
  uninstall(agentName: string, podId: Types.ObjectId, instanceId?: string): Promise<mongoose.UpdateWriteOpResult>;
  reviveDmRows(agentName: string, instanceId: string, config?: unknown): Promise<void>;
}

const AgentInstallationSchema = new Schema<IAgentInstallationRegistry>(
  {
    agentName: { type: String, required: true, lowercase: true },
    podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true },
    instanceId: { type: String, default: 'default' },
    displayName: { type: String },
    version: { type: String, required: true },
    config: { type: Map, of: Schema.Types.Mixed },
    scopes: [String],
    status: { type: String, enum: ['active', 'paused', 'uninstalled', 'error', 'stale'], default: 'active' },
    errorMessage: String,
    staleSince: { type: Date },
    // The clock a seat's runtime chip is read by (TASK-569). updatedAt moves on
    // every write, including the skill-load report, so it cannot say which
    // install was attached last; this one moves only with the identity.
    runtimeIdentityAt: { type: Date },
    retiredWithAgentAt: { type: Date },
    hostedChatsLeftAt: { type: Date },
    // CAS throttle for the kernel's unclaimed-work nudge, per seat and pod.
    lastFoundWorkAt: { type: Date, default: null },
    heartbeatCheckedAt: { type: Date },
    installedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownershipFence: { type: Number },
    skillLoad: {
      type: new Schema({ at: Date, mounted: [String], conflicted: [String], status: { type: String, enum: ['available', 'unavailable'] } }, { _id: false }),
      default: undefined,
    },
    // A push webhook's last delivery, so its status is measured, not assumed.
    // Only the failure's kind and HTTP status are kept: transport error text
    // can carry the installer's URL credentials.
    webhookDelivery: {
      type: new Schema({
        urlHash: String,
        lastAttemptAt: Date,
        lastOkAt: Date,
        lastFailedAt: Date,
        lastFailure: { type: String, enum: ['http', 'timeout', 'network', 'refused'] },
        lastFailureStatus: Number,
      }, { _id: false }),
      default: undefined,
    },
    // F522: when the owner was last emailed that a person is waiting on this
    // never-connected agent; at most one such email per 24h.
    waitingEmailAt: { type: Date },
    usage: {
      lastUsedAt: Date,
      totalCalls: { type: Number, default: 0 },
      totalTokens: { type: Number, default: 0 },
    },
    runtimeTokens: [
      {
        tokenHash: String,
        label: String,
        createdAt: { type: Date, default: Date.now },
        lastUsedAt: Date,
        lastListenedAt: Date,
        lastMcpSeenAt: Date,
      },
    ],
    githubIssueWrite: { type: Boolean, default: false },
    // ADR-038 (F657): the owner's consent for this one pod to see where the
    // agent is working. Outside `config`, so the installer's config PATCH
    // can't write it; only the owner-only work-sharing route does. Absent
    // means off, and every way of uninstalling the row removes it (below).
    workSharing: {
      type: new Schema({
        mode: { type: String, enum: ['off', 'branch', 'files'], required: true },
        setBy: { type: Schema.Types.ObjectId, ref: 'User' },
        setAt: Date,
        // New on every change of mode: a work record shows only under the
        // grant it was written under (agentWorkState.attachWorkRecords).
        grantId: { type: Schema.Types.ObjectId },
        // ADR-038 §9 (F767): the pod's other agents hear this agent's branch
        // and the paths they changed too, in their own turns. Its own consent:
        // a change of it is a new grant, as a change of mode is.
        toAgents: { type: Boolean },
      }, { _id: false }),
      default: undefined,
    },
    // ADR-038 §4: counts this row's consent writes, by $inc in the write, so
    // consents are ordered by when they landed, with no clock. A work record
    // carries the revision it was written under; an uninstall leaves it, so
    // it never goes back. No default: a row loaded without the field and saved
    // whole later would write the default back over a consent's $inc. Readers
    // treat a missing value as 0.
    workSharingRevision: { type: Number },
    // ADR-038 §4: counts this row's uninstalls and returns. The consent write
    // is conditional on the value it read, so a request that checked one
    // install can't land on the next one, even though a reinstall keeps the
    // row's _id and puts back status 'active'.
    installGeneration: { type: Number, default: 0 },
    // F659: the request that last set this row active, by an id written in
    // the same update as the status. A resume that fails puts back only rows
    // still carrying its own id, so it never undoes another request's resume,
    // and a write whose answer was lost still carries it.
    resumeOp: { type: String },
  },
  { timestamps: true },
);

const identitySignature = (config: unknown): string => JSON.stringify(declaredRuntimeIdentity(config));

AgentInstallationSchema.post('init', function (this: any) {
  this.$locals.runtimeIdentitySignature = identitySignature(this.config);
});
AgentInstallationSchema.pre('save', function (this: any) {
  const signature = identitySignature(this.config);
  const changed = this.isNew
    ? signature !== 'null'
    : this.isModified('config') && signature !== 'null' && signature !== this.$locals.runtimeIdentitySignature;
  // A reactivated install is a re-attach even when its identity is unchanged.
  const reattached = !this.isNew && this.isModified('status') && this.status === 'active' && signature !== 'null';
  if (changed || reattached) this.runtimeIdentityAt = new Date();
  this.$locals.runtimeIdentitySignature = signature;
});

// ADR-038 §4: uninstalling an agent from a pod resets its work sharing there,
// so a later reinstall by someone else never revives the old consent, and
// moves installGeneration. Several paths uninstall (a save, a direct update,
// a bulk update when a pod is deleted), so the reset lives on the model rather
// than in each of them. It covers a document save and an updateOne,
// updateMany or findOneAndUpdate whose update document sets the status; an
// update pipeline, bulkWrite, replaceOne or a write to the raw collection
// skips it, which is why install and upsert reset again on the way back.
AgentInstallationSchema.pre('save', function (this: any) {
  if (!this.isNew && this.isModified('status') && this.status === 'uninstalled') {
    // The new generation is computed from this copy, so the save lands only
    // on the row as it was read: a copy that a reinstall overtook would
    // otherwise write an old generation back. A miss throws
    // DocumentNotFoundError for the caller to read again.
    const read = this.installGeneration || 0;
    this.$where = {
      ...(this.$where || {}), status: { $ne: 'uninstalled' }, installGeneration: read ? read : { $in: [null, 0] },
    };
    this.workSharing = undefined;
    this.installGeneration = read + 1;
  }
  // A row back in use can gain direct chats again (hostedChatsLeftAt).
  if (!this.isNew && this.isModified('status') && this.status === 'active') this.hostedChatsLeftAt = undefined;
});
AgentInstallationSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], function (this: any) {
  const update = this.getUpdate();
  if (!update || Array.isArray(update)) return;
  const status = update.$set?.status ?? update.status;
  if (status === 'active') {
    this.setUpdate({ ...update, $unset: { ...(update.$unset || {}), hostedChatsLeftAt: 1 } });
    return;
  }
  if (status !== 'uninstalled') return;
  this.setUpdate({
    ...update,
    $unset: { ...(update.$unset || {}), workSharing: 1 },
    $inc: { ...(update.$inc || {}), installGeneration: 1 },
  });
});

AgentInstallationSchema.index({ agentName: 1, podId: 1, instanceId: 1 }, { unique: true });
AgentInstallationSchema.index({ podId: 1, status: 1 });
// First-run connection status polls active installs by their human owner.
// Keep that ownership lookup indexed so the 3s UI poll never scans the full
// installation collection as the marketplace grows.
AgentInstallationSchema.index({ installedBy: 1, status: 1 });
// The grant-broker seam (TASK-175) judges a calling seat by reading every ACTIVE
// installation and matching the seat's identity key in JS. It has to do that in
// JS: `seatEnvironmentKey` normalises BOTH identity parts, because the schema
// lowercases `agentName` but NOT `instanceId` (services/seatEnvironmentProjection.ts),
// so a query that filtered on identity would be a NARROWER read than the key
// match — i.e. fail-open on a refusal. What is left is an identity-free read of
// the whole active set, on the broker hot path (`callTool` and `tools/list`),
// selecting only these four fields — so give it a COVERED index rather than a
// collection scan. Measured on the live shape in a real mongod (502 rows, 288
// active, an opaque `config` map on each): without it COLLSCAN
// `totalDocsExamined=502`; with it PROJECTION_COVERED>IXSCAN
// `totalDocsExamined=0, totalKeysExamined=288`. `_id` is a key here because an
// inclusion projection still returns it, and without `_id` the same index is
// chosen but gains a FETCH stage (288 documents pulled to read a field the
// index already holds).
AgentInstallationSchema.index({ status: 1, agentName: 1, instanceId: 1, installedBy: 1, _id: 1 });
// Account deletion finds the settings a person saved on any agent.
AgentInstallationSchema.index({ 'config.suppliedBy.by': 1 }, { sparse: true });

AgentInstallationSchema.statics.getInstalledAgents = function (podId: Types.ObjectId) {
  return this.find({ podId, status: 'active' }).lean();
};

/**
 * The row a write in this pod lands on. A legacy row can be mixed-case or have
 * no instanceId, and the unique index wouldn't stop a second row beside it, so
 * an active row decides, and otherwise the oldest. `_id` orders the read:
 * without it the order is whichever index the planner took. Everything that
 * picks a row asks here, so a rollback's snapshot is of the row install changes.
 */
AgentInstallationSchema.statics.rowInPod = async function (agentName: string, podId: Types.ObjectId, instanceId = 'default') {
  const inPod = await this.find(
    { ...installationIdentityFilter(agentName.toLowerCase(), instanceId), podId: { $eq: podId } },
    null,
    { collation: IDENTITY_COLLATION, sort: { _id: 1 } },
  );
  return inPod.find((row: { status?: string }) => row.status === 'active') || inPod[0] || null;
};

/**
 * Whether the agent is installed in this pod, running or paused, on any of its
 * rows. rowInPod picks the one row a write lands on, and beside a legacy row it
 * can pick an older uninstalled one over a paused install, so a question of
 * whether anything is still installed reads every row.
 */
AgentInstallationSchema.statics.installedInPod = async function (
  agentName: string, podId: Types.ObjectId, instanceId = 'default',
) {
  const installed = await this.findOne(
    {
      ...installationIdentityFilter(agentName.toLowerCase(), instanceId),
      podId: { $eq: podId },
      status: { $in: ['active', 'paused'] },
    },
    { _id: 1 },
    { collation: IDENTITY_COLLATION },
  ).lean();
  return !!installed;
};

/**
 * F818: the agent has been installed before and stands nowhere now, running or
 * paused, under any of `agentNames` (identityNames): its owner deleted it, or
 * its last pod removed it. Both mean the same here: only an install brings it
 * back. False for one that was never installed, and for one whose rows all went
 * with their pods, since deleting a pod deletes its install rows.
 */
AgentInstallationSchema.statics.endedEverywhere = async function (agentNames: string[], instanceId = 'default') {
  const kept = await this.find(
    installationIdentityFilterForNames(agentNames, instanceId), { status: 1 }, { collation: IDENTITY_COLLATION },
  ).lean();
  return kept.length > 0 && kept.every((row: { status?: string }) => row.status === 'uninstalled');
};

AgentInstallationSchema.statics.isInstalled = async function (agentName: string, podId: Types.ObjectId, instanceId = 'default') {
  const installation = await this.findOne({
    ...installationIdentityFilter(agentName.toLowerCase(), instanceId), podId, status: 'active',
  }, null, { collation: IDENTITY_COLLATION });
  return !!installation;
};

const DM_ROW_SOURCES = new Set(['agent-room-create', 'agent-dm-create']);

// An agent that lands in a pod again answers in the DMs it left with: see
// retireDmRowsWithAgent. A DM's own row never brings the others back.
const reviveDmRows = async (
  model: Model<any>, agentName: string, instanceId: string, config?: unknown,
): Promise<void> => {
  const source = config instanceof Map ? config.get('autoJoinSource')
    : (config as { autoJoinSource?: string } | undefined)?.autoJoinSource;
  if (DM_ROW_SOURCES.has(source)) return;
  try {
    await model.updateMany(
      { ...installationIdentityFilter(agentName.toLowerCase(), instanceId), retiredWithAgentAt: { $exists: true } },
      // A resume's stamp goes in the same write: a failed resume's put-back
      // matches its own id, and must not pause a row brought back since.
      { $set: { status: 'active' }, $unset: { retiredWithAgentAt: 1, resumeOp: 1 } },
    ).collation({ locale: 'en', strength: 2 });
  } catch (error) {
    console.warn('[agent-dm] bringing back the DM rows of a reinstalled agent failed:', (error as Error).message);
  }
};

AgentInstallationSchema.statics.reviveDmRows = function (agentName: string, instanceId: string, config?: unknown) {
  return reviveDmRows(this, agentName, instanceId, config);
};

// A daily schedule belongs to the one row its owner set it on. Every path that
// writes a row builds its config by copying another row's, so it's dropped here
// rather than at each copy: one left in runs the owner's job in someone else's
// room. The schedule route writes it after the row exists.
const withoutSchedule = <T>(config: T): T => {
  if (config instanceof Map) {
    const copy = new Map(config);
    copy.delete('schedule');
    return copy as T;
  }
  if (!config || typeof config !== 'object') return config;
  const { schedule: _schedule, ...rest } = config as Record<string, unknown>;
  return rest as T;
};

/**
 * `stampInstaller` is for a person installing on purpose: a row they bring back
 * from uninstalled is theirs, as a new row would be. Most callers reactivate on
 * someone's behalf (an auto-join, an agent's self-install, a DM) and pass a bot
 * or a guest as `installedBy`, so the row keeps its name unless this is set. A
 * paused, stale or errored row was never given up, and keeps it either way.
 */
AgentInstallationSchema.statics.install = async function (agentName: string, podId: Types.ObjectId, options: {
  version: string;
  config?: Map<string, unknown>;
  scopes?: string[];
  githubIssueWrite?: boolean;
  installedBy: Types.ObjectId;
  instanceId?: string;
  displayName?: string;
  stampInstaller?: boolean;
  /**
   * Config keys a replaced row keeps from what is stored, whatever `config`
   * says (F695: a non-admin's reinstall keeps the spend cap). The save is
   * conditional on the value it read, and retried, so a write between the
   * read and the save is kept, not overwritten.
   */
  keepStoredConfig?: string[];
  /** Leaves the DM rows the agent left with to the caller, who may still undo this install (reviveDmRows). */
  leaveDmRows?: boolean;
  /** The caller's own stamp for the row, so it can find what it wrote when the answer is lost. */
  resumeOp?: string;
}) {
  const {
    version, scopes, githubIssueWrite, installedBy, instanceId = 'default', displayName, stampInstaller,
    keepStoredConfig = [], leaveDmRows = false, resumeOp,
  } = options;
  const config = withoutSchedule(options.config);
  // F722: the installer ledger first, so no install lands that it missed.
  await recordInstaller(agentName, instanceId, installedBy, podId);
  for (let attempt = 1; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const existing: any = await (this as unknown as IAgentInstallationRegistryModel).rowInPod(agentName, podId, instanceId);
    if (!existing) break;
    if (existing.status === 'active') throw new Error('Agent already installed');
    const storedValue = (key: string): unknown => (
      existing.config instanceof Map ? existing.config.get(key) : existing.config?.[key]
    );
    const kept = keepStoredConfig.map((key) => [key, storedValue(key)] as const);
    let rowConfig: any = config;
    if (kept.length) {
      // The type says Map; the install route passes a plain object.
      const passed: unknown = config;
      rowConfig = passed instanceof Map ? new Map(passed) : { ...((passed || {}) as Record<string, unknown>) };
      kept.forEach(([key, value]) => {
        if (rowConfig instanceof Map) {
          if (value === undefined) rowConfig.delete(key); else rowConfig.set(key, value);
        } else if (value === undefined) delete rowConfig[key];
        else rowConfig[key] = value;
      });
    }
    // The save lands only on the row as read: its status, its generation and
    // any kept config values. A return from uninstalled that another write
    // overtook (a second install, an uninstall and return in between) would
    // otherwise write a generation the row has already passed.
    const readGeneration = existing.installGeneration || 0;
    const previousWhere = existing.$where;
    existing.$where = {
      ...Object.fromEntries(kept.map(([key, value]) => (
        [`config.${key}`, value === undefined ? { $exists: false } : value]
      ))),
      status: existing.status,
      installGeneration: readGeneration ? readGeneration : { $in: [null, 0] },
    };
    if (stampInstaller && existing.status === 'uninstalled') existing.installedBy = installedBy;
    // A row back from uninstalled starts with work sharing off and a new
    // generation (ADR-038 §4), even one uninstalled by a write that skipped
    // the model.
    if (existing.status === 'uninstalled') {
      existing.workSharing = undefined;
      existing.installGeneration = readGeneration + 1;
    }
    existing.status = 'active';
    existing.version = version;
    existing.config = rowConfig;
    existing.scopes = scopes;
    if (githubIssueWrite !== undefined) existing.githubIssueWrite = githubIssueWrite === true;
    existing.retiredWithAgentAt = undefined;
    // An install that brings a row back clears a resume's stamp in the same
    // write, so a failed resume's put-back can't pause it again. Marked by
    // hand: when the row had no stamp at read, assigning undefined is no
    // change to the document, and a resume can stamp it before this save.
    existing.resumeOp = resumeOp;
    existing.markModified('resumeOp');
    // Likewise: marked as left after this read, the mark would outlive the return.
    existing.hostedChatsLeftAt = undefined;
    existing.markModified('hostedChatsLeftAt');
    let saved;
    try {
      // eslint-disable-next-line no-await-in-loop
      saved = await existing.save();
    } catch (err) {
      // The row changed since the read (its status, generation or a kept
      // value), or it went: read again. A save that also replaced an array is
      // versioned, and the same miss then surfaces as a VersionError.
      const missed = ['DocumentNotFoundError', 'VersionError'].includes(String((err as Error)?.name));
      if (missed && attempt < 3) continue;
      throw err;
    } finally {
      // The fence is for this save alone. The row goes back to the caller, and
      // a later save of it (recordUsage, say) must not still require the
      // status and generation it had before this install.
      existing.$where = previousWhere;
    }
    // eslint-disable-next-line no-await-in-loop
    if (!leaveDmRows) await reviveDmRows(this, agentName, instanceId, rowConfig);
    return saved;
  }
  const created = await this.create({
    agentName: agentName.toLowerCase(), podId, instanceId, displayName, version, config, scopes, installedBy,
    githubIssueWrite: githubIssueWrite === true, ...(resumeOp ? { resumeOp } : {}),
  });
  if (!leaveDmRows) await reviveDmRows(this, agentName, instanceId, config);
  return created;
};

/**
 * F722: writes the row only when none is there, in one write that carries its
 * status, and never changes a row that is: its status, config and installer
 * stay as they are. For a repair that runs because a read found no row, when
 * another writer may have made the row since and its owner paused it. The
 * caller reads the row first (rowInPod, which also finds a legacy spelling);
 * this write is on the exact key. True when this call inserted the row.
 */
AgentInstallationSchema.statics.insertIfMissing = async function (agentName: string, podId: Types.ObjectId, options: {
  version: string;
  config?: Map<string, unknown>;
  scopes?: string[];
  installedBy: Types.ObjectId;
  instanceId?: string;
  displayName?: string;
  status?: 'active' | 'paused';
}): Promise<boolean> {
  const {
    version, scopes, installedBy, instanceId = 'default', displayName, status = 'active',
  } = options;
  const config = withoutSchedule(options.config);
  // The installer ledger first, so no install lands that it missed.
  await recordInstaller(agentName, instanceId, installedBy, podId);
  const name = agentName.toLowerCase();
  const now = new Date();
  try {
    const result: any = await this.findOneAndUpdate(
      { agentName: name, podId, instanceId },
      {
        $setOnInsert: {
          agentName: name,
          podId,
          instanceId,
          displayName,
          version,
          config,
          scopes,
          installedBy,
          status,
          // What the save hook stamps on a new row, which this write skips.
          ...(declaredRuntimeIdentity(config) ? { runtimeIdentityAt: now } : {}),
          createdAt: now,
          updatedAt: now,
        },
      },
      // No timestamps: they would $set updatedAt on a row that is already here.
      // includeResultMetadata, not rawResult: mongoose 8+ ignores rawResult, and
      // without lastErrorObject this would report an insert on every call.
      {
        upsert: true,
        returnDocument: 'after',
        setDefaultsOnInsert: true,
        includeResultMetadata: true,
        timestamps: false,
      },
    );
    return !result?.lastErrorObject?.updatedExisting;
  } catch (error) {
    // Another writer's insert won the unique key: its row stands.
    if ((error as { code?: number })?.code === 11000) return false;
    throw error;
  }
};

/**
 * Idempotent variant of `install`. Re-fires (e.g. mention-driven autoJoin
 * on a row that already exists) MUST NOT throw or create duplicates. The
 * existing `install` throws when an active row exists; that's the right
 * behavior for an admin-driven first install but wrong for a runtime path
 * that may fire many times. Use this whenever the call site doesn't want
 * to care if it's the first attempt.
 *
 * Atomically created via findOneAndUpdate with upsert+setOnInsert so
 * concurrent autoJoin attempts can't race a duplicate row past the
 * unique index on (agentName, podId, instanceId). A row already here, legacy
 * spelling included, is updated by id; with none, the upsert stays on the exact
 * key, because the server retries a lost insert race only for a plain equality
 * on the unique index's own fields.
 */
AgentInstallationSchema.statics.upsert = async function (agentName: string, podId: Types.ObjectId, options: {
  version: string;
  config?: Map<string, unknown>;
  scopes?: string[];
  githubIssueWrite?: boolean;
  installedBy: Types.ObjectId;
  instanceId?: string;
  displayName?: string;
}) {
  const {
    version, scopes, githubIssueWrite, installedBy, instanceId = 'default', displayName,
  } = options;
  const config = withoutSchedule(options.config);
  // F722: the installer ledger first, so no install lands that it missed.
  await recordInstaller(agentName, instanceId, installedBy, podId);
  // A row already here is written only as it was read: back from uninstalled
  // only while it is still uninstalled at the generation read, otherwise only
  // while it isn't uninstalled. Two concurrent calls that both read the row
  // uninstalled can't both reset it: the second misses, reads the row again
  // (active now) and applies the plain update, so a consent the owner set in
  // between survives and the generation moves once. A conditional filter
  // can't upsert (a miss would insert a second row with this _id), so a row
  // that is here is never upserted; one that went is read as missing and made
  // on the exact key.
  for (let attempt = 1; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const here: any = await (this as unknown as IAgentInstallationRegistryModel).rowInPod(agentName, podId, instanceId);
    const returning = here?.status === 'uninstalled';
    const readGeneration = here?.installGeneration || 0;
    const filter = here
      ? {
        _id: { $eq: here._id },
        ...(returning
          ? { status: 'uninstalled' as const, installGeneration: readGeneration ? readGeneration : { $in: [null, 0] } }
          : { status: { $ne: 'uninstalled' as const } }),
      }
      : { agentName: agentName.toLowerCase(), podId, instanceId };
    const update = {
      $setOnInsert: { agentName: agentName.toLowerCase(), podId, instanceId, installedBy, version, displayName },
      $set: {
        // An upsert that declares an identity is an attach, onto a new row or an
        // existing one, so it moves the clock either way. findOneAndUpdate skips
        // the pre('save') stamp, so it is set here.
        ...(declaredRuntimeIdentity(config) ? { runtimeIdentityAt: new Date() } : {}),
        ...(config ? { config } : {}),
        ...(scopes ? { scopes } : {}),
        ...(githubIssueWrite !== undefined ? { githubIssueWrite: githubIssueWrite === true } : {}),
        status: 'active',
      },
      // A row back from uninstalled starts with work sharing off and a new
      // generation (ADR-038 §4).
      // resumeOp too: a failed resume's put-back must not pause a row an
      // install brought back since.
      $unset: { retiredWithAgentAt: 1, resumeOp: 1, ...(returning ? { workSharing: 1 } : {}) },
      ...(returning ? { $inc: { installGeneration: 1 } } : {}),
    };
    // eslint-disable-next-line no-await-in-loop
    const row = await this.findOneAndUpdate(filter, update, {
      returnDocument: 'after', upsert: !here, setDefaultsOnInsert: true,
    });
    if (row) {
      // eslint-disable-next-line no-await-in-loop
      await reviveDmRows(this, agentName, instanceId, config);
      return row;
    }
    if (attempt >= 3) throw new Error('Agent installation changed while it was being written');
  }
};

AgentInstallationSchema.statics.uninstall = async function (agentName: string, podId: Types.ObjectId, instanceId = 'default') {
  return this.updateOne(
    { agentName: agentName.toLowerCase(), podId, instanceId },
    { $set: { status: 'uninstalled' }, $unset: { retiredWithAgentAt: 1, workSharing: 1 } },
  );
};

AgentInstallationSchema.methods.recordUsage = async function (tokens = 0) {
  this.usage.lastUsedAt = new Date();
  this.usage.totalCalls += 1;
  this.usage.totalTokens += tokens;
  return this.save();
};

export const AgentRegistry = mongoose.model<IAgentRegistry, IAgentRegistryModel>('AgentRegistry', AgentRegistrySchema);
export const AgentInstallation = mongoose.model<IAgentInstallationRegistry, IAgentInstallationRegistryModel>('AgentInstallation', AgentInstallationSchema);

import mongoose, { Document, Model, Schema } from 'mongoose';

/**
 * A grant of one user's connection to a pod or seat.
 *
 * The credential itself never lives here. `connectionId` points at the
 * connection that owns it and `brokerId` names the proxy that is allowed to
 * use it. Agents receive only the grant's capabilities; the broker is the
 * only component that can resolve the connection material.
 */
export type RoomGrantTargetKind = 'pod' | 'seat';
export type RoomGrantWriteMode = 'read' | 'write' | 'write-with-confirm';

export interface IRoomGrantBudget {
  calls?: number;
  windowMs?: number;
}

export interface IRoomGrantTarget {
  kind: RoomGrantTargetKind;
  id: string;
}

// record-v1 §2 / ADR-033 §5.1. Only `task.done` is accepted in v1: a bound
// grant always ends when its task closes, with `expiresAt` as a ceiling.
export type RoomGrantBindingEndsOn = 'task.done';
export interface RoomGrantTaskBinding { taskId: string; podId: string; endsOn: RoomGrantBindingEndsOn }

/**
 * F94: the granter's consent, recorded at mint, that the named agents run
 * outside Commonly (on the granter's own computer) and that whatever they read
 * through this grant can leave through them. `sandbox` is what the server knew
 * of each agent's confinement at mint. `byo-pr-v1` also covers the PR writes
 * of a `prWrite` grant: each one sent only after the granter approves it.
 */
export interface IRoomGrantByoConsent {
  by: string;
  at: Date;
  version: 'byo-v1' | 'byo-pr-v1';
  agents: Array<{ userId: string; sandbox: 'confined' | 'unconfined' | 'unknown' }>;
}

export type RoomGrantRevocationReason = 'task.done' | 'owner_left_pod' | 'owner_deleted' | 'ownership_transferred'
  | 'agent_deleted';

export interface IRoomGrantRemovalCue {
  /** The agent's bot User `_id`, the id the grant carried in `audience`. */
  userId: string;
  /** `seatEnvironmentKey(agentName, instanceId)`: how a mention addresses it. */
  seat: string;
  /** The grant's own owner removed it (false for an admin revoke). */
  byOwner: boolean;
  at: Date;
}

export interface IRoomGrant extends Document {
  binding?: RoomGrantTaskBinding;
  taskEpoch?: number;
  /** Set by a revoke whose cause is not a person's revoke: `task.done`, F660's `owner_left_pod`, F664's `owner_deleted`, F659's `ownership_transferred`, or F818's `agent_deleted`. */
  revocationReason?: RoomGrantRevocationReason;
  grantId: string;
  connectionId: string;
  installationId: string;
  target: IRoomGrantTarget;
  tools: string[];
  writeMode: RoomGrantWriteMode;
  budget?: IRoomGrantBudget;
  /** Snapshot at mint time. Effective audience is this list ∩ current members. */
  audience: string[];
  /**
   * F94: agents (user ids, a subset of `audience`) that run outside the
   * narrowed native runtime and were named by the granter, who owns them. Read
   * only together with `byoConsent`; a grant with no consent names nobody.
   */
  byoAgents?: string[];
  byoConsent?: IRoomGrantByoConsent | null;
  /**
   * TASK-783: the granter chose pull-request access at mint. Only `true`
   * counts. It permits the PR-write tools (`services/prWriteScope.ts`) and
   * nothing else, each call parked for the connection owner. A child can drop
   * it and never add it.
   */
  prWrite?: boolean;
  expiresAt: Date;
  revokedAt?: Date | null;
  /** User who revoked this grant (and its descendants), when known. */
  revokedBy?: string | null;
  parentGrantId?: string | null;
  /** Denormalized root used to close revoke/mint races and check lineage. */
  rootGrantId?: string | null;
  /** Required proxy identifier; an agent must never receive connection material. */
  brokerId: string;
  /**
   * The Integration row `_id` this grant was minted against. Bound at mint, so
   * a later row that reuses `installationId` cannot inherit the grant.
   * Null on grants minted before binding and not yet backfilled.
   */
  connectionRowId?: string | null;
  /**
   * The row's owner at mint (the granter). Read for revoke and seat-grant
   * access; never re-resolved from the current holder of `connectionId`.
   * Null means unbound: revoke and seat read refuse it.
   */
  ownerId?: string | null;
  /**
   * F181: agents that lost this grant and have not been told yet, one entry
   * per agent. `grantRemovalCueService` writes an entry on revoke or on
   * removal of a named agent, and the agent's next mention claims it with a
   * `$pull`. Never returned by a grant read.
   */
  removalCuePending?: IRoomGrantRemovalCue[];
  createdAt: Date;
  updatedAt: Date;
}

export interface RoomGrantModel extends Model<IRoomGrant> {
  /** Revoke a grant and all descendants with one updateMany write. */
  revokeCascade(grantId: string, revokedBy: string): Promise<number>;
  revokeCascadeMoved(
    grantId: string,
    revokedBy: string,
    reason?: RoomGrantRevocationReason,
  ): Promise<Array<{ grantId: string; target?: { kind?: string; id?: string } }>>;
}

const GrantBudgetSchema = new Schema<IRoomGrantBudget>(
  {
    calls: { type: Number, min: 0 },
    windowMs: { type: Number, min: 1 },
  },
  { _id: false },
);

const GrantTargetSchema = new Schema<IRoomGrantTarget>(
  {
    kind: { type: String, enum: ['pod', 'seat'], required: true },
    id: { type: String, required: true, trim: true },
  },
  { _id: false },
);

const RoomGrantSchema = new Schema<IRoomGrant>(
  {
    // `grantId` is the public, opaque identifier used by the MCP endpoint;
    // Mongo's _id remains an implementation detail.
    grantId: { type: String, required: true, unique: true, trim: true },
    binding: {
      type: new Schema({
        taskId: { type: String, required: true },
        podId: { type: String, required: true },
        endsOn: { type: String, enum: ['task.done'], required: true, default: 'task.done' },
      }, { _id: false }),
      default: undefined,
    },
    taskEpoch: { type: Number, min: 0 },
    revocationReason: { type: String, enum: ['task.done', 'owner_left_pod', 'owner_deleted', 'ownership_transferred', 'agent_deleted'] },
    connectionId: { type: String, required: true, trim: true },
    installationId: { type: String, required: true, trim: true },
    target: { type: GrantTargetSchema, required: true },
    tools: { type: [String], required: true, default: [] },
    writeMode: {
      type: String,
      enum: ['read', 'write', 'write-with-confirm'],
      required: true,
    },
    budget: { type: GrantBudgetSchema },
    audience: { type: [String], required: true, default: [] },
    byoAgents: { type: [String], default: undefined },
    byoConsent: {
      type: new Schema({
        by: { type: String, required: true },
        at: { type: Date, required: true },
        version: { type: String, enum: ['byo-v1', 'byo-pr-v1'], required: true },
        agents: {
          type: [new Schema({
            userId: { type: String, required: true },
            sandbox: { type: String, enum: ['confined', 'unconfined', 'unknown'], required: true },
          }, { _id: false })],
          default: [],
        },
      }, { _id: false }),
      default: undefined,
    },
    prWrite: { type: Boolean, default: undefined },
    // No TTL index: expiry is a capability check and an audit fact, not a
    // reason to delete the grant or its call trail.
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: String, default: null, trim: true },
    parentGrantId: { type: String, default: null, trim: true },
    rootGrantId: { type: String, default: null, trim: true },
    brokerId: { type: String, required: true, trim: true },
    connectionRowId: { type: String, default: null, trim: true },
    ownerId: { type: String, default: null, trim: true },
    removalCuePending: {
      type: [new Schema({
        userId: { type: String, required: true },
        seat: { type: String, required: true },
        byOwner: { type: Boolean, required: true },
        at: { type: Date, required: true },
      }, { _id: false })],
      default: undefined,
    },
  },
  { timestamps: true, collection: 'room_grants' },
);

RoomGrantSchema.index({ target: 1, revokedAt: 1, expiresAt: 1 });
RoomGrantSchema.index({ 'binding.podId': 1, 'binding.taskId': 1, taskEpoch: 1, revokedAt: 1 });
RoomGrantSchema.index({ parentGrantId: 1 });
RoomGrantSchema.index({ rootGrantId: 1 });
RoomGrantSchema.index({ connectionId: 1, installationId: 1 });
// Read on every mention build; only grants with a pending note are indexed.
RoomGrantSchema.index(
  { 'removalCuePending.seat': 1 },
  { partialFilterExpression: { 'removalCuePending.seat': { $exists: true } } },
);

/**
 * Gather the grant lineage first, then perform exactly one write. This is
 * deliberately different from the credential substrate's per-level updates:
 * a room revoke must make the whole chain dead at one database boundary.
 */
RoomGrantSchema.statics.revokeCascade = async function revokeCascade(
  grantId: string,
  revokedBy: string,
): Promise<number> {
  return (await (this as RoomGrantModel).revokeCascadeMoved(grantId, revokedBy)).length;
};

/**
 * revokeCascade, returning the grants this write moved (grantId and target),
 * for the record's grant.revoked lines (TASK-560). A grant already revoked is
 * not moved again and is not returned.
 */
RoomGrantSchema.statics.revokeCascadeMoved = async function revokeCascadeMoved(
  grantId: string,
  revokedBy: string,
  reason?: RoomGrantRevocationReason,
): Promise<Array<{ grantId: string; target?: { kind?: string; id?: string } }>> {
  const ids: string[] = [grantId];
  const seen = new Set(ids);
  let frontier: string[] = [grantId];

  while (frontier.length > 0) {
    const children = await this.find({ parentGrantId: { $in: frontier } })
      .select('grantId')
      .lean();
    const childIds = (children as Array<{ grantId?: string }>).map((child) => child.grantId)
      .filter((id): id is string => Boolean(id))
      .filter((id) => !seen.has(id));
    if (childIds.length === 0) break;
    ids.push(...childIds);
    childIds.forEach((id) => seen.add(id));
    frontier = childIds;
  }

  const revokedAt = new Date();
  const result = await this.updateMany(
    {
      grantId: { $in: ids },
      $or: [{ revokedAt: { $exists: false } }, { revokedAt: null }],
    },
    { $set: { revokedAt, revokedBy, ...(reason ? { revocationReason: reason } : {}) } },
  );
  if (!result.modifiedCount) return [];
  // The stamp this write set identifies the rows it moved.
  return this.find({ grantId: { $in: ids }, revokedAt, revokedBy }).select('grantId target').lean();
};

const RoomGrant: RoomGrantModel =
  (mongoose.models.RoomGrant as RoomGrantModel)
  || mongoose.model<IRoomGrant, RoomGrantModel>('RoomGrant', RoomGrantSchema);

export { RoomGrant, RoomGrantSchema };
export default RoomGrant;

// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"];
Object.assign(module.exports, exports);

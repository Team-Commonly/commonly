// ADR-026 Phase 0: the credential substrate. Per-token records with issuer
// lineage and cascade revocation — the thing the embedded
// User.agentRuntimeTokens hash-list cannot express (review on #1310: on the
// embedded model, revoking an issuer leaves its minted children live, and a
// removed machine keeps operating its agents).
//
// Additive by design: agentRuntimeAuth consults this collection FIRST and
// falls back to the embedded records, so every existing token keeps working
// untouched. New mints dual-write here; nothing migrates destructively.
import mongoose, { Document, Schema, Types } from 'mongoose';
import { DAEMON_REVOKED_REASONS, DaemonRevokedReason, isDaemonRevokedReason } from '../services/daemonRevokeReasons';

export type AgentCredentialKind = 'runtime' | 'daemon';
export type AgentCredentialStatus = 'active' | 'revoked';

export interface IAgentCredential extends Document {
  tokenHash: string;
  kind: AgentCredentialKind;
  // The human who authorized this credential's existence.
  ownerUserId: Types.ObjectId;
  // runtime: the bot User this token authenticates as. daemon: null.
  agentUserId?: Types.ObjectId | null;
  // ADR-026 D3: set for daemon credentials and for runtime tokens minted by
  // a daemon. Server-assigned, never trusted from a caller.
  machineId?: string | null;
  // Issuer lineage (D4.5): a runtime token minted by a daemon carries that
  // daemon credential's id. Auth rejects a child whose parent is revoked.
  parentId?: Types.ObjectId | null;
  label?: string;
  scopes: string[];
  status: AgentCredentialStatus;
  createdAt: Date;
  lastUsedAt?: Date | null;
  expiresAt?: Date | null;
  // TASK-094: the absolute ceiling for a renewable credential (a per-spawn
  // child), measured from the mint. Renewal may move `expiresAt` but never past
  // this, so a supervisor that never stops renewing still dies at 24h.
  maxExpiresAt?: Date | null;
  revokedAt?: Date | null;
  // F641: why an operator revoked this DAEMON key, when the revoke said.
  // Written on daemon keys only (never on the runtime children a cascade
  // revokes). The daemon's 401 and the app turn it into text for the person;
  // null means no reason given.
  revokedReason?: DaemonRevokedReason | null;
  // F731: on a public seat's child for a turn its owner didn't wake, the
  // events that woke the turn, as the supervisor named them at the mint. A
  // hand-back plan on that turn may cite only a message among them.
  turnEventIds?: string[];
  // F756: on a spawn child, the wake reference (`<eventId>:<deliveryId>`) of
  // the event that started its turn, as the supervisor named it at the mint.
  // A label to verify, never a grant: every use re-checks that the delivery is
  // still outstanding (wakeReferenceService), so it ends with the turn's ack.
  turnWake?: string;
}

const AgentCredentialSchema = new Schema<IAgentCredential>(
  {
    tokenHash: { type: String, required: true, unique: true },
    kind: { type: String, required: true, enum: ['runtime', 'daemon'] },
    ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    agentUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    machineId: { type: String, default: null },
    parentId: { type: Schema.Types.ObjectId, ref: 'AgentCredential', default: null },
    label: { type: String },
    scopes: { type: [String], default: [] },
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    lastUsedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    maxExpiresAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, enum: [...DAEMON_REVOKED_REASONS, null], default: null },
    turnEventIds: { type: [String], default: undefined },
    turnWake: { type: String, default: undefined },
  },
  { timestamps: true, collection: 'agentcredentials' },
);

AgentCredentialSchema.index({ ownerUserId: 1, status: 1 });
AgentCredentialSchema.index({ parentId: 1 });
AgentCredentialSchema.index({ agentUserId: 1 });
AgentCredentialSchema.index({ machineId: 1, kind: 1, status: 1 });
// Mongo's TTL monitor is the storage backstop for per-spawn children. The
// scheduler also reaps them so cleanup is observable and does not depend on
// the monitor catching up after a rollout.
AgentCredentialSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 3600, partialFilterExpression: { scopes: 'spawn' } },
);

// Revoke a credential AND every descendant, breadth-first. One level deep
// today (daemon → runtime), but written as a walk so a deeper chain can
// never orphan a live child. An optional reason (F641) is written on every
// daemon key this call revokes; a key already revoked keeps what it had, and
// a null or absent reason is no reason.
AgentCredentialSchema.statics.revokeCascade = async function revokeCascade(
  credentialId: Types.ObjectId | string | (Types.ObjectId | string)[],
  options: { reason?: DaemonRevokedReason | null } = {},
): Promise<number> {
  const reason = options.reason ?? null;
  if (reason !== null && !isDaemonRevokedReason(reason)) {
    throw new Error(`Unknown revoke reason: ${String(reason)}`);
  }
  const now = new Date();
  const revoke = { status: 'revoked', revokedAt: now };
  let frontier: (Types.ObjectId | string)[] = Array.isArray(credentialId) ? credentialId : [credentialId];
  let revoked = 0;
  while (frontier.length) {
    if (reason) {
      const daemons = await this.updateMany(
        { _id: { $in: frontier }, status: 'active', kind: 'daemon' },
        { $set: { ...revoke, revokedReason: reason } },
      );
      revoked += daemons.modifiedCount || 0;
    }
    const res = await this.updateMany(
      { _id: { $in: frontier }, status: 'active' },
      { $set: revoke },
    );
    revoked += res.modifiedCount || 0;
    const children = await this.find({ parentId: { $in: frontier } }).select('_id').lean();
    frontier = children.map((c: { _id: Types.ObjectId }) => c._id);
  }
  return revoked;
};

interface AgentCredentialModel extends mongoose.Model<IAgentCredential> {
  revokeCascade(
    credentialId: Types.ObjectId | string | (Types.ObjectId | string)[],
    options?: { reason?: DaemonRevokedReason | null },
  ): Promise<number>;
}

export default mongoose.model<IAgentCredential, AgentCredentialModel>('AgentCredential', AgentCredentialSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

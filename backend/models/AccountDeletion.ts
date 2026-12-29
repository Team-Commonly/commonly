import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * A connection that was on when its person left, or someone else's connector
 * with a token or a bot id of theirs on it. Also a pod whose invite links they made
 * (`pod-invite`, with the pod's id), an app they installed in one
 * (`app-install`, with the installation's id) and an agent in whose settings
 * they put a key (`agent-settings`, with the installation's id). And someone
 * who stays and had a key in a tool that went with theirs (`agent-tool`, with
 * the installation's id and that person's, `<row>:<person>`). Ids and types only.
 */
export interface IConnectionToAnnounce {
  connectionId: string;
  type: string;
  // A connected tool's catalogue id, for its name in the line.
  entryId?: string;
  podIds: string[];
  // The site-wide feed: the admins are told too.
  siteWide?: boolean;
  // Set when the connector is someone else's and only tokens on it were theirs.
  secretIds?: string[];
  // Those tokens did nothing in the pod, so only the connector's owner is told.
  tokenIdle?: boolean;
  // Someone else's GroupMe connector with a bot id they entered.
  botId?: boolean;
  // What stopped in an agent's settings: 'webhook', 'keys' or both.
  settings?: string[];
  // Someone else's connector with ingest tokens they made.
  ingestTokens?: boolean;
  // Written just before the owner's email goes out, so it's never sent twice.
  ownerToldAt?: Date;
  // The same for the admins' email about a site-wide feed.
  adminsToldAt?: Date;
}

export interface IAgentIdentity { agentName: string; instanceId: string }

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
  // Set only on receipts written since every connection type and provider key
  // ends with the account. Connections left by earlier deletions stay as they
  // are until they are handled on their own.
  connectionsDue?: boolean;
  // The connections that were on when they left and the pods each one reached,
  // saved before any membership or grant ends, because either can be how a
  // connection reached a pod. Each comes off once its pods have been told, and
  // the list goes when it's empty.
  connectionsToAnnounce?: IConnectionToAnnounce[];
  // The agents only they had installed that held a setting with nobody on
  // record for it. Saved because the rows that say so go with their pods, while
  // a copy of the setting can stay in a DM's row. Comes off once a pass has
  // cleared the settings a day after the receipt.
  agentsToClear?: IAgentIdentity[];
  // When the last pass over greetings still waiting for them ran, a day after
  // the receipt or later.
  greetingsDroppedAt?: Date;
  // F819: when the recaps of the pods they wrote in were first deleted, and
  // when the one later pass for a late-saved recap ran. Both once, so no later
  // round takes a recap written since.
  recapsDeletedAt?: Date;
  recapsSweptAt?: Date;
  // F850: set only on receipts written since F850, whose records elsewhere
  // (personRecordRetention.ts) go with the account. Removed once a pass has
  // succeeded a day after the receipt.
  personRecordsDue?: boolean;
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
  connectionsDue: { type: Boolean },
  connectionsToAnnounce: {
    type: [new Schema<IConnectionToAnnounce>({
      connectionId: { type: String, required: true },
      type: { type: String, required: true },
      entryId: { type: String },
      podIds: { type: [String], default: [] },
      siteWide: { type: Boolean },
      secretIds: { type: [String], default: undefined },
      tokenIdle: { type: Boolean },
      botId: { type: Boolean },
      settings: { type: [String], default: undefined },
      ingestTokens: { type: Boolean },
      ownerToldAt: { type: Date },
      adminsToldAt: { type: Date },
    }, { _id: false })],
    default: undefined,
  },
  agentsToClear: {
    type: [new Schema<IAgentIdentity>({
      agentName: { type: String, required: true }, instanceId: { type: String, required: true },
    }, { _id: false })],
    default: undefined,
  },
  greetingsDroppedAt: { type: Date },
  recapsDeletedAt: { type: Date },
  recapsSweptAt: { type: Date },
  personRecordsDue: { type: Boolean },
});
schema.index({ lastSweptAt: 1, _id: 1 });
schema.index({ soloPodsCheckAt: 1, _id: 1 });
export default mongoose.model<IAccountDeletion>('AccountDeletion', schema);
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);

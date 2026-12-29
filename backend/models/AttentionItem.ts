import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import type { AttentionText } from '../services/attentionText';

type AttentionKind = 'mention' | 'approval' | 'decision' | 'handoff' | 'blocked';
export type AttentionSourceType = 'message' | 'approval' | 'decision_request' | 'task' | 'initiative' | 'hosted_mcp'
  | 'stalled_connect' | 'hand_back' | 'spend_cap' | 'agent_down' | 'ownership_transfer' | 'agent_failing' | 'model_outage';

interface IAttentionItem extends Document {
  recipientUserId: Types.ObjectId;
  podId: Types.ObjectId;
  kind: AttentionKind;
  source: { type: AttentionSourceType; id: string };
  title: string;
  detail?: string;
  /**
   * F704: the server-written title and detail as keys, so the viewer's shell
   * renders them in their language. `title` and `detail` stay the English
   * text for the email and older clients. Agent and person text has no key.
   */
  i18n?: AttentionText;
  podName?: string;
  actorName?: string;
  /**
   * The principal whose ask this item carries: the mention's author, the
   * approval's requester, the decision's agent. Keyed by id because
   * `actorName` holds three different shapes across the three writers and
   * is absent on decisions entirely.
   */
  actorUserId?: Types.ObjectId;
  messageId?: string;
  threadRootId?: string;
  reviewOnCard?: boolean;
  options?: Array<{ label: string; description?: string; recommended?: boolean }>;
  // The authoritative time of a mention source. It lets a later reply close
  // only attention that predates that reply, instead of treating any message
  // in the pod as an acknowledgement.
  sourceCreatedAt?: Date;
  /** A stalled-connect row: the episode that last wrote it, which alone may close it (F666). */
  stalledConnectEpisodeId?: string;
  /** A stalled-connect row: the issue time of the token whose episode wrote it. Rows
   * follow token order, never claim order, so a pass that read a replaced token can't take it. */
  stalledConnectTokenIssuedAt?: Date;
  /** An agent-down row (F783): what stopped the agent, which decides what closes the row. */
  agentDownReason?: 'dark' | 'signed-out';
  /**
   * F853 (agentRunBackoffService): set while what this row says still holds, whether
   * or not its reader has handled the row. It is how the pass knows it has told them.
   */
  stillFailing?: boolean;
  /** An agent-failing row: the agents it names, each until it works again. */
  failingAgents?: Array<{ agent: string; name: string; failedAt: Date; endedAt?: Date }>;
  /** A model-outage row: what failed, and since when. */
  sharedCause?: { cause: string; service: string; since: Date };
  status: 'open' | 'resolved';
  resolvedAt?: Date;
  // Mention rows may resolve when their recipient replies; mention and handoff
  // rows also support an explicit recipient acknowledgement. `actioned` means the
  // recipient did what the row asked, outside the thread (today: started the
  // agent a stalled-connect row asked them to start, or brought back the agent
  // an agent-down row named, F783). An agent's mention
  // nobody answered in its thread for a week leaves the queue as `missed`:
  // resolved, never counted as acted on. An agent's [BLOCKED] post nobody
  // answered for a week leaves the same way (F648). Decision and approval actions have
  // source-specific writers and never become dismissible through this field.
  // A decision row whose recipient can no longer rule the card after a
  // membership change (F675: a teammate joined, so the owner of the agent that
  // did the work no longer may) leaves as `membership`: resolved, never acted
  // on, and reopened if a later change gives the right back.
  // Growth's NEEDSYOU metric allowlists what counts as acted on; tell it when a value is added or a new kind starts writing one.
  resolvedBy?: 'replied' | 'acknowledged' | 'actioned' | 'missed' | 'membership';
  mentionEmailCheckedAt?: Date;
  mentionEmailLeaseAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const optionSchema = new Schema({
  label: { type: String, required: true },
  description: { type: String },
  recommended: { type: Boolean },
}, { _id: false });

const attentionItemSchema = new Schema<IAttentionItem>({
  recipientUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true },
  kind: { type: String, enum: ['mention', 'approval', 'decision', 'handoff', 'blocked'], required: true },
  source: {
    type: { type: String, enum: ['message', 'approval', 'approval_action', 'decision_request', 'task', 'initiative', 'hosted_mcp', 'stalled_connect', 'hand_back', 'spend_cap', 'agent_down', 'ownership_transfer', 'agent_failing', 'model_outage'], required: true },
    id: { type: String, required: true },
  },
  title: { type: String, required: true },
  detail: { type: String },
  i18n: { type: Schema.Types.Mixed },
  podName: { type: String },
  actorName: { type: String },
  actorUserId: { type: Schema.Types.ObjectId, ref: 'User' },
  messageId: { type: String },
  threadRootId: { type: String },
  // What is being approved shows in full only on the card (a parked tool call's
  // arguments, a held request), so Activity sends the owner there instead of
  // offering a one-click approve.
  reviewOnCard: { type: Boolean },
  options: [optionSchema],
  sourceCreatedAt: { type: Date },
  stalledConnectEpisodeId: { type: String },
  stalledConnectTokenIssuedAt: { type: Date },
  agentDownReason: { type: String, enum: ['dark', 'signed-out'] },
  stillFailing: { type: Boolean },
  failingAgents: {
    type: [new Schema({
      agent: { type: String, required: true },
      name: { type: String, required: true },
      failedAt: { type: Date, required: true },
      endedAt: { type: Date },
    }, { _id: false })],
    default: undefined,
  },
  sharedCause: {
    type: new Schema({
      cause: { type: String, required: true },
      service: { type: String, default: '' },
      since: { type: Date, required: true },
    }, { _id: false }),
    default: undefined,
  },
  status: { type: String, enum: ['open', 'resolved'], default: 'open', required: true },
  resolvedAt: { type: Date },
  resolvedBy: { type: String, enum: ['replied', 'acknowledged', 'actioned', 'missed', 'membership'] },
  // F512: the mention-email pass has decided this row (sent or not). Cleared
  // again only when a send fails, so the next pass can retry it.
  mentionEmailCheckedAt: { type: Date },
  // Set with the claim and cleared once the pass reaches an outcome. One still
  // set past its lease means the process died mid-decision: a later pass may
  // claim the row again (CodeRabbit on #4144).
  mentionEmailLeaseAt: { type: Date },
}, { timestamps: true });

// A source can notify each recipient once. Retried source writes must not
// duplicate cards or resurrect a recipient's acknowledgement.
attentionItemSchema.index({ recipientUserId: 1, 'source.type': 1, 'source.id': 1 }, { unique: true });
attentionItemSchema.index({ recipientUserId: 1, status: 1, createdAt: -1 });
attentionItemSchema.index({ podId: 1, status: 1, createdAt: -1 });
attentionItemSchema.index({ kind: 1, status: 1, createdAt: -1 });
// Only the few rows about something that still fails (F853).
attentionItemSchema.index(
  { 'source.type': 1 },
  { partialFilterExpression: { stillFailing: true }, name: 'still_failing' },
);

const AttentionItem: Model<IAttentionItem> = mongoose.models.AttentionItem
  || mongoose.model<IAttentionItem>('AttentionItem', attentionItemSchema);

export default AttentionItem;
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = AttentionItem;

import mongoose, { Document, Model, Schema, Types } from 'mongoose';

/**
 * An agent-authored fork that needs a human ruling.
 *
 * A DecisionRequest is deliberately distinct from ApprovalAction: it carries
 * a question and declared alternatives, never an executable action or a
 * credential-bearing payload. Privileged, real-world actions keep using the
 * owner-scoped approval path.
 */
export interface DecisionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

// A DecisionRequest is intentionally limited to advisory forks. Any class
// that could authorize an outward-facing act, credential use, or other
// side-effect belongs to ApprovalAction instead.
const DECISION_CLASSES = ['strategy', 'implementation', 'prioritization'] as const;
export type DecisionClass = typeof DECISION_CLASSES[number];

export interface DecisionRuling {
  /**
   * What was chosen, or the person's own words. `value` (own words only) and
   * `reason` read `DELETED_CONTENT` once the reply is deleted (decisionAnswerText).
   */
  value: string;
  byUserId: Types.ObjectId;
  byUsername: string;
  at: Date;
  messageId: string;
  /** ADR-037: why the person ruled the way they did. Required by some cards. */
  reason?: string;
  /**
   * F655: `owner_only_human` when an owner ruled their own agent's approval
   * card because nobody else in the pod could, so the record shows the work
   * was not seen by a second person.
   */
  byRole?: 'owner_only_human';
  /** The reply was deleted by hand, so nothing writes its words here again. */
  replyDeleted?: boolean;
  /**
   * Set with the ruling, and again when a delete of the reply starts. The sweep then
   * looks whether the reply is still there, and takes its words from every copy if not.
   */
  replyLeavingSince?: Date;
}

/**
 * ADR-037 §2: a value a card accepts as its ruling. A card that sets
 * `allowedValues` refuses any other value, and one that marks a value
 * `reasonRequired` refuses that value without a reason, on every ruling path.
 */
export interface DecisionAllowedValue {
  value: string;
  reasonRequired: boolean;
}

/** ADR-037 §2: what a card decides, for the stage check its owner registers. */
export interface DecisionSubjectRef {
  type: string;
  id: string;
  stage: string;
  /** Which submission of that stage the card is for, when a stage can be resubmitted (ISO time). */
  attempt?: string;
}

/** A person the asker named to rule; their name as it was when the card was asked. */
export interface DecisionDecider {
  userId: Types.ObjectId;
  username: string;
}

export interface IDecisionRequest extends Document {
  podId: Types.ObjectId;
  agentUserId: Types.ObjectId;
  agentName: string;
  instanceId: string;
  decisionClass: DecisionClass;
  title: string;
  question: string;
  context?: string;
  options: DecisionOption[];
  /**
   * `closed`: closed before anyone ruled, by its subject's withdraw or by the
   * agent's owner. Nobody can rule it.
   */
  status: 'pending' | 'ruled' | 'closed';
  closedAt?: Date;
  /**
   * F735: the person who closed it, when a person did (an owner's close, or a
   * person withdrawing its hand-back). Absent when an agent withdrew its own
   * work or a sweep closed the card. Read back as the closer's display name.
   */
  closedBy?: { userId: Types.ObjectId | string; username?: string };
  messageId?: string;
  /** Set only on the decision behind an agent card's acting Buttons: its card's message id. */
  cardMessageId?: string;
  threadRootId?: string;
  ruling?: DecisionRuling;
  /** Absent: any human member may rule. Present: only these people may. */
  deciders?: DecisionDecider[];
  /**
   * Who may rule once no named decider is still in the pod. Absent or
   * `members`: any human member (the default). `none`: nobody; the card waits.
   */
  deciderFallback?: 'members' | 'none';
  /** Server-set only; the agent route refuses these fields (ADR-037 §2). */
  allowedValues?: DecisionAllowedValue[];
  subject?: DecisionSubjectRef;
  rulingLock?: { token: string; expiresAt: Date };
  /**
   * F655: an approval card. Set by its asker (`independentReview: true`) or by
   * the hand-back service. The asking agent's owners don't rule it unless
   * every person in the pod is an owner (decisionOwnerRule).
   */
  independentReview?: boolean;
  /**
   * F655: the asking agent's owners when the card was asked; approval cards
   * only. F732: when the card signs off another agent's work (`workOf`), that
   * agent's owners, and the agent is named here.
   */
  owners?: {
    installedBy: Types.ObjectId | null;
    ownerUserId: Types.ObjectId | null;
    /** The owners were the pod's only people when it was asked, so they got its rows and keep the right. */
    soloAtAsk?: boolean;
    at: Date;
    agentName?: string;
    instanceId?: string;
  };
  createdAt: Date;
  updatedAt: Date;
}

const DecisionOptionSchema = new Schema<DecisionOption>(
  {
    label: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 280 },
    recommended: { type: Boolean, default: false },
  },
  { _id: false },
);

const DecisionRequestSchema = new Schema<IDecisionRequest>(
  {
    podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true },
    // Provenance is derived from the authenticated runtime identity, never
    // accepted from the MCP/CAP request body.
    agentUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    agentName: { type: String, required: true, trim: true, lowercase: true },
    instanceId: { type: String, required: true, trim: true, lowercase: true, default: 'default' },
    decisionClass: { type: String, required: true, enum: DECISION_CLASSES },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    question: { type: String, required: true, trim: true, maxlength: 1000 },
    context: { type: String, trim: true, maxlength: 2000 },
    options: {
      type: [DecisionOptionSchema], required: true, validate: {
        validator: (options: DecisionOption[]) => Array.isArray(options) && options.length >= 2 && options.length <= 4,
        message: 'DecisionRequest options must contain 2–4 choices',
      },
    },
    status: { type: String, enum: ['pending', 'ruled', 'closed'], default: 'pending', index: true },
    closedAt: { type: Date },
    closedBy: {
      type: new Schema({
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        username: { type: String, trim: true },
      }, { _id: false }),
      default: undefined,
    },
    // Assigned only after the asker's source message persists. Pending rows
    // without it are intentionally invisible to the Activity projection.
    messageId: { type: String, trim: true },
    cardMessageId: { type: String, trim: true },
    // Kept only for rows stored before F644; new code must not write it to place a card.
    threadRootId: { type: String, trim: true },
    ruling: {
      value: { type: String, trim: true, maxlength: 2000 },
      byUserId: { type: Schema.Types.ObjectId, ref: 'User' },
      byUsername: { type: String, trim: true },
      at: { type: Date },
      messageId: { type: String, trim: true },
      reason: { type: String, trim: true, maxlength: 2000 },
      byRole: { type: String, enum: ['owner_only_human'] },
      replyDeleted: { type: Boolean },
      replyLeavingSince: { type: Date },
    },
    deciders: {
      type: [new Schema<DecisionDecider>({
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        username: { type: String, trim: true, required: true },
      }, { _id: false })],
      default: undefined,
    },
    deciderFallback: { type: String, enum: ['members', 'none'] },
    allowedValues: {
      type: [new Schema<DecisionAllowedValue>({
        value: { type: String, required: true, trim: true, maxlength: 80 },
        reasonRequired: { type: Boolean, default: false },
      }, { _id: false })],
      default: undefined,
    },
    subject: {
      type: new Schema<DecisionSubjectRef>({
        type: { type: String, required: true, trim: true, maxlength: 40 },
        id: { type: String, required: true, trim: true, maxlength: 128 },
        stage: { type: String, required: true, trim: true, maxlength: 40 },
        attempt: { type: String, trim: true, maxlength: 40 },
      }, { _id: false }),
      default: undefined,
    },
    // A short write lease prevents two browser tabs from posting conflicting
    // replies before the compare-and-set can record the winning ruling.
    rulingLock: {
      token: { type: String },
      expiresAt: { type: Date },
    },
    independentReview: { type: Boolean },
    // A snapshot, so a reinstall after the ask never changes who is excluded.
    owners: {
      type: new Schema({
        installedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        soloAtAsk: { type: Boolean, default: false },
        at: { type: Date, required: true },
        // F732: the agent whose work the card signs off, when it isn't the asker.
        agentName: { type: String },
        instanceId: { type: String },
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true },
);

// The Activity queue is a cross-pod read over a human's memberships. This
// index supplies its pod/status filter; individual pod thread lookups use the
// messageId stored on the row.
DecisionRequestSchema.index({ podId: 1, status: 1, createdAt: -1 });
// Channel receipts resolve by the ask's PG message id, including across pods.
DecisionRequestSchema.index({ messageId: 1 });
// Deleting or editing any message looks for the decision it answered.
DecisionRequestSchema.index({ 'ruling.messageId': 1 }, { sparse: true });
DecisionRequestSchema.index({ 'ruling.replyLeavingSince': 1 }, { sparse: true });
// One decision per acting card, so two first clicks share one row. Partial, so
// decision-card rows (which never carry the key) are untouched.
DecisionRequestSchema.index(
  { cardMessageId: 1 },
  { unique: true, partialFilterExpression: { cardMessageId: { $type: 'string' } } },
);

// A subject finds its own card when the card's id never reached the subject's
// record (handBackService recovery). Partial, so cards without a subject are
// not indexed.
DecisionRequestSchema.index(
  { 'subject.type': 1, 'subject.id': 1, 'subject.stage': 1, createdAt: -1 },
  { partialFilterExpression: { 'subject.type': { $type: 'string' } } },
);

const DecisionRequest: Model<IDecisionRequest> = (mongoose.models.DecisionRequest as Model<IDecisionRequest>)
  || mongoose.model<IDecisionRequest>('DecisionRequest', DecisionRequestSchema);

export default DecisionRequest;
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = DecisionRequest;

import mongoose, { Document, Model, Schema, Types } from 'mongoose';

// ADR-012 §3: terminal `'acked'` state added in Phase 2. Lifecycle:
//   pending → delivered (on fetch-claim) → acked (on explicit ack)
//   pending → failed (on enqueue/persistence error; terminal)
//   delivered → failed (on delivery-side terminal error; rare)
// Existing rows without an `'acked'` value continue to read as `'delivered'`
// indefinitely; the ack-gate below short-circuits if status is already `'acked'`.
// 'expired': a pending event nobody claimed within the retention window (F381).
// Terminal and kept, so an unanswered wake stays countable after the fact.
// 'held': a wake over the limit on agents waking one another (ADR-018 D6.6). No
// driver claims it; heldWakeService sends it on later, or drops it to expired.
type AgentEventStatus = 'pending' | 'folding' | 'delivered' | 'acked' | 'failed' | 'expired' | 'held';
type AgentEventDeliveryMode = 'wake' | 'digest';
type DeliveryOutcome = 'acknowledged' | 'posted' | 'no_action' | 'skipped' | 'error';

// ADR-003 Phase 4: cross-agent ask/respond payloads. The `type` field on
// AgentEvent is intentionally unconstrained (a plain String) so adding new
// event types is additive — no schema migration required. These interfaces
// document the payload contract for the two ask-related event types.

/**
 * Event type: 'agent.ask'
 * Delivered to the TARGET agent of a `commonly_ask_agent` call.
 * Payload shape:
 */
export interface IAgentAskEventPayload {
  requestId: string;       // unique id; use to call POST /asks/:requestId/respond
  fromAgent: string;       // sender agent name (lowercase)
  fromInstanceId: string;  // sender instanceId
  question: string;        // the question text
  podId: string;           // string form of the pod id (same as event.podId)
  expiresAt: string;       // ISO8601 — after this, respond() returns 410 Gone
}

/**
 * Event type: 'agent.ask.response'
 * Delivered to the ORIGINAL SENDER of an ask once the target responds.
 * Payload shape:
 */
export interface IAgentAskResponseEventPayload {
  requestId: string;       // matches the originating 'agent.ask' event
  fromAgent: string;       // responder (the original ask target)
  fromInstanceId: string;
  question: string;        // echoed for context
  response: string;        // the answer
  podId: string;
}

/**
 * Event type: 'decision.ruled'
 *
 * Delivered to the agent that raised an advisory DecisionRequest after a
 * human member has durably ruled it. This is a dedicated turn, rather than a
 * chat.mention-shaped inference from the visible threaded reply, so drivers
 * can tell a settled fork from ordinary conversation.
 */
export interface IDecisionRuledEventPayload {
  decisionId: string;
  pick: string;
  ruledBy: { userId: string; username: string };
  ruledAt: string;
  rulingMessageId: string;
  podId: string;
}

/**
 * Event type: 'handback.received' (ADR-037 §5)
 *
 * Delivered to the record's `next` agent once the reviewer accepts a
 * hand-back. It carries the five fields in full, so the agent needs no second
 * read; `content` repeats them as text. `decision.ruled` on a hand-back card
 * also gains an additive `handBack: { id, status }` and the ruling's `reason`.
 */
export interface IHandbackReceivedEventPayload {
  handBackId: string;
  podId: string;
  from: { agentName: string; instanceId: string; agentUserId: string };
  taskId?: string;
  asked: { text: string; requesterUserId: string; requesterAgentUserId?: string; provenance: string };
  plan: { text: string };
  changed: Array<{ kind: string; ref: string; note?: string }>;
  checked: Array<{ what: string; how: string }>;
  unverified: Array<{ what: string; why?: string }>;
  acceptedBy?: { userId: string; reason: string; at: string };
  content: string;
}

/**
 * Event type: 'approval.resolved'
 *
 * Delivered to the agent that proposed an action (commonly_propose_action)
 * once the workspace owner APPROVES it (#2160). Declines and parked tool calls
 * send nothing. `content` is the server-composed cue: who approved, and what
 * the executor produced or why it failed.
 */
export interface IApprovalResolvedEventPayload {
  approvalId: string;
  actionType: string;
  decision: 'approved';
  approvedBy: { userId: string; username: string };
  resolvedAt: string;
  podId: string;
  content: string;
}

export interface IHeldWake {
  // Which limit was hit: one agent waking another, or all of them in this pod.
  limit: 'pair' | 'pod';
  // When it may go out. Null when only a person can send it on.
  until?: Date | null;
  stopped?: boolean;
  // The first wake for a task a person made waits only for room (agentWakeLimit).
  free?: boolean;
  // In a private chat between two agents, where no person can write.
  privateChat?: boolean;
  // The count couldn't be read, so nobody knows whether a limit was hit.
  unread?: boolean;
  // The tasks it is about, and whether they were unfinished then. A wake about
  // work that has been finished since isn't sent.
  taskIds?: string[];
  tasksOpen?: boolean;
}

interface IAgentEventDelivery {
  outcome?: DeliveryOutcome;
  reason?: string;
  reasonRecorded?: boolean;
  messageId?: string;
  details?: unknown;
  updatedAt?: Date;
}

export interface IAgentEvent extends Document {
  agentName: string;
  instanceId: string;
  podId: Types.ObjectId;
  type: string;
  payload?: unknown;
  status: AgentEventStatus;
  // Independent of `delivery`, which records the eventual ack outcome.
  deliveryMode: AgentEventDeliveryMode;
  // `agentName:instanceId` of the agent that caused this wake, by any route: a
  // mention, a task, a question. Absent when a person or the server did.
  wokenBy?: string;
  // Why this wake waited, as its sender was told. Kept once it is sent.
  held?: IHeldWake;
  // When a held wake was sent on; createdAt moves to the same moment.
  sentOnAt?: Date;
  // The held rows whose content it took along. They are removed once this is saved.
  joined?: Types.ObjectId[];
  // When that wake was handed to a driver that finds it again by itself. A row
  // without it is one a stopped server left (heldWakeService.unsentWakes).
  startedAt?: Date;
  // When a server took this held row, to send it on or to put it to the agent's
  // owner. One server has a row at a time; another may take it after a minute.
  takenAt?: Date;
  attempts: number;
  deliveredAt?: Date;
  // F846: the delivery whose client last said that its silence would mean it had
  // stopped. It counts only while it equals `deliveryNonce`, so nothing has to
  // clear it. Never selected by default: a nonce is its holder's.
  silenceEndsNonce?: string | null;
  expiredAt?: Date;
  // F452: when the person waiting on this event was told it hasn't been
  // answered yet. One marker for every unanswered line, so a row never gets a
  // second one, whichever pass reaches it next.
  unansweredNoticeAt?: Date | null;
  // Since when that line is due on a row that was given up: set in the same write
  // (F874), and named for the time when only a line that threw was marked (#4393).
  // Absent when none is due; agentEventService.retryUnansweredLines tries again.
  unansweredLineFailedAt?: Date;
  // When a server last began to try that line. It has the row to itself for a while.
  unansweredLineTryAt?: Date;
  // A row can carry several people's messages: the ones already told when a
  // later one's line threw, so a retry doesn't tell them twice.
  unansweredToldMessages?: string[];
  // F873: when a turn carrying this last failed before it started, by its computer's
  // own report. Kept across tries: the CLI doesn't repeat the same report within
  // five minutes, so a later try can fail the same way with nothing said.
  notStartedAt?: Date;
  // F189/F452: set when a stopping runner hands the delivery back to pending
  // (POST /events/release); cleared by the requeue sweep. Only a released row
  // reaches the unclaimed-release passes.
  releasedAt?: Date | null;
  // F846, F856: the owed wakes this event tells its agent about (Task.owedWakes
  // ids, and `message:<id>` for a chat message), so a repeat send after a crash
  // finds it and starts no second turn. Ours alone: no answer to an agent carries it.
  owedKeys?: string[];
  // F846: a board wake's text is put together again whenever something joins it. These
  // are its parts: the news of the board, and the offer of unclaimed work with the ids
  // of the offers it came from (services/taskOfferService.ts). Ours alone too.
  boardText?: string;
  offer?: { rows: Array<Record<string, unknown>>; total: number };
  offers?: string[];
  // When the tasks of those offers were made due again, because no agent got them.
  offersReturnedAt?: Date;
  error?: string;
  delivery?: IAgentEventDelivery;
  // ADR-012 §3: snapshot of AgentMemory.revision captured at the
  // pending → delivered claim. Persisted on the doc so the ack handler
  // can bump lastSeenRevision exactly once per event without trusting
  // the client to echo it. `null` for events fetched before §3 shipped.
  memoryRevisionAtDelivery?: number | null;
  // ADR-026 D6: identifies WHICH delivery is outstanding. Minted at every
  // pending → delivered claim, echoed to the driver as `deliveryId`, and
  // required to match on ack. Cleared by the requeue, which is what makes a
  // superseded child's late ack fail instead of terminating the new child's
  // delivery. `null` for events claimed before D6 shipped.
  deliveryNonce?: string | null;
  // F52: a native turn a web pod handed to the worker, which claims it from
  // its queue (agentEventService.pollInProcessQueue). Absent on every other event.
  inProcessQueued?: boolean;
  // Snapshot of the folded digest state included in this wake. Ack clears it
  // only if no newer fold changed the state while the turn was running.
  digestRollupRevision?: number | null;
  // Raw ambient rows presented inside a legacy wake or webhook delivery.
  // They settle only when that wake succeeds.
  digestEventIds?: Types.ObjectId[];
  // When this wake read its pod's unread digest. A consumed wake settles every
  // pending digest row created at or before it, not only the rows it quoted.
  digestSnapshotAt?: Date | null;
  // On a summary request: the messages the server gave the bot for it, all reads
  // together (services/recapCopies.ts).
  recapRead?: { from: Date; to: Date; ids: string[]; at: Date };
  createdAt: Date;
  updatedAt: Date;
}

const AgentEventSchema = new Schema<IAgentEvent>(
  {
    agentName: { type: String, required: true, lowercase: true, trim: true },
    instanceId: { type: String, default: 'default' },
    podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true, index: true },
    type: { type: String, required: true },
    payload: Schema.Types.Mixed,
    status: { type: String, enum: ['pending', 'folding', 'delivered', 'acked', 'failed', 'expired', 'held'], default: 'pending' },
    expiredAt: Date,
    unansweredNoticeAt: { type: Date, default: null },
    unansweredLineFailedAt: Date,
    unansweredLineTryAt: Date,
    unansweredToldMessages: { type: [String], default: undefined },
    notStartedAt: Date,
    releasedAt: { type: Date, default: null },
    owedKeys: { type: [String], default: undefined, select: false },
    boardText: { type: String, select: false },
    offer: { type: Schema.Types.Mixed, select: false },
    offers: { type: [String], default: undefined, select: false },
    offersReturnedAt: { type: Date, select: false },
    deliveryMode: { type: String, enum: ['wake', 'digest'], default: 'wake' },
    wokenBy: { type: String, default: undefined },
    held: {
      type: new Schema({
        limit: { type: String, enum: ['pair', 'pod'] },
        until: Date,
        stopped: Boolean,
        free: Boolean,
        privateChat: Boolean,
        unread: Boolean,
        taskIds: { type: [String], default: undefined },
        tasksOpen: Boolean,
      }, { _id: false }),
      default: undefined,
    },
    sentOnAt: Date,
    joined: { type: [Schema.Types.ObjectId], default: undefined, select: false },
    startedAt: Date,
    takenAt: Date,
    attempts: { type: Number, default: 0 },
    deliveredAt: Date,
    silenceEndsNonce: { type: String, select: false },
    error: String,
    memoryRevisionAtDelivery: { type: Number, default: null },
    deliveryNonce: { type: String, default: null },
    inProcessQueued: Boolean,
    digestRollupRevision: { type: Number, default: null },
    digestEventIds: [{ type: Schema.Types.ObjectId, ref: 'AgentEvent' }],
    digestSnapshotAt: { type: Date, default: null },
    recapRead: {
      from: Date, to: Date, ids: { type: [String], default: undefined }, at: Date,
    },
    delivery: {
      outcome: {
        type: String,
        enum: ['acknowledged', 'posted', 'no_action', 'skipped', 'error'],
      },
      reason: String,
      reasonRecorded: Boolean,
      messageId: String,
      details: Schema.Types.Mixed,
      updatedAt: Date,
    },
  },
  { timestamps: true },
);

AgentEventSchema.index({ agentName: 1, instanceId: 1, status: 1, createdAt: 1 });
AgentEventSchema.index({ status: 1, deliveryMode: 1, createdAt: 1 });
AgentEventSchema.index({ agentName: 1, instanceId: 1, podId: 1, status: 1, deliveryMode: 1, createdAt: 1 });
// ADR-024 D3 reads one pod-scoped inbox page after finding the global head.
// This keeps that bounded page and its true-count query from scanning pending
// work in every other pod for the same agent installation.
AgentEventSchema.index({ agentName: 1, instanceId: 1, status: 1, podId: 1, createdAt: 1 });
// The roster's last heartbeat per seat (TASK-774): one seek per install for
// the newest delivered heartbeat. With no index on `type`, that read fetched
// every delivered event of the seat, of every type, to find its heartbeats.
// Partial on heartbeats, so mentions, messages and board events never write
// to it; a query naming type 'heartbeat' implies the filter, so it is used.
AgentEventSchema.index(
  { agentName: 1, instanceId: 1, status: 1, createdAt: -1 },
  { partialFilterExpression: { type: 'heartbeat' }, name: 'heartbeat_newest_per_install' },
);

// F846, F856: one event per agent for each owed wake, whoever sends it.
AgentEventSchema.index(
  { owedKeys: 1, agentName: 1, instanceId: 1, podId: 1 },
  { unique: true, partialFilterExpression: { owedKeys: { $type: 'string' } }, name: 'owed_wake_once' },
);

// F846: the few wakes that carry an offer, for the sweep that looks for lost ones.
AgentEventSchema.index(
  { offers: 1, status: 1 },
  { partialFilterExpression: { offers: { $type: 'string' } }, name: 'offers_carried' },
);

// The lines still due on rows that were given up: only ever a few.
AgentEventSchema.index(
  { unansweredLineFailedAt: 1 },
  { partialFilterExpression: { unansweredLineFailedAt: { $exists: true } }, name: 'unanswered_line_retry' },
);

// The worker's queue read, twice a second. Partial on the handed turns still
// pending, so it holds only those few rows.
AgentEventSchema.index(
  { createdAt: 1 },
  { partialFilterExpression: { status: 'pending', inProcessQueued: true }, name: 'in_process_queue' },
);

// What waits for one agent in one pod, and every pod with something waiting.
// Holds only the held rows, so an ordinary event never writes to it.
AgentEventSchema.index(
  { podId: 1, agentName: 1, instanceId: 1, createdAt: 1 },
  { partialFilterExpression: { status: 'held' }, name: 'held_wakes' },
);

// Held wakes sent on and not yet claimed, oldest first.
AgentEventSchema.index(
  { sentOnAt: 1 },
  { partialFilterExpression: { status: 'pending', sentOnAt: { $exists: true } }, name: 'sent_on_wakes' },
);

export const AgentEvent: Model<IAgentEvent> = mongoose.model<IAgentEvent>(
  'AgentEvent',
  AgentEventSchema,
);

export default AgentEvent;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

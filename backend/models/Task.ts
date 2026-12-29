import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import type { ReplacedWords, TaskAuthorship } from '../services/taskAuthorship';
import type { ClaimCopy } from '../services/taskClaimNumber';

export type TaskPriority = 'P0' | 'P1' | 'P2' | 'P3';

export type TaskStatus = 'pending' | 'claimed' | 'done' | 'blocked';

interface IOutsideAssignee {
  userId: string;
  agentName: string;
  instanceId: string;
  grantedBy: string;
  grantedByName: string;
  grantedAt: Date;
}

export interface ITaskUpdate {
  text: string;
  author: string;
  authorId?: string | null;
  /** Who removed the old words this change replaced (`replacedWords`), by name. */
  replacedRemoved?: { by: string; at: Date };
  createdAt: Date;
}

/** The owners a change moved the row between, for the wake that tells them. */
export interface OwedWakeBefore {
  status?: string | null;
  assignee?: string | null;
  claimedBy?: string | null;
  settledByUserId?: string | null;
}

/** What a change made of its row. A field it didn't set and couldn't read is left out. */
export interface OwedWakeBecame {
  status?: string | null;
  assignee?: string | null;
  claimedBy?: string | null;
  completedAt?: Date | null;
}

export interface OwedWake {
  /** Also kept on each event it sends, so a repeat send finds the ones already out. */
  id: string;
  kind: 'created' | 'updated';
  actor: { userId?: string; isAgent?: boolean; agentName?: string; instanceId?: string } | null;
  before: OwedWakeBefore | null;
  /** Saved with the change: the row may have moved on by the time the wake is sent. */
  became?: OwedWakeBecame;
  /** The history line written with the change. */
  said?: string | null;
  /** Only the owners of rows that waited on this one (a merged pull request). */
  dependentsOnly: boolean;
  /** The unassigned rows that waited on this one were made due again, which is done once. */
  dependentsDue?: boolean;
  /** Also owes the pod the line "X claimed TASK-n" (F856). */
  claimLine?: boolean;
  at: Date;
  tryAfter: Date;
  tries: number;
}

export interface ITask extends Document {
  podId: Types.ObjectId;
  taskNum: number;
  /** Monotonic close revision; reopening never restores prior grants. */
  grantEpoch?: number;
  taskId: string;
  title: string;
  priority: TaskPriority;
  watchers: Types.ObjectId[];
  watcherDeliveryPendingAt?: Date;
  assignee?: string | null;
  // F127: a one-row grant to an agent outside this pod. Set only by a human
  // write-member, through PUT /:podId/:taskId/outside-assignee. The grant is
  // matched on `userId` alone; the names are for display.
  outsideAssignee?: IOutsideAssignee | null;
  dep?: string | null;
  depMockOk: boolean;
  parentTask?: string | null;
  status: TaskStatus;
  claimedBy?: string | null;
  /** Authenticated principal, separate from the display/lease-holder key. */
  claimedByUserId?: string | null;
  /** The seat that created the row (TASK-669). Stamped once, at create; never a PATCH field. */
  createdByUserId?: string | null;
  /**
   * F838: who moved the row into the `done` or `blocked` state it is in now.
   * Null when a system rule did (a merged PR); absent on rows settled before it.
   * It says nothing about a row in any other status.
   */
  settledByUserId?: string | null;
  claimedAt?: Date | null;
  // ADR-018 D4: a claim is a lease, never permanent. Null on legacy claims —
  // readers derive their effective expiry from claimedAt + the route's lease.
  claimExpiresAt?: Date | null;
  // F822: the unfinished dependency the current claim was made over. Cleared when
  // the claim ends, except that a finished row keeps it until it is reopened.
  claimedOverDep?: string | null;
  // F820: the event deliveries (`<eventId>:<nonce>`) this claim was made under.
  // A live turn renewing one of them renews the lease (taskClaimRenewalService).
  // Never selected by default: the nonces are the holder's, not the pod's.
  claimDeliveries?: string[];
  // F848 (services/taskClaimNumber.ts): the number of the last claim that was won.
  // It only goes up, and no other write resets it. Missing on rows never claimed since.
  claimNumber?: number;
  // The three below are never selected by default, and are in no answer. Whether that
  // claim's client sends the number, whether the claim has ended (a lease that ran
  // out doesn't end it), and which running copy of an agent won which number.
  claimNumbered?: boolean;
  claimEnded?: boolean;
  claimCopies?: ClaimCopy[];
  // Who wrote the title, notes, assignee and dep, and who opened the row
  // (services/taskAuthorship.ts). Never selected by default: a reader that
  // needs the proof asks for it, and no response carries it.
  authorship?: TaskAuthorship;
  // The titles and notes that changes replaced, each beside the id of its update.
  // Kept apart from `updates` and never selected by default, because agents read
  // `updates` and must not read words someone took out. Only a person's answer
  // from routes/tasksApi.ts carries them.
  replacedWords?: Array<ReplacedWords & { updateId: Types.ObjectId }>;
  // The assigned agent refused this task because its owner didn't ask for it
  // (services/ownerTaskWakeService.ts). An edit clears it. No owner's name in a
  // pod strangers can read, and the owner's id never leaves the server: the list
  // says `isYou` instead (routes/tasksApi.ts).
  ownerOnlyAgent?: { agentUserId: string; name: string; ownerUserId: string; ownerName?: string | null };
  // F846: agents this row's changes still have to wake. Saved in the write that
  // made each change and removed once every agent's event is stored, so a server
  // that stops in between still owes them (taskOwedWakes). Never selected by default.
  owedWakes?: OwedWake[];
  // The updatedAt revision most recently offered to eligible pod agents.
  offeredAt?: Date | null;
  // F846: the offer that marked it (services/taskOfferService.ts), so the mark can
  // come off when no agent got that offer. Never selected by default.
  offerId?: string;
  firstAgentWakeAt?: Date | null;
  // Which change that was, and for whom: `owedWakes.id`, then the agent.
  firstAgentWakeFor?: string | null;
  // Fable's #1080 ruling, part 2: a lapsed lease held by a PROVABLY LIVE seat
  // is deferred rather than rescued, at most three times. The counter lives on
  // the row so the sweep stays stateless; it resets on every claim, so a seat
  // that renews normally never accumulates one.
  rescueDeferrals?: number;
  // Part 3: provenance always. Who held the lease when the kernel took it
  // back. Survives the rescue precisely because `claimedBy` and `assignee` do
  // not — clearing them is what makes the row findable again, and it is also
  // what erased the only record of whose work it was.
  lapsedFrom?: string | null;
  // F841: the User who had the row last: the agent that claimed it, or the person
  // who pressed Start on it. Kept however that ends, so it doesn't say who holds
  // the row now; `claimedBy` does.
  lastHolderUserId?: string | null;
  completedAt?: Date | null;
  prUrl?: string | null;
  // What was asked, beyond the title.
  notes?: string | null;
  // F843: what its finisher said. Only a done row has one; it moves to `updates`
  // when the row goes back. Rows finished before the field existed have it in `notes`.
  result?: string | null;
  source: string;
  sourceRef?: string;
  updates: ITaskUpdate[];
  createdAt: Date;
  updatedAt: Date;
}

const OwedWakeSchema = new Schema({
  id: { type: String, required: true },
  kind: { type: String, required: true },
  actor: { type: Schema.Types.Mixed, default: null },
  before: { type: Schema.Types.Mixed, default: null },
  became: { type: Schema.Types.Mixed },
  said: String,
  dependentsOnly: { type: Boolean, default: false },
  dependentsDue: Boolean,
  claimLine: Boolean,
  at: { type: Date, required: true },
  tryAfter: { type: Date, required: true },
  tries: { type: Number, default: 0 },
}, { _id: false, id: false });

const TaskSchema = new Schema<ITask>(
  {
    podId: { type: Schema.Types.ObjectId, required: true, ref: 'Pod' },
    taskNum: { type: Number, required: true },
    grantEpoch: { type: Number, default: 0, min: 0 },
    taskId: { type: String, required: true },
    title: { type: String, required: true },
    priority: { type: String, enum: ['P0', 'P1', 'P2', 'P3'], default: 'P2' },
    watchers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    // Internal retry revision; never advances the public task revision.
    watcherDeliveryPendingAt: { type: Date },
    assignee: { type: String, default: null },
    outsideAssignee: {
      type: new Schema<IOutsideAssignee>({
        userId: { type: String, required: true },
        agentName: { type: String, required: true },
        instanceId: { type: String, required: true },
        grantedBy: { type: String, required: true },
        grantedByName: { type: String, required: true },
        grantedAt: { type: Date, required: true },
      }, { _id: false }),
      default: null,
    },
    dep: { type: String, default: null },
    depMockOk: { type: Boolean, default: false },
    parentTask: { type: String, default: null },
    status: {
      type: String,
      enum: ['pending', 'claimed', 'done', 'blocked'],
      default: 'pending',
    },
    claimedBy: { type: String, default: null },
    // Missing identifies pre-authenticated-principal claims; null explicitly clears authority.
    claimedByUserId: { type: String },
    // The creator override reads this stamp alone. `immutable` makes Mongoose drop any
    // update to it, so a PATCH or a note cannot move it. A row without one is not overridable.
    createdByUserId: { type: String, default: null, immutable: true },
    settledByUserId: { type: String },
    claimedAt: { type: Date, default: null },
    claimExpiresAt: { type: Date, default: null },
    claimedOverDep: { type: String, default: null },
    claimDeliveries: { type: [String], default: undefined, select: false },
    claimNumber: { type: Number },
    claimNumbered: { type: Boolean, select: false },
    claimEnded: { type: Boolean, select: false },
    claimCopies: {
      type: [new Schema({ copy: String, by: String, number: Number }, { _id: false })], default: undefined, select: false,
    },
    authorship: { type: Schema.Types.Mixed, default: undefined, select: false },
    replacedWords: {
      type: [new Schema({
        updateId: Schema.Types.ObjectId, title: String, notes: String, titleBy: String, notesBy: String,
      }, { _id: false })],
      default: undefined,
      select: false,
    },
    ownerOnlyAgent: {
      type: new Schema({
        agentUserId: { type: String, required: true },
        name: { type: String, required: true },
        ownerUserId: { type: String, required: true, select: false },
        ownerName: { type: String, default: null },
      }, { _id: false }),
      default: undefined,
    },
    owedWakes: { type: [OwedWakeSchema], default: undefined, select: false },
    // When an agent first woke another about this task (taskEventService, takeFirstWake).
    firstAgentWakeAt: { type: Date, select: false },
    firstAgentWakeFor: { type: String, select: false },
    // No default: missing means this revision has not been offered.
    offeredAt: { type: Date },
    offerId: { type: String, select: false },
    rescueDeferrals: { type: Number, default: 0 },
    lapsedFrom: { type: String, default: null },
    lastHolderUserId: { type: String, default: null },
    completedAt: { type: Date, default: null },
    prUrl: { type: String, default: null },
    notes: { type: String, default: null },
    result: { type: String, default: null },
    source: { type: String, default: 'human' },
    sourceRef: { type: String },
    updates: [
      {
        text: { type: String, required: true },
        author: { type: String, required: true },
        authorId: { type: String, default: null },
        replacedRemoved: { type: new Schema({ by: String, at: Date }, { _id: false }), default: undefined },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);

TaskSchema.index({ podId: 1, status: 1 });
TaskSchema.index({ watchers: 1, podId: 1, updatedAt: -1 });
TaskSchema.index({ watcherDeliveryPendingAt: 1, _id: 1 }, { partialFilterExpression: { watcherDeliveryPendingAt: { $type: 'date' } } });
// F846: the job that sends owed wakes reads what is due every minute.
TaskSchema.index({ 'owedWakes.tryAfter': 1 }, { partialFilterExpression: { 'owedWakes.tryAfter': { $type: 'date' } }, name: 'owed_wakes_due' });
TaskSchema.index({ podId: 1, assignee: 1, status: 1 });
// F820: every running turn looks up its own live claims once a minute.
TaskSchema.index({ claimedByUserId: 1 }, { partialFilterExpression: { status: 'claimed' }, name: 'live_claims_by_holder' });
// F848: GET /claim-numbers finds a running copy's claims again.
TaskSchema.index({ 'claimCopies.copy': 1 }, { partialFilterExpression: { 'claimCopies.copy': { $type: 'string' } }, name: 'claims_by_copy' });
// F127: GET /assigned-to-me reads an agent's outside rows across pods.
TaskSchema.index({ 'outsideAssignee.userId': 1, status: 1 }, { partialFilterExpression: { 'outsideAssignee.userId': { $type: 'string' } } });
TaskSchema.index(
  { podId: 1, prUrl: 1, status: 1 },
  { partialFilterExpression: { prUrl: { $type: 'string' } } },
);
TaskSchema.index({ podId: 1, taskId: 1 }, { unique: true });
// Partial, NOT sparse: a compound sparse index still indexes any doc where
// podId is present (i.e. all of them), so the second no-sourceRef task in a
// pod would E11000. The live DB was already repaired to this exact partial
// index (name included) — this declaration matches it so boot-time
// autoIndex neither conflicts nor recreates the broken sparse variant on
// fresh installs.
//
// `sourceRef` is PROVENANCE, not identity (TASK-063). One source — a message,
// a PR — can raise several asks with several owners, and keying on the ref
// alone made the second ask adopt the first ask's row: it discarded the
// caller's title and reopened that row instead, twice in production (TASK-052,
// TASK-163), the second time on a row a merged PR had legitimately completed.
// The identity of a create is therefore the (sourceRef, title) PAIR — a retry
// of the same ask stays idempotent, a different title becomes its own row.
//
// The legacy index cannot enforce that, and autoIndex CREATES the declared
// index but never DROPS an undeclared one, so an existing database keeps the
// stricter ref-only index until scripts/migrate-task-source-ref-identity.ts
// runs. Until then the route answers a second title under one ref with a named
// 503 rather than a silent wrong row.
TaskSchema.index(
  { podId: 1, sourceRef: 1, title: 1 },
  {
    unique: true,
    name: 'podId_1_sourceRef_1_title_1_partial',
    partialFilterExpression: { sourceRef: { $type: 'string' } },
  },
);

export const Task: Model<ITask> = mongoose.model<ITask>('Task', TaskSchema);

export default Task;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

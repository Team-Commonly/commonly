import { boundAgentRun } from '../services/agentRunLimits';
import { RUN_ERROR_CODES, runErrorCode, type RunErrorCode } from '../services/agentRunErrorCode';
import mongoose, { Document, Model, Schema, Types } from 'mongoose';

/**
 * AgentRun — per-invocation record for a native-runtime agent turn loop.
 *
 * One AgentRun row is created each time `nativeRuntimeService.runAgent()` is
 * fired for an installation. It records the trigger, every LLM turn (prompt /
 * completion tokens, tool calls, elapsed time), and the final terminal state.
 *
 * Kept intentionally minimal for the Round 1 MVP — no cost/budget fields, no
 * span tree, no resume-after-restart bookkeeping. Status + errorKind are enough
 * to explain "why did this run stop" in the UI we ship later.
 */

type AgentRunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted';

type AgentRunTrigger =
  | 'mention'
  | 'heartbeat'
  | 'task.assigned'
  | 'chat.message'
  | 'pod.join'
  | 'first_contact'
  | 'manual';

type AgentRunErrorKind =
  | 'turn_cap'
  | 'token_cap'
  | 'timeout'
  | 'tool_error'
  | 'llm_error'
  | 'guardrail_blocked'
  | 'config'
  // F695 (ADR-023 A4): stopped before a model call that would pass the
  // install's daily spend cap.
  | 'spend_cap'
  | 'spend_cap_check_failed'
  | 'unknown';

export interface IAgentRunTurnToolCall {
  name: string;
  args: unknown;
  result?: unknown;
  error?: string;
  elapsedMs: number;
  /**
   * Broker calls record their trail by reference, not by value: `callId` names
   * the ToolCall row (the durable record of the tool, its args and its result)
   * and `outcome` is its verdict. `args`/`result` stay unset for those calls so
   * an AgentRun never becomes a second copy of pod content (wren 73743).
   */
  callId?: string;
  outcome?: string;
}

export interface IAgentRunTurn {
  turnIndex: number;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  toolCalls: IAgentRunTurnToolCall[];
  llmResponseText?: string;
  elapsedMs: number;
  liteLLMCallId?: string;
  // When the model call returned (F695). A run that crosses midnight UTC counts
  // its later calls toward the new day's spend cap. Absent on older turns.
  returnedAt?: Date;
  // The model group that answered, when it can differ from `model`, the group
  // requested (TASK-028). Absent on turns recorded before it was kept, and on a
  // turn whose response named no model.
  servedModel?: string;
  // LiteLLM's x-litellm-attempted-fallbacks; absent means none. The proxy reports
  // the outermost hop's depth, so a two-hop chain records 1: a fallback happened.
  fallbacks?: number;
}

interface IAgentRun extends Document {
  podId: Types.ObjectId;
  agentName: string;
  instanceId: string;
  // ADR-022 D5: the hiring user (installation.installedBy as a hex string),
  // denormalized so the per-user daily ceiling is one indexed count instead
  // of a hot-path join. Forward-only — rows before 2026-08-22 lack it.
  userId?: string;
  trigger: AgentRunTrigger;
  triggerEventId?: Types.ObjectId;
  status: AgentRunStatus;
  turns: IAgentRunTurn[];
  traceTruncated?: boolean;
  omittedTurns?: number;
  omittedToolCalls?: number;
  totalTokens: number;
  /** Seconds the turn's run-code sandbox ran (TASK-266); absent when no code ran. */
  sandboxSeconds?: number;
  /** Web search requests the turn sent (TASK-267a); absent when it searched nothing. */
  webSearches?: number;
  /** Web pages the turn requested (TASK-267b); absent when it read none. */
  webFetches?: number;
  /**
   * Web results the turn lost after the guard stopped it: the ones set aside
   * plus the ones in the rounds dropped after them. Absent when none were.
   */
  webSetAside?: number;
  /**
   * Agent computer reads the guard stopped and the turn set aside before
   * carrying on. Absent when none were.
   */
  computerSetAside?: number;
  /**
   * F555: recent pod messages withheld from the turn after the guard stopped
   * its first call, or before it when the guard stopped them in an earlier
   * turn in the pod (F557). Absent when none were.
   */
  historySetAside?: number;
  /**
   * F561: the agent's own earlier messages in the turn set aside after the
   * guard stopped a later call on them. Absent when none were.
   */
  ownTextSetAside?: number;
  /**
   * F786: the pod's MEMORY.md was left out of the turn, or withheld from a
   * full read, because the guard stopped it (at the first call, on the read,
   * or in an earlier turn in the pod) or the check couldn't be made. Absent
   * when it wasn't.
   */
  podMemorySetAside?: boolean;
  /** F56: the model ended the turn with no text and no post. */
  emptyCompletion?: boolean;
  /**
   * False when the person's turn meter leaves this run out: a hosted run that
   * failed and posted nothing. Absent means counted. The per-user spend
   * ceiling counts every run, whatever this says.
   */
  metered?: boolean;
  startedAt: Date;
  completedAt?: Date;
  errorKind?: AgentRunErrorKind;
  /** F853: why it failed, in one short code that outlives errorMessage. Failed runs only. */
  errorCode?: RunErrorCode;
  errorMessage?: string;
  /** F853: the model group the run called, so runs through one service can be told apart. Not `model`: Mongoose keeps that name. */
  modelService?: string;
  contentRedactedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const AgentRunTurnToolCallSchema = new Schema<IAgentRunTurnToolCall>(
  {
    name: { type: String, required: true },
    args: { type: Schema.Types.Mixed },
    result: { type: Schema.Types.Mixed },
    error: { type: String },
    elapsedMs: { type: Number, default: 0 },
    callId: { type: String },
    outcome: { type: String },
  },
  { _id: false },
);

// A new turn field must also be copied in boundAgentRun
// (services/agentRunLimits.ts): the pre-validate hook rebuilds every turn from
// its list, so a field missing there is dropped on save without an error.
const AgentRunTurnSchema = new Schema<IAgentRunTurn>(
  {
    turnIndex: { type: Number, required: true },
    model: { type: String, required: true },
    promptTokens: { type: Number },
    completionTokens: { type: Number },
    totalTokens: { type: Number },
    toolCalls: { type: [AgentRunTurnToolCallSchema], default: [] },
    llmResponseText: { type: String },
    elapsedMs: { type: Number, default: 0 },
    liteLLMCallId: { type: String },
    returnedAt: { type: Date },
    servedModel: { type: String },
    fallbacks: { type: Number },
  },
  { _id: false },
);

const AgentRunSchema = new Schema<IAgentRun>(
  {
    podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true },
    agentName: { type: String, required: true, lowercase: true, trim: true },
    instanceId: { type: String, default: 'default' },
    userId: { type: String },
    trigger: {
      type: String,
      enum: ['mention', 'heartbeat', 'task.assigned', 'chat.message', 'pod.join', 'first_contact', 'manual'],
      required: true,
    },
    triggerEventId: { type: Schema.Types.ObjectId, ref: 'AgentEvent' },
    status: {
      type: String,
      enum: ['queued', 'running', 'succeeded', 'failed', 'interrupted'],
      default: 'queued',
    },
    turns: { type: [AgentRunTurnSchema], default: [] },
    traceTruncated: { type: Boolean },
    omittedTurns: { type: Number },
    omittedToolCalls: { type: Number },
    totalTokens: { type: Number, default: 0 },
    sandboxSeconds: { type: Number },
    webSearches: { type: Number },
    webFetches: { type: Number },
    webSetAside: { type: Number },
    computerSetAside: { type: Number },
    historySetAside: { type: Number },
    ownTextSetAside: { type: Number },
    podMemorySetAside: { type: Boolean },
    emptyCompletion: { type: Boolean },
    metered: { type: Boolean },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date },
    errorKind: {
      type: String,
      enum: ['turn_cap', 'token_cap', 'timeout', 'tool_error', 'llm_error', 'guardrail_blocked', 'config', 'spend_cap',
        'spend_cap_check_failed', 'unknown'],
    },
    errorCode: { type: String, enum: RUN_ERROR_CODES },
    errorMessage: { type: String },
    modelService: { type: String },
    // Set when the content window unset this run's text and tool args/results
    // (services/agentRunContentWindow.ts).
    contentRedactedAt: { type: Date },
  },
  { timestamps: true },
);

// Bound every document save, including writers outside the native loop.
AgentRunSchema.pre('validate', function capTrace() {
  const bounded = boundAgentRun(this.toObject());
  this.set(bounded);
  // F853: every failed run says why, whichever path failed it. The model-call
  // path sets its own first, because it sees more than errorMessage keeps.
  if (this.status === 'failed' && !this.errorCode) this.errorCode = runErrorCode(this.errorKind, this.errorMessage);
});

AgentRunSchema.index({ podId: 1, agentName: 1, instanceId: 1, startedAt: -1 });
// The per-user ceiling's count (D5) — sparse: only stamped rows carry userId.
// The hosted plan line reads it too (nativeRuntimeService).
AgentRunSchema.index({ userId: 1, startedAt: -1 }, { sparse: true });
AgentRunSchema.index({ status: 1, startedAt: -1 });
// F853 (agentRunBackoffService): an agent's last good run and the failed ones
// since, across its pods; and the last run that worked through one service.
AgentRunSchema.index({ agentName: 1, instanceId: 1, status: 1, completedAt: -1 });
AgentRunSchema.index(
  { modelService: 1, status: 1, completedAt: -1 },
  { partialFilterExpression: { modelService: { $exists: true } } },
);

const AgentRun: Model<IAgentRun> =
  (mongoose.models.AgentRun as Model<IAgentRun>) ||
  mongoose.model<IAgentRun>('AgentRun', AgentRunSchema);

export default AgentRun;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

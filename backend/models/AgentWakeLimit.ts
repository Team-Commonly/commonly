import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import type { PodWakes } from '../services/agentWakeLimit';

/**
 * How often agents have woken one another in one pod since a person last acted
 * there (ADR-018 D6.6). One row per pod, under the pod's own id: the primary
 * key makes two servers share it without waiting for an index to be built.
 *
 * A decision is made from the row as read and saved only while `rev` is
 * unchanged (agentWakeLimitStore), so the check and the count are one step.
 */
export interface IAgentWakeLimit extends Document<Types.ObjectId>, PodWakes {
  _id: Types.ObjectId;
  rev: number;
  /**
   * In a private chat between two agents, both of them, as `agentName:instanceId`.
   * Nobody writes there, so either owner writing to their own agent elsewhere
   * counts as a person acting in it.
   */
  privateAgents?: string[];
  createdAt: Date;
  updatedAt: Date;
}

// _id is off everywhere below: these are values, not documents.
const scope = {
  recent: { type: [new Schema({ id: String, at: Date }, { _id: false })], default: [] },
  total: { type: Number, default: 0 },
  waits: { type: Number, default: 0 },
  until: { type: Date, default: undefined },
  stopped: { type: Boolean, default: undefined },
};

const AgentWakeLimitSchema = new Schema<IAgentWakeLimit>(
  {
    _id: { type: Schema.Types.ObjectId, ref: 'Pod', required: true },
    rev: { type: Number, default: 0 },
    pod: { type: new Schema(scope, { _id: false }), default: () => ({}) },
    pairs: { type: [new Schema({ key: { type: String, required: true }, ...scope }, { _id: false })], default: [] },
    releases: {
      type: [new Schema({
        target: String, lead: String, ids: [String], at: Date,
      }, { _id: false })],
      default: [],
    },
    lineDue: { type: Boolean, default: false },
    lineAt: { type: Date, default: null },
    told: { type: Boolean, default: false },
    privateAgents: { type: [String], default: undefined },
  },
  { timestamps: true, collection: 'agent_wake_limits' },
);

// An owner's message looks up the private chats their agent is in.
AgentWakeLimitSchema.index({ privateAgents: 1 }, { sparse: true });
// What a server that stopped halfway left to finish. Empty but for a moment.
AgentWakeLimitSchema.index({ 'releases.at': 1 }, { sparse: true, name: 'releases_underway' });
// The pods still owed their one line.
AgentWakeLimitSchema.index({ lineDue: 1 }, { partialFilterExpression: { lineDue: true }, name: 'line_due' });

export const AgentWakeLimit: Model<IAgentWakeLimit> = mongoose.model<IAgentWakeLimit>(
  'AgentWakeLimit',
  AgentWakeLimitSchema,
);

export default AgentWakeLimit;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import { agentDefaultModel } from '../config/agentDefaultModel';

type AgentProfileTone = 'friendly' | 'professional' | 'casual' | 'formal' | 'technical';
type AgentProfileStatus = 'active' | 'paused' | 'archived';

interface IAgentProfilePersona {
  tone: AgentProfileTone;
  boundaries?: string[];
  specialties?: string[];
  customInstructions?: string;
}

interface IToolPolicy {
  allowed: string[];
  blocked?: string[];
  requireApproval?: string[];
}

interface IContextPolicy {
  maxTokens: number;
  compactionThreshold: number;
  includeMemory: boolean;
  includeSkills: boolean;
  includeSummaries: boolean;
  summaryHours: number;
}

interface IAgentProfile extends Document {
  agentId: string;
  agentName: string;
  instanceId: string;
  podId: Types.ObjectId;
  name: string;
  purpose: string;
  instructions: string;
  persona: IAgentProfilePersona;
  toolPolicy: IToolPolicy;
  contextPolicy: IContextPolicy;
  integrations: Types.ObjectId[];
  modelPreferences: {
    preferred: string;
    fallback: string;
  };
  status: AgentProfileStatus;
  isDefault: boolean;
  // The installation row, and its install generation, that last wrote this
  // profile. An uninstall's cleanup keeps the profile only when the same row
  // wrote it at a newer generation than the one it uninstalled (F725).
  installationId?: Types.ObjectId;
  installGeneration?: number;
  /** F659: the highest handover run that has marked this profile, and the highest that has cleared it. */
  handoverMarkedThrough?: number;
  handoverClearedThrough?: number;
  /** F659: set on a profile install creates, until it takes the agent's handover marks. */
  handoverBirthLock?: boolean;
  createdBy: Types.ObjectId;
  heartbeatContent: string;
  stats: {
    totalSessions: number;
    totalMessages: number;
    totalTokens: number;
    lastActiveAt?: Date;
  };
  createdAt: Date;
  updatedAt: Date;
  buildSystemPrompt(): string;
  canUseTool(toolName: string): { allowed: boolean; reason?: string; requiresApproval?: boolean };
  incrementStats(messages?: number, tokens?: number): Promise<IAgentProfile>;
}

interface IAgentProfileModel extends Model<IAgentProfile> {
  findByPodAndId(podId: Types.ObjectId, agentId: string): mongoose.Query<IAgentProfile | null, IAgentProfile>;
  getDefaultAgent(podId: Types.ObjectId): mongoose.Query<IAgentProfile | null, IAgentProfile>;
  getActiveAgents(podId: Types.ObjectId): mongoose.Query<IAgentProfile[], IAgentProfile>;
  createDefaultAgent(podId: Types.ObjectId, createdBy: Types.ObjectId, podName: string): Promise<IAgentProfile>;
}

const PersonaSchema = new Schema(
  {
    tone: {
      type: String,
      enum: ['friendly', 'professional', 'casual', 'formal', 'technical'],
      default: 'friendly',
    },
    boundaries: [String],
    specialties: [String],
    customInstructions: String,
  },
  { _id: false },
);

const ToolPolicySchema = new Schema(
  {
    allowed: { type: [String], default: ['search', 'read', 'context'] },
    blocked: [String],
    requireApproval: [String],
  },
  { _id: false },
);

const ContextPolicySchema = new Schema(
  {
    maxTokens: { type: Number, default: 8000 },
    compactionThreshold: { type: Number, default: 6000 },
    includeMemory: { type: Boolean, default: true },
    includeSkills: { type: Boolean, default: true },
    includeSummaries: { type: Boolean, default: true },
    summaryHours: { type: Number, default: 24 },
  },
  { _id: false },
);

const AgentProfileSchema = new Schema<IAgentProfile>(
  {
    agentId: { type: String, required: true },
    agentName: { type: String, required: true },
    instanceId: { type: String, default: 'default' },
    podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true },
    name: { type: String, required: true },
    purpose: { type: String, required: true },
    instructions: { type: String, default: '' },
    persona: { type: PersonaSchema, default: () => ({}) },
    toolPolicy: { type: ToolPolicySchema, default: () => ({}) },
    contextPolicy: { type: ContextPolicySchema, default: () => ({}) },
    integrations: [{ type: Schema.Types.ObjectId, ref: 'Integration' }],
    // Stored and returned with the profile; no turn routes on it. A new
    // profile names the configured default and no fallback (F105); they were
    // two Gemini names. Saved profiles keep what they hold.
    modelPreferences: {
      preferred: { type: String, default: () => agentDefaultModel() },
      fallback: { type: String, default: '' },
    },
    status: { type: String, enum: ['active', 'paused', 'archived'], default: 'active' },
    isDefault: { type: Boolean, default: false },
    installationId: { type: Schema.Types.ObjectId },
    installGeneration: { type: Number },
    // F659: a handover marks every profile of the agent before it rewrites who
    // installed the rows, and clears it after. While marked (marked through a
    // later run than cleared through), a settings save writes no profile
    // (routes/registry/agent-config.ts). Two run numbers rather than one flag:
    // a run that marks after a later run has cleared leaves nothing marked.
    handoverMarkedThrough: { type: Number },
    handoverClearedThrough: { type: Number },
    // A profile install creates is locked from its first write until it has
    // taken the agent's handover marks (settleNewAgentProfiles): one made
    // after a handover marked the agent's profiles would otherwise be the
    // one profile a last owner's save could still write after the rewrite.
    handoverBirthLock: { type: Boolean },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    heartbeatContent: { type: String, default: '' },
    stats: {
      totalSessions: { type: Number, default: 0 },
      totalMessages: { type: Number, default: 0 },
      totalTokens: { type: Number, default: 0 },
      lastActiveAt: Date,
    },
  },
  { timestamps: true },
);

AgentProfileSchema.index({ podId: 1, agentId: 1 }, { unique: true });
AgentProfileSchema.index({ podId: 1, agentName: 1, instanceId: 1 }, { unique: true });
AgentProfileSchema.index({ podId: 1, status: 1 });
AgentProfileSchema.index({ podId: 1, isDefault: 1 });

AgentProfileSchema.statics.findByPodAndId = function (podId: Types.ObjectId, agentId: string) {
  return this.findOne({ podId, agentId });
};

AgentProfileSchema.statics.getDefaultAgent = function (podId: Types.ObjectId) {
  return this.findOne({ podId, isDefault: true, status: 'active' });
};

AgentProfileSchema.statics.getActiveAgents = function (podId: Types.ObjectId) {
  return this.find({ podId, status: 'active' }).sort({ isDefault: -1, name: 1 });
};

AgentProfileSchema.statics.createDefaultAgent = async function (
  podId: Types.ObjectId,
  createdBy: Types.ObjectId,
  podName: string,
) {
  const existing = await this.findOne({ podId, isDefault: true });
  if (existing) return existing;
  return this.create({
    agentId: 'pod-assistant',
    agentName: 'pod-assistant',
    instanceId: 'default',
    podId,
    name: `${podName} Assistant`,
    purpose: `AI assistant for the ${podName} pod.`,
    instructions: `You are the assistant for ${podName}. Use the pod's memory, skills, and recent summaries to provide helpful, contextual responses.`,
    isDefault: true,
    createdBy,
    persona: { tone: 'friendly', specialties: ['answering questions', 'searching knowledge', 'summarizing discussions'] },
  });
};

AgentProfileSchema.methods.buildSystemPrompt = function (): string {
  let prompt = `${this.purpose}\n\n`;
  if (this.instructions) prompt += `${this.instructions}\n\n`;
  if (this.persona.customInstructions) prompt += `${this.persona.customInstructions}\n\n`;
  if (this.persona.tone) prompt += `Communication style: ${this.persona.tone}\n`;
  if (this.persona.specialties?.length > 0) prompt += `Specialties: ${this.persona.specialties.join(', ')}\n`;
  if (this.persona.boundaries?.length > 0) {
    prompt += '\nBoundaries (do not):\n';
    this.persona.boundaries.forEach((b: string) => { prompt += `- ${b}\n`; });
  }
  return prompt;
};

AgentProfileSchema.methods.canUseTool = function (toolName: string) {
  if (this.toolPolicy.blocked?.includes(toolName)) return { allowed: false, reason: 'blocked' };
  const toolCategory = toolName.split('_')[0];
  if (this.toolPolicy.allowed?.includes(toolCategory) || this.toolPolicy.allowed?.includes(toolName)) {
    if (this.toolPolicy.requireApproval?.includes(toolName)) return { allowed: true, requiresApproval: true };
    return { allowed: true };
  }
  return { allowed: false, reason: 'not in allowed list' };
};

AgentProfileSchema.methods.incrementStats = async function (messages = 1, tokens = 0) {
  this.stats.totalMessages += messages;
  this.stats.totalTokens += tokens;
  this.stats.lastActiveAt = new Date();
  return this.save();
};

export default mongoose.model<IAgentProfile, IAgentProfileModel>('AgentProfile', AgentProfileSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);

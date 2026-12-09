import mongoose, { Schema } from 'mongoose';

// Runner observations are separate from desired installation configuration.
// No raw argv, environment, error text, prompt or provider response belongs here.
// A failed spawn's reason is a fixed code the runner picks (F370 #11), never its text.
// Since ADR-038 it also carries consented workspace metadata (`work`): the
// repo, branch and changed paths an agent's owner agreed one pod may see,
// normalized by agentWorkState. Never file contents, diffs or untracked names.
import { SPAWN_FAILURE_REASONS } from '../config/spawnFailureReasons';

export { SPAWN_FAILURE_REASONS };
const receipt = new Schema({
  harness: { type: String, required: true },
  version: { type: String, default: null },
  model: { type: String, default: null },
  effort: { type: String, default: null },
  at: { type: Date, required: true },
}, { _id: false });
// ADR-038 §3: where the agent was working at its last report. One record per
// agent, overwritten by each report; `paths` is absent when the pod's mode is
// `branch`.
const work = new Schema({
  repo: { type: String, default: null },
  branch: { type: String, default: null },
  headSha: { type: String, default: null },
  paths: { type: [String], default: undefined },
  pathsTruncated: { type: Boolean, default: undefined },
  untrackedCount: { type: Number, default: 0 },
  podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: true },
  // The computer that sent the report; the record shows only while the agent
  // is still bound to it.
  machineId: { type: String, default: null },
  receivedAt: { type: Date, required: true },
  // The consent it was written under (the installation's workSharing.grantId):
  // the record shows only while that grant is the current one, so no record
  // outlives a change of mode, an uninstall or a reinstall.
  grantId: { type: Schema.Types.ObjectId, default: null },
  // The installation and the consent revision it was written under: a report
  // under an older consent never replaces a record written under a newer one
  // of the same installation (ADR-038 §4).
  installationId: { type: Schema.Types.ObjectId, default: null },
  revision: { type: Number, default: null },
  // This write's own id, so the report's cleanup touches only its own record.
  writeId: { type: Schema.Types.ObjectId, default: null },
}, { _id: false });
const schema = new Schema({
  agentUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  machineId: { type: String, required: true },
  connectedAt: { type: Date, required: true },
  lastSeenAt: { type: Date, required: true },
  turnRunning: { type: Boolean, default: false },
  lastTurnAt: { type: Date, default: null },
  lastSpawnOutcome: { type: String, enum: ['completed', 'failed', null], default: null },
  // When a turn last settled as completed. The next spawn clears
  // lastSpawnOutcome but leaves this, so a recovery stays readable after it.
  lastCompletedAt: { type: Date, default: null },
  lastSpawnFailure: { type: String, enum: [...SPAWN_FAILURE_REASONS, null], default: null },
  lastSpawn: { type: receipt, default: null },
  work: { type: work, default: undefined },
}, { timestamps: true });
export default mongoose.model('AgentRuntimeObservation', schema);
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);

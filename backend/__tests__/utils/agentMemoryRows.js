/**
 * F775 (ADR-003 amendment): a CAP write from an agent in one pod lands in that
 * pod's row (a PodAsset `agent-note` envelope), not the agent-wide AgentMemory
 * envelope. These read "what is stored for this identity" across both, so a
 * test about stamps, dedup or isolation can keep asserting on the stored shape.
 */
const AgentMemory = require('../../models/AgentMemory');
const PodAsset = require('../../models/PodAsset');

const podRows = (filter = {}) => PodAsset.find({ type: 'agent-note', 'note.kind': 'envelope', ...filter }).lean();

// The stored memory for one identity, in the envelope's shape. A pod row's
// sections win over the agent-wide envelope's, as a read in that pod sees them.
const storedMemory = async (agentName, instanceId = 'default') => {
  const envelope = await AgentMemory.findOne({ agentName, instanceId }).lean();
  const rows = await podRows({ 'metadata.agentName': agentName, 'metadata.instanceId': instanceId });
  if (!rows.length) return envelope;
  if (rows.length > 1) throw new Error(`storedMemory: ${agentName} has notes in ${rows.length} pods`);
  const [row] = rows;
  return {
    ...(envelope || {}),
    agentName,
    instanceId,
    content: row.content || envelope?.content || '',
    sections: { ...(envelope?.sections || {}), ...(row.note?.sections || {}) },
    schemaVersion: 2,
    podId: String(row.podId),
  };
};

// Every identity that has any stored memory, envelope or pod row.
const memoryOwners = async (filter = {}) => {
  const fromEnvelopes = (await AgentMemory.find(filter).select('agentName').lean()).map((m) => m.agentName);
  const podFilter = Object.fromEntries(Object.entries(filter).map(([k, v]) => [`metadata.${k}`, v]));
  const fromRows = (await podRows(podFilter)).map((row) => row.metadata.agentName);
  return Array.from(new Set([...fromEnvelopes, ...fromRows])).sort();
};

module.exports = { storedMemory, memoryOwners };

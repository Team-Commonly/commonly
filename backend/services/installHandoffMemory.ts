/** Finish the fallible memory handoff before an install joins or greets a pod. */
const User = require('../models/User');
const AgentIdentityService = require('./agentIdentityService');
const AgentMemory = require('../models/AgentMemory');
const { keptOwnershipInstallations, ownsIdentityCountingPaused } = require('./runtimeIdentityOwnership');
const {
  stampSectionsForWrite, decorateSectionsWithProvenance, fencedMemoryWrite, isMemoryCleared,
} = require('./agentMemoryService');

// `code` lets a page say why in the person's language; `message` stays the
// CLI's text. One code per thing the person can do about it.
type HandoffRefusalCode =
  | 'memory_handoff_invalid' | 'memory_handoff_not_owner'
  | 'memory_handoff_target_has_memory' | 'memory_handoff_retry'
  // F799: the target's memory was cleared after the request began.
  | 'memory_cleared';

class HandoffRefusal extends Error {
  status: number;

  code: HandoffRefusalCode;

  constructor(status: number, message: string, code: HandoffRefusalCode) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function copyInstallHandoffMemory({
  source, agentName, instanceId, userId, registryOwner, runtime, authAt = new Date(),
}: {
  source: any; agentName: string; instanceId: string; userId: string;
  registryOwner: unknown; runtime: any;
  // F799: when the request began (fencedMemoryWrite).
  authAt?: Date;
}) {
  if (source === undefined) return undefined;
  if (runtime?.host !== 'byo' || !runtime?.adapter
    || typeof source?.agentName !== 'string' || !source.agentName.trim()
    || typeof source?.instanceId !== 'string' || !source.instanceId.trim()) {
    throw new HandoffRefusal(400, 'A BYO adapter and source agent and instance are required for memory handoff', 'memory_handoff_invalid');
  }
  const sourceIdentity = {
    agentName: source.agentName.trim().toLowerCase(), instanceId: source.instanceId.trim(),
  };
  const sourceOwnership = await ownsIdentityCountingPaused(userId, sourceIdentity.agentName, sourceIdentity.instanceId);
  const targetInstalls = await keptOwnershipInstallations(userId, agentName, instanceId);
  // A target nobody stands on has no installation yet, or only other people's
  // DMs. Its registry owner authorizes that first copy; retained installations
  // must all belong to the same person.
  if (!sourceOwnership.owned
    || targetInstalls.some((row: any) => String(row.installedBy) !== String(userId))
    || (!targetInstalls.length && String(registryOwner) !== String(userId))) {
    throw new HandoffRefusal(403, 'Memory handoff requires ownership of the source and target', 'memory_handoff_not_owner');
  }
  const resolvedType = AgentIdentityService.resolveAgentType(agentName);
  const username = AgentIdentityService.buildAgentUsername(resolvedType, instanceId);
  const principal = await User.findOne({ username, isBot: true }).select('botMetadata').lean();
  if (principal && ((principal.botMetadata?.ownerUserId
      && String(principal.botMetadata.ownerUserId) !== String(userId))
    || (!principal.botMetadata?.ownerUserId && !targetInstalls.length)
    || (principal.botMetadata?.agentName && principal.botMetadata.agentName !== resolvedType)
    || (principal.botMetadata?.instanceId && principal.botMetadata.instanceId !== instanceId))) {
    throw new HandoffRefusal(403, 'Memory handoff target identity belongs to another owner', 'memory_handoff_not_owner');
  }
  const hosted = await AgentMemory.findOne(sourceIdentity).select('content sections.long_term').lean();
  const content = hosted?.sections?.long_term?.content ?? hosted?.content ?? '';
  if (!content) return { copied: false, reason: 'source-empty' };
  const identity = { agentName, instanceId };
  const target = await AgentMemory.findOne(identity).select('content sections').lean();
  const before = target?.sections?.long_term;
  const priorContent = before?.content ?? target?.content ?? '';
  if (before?.visibility && before.visibility !== 'private') {
    throw new HandoffRefusal(409, 'Local long-term memory must be private before copying hosted memory', 'memory_handoff_target_has_memory');
  }
  // Both mirrors must agree: a legacy writer can change content without
  // updating the section revision or section text.
  if (priorContent === content && (!target?.content || target.content === content)) {
    return { copied: false, reason: 'already-copied' };
  }
  if (priorContent || target?.content) {
    throw new HandoffRefusal(409, 'Local agent already has different memory; choose a new local name', 'memory_handoff_target_has_memory');
  }
  const incoming = stampSectionsForWrite({ long_term: { content, visibility: 'private' } });
  const decorated = decorateSectionsWithProvenance(target?.sections, incoming, { via: 'memory-owner' });
  try {
    const saved = await fencedMemoryWrite({
      ...identity,
      content: target?.content ?? null,
      'sections.long_term.content': before?.content ?? { $exists: false },
      'sections.long_term.visibility': before?.visibility ?? { $exists: false },
      'sections.long_term.updatedAt': before?.updatedAt ?? { $exists: false },
    }, {
      $set: { content, 'sections.long_term': decorated.long_term, schemaVersion: 2 },
      $unset: { lastSyncKey: 1, lastSyncAt: 1 },
    }, authAt, { new: true, upsert: !target, runValidators: true });
    if (!saved) throw new HandoffRefusal(409, 'Memory changed during handoff; retry attach', 'memory_handoff_retry');
  } catch (error) {
    if (isMemoryCleared(error)) {
      throw new HandoffRefusal(409, "This agent's memory was cleared; nothing was copied", 'memory_cleared');
    }
    if ((error as { code?: number }).code === 11000) {
      throw new HandoffRefusal(409, 'Memory changed during handoff; retry attach', 'memory_handoff_retry');
    }
    throw error;
  }
  return { copied: true };
}

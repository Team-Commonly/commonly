/**
 * F775 §A11: where a CAP memory call reads and writes, once its scope is known.
 *
 * - `soul` and `runtime_meta` are agent-wide: always the envelope.
 * - Every other writable section goes to the scope's own place:
 *   pod scope → the agent's sections row in that pod (PodAsset, note.kind 'envelope');
 *   owner scope in the owner's DM → the envelope's held sections;
 *   owner scope with no pod (identity in several pods, old client) →
 *     `sections.nopod` on the envelope, read back only by a call with no pod
 *     and in the owner's DM, never in a pod;
 *   none (public or listed pod) → refused with 409 `memory_off_in_pod`.
 */
import { readScopedEnvelope, writeScopedEnvelope, type MemoryIdentity, type MemoryScope } from './agentMemoryScope';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');

export const AGENT_WIDE_SECTIONS: ReadonlySet<string> = new Set(['soul', 'runtime_meta']);

export type CapTarget =
  | { kind: 'envelope' }
  | { kind: 'nopod' }
  | { kind: 'pod'; podId: string }
  | { kind: 'none' };

export const capTargetFor = (scope: MemoryScope): CapTarget => {
  if (scope.kind === 'none') return { kind: 'none' };
  if (scope.kind === 'pod') return { kind: 'pod', podId: scope.podId };
  return scope.noPodOnly ? { kind: 'nopod' } : { kind: 'envelope' };
};

/** Split a sections payload into what's agent-wide and what belongs to the scope. */
export const splitSections = (sections: Record<string, unknown> | undefined) => {
  const agentWide: Record<string, unknown> = {};
  const scoped: Record<string, unknown> = {};
  Object.entries(sections || {}).forEach(([key, value]) => {
    (AGENT_WIDE_SECTIONS.has(key) ? agentWide : scoped)[key] = value;
  });
  return { agentWide, scoped };
};

export type TargetState = { sections: Record<string, any>; content: string; lastSyncKey?: string | null };

const normalize = (identity: MemoryIdentity) => ({
  agentName: String(identity.agentName).trim().toLowerCase(),
  instanceId: String(identity.instanceId || 'default').trim() || 'default',
});

/** The scoped sections as they stand, for provenance, patch merges and sync dedup. */
export const readTarget = async (identity: MemoryIdentity, target: CapTarget): Promise<TargetState> => {
  if (target.kind === 'pod') {
    const row = await readScopedEnvelope(identity, target.podId);
    return { sections: (row?.note?.sections || {}) as Record<string, any>, content: row?.content || '', lastSyncKey: row?.note?.syncKey };
  }
  if (target.kind === 'none') return { sections: {}, content: '' };
  const envelope = await AgentMemory.findOne(normalize(identity)).select('content sections lastSyncKey').lean();
  if (target.kind === 'nopod') {
    const nopod = (envelope?.sections?.nopod || {}) as Record<string, any>;
    const { content = '', syncKey = null, ...sections } = nopod;
    return { sections, content, lastSyncKey: syncKey };
  }
  const { soul: _soul, runtime_meta: _meta, ...held } = (envelope?.sections || {}) as Record<string, any>;
  return { sections: held, content: envelope?.content || '', lastSyncKey: envelope?.lastSyncKey };
};

/**
 * Write the scoped part of a CAP call. `set` keys are `sections.<key>`,
 * `sections` (whole, a full sync), `content` and `lastSyncKey` (null clears).
 */
export const writeTarget = async (
  identity: MemoryIdentity,
  target: CapTarget,
  set: Record<string, unknown>,
  meta: { runtime?: string; via: string },
): Promise<void> => {
  if (!Object.keys(set).length || target.kind === 'none') return;
  if (target.kind === 'pod') {
    await writeScopedEnvelope(identity, target.podId, set, meta);
    return;
  }
  const { agentName, instanceId } = normalize(identity);
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  if (target.kind === 'nopod') {
    Object.entries(set).forEach(([key, value]) => {
      if (key === 'sections') {
        // A full sync replaces the no-pod sections, keeping nothing else of theirs.
        $set['sections.nopod'] = { ...(value as Record<string, unknown>), content: set.content ?? '' };
      } else if (key.startsWith('sections.')) $set[`sections.nopod.${key.slice('sections.'.length)}`] = value;
      else if (key === 'content' && set.sections === undefined) $set['sections.nopod.content'] = value;
      else if (key === 'lastSyncKey') $set['sections.nopod.syncKey'] = value;
    });
    $set.schemaVersion = 2;
  } else {
    Object.entries(set).forEach(([key, value]) => {
      if (key === 'sections') {
        // A full sync replaces the held sections; the agent-wide two stay.
        Object.entries(value as Record<string, unknown>).forEach(([section, body]) => { $set[`sections.${section}`] = body; });
        ['long_term', 'daily', 'relationships', 'shared', 'dedup_state']
          .filter((section) => (value as Record<string, unknown>)[section] === undefined)
          .forEach((section) => { $unset[`sections.${section}`] = ''; });
      } else if (key === 'lastSyncKey' && value === null) {
        $unset.lastSyncKey = '';
        $unset.lastSyncAt = '';
      } else $set[key] = value;
    });
    $set.schemaVersion = 2;
  }
  await AgentMemory.findOneAndUpdate(
    { agentName, instanceId },
    { $set, ...(Object.keys($unset).length ? { $unset } : {}) },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
};

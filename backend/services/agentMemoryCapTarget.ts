/**
 * F775 §A11: where a CAP memory call reads and writes, once its scope is known.
 *
 * - `soul` and `runtime_meta` are agent-wide: always the envelope.
 * - Every other writable section goes to the scope's own place:
 *   pod scope → the agent's sections row in that pod (PodAsset, note.kind 'envelope');
 *   owner scope in the owner's DM → `sections.owner_dm` on the envelope,
 *     owner-private: read only in the owner's DM, never as held memory a pod
 *     reads, and cleared with the sole owner's account;
 *   owner scope with no pod (identity in several pods, old client) →
 *     `sections.nopod` on the envelope, read back only by a call with no pod
 *     and in the owner's DM, never in a pod;
 *   owner scope for an identity in no pod at all → the envelope's held
 *     sections, as before pods had memory;
 *   none (public or listed pod) → refused with 409 `memory_off_in_pod`.
 */
import {
  readScopedEnvelope, writeScopedEnvelope, type MemoryIdentity, type MemoryScope, type SyncFence,
} from './agentMemoryScope';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');

export const AGENT_WIDE_SECTIONS: ReadonlySet<string> = new Set(['soul', 'runtime_meta']);

export type CapTarget =
  | { kind: 'envelope' }
  | { kind: 'nopod' }
  | { kind: 'ownerdm' }
  | { kind: 'pod'; podId: string; dmPersonId?: string | null }
  | { kind: 'none' };

export const capTargetFor = (scope: MemoryScope): CapTarget => {
  if (scope.kind === 'none') return { kind: 'none' };
  if (scope.kind === 'pod') return { kind: 'pod', podId: scope.podId, dmPersonId: scope.dmPersonId };
  if (scope.noPodOnly) return { kind: 'nopod' };
  // The owner's own DM. Never the held sections: §A10 reads those as the
  // identity's only pod's, so a note kept there would reach that pod once the
  // DM is gone. The envelope is an owner scope with no pod, which CAP refuses
  // (`agent_not_installed`), so a CAP write never targets it.
  return scope.podId ? { kind: 'ownerdm' } : { kind: 'envelope' };
};

/** Where an owner-private CAP target keeps its sections on the envelope. */
const SUBDOC: Record<'nopod' | 'ownerdm', string> = { nopod: 'nopod', ownerdm: 'owner_dm' };

/** Split a sections payload into what's agent-wide and what belongs to the scope. */
export const splitSections = (sections: Record<string, unknown> | undefined) => {
  const agentWide: Record<string, unknown> = {};
  const scoped: Record<string, unknown> = {};
  Object.entries(sections || {}).forEach(([key, value]) => {
    (AGENT_WIDE_SECTIONS.has(key) ? agentWide : scoped)[key] = value;
  });
  return { agentWide, scoped };
};

/** What the target holds, and the marks a sync's write is fenced on. */
export type TargetState = SyncFence & { sections: Record<string, any>; content: string };

const normalize = (identity: MemoryIdentity) => ({
  agentName: String(identity.agentName).trim().toLowerCase(),
  instanceId: String(identity.instanceId || 'default').trim() || 'default',
});

/** The scoped sections as they stand, for provenance, patch merges and sync dedup. */
export const readTarget = async (identity: MemoryIdentity, target: CapTarget): Promise<TargetState> => {
  if (target.kind === 'pod') {
    const row = await readScopedEnvelope(identity, target.podId);
    return {
      sections: (row?.note?.sections || {}) as Record<string, any>,
      content: row?.content || '',
      exists: Boolean(row),
      lastSyncKey: row?.note?.syncKey,
      syncVersion: row?.note?.syncVersion,
    };
  }
  if (target.kind === 'none') return { sections: {}, content: '', exists: false };
  const envelope = await AgentMemory.findOne(normalize(identity)).select('content sections lastSyncKey syncVersion').lean();
  const exists = Boolean(envelope);
  if (target.kind === 'nopod' || target.kind === 'ownerdm') {
    const stored = (envelope?.sections?.[SUBDOC[target.kind]] || {}) as Record<string, any>;
    const {
      content = '', syncKey = null, syncVersion = null, ...sections
    } = stored;
    return {
      sections, content, exists, lastSyncKey: syncKey, syncVersion,
    };
  }
  const { soul: _soul, runtime_meta: _meta, ...held } = (envelope?.sections || {}) as Record<string, any>;
  return {
    sections: held,
    content: envelope?.content || '',
    exists,
    lastSyncKey: envelope?.lastSyncKey,
    syncVersion: envelope?.syncVersion,
  };
};

/**
 * Write the scoped part of a CAP call. `set` keys are `sections.<key>`,
 * `sections` (whole, a full sync), `content` and `lastSyncKey` (null clears).
 *
 * A sync passes the state it read as `fence` (ADR-003 invariant 8): the write
 * lands only if the target is still that, and false means it isn't, so the
 * caller reads and merges again. Any other writer leaves it out and clears
 * `lastSyncKey`; the write raises the version, which is how a sync in flight
 * sees it.
 */
export const writeTarget = async (
  identity: MemoryIdentity,
  target: CapTarget,
  set: Record<string, unknown>,
  meta: { runtime?: string; via: string },
  fence?: SyncFence,
): Promise<boolean> => {
  if (!Object.keys(set).length || target.kind === 'none') return true;
  if (target.kind === 'pod') {
    return writeScopedEnvelope(identity, target.podId, set, { ...meta, dmPersonId: target.dmPersonId ?? null, fence });
  }
  const filter: Record<string, unknown> = normalize(identity);
  const nextVersion = fence ? (fence.syncVersion ?? 0) + 1 : undefined;
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  const $inc: Record<string, number> = {};
  if (target.kind === 'nopod' || target.kind === 'ownerdm') {
    const at = `sections.${SUBDOC[target.kind]}`;
    if (fence) {
      filter[`${at}.syncVersion`] = fence.syncVersion ?? null;
      filter[`${at}.syncKey`] = fence.lastSyncKey ?? null;
    }
    if (set.sections !== undefined) {
      // A full sync replaces this scope's sections, keeping nothing else of
      // theirs. One path, so its sync key can't conflict with it.
      $set[at] = {
        ...(set.sections as Record<string, unknown>),
        content: set.content ?? '',
        ...(set.lastSyncKey !== undefined ? { syncKey: set.lastSyncKey } : {}),
        ...(fence ? { syncVersion: nextVersion } : {}),
      };
    } else {
      if (fence) $set[`${at}.syncVersion`] = nextVersion;
      else $inc[`${at}.syncVersion`] = 1;
      Object.entries(set).forEach(([key, value]) => {
        if (key.startsWith('sections.')) $set[`${at}.${key.slice('sections.'.length)}`] = value;
        else if (key === 'content') $set[`${at}.content`] = value;
        else if (key === 'lastSyncKey') $set[`${at}.syncKey`] = value;
      });
    }
    $set.schemaVersion = 2;
  } else {
    if (fence) {
      filter.syncVersion = fence.syncVersion ?? null;
      filter.lastSyncKey = fence.lastSyncKey ?? null;
      $set.syncVersion = nextVersion;
    } else $inc.syncVersion = 1;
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
  try {
    const saved = await AgentMemory.findOneAndUpdate(
      filter,
      {
        $set,
        ...(Object.keys($unset).length ? { $unset } : {}),
        ...(Object.keys($inc).length ? { $inc } : {}),
      },
      { upsert: !fence || !fence.exists, returnDocument: 'after', setDefaultsOnInsert: true },
    ).select('_id').lean();
    return Boolean(saved);
  } catch (error) {
    // The record appeared after the sync read none.
    if (fence && (error as { code?: number })?.code === 11000) return false;
    throw error;
  }
};

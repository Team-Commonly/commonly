/**
 * F775: which pod an agent's memory belongs to (ADR-003 amendment).
 *
 * Every scope decision lives here, so the runtimes, the CAP routes, the event
 * digests and the owner's view read one rule (review-checklist rule 6).
 *
 * Where each kind of note is stored:
 * - Pod notes: `PodAsset` rows of type 'agent-note' (metadata.scope 'agent'),
 *   one row per note (note.kind 'note'), plus one row per agent per pod for the
 *   sections a CAP driver writes with a `podId` (note.kind 'envelope').
 * - Agent-wide: `soul` and `runtime_meta` on the `AgentMemory` envelope.
 * - Held for the owner: the envelope's other sections. They hold everything
 *   written before F775, and what an identity in no pod at all writes. They
 *   are read as the identity's only pod's while it has exactly one pod, in the
 *   owner's own DM, and by a CAP read that names no pod (§A10, §A11). Nothing
 *   a pod or the owner's DM saves lands here.
 * - Owner-private, read only in the owner's own DM and cleared with a sole
 *   owner's account: `owner_notes` (what a native turn saved there, and what
 *   placement couldn't place), `owner_dm` (what a CAP driver saved there) and
 *   `nopod` (what a client in several pods saved naming no pod, also read by
 *   a call that names no pod).
 */
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { confirmedPrivateFields, exposedToStrangers, type PodPrivacyFields } from './podPrivacy';
import { installationIdentityFilter, IDENTITY_COLLATION } from './agentInstallationIdentity';
import { ownsIdentityCountingPaused } from './runtimeIdentityOwnership';
import { refuseIfPodClosed } from './podWriteFence';
import { nextSyncVersion } from './syncVersion';
import { OWNER_NOTES_CAP } from '../models/AgentMemory';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentRun = require('../models/AgentRun');

export const NOTE_TYPE = 'agent-note';
/** DM pods are 1:1 by the DM guard, so memory treats them as private by type. */
export const DM_NOTE_POD_TYPES: ReadonlySet<string> = new Set(['agent-room', 'agent-dm']);

type PodLike = PodPrivacyFields & { _id?: unknown; name?: unknown; members?: unknown[] };

/**
 * Pod-local notes (saved and read only in this pod) are allowed where no
 * stranger can read the pod: a joiner can scroll back through its history
 * anyway (messageController.getMessages checks membership, not join time), so
 * a note shows them nothing new. Off in public-read and listed pods.
 */
export const podLocalNotesAllowed = (pod: PodLike | null | undefined): boolean => Boolean(pod)
  && (DM_NOTE_POD_TYPES.has(String(pod!.type || '')) || !exposedToStrangers(pod));

/**
 * Promotion to agent-wide and cross-pod shares go only from and to these
 * (F786). ADR-038 §4's field test, plus DM pods by type.
 */
export const confirmedPrivate = (pod: PodLike | null | undefined): boolean => Boolean(pod)
  && (DM_NOTE_POD_TYPES.has(String(pod!.type || '')) || confirmedPrivateFields(pod));

export type MemoryIdentity = { agentName: string; instanceId: string };
export type CauseKind = 'owner' | 'person' | 'agent' | 'unknown';
export type MemoryCause = { kind: CauseKind; userId?: string | null };

export type MemoryScope =
  // legacyHere: undefined until a read needs it (composeScopedMemory resolves it).
  | { kind: 'pod'; podId: string; dmPersonId: string | null; legacyHere?: boolean }
  | { kind: 'owner'; podId: string | null; noPodOnly: boolean }
  | { kind: 'none'; podId: string | null; reason: 'pod_public_or_listed' | 'pod_gone' };

const normalizeIdentity = (identity: MemoryIdentity): MemoryIdentity => ({
  agentName: String(identity.agentName || '').trim().toLowerCase(),
  instanceId: String(identity.instanceId || 'default').trim() || 'default',
});

const POD_FIELDS = '_id type name members publicRead communityListed joinPolicy';

export const loadPodForMemory = async (podId: unknown): Promise<PodLike | null> => {
  if (!podId || !Types.ObjectId.isValid(String(podId))) return null;
  return await Pod.findById(String(podId)).select(POD_FIELDS).lean() as PodLike | null;
};


/** Sole owner of the identity, by the same rule the memory view uses. A failed read says no. */
export const isSoleOwner = async (userId: unknown, identity: MemoryIdentity): Promise<boolean> => {
  if (!userId) return false;
  const { agentName, instanceId } = normalizeIdentity(identity);
  try {
    return (await ownsIdentityCountingPaused(String(userId), agentName, instanceId)).owned;
  } catch (error) {
    console.warn('[agent-memory] owner read failed:', (error as Error).name || 'Error');
    return false;
  }
};

/** The one person in an agent-room, or null when it can't be told. */
const personInRoom = async (pod: PodLike): Promise<string | null> => {
  const ids = (pod.members || []).map((member) => String((member as { _id?: unknown })?._id ?? member)).filter(Boolean);
  if (!ids.length) return null;
  const people = await User.find({ _id: { $in: ids.filter((id) => Types.ObjectId.isValid(id)) }, isBot: { $ne: true } })
    .select('_id').lean() as Array<{ _id: unknown }>;
  return people.length === 1 ? String(people[0]._id) : null;
};

/** Every pod the identity has a row in, whatever the row's status. */
export const identityPodIds = async (identity: MemoryIdentity): Promise<string[]> => {
  const { agentName, instanceId } = normalizeIdentity(identity);
  const ids = await AgentInstallation.find(installationIdentityFilter(agentName, instanceId))
    .collation(IDENTITY_COLLATION).select('podId').lean() as Array<{ podId?: unknown }>;
  return [...new Set(ids.map((row) => (row.podId ? String(row.podId) : '')).filter(Boolean))];
};

/**
 * Where memory with no pod is read (§A10): the identity's only pod while it
 * has exactly one, otherwise null, which means held for the owner. One pod
 * left isn't proof the memory came from it: deleting a pod removes its
 * installation rows but keeps its runs. So a run in any other pod means
 * null too, by the rule the placement script uses (same collation).
 */
export const legacyHomeOf = async (identity: MemoryIdentity): Promise<string | null> => {
  const ids = await identityPodIds(identity);
  if (ids.length !== 1) return null;
  const { agentName, instanceId } = normalizeIdentity(identity);
  const elsewhere = await AgentRun.exists({
    agentName,
    instanceId,
    podId: { $nin: [ids[0], null] },
  }).collation(IDENTITY_COLLATION);
  return elsewhere ? null : ids[0];
};

/** The scope of a turn, or of a CAP call that names this pod. */
export const scopeForPod = async (
  identity: MemoryIdentity,
  pod: PodLike | null,
  { legacyHome, podId: knownPodId }: { legacyHome?: string | null; podId?: unknown } = {},
): Promise<MemoryScope> => {
  const id = pod?._id ?? (pod ? knownPodId : undefined);
  if (!pod || !id) return { kind: 'none', podId: null, reason: 'pod_gone' };
  const podId = String(id);
  if (!podLocalNotesAllowed(pod)) return { kind: 'none', podId, reason: 'pod_public_or_listed' };
  const legacyHere = legacyHome !== undefined ? legacyHome === podId : undefined;
  if (pod.type === 'agent-room') {
    const person = await personInRoom(pod);
    if (person && await isSoleOwner(person, identity)) return { kind: 'owner', podId, noPodOnly: false };
    // A DM with someone else never reads held memory: it isn't theirs.
    return { kind: 'pod', podId, dmPersonId: person, legacyHere: false };
  }
  return { kind: 'pod', podId, dmPersonId: null, legacyHere };
};

/** A CAP call that names no pod resolves the same way for a read and a write (§A11). */
export const scopeForNoPod = async (identity: MemoryIdentity): Promise<MemoryScope> => {
  const ids = await identityPodIds(identity);
  if (ids.length === 1) return scopeForPod(identity, await loadPodForMemory(ids[0]), { legacyHome: await legacyHomeOf(identity) });
  // In no pod at all there is nothing to carry memory between: the envelope, as before.
  if (ids.length === 0) return { kind: 'owner', podId: null, noPodOnly: false };
  return { kind: 'owner', podId: null, noPodOnly: true };
};

/**
 * Who caused a turn's note, from the kernel event, never from the model. The
 * requester is the person whose own message started the turn (the native
 * runtime's computerRequesterId), absent for a heartbeat or a turn that
 * carries several people's messages.
 */
export const causeOfTurn = async (
  identity: MemoryIdentity,
  { requesterId, triggerType }: { requesterId?: string | null; triggerType?: string | null },
): Promise<MemoryCause> => {
  if (requesterId) {
    return { kind: await isSoleOwner(requesterId, identity) ? 'owner' : 'person', userId: String(requesterId) };
  }
  return { kind: triggerType === 'heartbeat' ? 'agent' : 'unknown', userId: null };
};

const statusFor = (cause: MemoryCause): 'current' | 'pending' => (cause.kind === 'owner' ? 'current' : 'pending');

const identityRowFilter = (identity: MemoryIdentity, podId: string) => {
  const { agentName, instanceId } = normalizeIdentity(identity);
  return {
    podId,
    type: NOTE_TYPE,
    'metadata.scope': 'agent',
    'metadata.agentName': agentName,
    'metadata.instanceId': instanceId,
  };
};

/** One note, one row: two turns in a pod can't overwrite each other. */
export const appendPodNote = async ({
  identity, podId, content, cause, runtime, via, dmPersonId = null, agentUserId = null, now = new Date(),
}: {
  identity: MemoryIdentity; podId: string; content: string; cause: MemoryCause; runtime: string; via: string;
  dmPersonId?: string | null; agentUserId?: string | null; now?: Date;
}): Promise<{ id: string; status: 'current' | 'pending' }> => {
  await refuseIfPodClosed(podId);
  const status = statusFor(cause);
  const person = cause.userId && Types.ObjectId.isValid(cause.userId) ? cause.userId : null;
  const row = await PodAsset.create({
    ...identityRowFilter(identity, podId),
    title: 'note',
    content,
    metadata: {
      scope: 'agent',
      agentName: normalizeIdentity(identity).agentName,
      instanceId: normalizeIdentity(identity).instanceId,
    },
    createdBy: agentUserId && Types.ObjectId.isValid(agentUserId) ? agentUserId : null,
    createdByType: 'agent',
    // The solo test (soloPodService) counts writers: a note a person caused is theirs.
    ...(person ? { writers: [person] } : {}),
    note: {
      kind: 'note',
      status,
      label: dmPersonId ? 'private' : 'stays',
      causedBy: person,
      causedByKind: cause.kind,
      dmPersonId: dmPersonId && Types.ObjectId.isValid(dmPersonId) ? dmPersonId : null,
      runtime,
      via,
      history: [{ at: now, action: 'written', by: person }],
    },
    createdAt: now,
  });
  return { id: String(row._id), status };
};

/** A native turn's note in the owner's own DM (owner-private). */
export const appendOwnerNote = async ({
  identity, content, cause, runtime, via, now = new Date(),
}: {
  identity: MemoryIdentity; content: string; cause: MemoryCause; runtime: string; via: string; now?: Date;
}): Promise<{ id: string; status: 'current' | 'pending' }> => {
  const { agentName, instanceId } = normalizeIdentity(identity);
  const status = statusFor(cause);
  const id = new Types.ObjectId().toString();
  const entry = { id, ts: now, content, status, causedByKind: cause.kind, runtime, via };
  // The cap counts this DM's own notes only. What placement held here
  // (`via: 'placement'`) is memory from before pods, kept for the owner, and a
  // new note never pushes it out. One pipeline update, so the trim and the
  // append can't interleave with another writer; order is kept.
  const all = { $concatArrays: [{ $ifNull: ['$sections.owner_notes.entries', []] }, { $literal: [entry] }] };
  const isHeld = { $eq: ['$$this.via', 'placement'] };
  await AgentMemory.updateOne(
    { agentName, instanceId },
    [{
      $set: {
        'sections.owner_notes.entries': {
          $let: {
            vars: { all },
            in: {
              $let: {
                vars: {
                  drop: {
                    $max: [0, { $subtract: [{ $size: { $filter: { input: '$$all', cond: { $not: [isHeld] } } } }, OWNER_NOTES_CAP] }],
                  },
                },
                in: {
                  $let: {
                    vars: {
                      kept: {
                        $reduce: {
                          input: '$$all',
                          initialValue: { own: 0, out: [] },
                          in: {
                            $cond: [
                              isHeld,
                              { own: '$$value.own', out: { $concatArrays: ['$$value.out', ['$$this']] } },
                              {
                                own: { $add: ['$$value.own', 1] },
                                out: { $cond: [{ $gte: ['$$value.own', '$$drop'] }, { $concatArrays: ['$$value.out', ['$$this']] }, '$$value.out'] },
                              },
                            ],
                          },
                        },
                      },
                    },
                    in: '$$kept.out',
                  },
                },
              },
            },
          },
        },
        'sections.owner_notes.visibility': 'private',
        'sections.owner_notes.updatedAt': { $literal: now },
        // A pipeline upsert gets no schema defaults, so a record this creates
        // is seeded as a plain write would be (a fresh agent's first digest
        // reads revision 0); an existing record keeps its own values.
        content: { $ifNull: ['$content', ''] },
        revision: { $ifNull: ['$revision', 0] },
        lastSeenRevision: { $ifNull: ['$lastSeenRevision', 0] },
        createdAt: { $ifNull: ['$createdAt', { $literal: now }] },
        updatedAt: { $literal: now },
      },
    }],
    { upsert: true, updatePipeline: true },
  );
  return { id, status };
};

export type PodNoteRow = {
  _id: unknown;
  content?: string;
  createdAt?: Date;
  note?: { status?: string; causedBy?: unknown; causedByKind?: string; label?: string };
};

/** An agent's current and pending notes in one pod, oldest first. */
export const readPodNotes = async (identity: MemoryIdentity, podId: string): Promise<PodNoteRow[]> => (
  await PodAsset.find({
    ...identityRowFilter(identity, podId),
    'note.kind': 'note',
    'note.status': { $in: ['current', 'pending'] },
  }).sort({ createdAt: 1, _id: 1 }).select('content createdAt note').lean() as PodNoteRow[]
);

/** The sections a CAP driver wrote for this pod (note.kind 'envelope'), or null. */
export const readScopedEnvelope = async (
  identity: MemoryIdentity, podId: string,
): Promise<{ _id: unknown; content?: string; note?: { sections?: Record<string, any>; syncKey?: string; syncVersion?: number; runtime?: string } } | null> => (
  PodAsset.findOne({ ...identityRowFilter(identity, podId), 'note.kind': 'envelope' })
    .select('content note').lean()
);

/**
 * The id of an identity's sections row in a pod, the same for every writer, so
 * two first writes at once land on one row through the `_id` index, whether or
 * not the model's unique partial index has been built yet.
 */
export const scopedEnvelopeRowId = (identity: MemoryIdentity, podId: string): Types.ObjectId => {
  const { agentName, instanceId } = normalizeIdentity(identity);
  return new Types.ObjectId(createHash('sha256')
    .update(`agent-note-envelope|${String(podId)}|${agentName}|${instanceId}`).digest('hex').slice(0, 24));
};

const isDuplicateKey = (error: unknown): boolean => (error as { code?: number })?.code === 11000;

/**
 * Write a CAP driver's sections for one pod. `update` holds the values the
 * routes would $set on an envelope: `sections.<key>`, `content`, `lastSyncKey`
 * and `sections` (whole, for a full sync); they land under `note.*` here.
 * `dmPersonId` is the one person of an agent-room that isn't the owner's
 * (scopeForPod): set on every write, so a row from before it was kept gains
 * it, and their account deletion finds the row (§A9).
 *
 * A sync passes the row it read as `fence`: the write lands only on that
 * version, and only a sync that read no row may add one, so it can't undo a
 * delete made meanwhile. Returns false when something else landed first. Any
 * other writer passes none. Every write leaves a new version, so a sync in
 * flight sees it, and a row deleted and written again is not the row it read.
 */
export type SyncFence = { exists: boolean; syncVersion?: number | null; lastSyncKey?: string | null };

export const writeScopedEnvelope = async (
  identity: MemoryIdentity,
  podId: string,
  update: Record<string, unknown>,
  { runtime, via, dmPersonId = null, fence }: { runtime?: string; via: string; dmPersonId?: string | null; fence?: SyncFence },
): Promise<boolean> => {
  await refuseIfPodClosed(podId);
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(update)) {
    if (key === 'sections') set['note.sections'] = value;
    else if (key.startsWith('sections.')) set[`note.${key}`] = value;
    else if (key === 'content') set.content = value;
    else if (key === 'lastSyncKey') set['note.syncKey'] = value;
  }
  const { agentName, instanceId } = normalizeIdentity(identity);
  const upsert = () => PodAsset.updateOne(
    {
      _id: scopedEnvelopeRowId(identity, podId),
      ...identityRowFilter(identity, podId),
      'note.kind': 'envelope',
      ...(fence ? { 'note.syncVersion': fence.syncVersion ?? null, 'note.syncKey': fence.lastSyncKey ?? null } : {}),
    },
    {
      $set: {
        ...set,
        'note.syncVersion': nextSyncVersion(),
        'note.runtime': runtime,
        'note.via': via,
        ...(dmPersonId && Types.ObjectId.isValid(dmPersonId) ? { 'note.dmPersonId': new Types.ObjectId(dmPersonId) } : {}),
      },
      $setOnInsert: {
        title: 'sections',
        metadata: { scope: 'agent', agentName, instanceId },
        createdByType: 'agent',
        status: 'active',
        'note.kind': 'envelope',
        'note.status': 'pending',
        'note.label': 'stays',
        'note.causedByKind': 'unknown',
        'note.causedBy': null,
      },
    },
    { upsert: !fence || !fence.exists },
  );
  try {
    const { matchedCount, upsertedCount } = await upsert();
    return matchedCount + upsertedCount > 0;
  } catch (error) {
    // The other first write inserted the row between our match and insert: a
    // sync reads it and merges again; any other write matches it on a second try.
    if (!isDuplicateKey(error)) throw error;
    if (fence) return false;
    await upsert();
    return true;
  }
};

// ── Reads composed for a scope ───────────────────────────────────────────────

const LEGACY_SECTION_KEYS = ['long_term', 'daily', 'relationships', 'shared', 'dedup_state'] as const;

type Sections = Record<string, any>;

const pickAgentWide = (sections: Sections | undefined): Sections => {
  const out: Sections = {};
  if (sections?.soul) out.soul = sections.soul;
  if (sections?.runtime_meta) out.runtime_meta = sections.runtime_meta;
  return out;
};

const pickHeld = (sections: Sections | undefined): Sections => {
  const out: Sections = {};
  for (const key of LEGACY_SECTION_KEYS) if (sections?.[key] !== undefined) out[key] = sections[key];
  return out;
};

/** Array sections merge by key on read; single-object sections are replaced whole. */
const ENTRY_KEYS: Record<string, string> = { daily: 'date', relationships: 'otherInstanceId' };

/**
 * Held sections under a pod's own, for the pod that reads held memory: a
 * single-object section is the pod's own once written, and `daily` and
 * `relationships` are the two lists merged by entry, the pod's own entry
 * winning a key both hold. Merged on read only: placement later turns the held
 * entries into notes and clears them, so copying them into the pod's row
 * would show them twice.
 */
const heldUnderOwn = (held: Sections, own: Sections): Sections => {
  const out: Sections = { ...held, ...own };
  Object.entries(ENTRY_KEYS).forEach(([section, key]) => {
    if (!Array.isArray(held[section]) || !Array.isArray(own[section])) return;
    const ownKeys = new Set(own[section].map((entry: any) => String(entry?.[key])));
    out[section] = [...held[section].filter((entry: any) => !ownKeys.has(String(entry?.[key]))), ...own[section]];
  });
  return out;
};

/**
 * Platform-written sections narrowed to one pod; untagged (legacy) cycles only
 * where held memory is read; cycles saved with no pod (`noPod`, §A11) only
 * where owner-private memory is read: a no-pod read and the owner's own DM.
 */
const pickPodEntries = (
  sections: Sections | undefined, podId: string | null, withPodless: boolean, withNoPod: boolean,
): Sections => {
  const out: Sections = {};
  const exchanges = sections?.system_exchanges;
  if (exchanges) {
    out.system_exchanges = {
      ...exchanges,
      entries: (exchanges.entries || []).filter((entry: any) => podId && String(entry?.surfacePodId) === podId),
    };
  }
  const cycles = sections?.cycles;
  if (cycles) {
    out.cycles = {
      ...cycles,
      entries: (cycles.entries || []).filter((entry: any) => {
        if (entry?.podId) return Boolean(podId) && String(entry.podId) === podId;
        return entry?.noPod === true ? withNoPod : withPodless;
      }),
    };
  }
  return out;
};

export type ComposedMemory = {
  scope: { kind: MemoryScope['kind']; podId?: string; reason?: string };
  content: string;
  sections: Sections;
  notes: PodNoteRow[];
  ownerNotes: any[];
  /** The runtime that last wrote this pod's sections, when the pod has its own. */
  scopedRuntime?: string;
};

/**
 * What a read in this scope returns, in the envelope's shape (§A3). `notes`
 * are pod notes; `ownerNotes` owner-private ones. Held memory (the envelope's
 * other sections) is in `sections` only where §A10 says it's read.
 */
export const composeScopedMemory = async (
  identity: MemoryIdentity,
  scope: MemoryScope,
  envelopeArg?: { content?: string; sections?: Sections; revision?: number } | null,
): Promise<ComposedMemory> => {
  const { agentName, instanceId } = normalizeIdentity(identity);
  const envelope = envelopeArg !== undefined
    ? envelopeArg
    : await AgentMemory.findOne({ agentName, instanceId }).lean();
  const base = envelope?.sections as Sections | undefined;
  const scopeOut = { kind: scope.kind, ...(scope.podId ? { podId: scope.podId } : {}), ...(scope.kind === 'none' ? { reason: scope.reason } : {}) };
  if (scope.kind === 'none') {
    return { scope: scopeOut, content: '', sections: pickAgentWide(base), notes: [], ownerNotes: [] };
  }
  const nopod = (base?.nopod || {}) as Sections;
  if (scope.kind === 'owner' && scope.noPodOnly) {
    // §A11 as narrowed: agent-wide memory plus only what was itself written with no pod.
    const sections = { ...pickAgentWide(base), ...pickHeld(nopod), ...pickPodEntries(base, null, false, true) };
    return { scope: scopeOut, content: typeof nopod.content === 'string' ? nopod.content : '', sections, notes: [], ownerNotes: [] };
  }
  if (scope.kind === 'owner') {
    // What a CAP driver saved in this DM wins over held memory, as a pod's own
    // sections do in a pod: daily and relationships merge by entry.
    const ownerDm = (base?.owner_dm || {}) as Sections;
    const sections = {
      ...pickAgentWide(base),
      ...heldUnderOwn(heldUnderOwn(pickHeld(nopod), pickHeld(base)), pickHeld(ownerDm)),
      ...pickPodEntries(base, scope.podId, true, true),
    };
    const ownDmContent = ownerDm.long_term !== undefined || ownerDm.content
      ? String(ownerDm.content || ownerDm.long_term?.content || '') : null;
    const ownerNotes = base?.owner_notes?.entries || [];
    // Notes kept as rows of this DM pod (placed there from before pods had
    // memory, or written while the room wasn't the owner's) are this DM's too.
    const notes = scope.podId ? await readPodNotes(identity, scope.podId) : [];
    return { scope: scopeOut, content: ownDmContent ?? envelope?.content ?? '', sections, notes, ownerNotes };
  }
  const legacyHere = scope.legacyHere ?? (await legacyHomeOf(identity)) === scope.podId;
  const scoped = await readScopedEnvelope(identity, scope.podId);
  const scopedSections = (scoped?.note?.sections || {}) as Sections;
  const sections = {
    ...pickAgentWide(base),
    ...(legacyHere ? heldUnderOwn(pickHeld(base), pickHeld(scopedSections)) : pickHeld(scopedSections)),
    ...pickPodEntries(base, scope.podId, legacyHere, false),
  };
  // This pod's own content wins once written (a v1 content-only write leaves no
  // long_term); held legacy content shows only in the pod it was placed in.
  const content = scopedSections.long_term !== undefined || scoped?.content
    ? (scoped?.content || scopedSections.long_term?.content || '')
    : (legacyHere ? envelope?.content || '' : '');
  return {
    scope: scopeOut, content, sections, notes: await readPodNotes(identity, scope.podId), ownerNotes: [],
    ...(scoped ? { scopedRuntime: scoped.note?.runtime } : {}),
  };
};

// ── What a model is shown ────────────────────────────────────────────────────

const describeSource = (kind: string | undefined, names: Map<string, string>, userId: unknown): string => {
  if (kind === 'owner') return 'your owner';
  if (kind === 'person') return userId && names.get(String(userId)) ? `@${names.get(String(userId))}, not your owner` : 'a member, not your owner';
  if (kind === 'agent') return 'you, on a turn no one started';
  if (kind === 'deleted') return 'a deleted account';
  return 'unknown';
};

export type LabelledNote = {
  id: string; text: string; date: string | null; status: 'confirmed' | 'unconfirmed'; from: string;
  /** What `from` says, as data a screen can translate: who caused the note, and their name if a member. */
  fromKind: 'owner' | 'person' | 'agent' | 'deleted' | 'unknown'; fromName?: string;
  scope: 'pod' | 'owner-private';
};
const SOURCE_KINDS = new Set(['owner', 'person', 'agent', 'deleted']);
export const sourceKind = (kind: string | undefined): LabelledNote['fromKind'] => (
  SOURCE_KINDS.has(String(kind)) ? kind as LabelledNote['fromKind'] : 'unknown'
);

/** Each note with its scope, status and source, never bare text (§A2). */
export const labelNotes = async (composed: ComposedMemory): Promise<LabelledNote[]> => {
  const ids = composed.notes.map((row) => row.note?.causedBy).filter(Boolean).map(String);
  const names = new Map<string, string>();
  if (ids.length) {
    const users = await User.find({ _id: { $in: [...new Set(ids)] } }).select('username').lean() as Array<{ _id: unknown; username?: string }>;
    users.forEach((user) => { if (user.username) names.set(String(user._id), user.username); });
  }
  const pod = composed.notes.map((row) => ({
    id: String(row._id),
    text: String(row.content || ''),
    date: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    status: (row.note?.status === 'current' ? 'confirmed' : 'unconfirmed') as LabelledNote['status'],
    from: describeSource(row.note?.causedByKind, names, row.note?.causedBy),
    fromKind: sourceKind(row.note?.causedByKind),
    ...(row.note?.causedByKind === 'person' && names.get(String(row.note?.causedBy))
      ? { fromName: names.get(String(row.note?.causedBy)) } : {}),
    scope: 'pod' as const,
  }));
  const owner = composed.ownerNotes.map((entry: any) => ({
    id: String(entry.id),
    text: String(entry.content || ''),
    date: entry.ts ? new Date(entry.ts).toISOString() : null,
    status: (entry.status === 'current' ? 'confirmed' : 'unconfirmed') as LabelledNote['status'],
    from: describeSource(entry.causedByKind, names, null),
    fromKind: sourceKind(entry.causedByKind),
    scope: 'owner-private' as const,
  }));
  return [...owner, ...pod];
};

/** The notes as lines a model or a digest can read, each with its label. */
export const renderNotes = (notes: LabelledNote[]): string => notes
  .map((note) => `[${note.date || 'undated'}] (from ${note.from}${note.status === 'unconfirmed' ? ', unconfirmed' : ''}) ${note.text}`)
  .join('\n');

/** How many of a pod's notes an event's digest carries, newest first. */
export const DIGEST_NOTES_MAX = 5;

/**
 * The envelope shape `buildMemoryDigestBundle` reads, narrowed to one event's
 * pod. A pod where notes aren't allowed gets no memory at all.
 *
 * `lastSeen` is the pod's own checkpoint. Exchanges carry no revision, so
 * "new since the checkpoint" is the newest `revision - lastSeen` entries of
 * the identity's whole list, taken BEFORE narrowing to the pod: windowing the
 * pod's own list instead would re-serve this pod's old exchanges whenever
 * another pod's traffic moved the revision. What's left is at most the window.
 * The digest still caps what it shows at 10 (`buildMemoryDigest`'s `max`), the
 * existing behaviour, so a window wider than that shows its newest 10.
 *
 * The newest notes lead the long-term digest, ahead of the pod's long-term
 * text, so a note saved after that text filled the digest still shows.
 */
export const digestSnapshotFor = async (
  identity: MemoryIdentity,
  podId: string,
  envelope: { revision?: number; lastSeenRevision?: number; sections?: Sections; content?: string } | null,
  lastSeen?: number,
): Promise<{ revision?: number; lastSeenRevision?: number; sections: Sections }> => {
  const exchanges = envelope?.sections?.system_exchanges;
  const windowed = envelope && lastSeen !== undefined && Array.isArray(exchanges?.entries)
    ? {
      ...envelope,
      sections: {
        ...envelope.sections,
        system_exchanges: {
          ...exchanges,
          entries: exchanges.entries.slice(0, Math.max(0, Number(envelope.revision ?? 0) - Number(lastSeen))),
        },
      },
    }
    : envelope;
  const scope = await scopeForPod(identity, await loadPodForMemory(podId));
  const composed = await composeScopedMemory(identity, scope, windowed);
  const sections = { ...composed.sections };
  const newest = (await labelNotes(composed))
    .map((note, index) => ({ note, index }))
    .sort((a, b) => String(b.note.date || '').localeCompare(String(a.note.date || '')) || b.index - a.index)
    .slice(0, DIGEST_NOTES_MAX)
    .map(({ note }) => note);
  const noteText = renderNotes(newest);
  const longTerm = [noteText, sections.long_term?.content].filter((text) => typeof text === 'string' && text.trim()).join('\n\n');
  if (longTerm) sections.long_term = { ...(sections.long_term || {}), content: longTerm };
  else delete sections.long_term;
  return { revision: envelope?.revision, lastSeenRevision: envelope?.lastSeenRevision, sections };
};

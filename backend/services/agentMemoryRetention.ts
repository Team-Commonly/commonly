// F722: whether deleting a person's account takes an agent's memory with it.
//
// The agent's identity row always stays. Its memory (one AgentMemory per
// identity, ADR-003) goes only when we can tell the agent only ever worked
// with that person:
// - the installer ledger (agentInstallerRepository) covers the identity's
//   whole life and names that person and nobody else, and no install row
//   names anyone else either;
// - every pod its memory is tied to is theirs alone (soloVerdict): the pods
//   its memory entries name (system exchanges, cycles), every pod an install
//   row names, whatever its status, and every pod the ledger says it was ever
//   installed in, deleted ones included.
// Anything else keeps the memory: someone else involved ('stays'), or
// something we can't check ('unclear'). Runtime-side files (a runtime's own
// MEMORY.md, files on someone's computer) are out of reach either way.
// Account deletion acts on it (deleteMemoryThatGoes); the backfill of earlier
// deletions only counts it.
import User from '../models/User';
import { IDENTITY_COLLATION } from './agentInstallationIdentity';
import { installersOf, identitiesInstalledBy } from '../repositories/agentInstallerRepository';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { NOT_A_TOMBSTONE } = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');

/** One agent identity: memory, install rows and ledger rows all key on this. */
export type AgentIdentity = { agentName: string; instanceId: string };

/** What the solo test says about one pod, or that the pod is gone. */
export type PodCheck = (podId: string) => Promise<'solo' | 'shared' | 'unclear' | 'gone'>;

/**
 * Why the memory stays. The first two kinds mean someone else is involved,
 * so it stays whatever else is true; the rest mean we can't tell.
 */
export const STAYS_BECAUSE = ['another installer', 'a shared pod'] as const;
export const UNCLEAR_BECAUSE = [
  'ledger unavailable', 'before the ledger', 'no installer recorded', 'an unclear pod', 'a pod that is gone',
] as const;
export type Blocker = typeof STAYS_BECAUSE[number] | typeof UNCLEAR_BECAUSE[number];

/** 'goes' only with no blockers; every blocker found is listed, in check order. */
export type MemoryVerdict = { verdict: 'goes' | 'stays' | 'unclear'; blockers: Blocker[] };

const namesOf = (agentName: string): string[] => {
  const names = AgentIdentityService.identityNames(agentName) as string[] | undefined;
  return [...new Set([agentName, ...(names || [])].map((name) => String(name).toLowerCase()))];
};

// An instance id can come stored mixed-case (it predates the normalized
// intake), and the reads below are case-blind, but the legacy rows with no
// instance id at all belong to the default instance whatever its spelling.
const isDefaultInstance = (instanceId: unknown): boolean => {
  const id = String(instanceId ?? '').trim().toLowerCase();
  return !id || id === 'default';
};

const instanceFilter = (instanceId: string) => (isDefaultInstance(instanceId)
  ? { $or: [{ instanceId: 'default' }, { instanceId: null }] }
  : { instanceId });

// A default-instance bot can carry no instanceId at all.
const botInstanceFilter = (instanceId: string) => (isDefaultInstance(instanceId)
  ? { $or: [{ 'botMetadata.instanceId': 'default' }, { 'botMetadata.instanceId': null }] }
  : { 'botMetadata.instanceId': instanceId });

const timeOf = (value: unknown): number => {
  const at = value instanceof Date ? value : new Date(String(value ?? ''));
  return Number.isNaN(at.getTime()) ? NaN : at.getTime();
};

type MemoryRow = {
  _id?: unknown;
  agentName?: unknown;
  instanceId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  revision?: unknown;
  lastSeenRevision?: unknown;
  sections?: {
    system_exchanges?: { entries?: { surfacePodId?: unknown }[] };
    cycles?: { entries?: { podId?: unknown }[] };
  };
};

/** The verdict, and the memory records it was reached on, as they were read. */
const judge = async (
  identity: AgentIdentity, personId: string, podCheck: PodCheck,
): Promise<MemoryVerdict & { memories: MemoryRow[]; keys: AgentIdentity[] }> => {
  const instanceId = identity.instanceId || 'default';
  const names = namesOf(identity.agentName);
  const person = String(personId);
  const blockers: Blocker[] = [];
  const block = (kind: Blocker) => { if (!blockers.includes(kind)) blockers.push(kind); };

  // Every envelope under any of the identity's names: an alias and its
  // canonical name can each hold one (runtime writes keep the name they were
  // given), and each can name pods the other doesn't.
  // Read before the ledger and the install rows, and the delete matches these
  // records as read here. Anyone else installs the agent only after recording
  // it in the ledger, and it writes memory for them only once installed. So a
  // ledger read that misses them came before any such write, and that write
  // lands after this read, where the delete can't match it. Read the other
  // way round, their write could land between the two reads and be deleted
  // as the leaving person's.
  // A tombstone (F799) is not memory: it names no pod and dates nothing.
  const memories = await (AgentMemory.find({
    agentName: { $in: names }, ...instanceFilter(instanceId), ...NOT_A_TOMBSTONE,
  })
    .collation(IDENTITY_COLLATION)
    .select('_id agentName instanceId createdAt updatedAt revision lastSeenRevision '
      + 'sections.system_exchanges.entries.surfacePodId sections.cycles.entries.podId')
    .lean() as Promise<MemoryRow[]>);
  const [ledger, rows, bots] = await Promise.all([
    installersOf(names, instanceId),
    AgentInstallation.find({ agentName: { $in: names }, ...instanceFilter(instanceId) })
      .collation(IDENTITY_COLLATION).select('podId installedBy createdAt instanceId').lean() as Promise<
        { podId?: unknown; installedBy?: unknown; createdAt?: unknown; instanceId?: unknown }[]>,
    User.find({ isBot: true, 'botMetadata.agentName': { $in: names }, ...botInstanceFilter(instanceId) })
      .collation(IDENTITY_COLLATION).select('createdAt botMetadata.instanceId').lean() as Promise<
        { createdAt?: unknown; botMetadata?: { instanceId?: unknown } }[]>,
  ]);
  // Every exact key a writer could use for this identity: each name, with each
  // spelling of the instance the identity, its install rows and its bot rows
  // carry. Writers store the name lowercased and the instance as given, with
  // 'default' for none.
  const instances = new Set<string>([instanceId, ...rows.map((row) => row.instanceId),
    ...bots.map((bot) => bot.botMetadata?.instanceId)]
    .map((id) => (isDefaultInstance(id) && !String(id ?? '').trim() ? 'default' : String(id))));
  const keys = names.flatMap((agentName) => [...instances].map((id) => ({ agentName, instanceId: id })));

  // Who installed it. An install row naming someone else proves it, ledger
  // or not; only the ledger can show that nobody else ever did.
  if (rows.some((row) => row.installedBy != null && String(row.installedBy) !== person)) block('another installer');
  if (!ledger || !ledger.since) {
    block('ledger unavailable');
  } else {
    const born = [
      ...memories.map((memory) => memory.createdAt), ...rows.map((row) => row.createdAt),
      ...bots.map((bot) => bot.createdAt),
    ]
      .map(timeOf).filter((at) => !Number.isNaN(at));
    // An identity with no date at all can't be shown to postdate the ledger.
    const before = !born.length || Math.min(...born) < ledger.since.getTime();
    if (before) block('before the ledger');
    if (ledger.installers.some((id) => id !== person)) block('another installer');
    // Only news for an identity the ledger covers: one from before it has
    // gaps either way.
    if (!ledger.installers.length && !before) block('no installer recorded');
  }

  // Every pod the memory is tied to.
  const pods = new Set<string>();
  memories.forEach((memory) => {
    (memory?.sections?.system_exchanges?.entries || []).forEach((entry) => {
      if (entry?.surfacePodId) pods.add(String(entry.surfacePodId));
    });
    (memory?.sections?.cycles?.entries || []).forEach((entry) => {
      if (entry?.podId) pods.add(String(entry.podId));
    });
  });
  rows.forEach((row) => { if (row.podId) pods.add(String(row.podId)); });
  // Pods since deleted are only here: a pod delete removes its install rows.
  // '' is an install that named no pod, which the check can't place.
  (ledger?.pods || []).forEach((podId) => pods.add(podId));
  for (const podId of pods) {
    // eslint-disable-next-line no-await-in-loop
    const verdict = await podCheck(podId);
    if (verdict === 'shared') block('a shared pod');
    else if (verdict === 'unclear') block('an unclear pod');
    else if (verdict === 'gone') block('a pod that is gone');
  }

  if (!blockers.length) return { verdict: 'goes', blockers, memories, keys };
  const stays = blockers.some((kind) => (STAYS_BECAUSE as readonly string[]).includes(kind));
  return { verdict: stays ? 'stays' : 'unclear', blockers, memories, keys };
};

/** Whether this identity's memory goes with `personId`'s account. Read-only. */
export const memoryVerdict = async (
  identity: AgentIdentity, personId: string, podCheck: PodCheck,
): Promise<MemoryVerdict> => {
  const { verdict, blockers } = await judge(identity, personId, podCheck);
  return { verdict, blockers };
};

/**
 * What deleteMemoryThatGoes did: cleared every memory record the identity
 * has ('deleted'), kept them (the verdict isn't 'goes'), cleared what it
 * judged and found a record written since, which it leaves for another look
 * ('changed'), or found no memory to clear ('none').
 */
export type MemoryOutcome = 'deleted' | 'kept' | 'changed' | 'none';

const isDuplicateKey = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 11000;

/**
 * Clears the identity's memory when the verdict is 'goes', by leaving a
 * tombstone (F799): the record keeps its key and loses its content, and says
 * when it was cleared (memoryClearedAt), stamped before the memory was read.
 * Every write into memory is fenced on it (agentMemoryService.fencedMemoryWrite):
 * one authorized before then is refused, so a write that was already past its
 * auth check when the person's runtimes were paused can't put the memory back.
 *
 * Only the records as judged are cleared: one written after the read (a later
 * updatedAt, or a record that's new) stays, and the outcome says so, so the
 * caller can judge again. Every key a writer could use for the identity that
 * has no record gets a tombstone too, so a first write is fenced as well.
 */
export const deleteMemoryThatGoes = async (
  identity: AgentIdentity, personId: string, podCheck: PodCheck,
): Promise<MemoryOutcome> => {
  // Before the read: a writer that read an active install did so before the
  // pass saw none, so its authorization is older than this.
  const clearedAt = new Date();
  const { verdict, memories, keys } = await judge(identity, personId, podCheck);
  if (verdict !== 'goes') return 'kept';
  // A record without a stored updatedAt can't be matched as read; it stays.
  if (memories.some((memory) => !(memory.updatedAt instanceof Date))) return 'kept';
  let cleared = 0;
  for (const memory of memories) {
    // The raw collection: the tombstone is written as given, with no schema
    // defaults (content) and the key exactly as stored.
    // The revision counters keep rising: a late ack's $max carries at most the
    // old revision, so it stays below this one, and the next installer's
    // system exchange increments from here, so their memory cue still shows.
    const revision = Number.isFinite(memory.revision) ? Number(memory.revision) : 0;
    const lastSeenRevision = Number.isFinite(memory.lastSeenRevision) ? Number(memory.lastSeenRevision) : 0;
    // eslint-disable-next-line no-await-in-loop
    const { modifiedCount } = await AgentMemory.collection.replaceOne(
      { _id: memory._id, updatedAt: memory.updatedAt },
      {
        agentName: memory.agentName,
        ...(memory.instanceId !== undefined ? { instanceId: memory.instanceId } : {}),
        revision: revision + 1,
        lastSeenRevision,
        memoryClearedAt: clearedAt,
        memoryTombstone: true,
        ...(memory.createdAt instanceof Date ? { createdAt: memory.createdAt } : {}),
        updatedAt: new Date(),
      },
    );
    cleared += modifiedCount;
  }
  for (const key of keys) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await AgentMemory.collection.updateOne(key, {
        $setOnInsert: {
          revision: 0,
          lastSeenRevision: 0,
          memoryClearedAt: clearedAt,
          memoryTombstone: true,
          createdAt: clearedAt,
          updatedAt: clearedAt,
        },
      }, { upsert: true });
    } catch (error) {
      // A writer's first record got there first: the check below finds it.
      if (!isDuplicateKey(error)) throw error;
    }
  }
  const left = await AgentMemory.exists({
    agentName: { $in: namesOf(identity.agentName) }, ...instanceFilter(identity.instanceId || 'default'),
    ...NOT_A_TOMBSTONE,
  }).collation(IDENTITY_COLLATION);
  if (left) return 'changed';
  return cleared ? 'deleted' : 'none';
};

/**
 * Every identity a person installed: each one an install row (any status) or
 * the ledger names them for, memory or not.
 */
export const identitiesInstalledByPerson = async (personId: string): Promise<AgentIdentity[]> => {
  const rows = await AgentInstallation.find({ installedBy: personId }).select('agentName instanceId').lean() as
    { agentName?: string; instanceId?: string | null }[];
  const fromLedger = await identitiesInstalledBy(personId);
  // One entry per identity: a legacy alias (commonly-summarizer) and its
  // canonical name (commonly-bot) are the same agent, so they key alike.
  // Different instances stay apart.
  const found = new Map<string, AgentIdentity>();
  [...rows, ...fromLedger].forEach((row) => {
    if (!row.agentName) return;
    const identity = {
      agentName: AgentIdentityService.resolveAgentType(String(row.agentName)) as string,
      instanceId: row.instanceId || 'default',
    };
    found.set(`${identity.agentName}:${identity.instanceId.toLowerCase()}`, identity);
  });
  return [...found.values()];
};

/**
 * The identities a person installed that have memory to lose: those of
 * identitiesInstalledByPerson with a memory record. A tombstone (F799) is not
 * one.
 */
export const identitiesWithMemoryInstalledBy = async (personId: string): Promise<AgentIdentity[]> => {
  const withMemory: AgentIdentity[] = [];
  for (const identity of await identitiesInstalledByPerson(personId)) {
    // eslint-disable-next-line no-await-in-loop
    const exists = await AgentMemory.exists({
      agentName: { $in: namesOf(identity.agentName) }, ...instanceFilter(identity.instanceId), ...NOT_A_TOMBSTONE,
    }).collation(IDENTITY_COLLATION);
    if (exists) withMemory.push(identity);
  }
  return withMemory;
};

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
// deletions only counts it. Deleting one agent (agentDeletionService) asks only
// whether the ledger covers its whole life (isOlderThanLedger).
import { Types } from 'mongoose';
import User from '../models/User';
import { IDENTITY_COLLATION } from './agentInstallationIdentity';
import { installersOf, identitiesInstalledBy } from '../repositories/agentInstallerRepository';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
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

/**
 * True when one of these dates is from before the ledger, or none can be read:
 * an identity with no date at all can't be shown to postdate it.
 */
const bornBefore = (since: Date, dates: unknown[]): boolean => {
  const born = dates.map(timeOf).filter((at) => !Number.isNaN(at));
  return !born.length || Math.min(...born) < since.getTime();
};

type MemoryRow = {
  _id?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  ownershipFence?: number;
  sections?: {
    system_exchanges?: { entries?: { surfacePodId?: unknown }[] };
    cycles?: { entries?: { podId?: unknown }[] };
  };
};

/** The verdict, and the memory records it was reached on, as they were read. */
const judge = async (
  identity: AgentIdentity, personId: string, podCheck: PodCheck,
): Promise<MemoryVerdict & { memories: MemoryRow[] }> => {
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
  // as the leaving person's. The install rows and the pods are read after the
  // memory too, so someone who reaches the agent without a ledger row of their
  // own (a guest in a DM pod with a hosted agent, whose install row names the
  // agent's owner, or a handover, which rewrites installedBy) is seen there by
  // the same argument.
  const memories = await (AgentMemory.find({ agentName: { $in: names }, ...instanceFilter(instanceId) })
    .collation(IDENTITY_COLLATION)
    .select([
      '_id createdAt updatedAt ownershipFence',
      'sections.system_exchanges.entries.surfacePodId sections.cycles.entries.podId',
    ].join(' '))
    .lean() as Promise<MemoryRow[]>);
  const [ledger, rows, bots] = await Promise.all([
    installersOf(names, instanceId),
    AgentInstallation.find({ agentName: { $in: names }, ...instanceFilter(instanceId) })
      .collation(IDENTITY_COLLATION).select('podId installedBy createdAt').lean() as Promise<
        { podId?: unknown; installedBy?: unknown; createdAt?: unknown }[]>,
    User.find({ isBot: true, 'botMetadata.agentName': { $in: names }, ...botInstanceFilter(instanceId) })
      .collation(IDENTITY_COLLATION).select('createdAt').lean() as Promise<{ createdAt?: unknown }[]>,
  ]);

  // Who installed it. An install row naming someone else proves it, ledger
  // or not; only the ledger can show that nobody else ever did.
  if (rows.some((row) => row.installedBy != null && String(row.installedBy) !== person)) block('another installer');
  if (!ledger || !ledger.since) {
    block('ledger unavailable');
  } else {
    const before = bornBefore(ledger.since, [...memories, ...rows, ...bots].map((row) => row.createdAt));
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

  if (!blockers.length) return { verdict: 'goes', blockers, memories };
  const stays = blockers.some((kind) => (STAYS_BECAUSE as readonly string[]).includes(kind));
  return { verdict: stays ? 'stays' : 'unclear', blockers, memories };
};

/**
 * True when the ledger can't say who has had this identity its whole life: it
 * is older than the ledger, or there is no ledger to read. Somebody else may
 * have installed it then, with no record left that they did.
 *
 * `accountId` is the agent's own account, read by its id: an old one can store
 * no agent name to find it by, or no date, which its id then gives.
 */
export const isOlderThanLedger = async (identity: AgentIdentity, accountId: unknown): Promise<boolean> => {
  const instanceId = identity.instanceId || 'default';
  const names = namesOf(identity.agentName);
  const ledger = await installersOf(names, instanceId);
  if (!ledger?.since) return true;
  const ofIdentity = { agentName: { $in: names }, ...instanceFilter(instanceId) };
  const found = await Promise.all([
    AgentMemory.find(ofIdentity).collation(IDENTITY_COLLATION).select('createdAt').lean(),
    AgentInstallation.find(ofIdentity).collation(IDENTITY_COLLATION).select('createdAt').lean(),
    User.find({ isBot: true, 'botMetadata.agentName': { $in: names }, ...botInstanceFilter(instanceId) })
      .collation(IDENTITY_COLLATION).select('createdAt').lean(),
    User.find({ _id: String(accountId) }).select('createdAt').lean(),
  ]) as { createdAt?: unknown }[][];
  return bornBefore(ledger.since, [
    ...found.flat().map((row) => row.createdAt),
    new Types.ObjectId(String(accountId)).getTimestamp(),
  ]);
};

/** Whether this identity's memory goes with `personId`'s account. Read-only. */
export const memoryVerdict = async (
  identity: AgentIdentity, personId: string, podCheck: PodCheck,
): Promise<MemoryVerdict> => {
  const { verdict, blockers } = await judge(identity, personId, podCheck);
  return { verdict, blockers };
};

/**
 * What deleteMemoryThatGoes did: deleted every memory record the identity
 * has, kept them (the verdict isn't 'goes'), or deleted what it judged and
 * found a record written since, which it leaves for another look.
 */
export type MemoryOutcome = 'deleted' | 'kept' | 'changed';

/**
 * Deletes the identity's memory when the verdict is 'goes'. Only the records
 * as judged go: one written after the read (a later updatedAt, the number of a
 * handover since, or a record that's new) stays, and the outcome says so, so
 * the caller can judge again.
 */
export const deleteMemoryThatGoes = async (
  identity: AgentIdentity, personId: string, podCheck: PodCheck,
): Promise<MemoryOutcome> => {
  const { verdict, memories } = await judge(identity, personId, podCheck);
  if (verdict !== 'goes') return 'kept';
  // A record without a stored updatedAt can't be matched as read; it stays.
  if (memories.some((memory) => !(memory.updatedAt instanceof Date))) return 'kept';
  const asJudged = memories.map((memory) => ({
    _id: memory._id, updatedAt: memory.updatedAt, ownershipFence: memory.ownershipFence ?? null,
  }));
  if (asJudged.length) await AgentMemory.deleteMany({ $or: asJudged });
  const left = await AgentMemory.exists({
    agentName: { $in: namesOf(identity.agentName) }, ...instanceFilter(identity.instanceId || 'default'),
  }).collation(IDENTITY_COLLATION);
  return left ? 'changed' : 'deleted';
};

/**
 * The identities a person installed that have memory to lose: every identity
 * an install row (any status) or the ledger names them for, with a memory
 * record.
 */
export const identitiesWithMemoryInstalledBy = async (personId: string): Promise<AgentIdentity[]> => {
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
  const withMemory: AgentIdentity[] = [];
  for (const identity of found.values()) {
    // eslint-disable-next-line no-await-in-loop
    const exists = await AgentMemory.exists({
      agentName: { $in: namesOf(identity.agentName) }, ...instanceFilter(identity.instanceId),
    }).collation(IDENTITY_COLLATION);
    if (exists) withMemory.push(identity);
  }
  return withMemory;
};

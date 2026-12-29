/**
 * Saves each decision of agentWakeLimit in one step with the count it was made
 * from: read the pod's row, decide, and write only if nobody wrote since. Two
 * servers reading the same count can't both take the last place, because the
 * second write misses and that server decides again from what the first saved.
 * Nothing is kept in memory, so a restart forgets no count and no wait.
 */
import { Types } from 'mongoose';
import AgentWakeLimit from '../models/AgentWakeLimit';
import Pod from '../models/Pod';
import User from '../models/User';
import {
  clearForPerson, decideRelease, decideWake, emptyPodWakes, finishRelease, openSenders, RELEASE_LEASE_MS, wakeLimits,
} from './agentWakeLimit';
import type {
  HeldAnswer, HeldRow, OpenSenders, PodWakes, WakeKind, WakeRelease,
} from './agentWakeLimit';
import { resolveTokenAgentIdentity } from '../utils/agentTokenIdentity';

export interface Seat { agentName: string; instanceId?: string | null }

/** One spelling per agent: an instance id is matched without case everywhere else too. */
export const seatKey = ({ agentName, instanceId }: Seat): string => (
  `${String(agentName || '').toLowerCase()}:${String(instanceId || 'default').toLowerCase()}`
);

export const seatOfKey = (key: string): Seat => ({ agentName: key.slice(0, key.indexOf(':')), instanceId: key.slice(key.indexOf(':') + 1) });

/** The agent behind this account, named as its token names it. Null for a person's. */
export const agentSeat = (account: {
  isBot?: boolean; username?: string; botMetadata?: { agentName?: string; instanceId?: string };
} | null | undefined): Seat | null => {
  const seat = account?.isBot ? resolveTokenAgentIdentity(account) : null;
  return seat?.agentName ? seat : null;
};

/** How long one server has to post a pod's line before another may. */
const LINE_LEASE_MS = 60 * 1000;

/** Tries before giving up. Each miss means another server's decision was saved, so this is never a spin. */
const TRIES = 40;
type Row = PodWakes & { rev: number; privateAgents?: string[] };
type Decide<T> = (state: PodWakes, privateChat: boolean) => T;

const privateAgentsOf = async (podId: Types.ObjectId): Promise<string[] | undefined> => {
  const pod = await Pod.findById(podId).select('type members').lean() as { type?: string; members?: unknown[] } | null;
  if (pod?.type !== 'agent-dm') return undefined;
  const agents = await User.find({ _id: { $in: pod.members || [] }, isBot: true })
    .select('isBot username botMetadata').lean() as unknown as Array<Parameters<typeof agentSeat>[0]>;
  return agents.flatMap((agent) => agentSeat(agent) || []).map(seatKey);
};

const stateOf = (row: PodWakes): PodWakes => ({
  pod: row.pod || emptyPodWakes().pod,
  pairs: row.pairs || [],
  releases: row.releases || [],
  lineDue: Boolean(row.lineDue),
  lineAt: row.lineAt || null,
  told: Boolean(row.told),
});

const tryOnce = async <T extends { state: PodWakes }>(
  id: Types.ObjectId, decide: Decide<T>,
): Promise<T | null> => {
  const row = await AgentWakeLimit.findById(id).lean() as Row | null;
  const before = row ? stateOf(row) : emptyPodWakes();
  // A pod's first wake makes its row, and is under every limit whatever kind of pod it is.
  const decided = decide(before, Boolean(row?.privateAgents?.length));
  if (decided.state === before) return decided;
  if (row) {
    const saved = await AgentWakeLimit.updateOne({ _id: id, rev: row.rev }, { $set: { ...decided.state, rev: row.rev + 1 } });
    return saved.modifiedCount ? decided : null;
  }
  const privateAgents = await privateAgentsOf(id);
  try {
    await AgentWakeLimit.create({ _id: id, ...decided.state, rev: 1, ...(privateAgents ? { privateAgents } : {}) });
    return decided;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return null; // Another server made the row first.
    throw err;
  }
};

/**
 * This server's own decisions about a pod, one after another. Only to spare
 * retries: a message that names six agents decides six times at once. What
 * keeps the limit is the conditional write above.
 */
const turns = new Map<string, Promise<unknown>>();
const change = <T extends { state: PodWakes }>(podId: unknown, decide: Decide<T>): Promise<T> => {
  const key = String(podId);
  const run = async (): Promise<T> => {
    const id = new Types.ObjectId(key);
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- each try reads what the last one missed
      const decided = await tryOnce(id, decide);
      if (decided) return decided;
      // eslint-disable-next-line no-await-in-loop, no-promise-executor-return
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
    }
    throw new Error(`wake limit for pod ${key} was busy ${TRIES} times`);
  };
  const turn = (turns.get(key) || Promise.resolve()).then(run, run);
  turns.set(key, turn);
  const done = () => { if (turns.get(key) === turn) turns.delete(key); };
  turn.then(done, done);
  return turn;
};

/** Takes a place for this wake, or says why it must wait. */
export const admitWake = async ({
  podId, id, from, to, kind,
}: {
  podId: unknown; id: string; from: Seat; to: Seat; kind: WakeKind;
}): Promise<(HeldAnswer & { privateChat: boolean }) | null> => {
  const limits = wakeLimits();
  const pair = `${seatKey(from)}>${seatKey(to)}`;
  const { held, state, privateChat } = await change(podId, (before, isPrivate) => ({
    ...decideWake(before, {
      id, pair, kind, now: new Date(), limits, privateChat: isPrivate,
    }),
    privateChat: isPrivate,
  }));
  if (held) {
    // Every time a limit is reached, with the counts, so the numbers can be
    // set from what really happens.
    const own = state.pairs.find(({ key }) => key === pair);
    console.warn(`[wake-limit] held pod=${String(podId)} pair=${pair} kind=${kind} limit=${held.limit} began=${held.began} `
      + `stopped=${held.stopped} until=${held.until?.toISOString() || 'person'} `
      + `pairRecent=${own?.recent.length || 0} pairTotal=${own?.total || 0} pairWaits=${own?.waits || 0} `
      + `podRecent=${state.pod.recent.length} podTotal=${state.pod.total} podWaits=${state.pod.waits}`);
  }
  return held && { ...held, privateChat };
};

/**
 * Takes the place for one wake that carries whatever may go out for this agent
 * now. With no rows it only takes over a release another server left unfinished.
 */
export const startRelease = async (podId: unknown, target: Seat, rows: HeldRow[]): Promise<WakeRelease | null> => {
  const limits = wakeLimits();
  const { go } = await change(podId, (before, privateChat) => decideRelease(before, {
    target: seatKey(target), rows, now: new Date(), limits, privateChat,
  }));
  return go;
};

const readNow = async (podId: unknown, target: Seat) => {
  const row = await AgentWakeLimit.findById(String(podId)).lean() as Row | null;
  return {
    state: row ? stateOf(row) : emptyPodWakes(),
    at: {
      target: seatKey(target), now: new Date(), limits: wakeLimits(), privateChat: Boolean(row?.privateAgents?.length),
    },
  };
};

/** What startRelease would take now, without taking it. The rows are checked in between. */
export const nextRelease = async (podId: unknown, target: Seat, rows: HeldRow[]): Promise<string[] | null> => {
  const { state, at } = await readNow(podId, target);
  const { go } = decideRelease(state, { ...at, rows });
  return go && go.ids;
};

/** Whose held wakes for this agent are worth reading now. Null for nobody's: a wait costs this one read a minute. */
export const sendersOpenNow = async (podId: unknown, target: Seat): Promise<OpenSenders | null> => {
  const { state, at } = await readNow(podId, target);
  return openSenders(state, at);
};

/** Releases another server began and never finished. */
export const unfinishedReleases = async (): Promise<Array<{ podId: string; target: string }>> => {
  const before = new Date(Date.now() - RELEASE_LEASE_MS);
  const rows = await AgentWakeLimit.find({ 'releases.at': { $lt: before } }).select('releases').lean();
  return rows.flatMap((row) => row.releases
    .filter(({ at }) => new Date(at) < before)
    .map(({ target }) => ({ podId: String(row._id), target })));
};

export const endRelease = async (podId: unknown, lead: string): Promise<void> => {
  await change(podId, (before) => ({ state: finishRelease(before, lead) }));
};

/** A person acted in this pod: nothing here is counted or waiting any more. */
export const clearWakeLimit = async (podId: unknown): Promise<void> => {
  await change(podId, (before) => ({ state: clearForPerson(before) }));
};

/** The private chats of these agents, for an owner who wrote to one of them elsewhere. */
export const privateChatsOf = async (keys: string[]): Promise<Array<{ podId: string; agents: string[] }>> => {
  if (!keys.length) return [];
  const rows = await AgentWakeLimit.find({ privateAgents: { $in: keys } }).select('privateAgents').lean();
  return rows.map((row) => ({ podId: String(row._id), agents: row.privateAgents || [] }));
};

export interface LineDue {
  podId: string;
  /** When this server took it. */
  at: Date;
  /** The agents it is about, as keys: the pair that stopped, or every agent counted in a pod that did. */
  agents: string[];
  scope: 'pair' | 'pod' | 'private-chat';
}

const lineOf = (row: Row & { _id: unknown }): Omit<LineDue, 'at'> => {
  const podId = String(row._id);
  if (row.privateAgents?.length) return { podId, agents: row.privateAgents, scope: 'private-chat' };
  const pair = row.pairs.find(({ stopped }) => stopped);
  if (pair && !row.pod.stopped) return { podId, agents: pair.key.split('>'), scope: 'pair' };
  return { podId, agents: [...new Set(row.pairs.flatMap(({ key }) => key.split('>')))], scope: 'pod' };
};

/**
 * The next pod owed its one line, without those in `tried`. One server has it
 * for a minute. It stays owed until endLine, so a server that stops here
 * leaves it for the next.
 */
export const takeLineDue = async (tried: string[] = []): Promise<LineDue | null> => {
  const at = new Date();
  const row = await AgentWakeLimit.findOneAndUpdate(
    {
      lineDue: true,
      _id: { $nin: tried.map((podId) => new Types.ObjectId(podId)) },
      $or: [{ lineAt: null }, { lineAt: { $lt: new Date(at.getTime() - LINE_LEASE_MS) } }],
    },
    { $set: { lineAt: at }, $inc: { rev: 1 } },
    { returnDocument: 'after' },
  ).lean();
  return row && { ...lineOf(row as unknown as Row & { _id: unknown }), at };
};

/** It is settled, or it could not be posted and is owed still. Neither if a person acted since. */
export const endLine = async ({ podId, at }: LineDue, settled: boolean): Promise<void> => {
  await AgentWakeLimit.updateOne(
    { _id: podId, lineDue: true, lineAt: at },
    { $set: { lineAt: null, ...(settled ? { lineDue: false, told: true } : {}) }, $inc: { rev: 1 } },
  );
};

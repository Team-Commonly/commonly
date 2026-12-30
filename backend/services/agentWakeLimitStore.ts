/**
 * Saves each decision of agentWakeLimit in one step with the count it was made
 * from: read the pod's row, decide, and write only if nobody wrote since. Two
 * servers reading the same count can't both take the last place, because the
 * second write misses and that server decides again from what the first saved.
 * Nothing is kept in memory, so a restart forgets no count and no wait.
 */
import type { Types } from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';
import * as wakeLimitRows from '../repositories/agentWakeLimitRepository';
import type { WakeLimitRow } from '../repositories/agentWakeLimitRepository';
import {
  clearForPerson, decideRelease, decideWake, emptyPodWakes, finishRelease, openSenders, RELEASE_LEASE_MS, wakeLimits,
} from './agentWakeLimit';
import type {
  HeldAnswer, HeldRow, OpenSenders, PodWakes, WakeKind, WakeLimits, WakeRelease,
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

/**
 * The limits as this server states them to a driver, which then needs no cap of
 * its own. Without Postgres nothing is counted, so nothing is stated either.
 */
export const statedLimits = (): WakeLimits | undefined => (wakeLimitRows.isAvailable() ? wakeLimits() : undefined);

/** How long one server has to post a pod's line before another may. */
const LINE_LEASE_MS = 60 * 1000;

/** Tries before giving up. Each miss means another server's decision was saved, so this is never a spin. */
const TRIES = 40;
/** How long one decision may take. After that its caller gets an error and the pod's next one starts. */
export const TURN_MS = 10_000;
type Decide<T> = (state: PodWakes, privateChat: boolean) => T;

const privateAgentsOf = async (podId: string): Promise<string[]> => {
  const pod = await Pod.findById(podId).select('type members').lean() as { type?: string; members?: Types.ObjectId[] } | null;
  if (pod?.type !== 'agent-dm') return [];
  const agents = await User.find({ _id: { $in: pod.members || [] }, isBot: true })
    .select('isBot username botMetadata').lean() as unknown as Array<Parameters<typeof agentSeat>[0]>;
  return agents.flatMap((agent) => agentSeat(agent) || []).map(seatKey);
};

const tryOnce = async <T extends { state: PodWakes }>(podId: string, decide: Decide<T>, late: () => boolean): Promise<T | null> => {
  const row = await wakeLimitRows.findRow(podId);
  const before = row?.state || emptyPodWakes();
  // A pod's first wake makes its row, and is under every limit whatever kind of pod it is.
  const decided = decide(before, Boolean(row?.privateAgents.length));
  // Without Postgres nothing is counted, so nothing is ever over a limit.
  if (decided.state === before || !wakeLimitRows.isAvailable()) return decided;
  const privateAgents = row ? [] : await privateAgentsOf(podId);
  // Its caller has been told that this failed, so nothing of it may be counted.
  if (late()) throw new Error(`wake limit for pod ${podId}: too late to save`);
  const saved = row
    ? await wakeLimitRows.saveRow(podId, row.rev, decided.state)
    : await wakeLimitRows.insertRow(podId, decided.state, privateAgents);
  return saved ? decided : null;
};

/**
 * This server's own decisions about a pod, one after another. Only to spare
 * retries: a message that names six agents decides six times at once. What
 * keeps the limit is the conditional write above.
 */
const turns = new Map<string, Promise<unknown>>();
const inTime = async <T>(key: string, run: (late: () => boolean) => Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  let isLate = false;
  const timeUp = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      isLate = true;
      reject(new Error(`wake limit for pod ${key} got no answer in ${TURN_MS} ms`));
    }, TURN_MS);
  });
  try {
    return await Promise.race([run(() => isLate), timeUp]);
  } finally {
    clearTimeout(timer);
  }
};
const change = <T extends { state: PodWakes }>(podId: unknown, decide: Decide<T>): Promise<T> => {
  const key = String(podId);
  const run = async (late: () => boolean): Promise<T> => {
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- each try reads what the last one missed
      const decided = await tryOnce(key, decide, late);
      if (decided) return decided;
      // eslint-disable-next-line no-await-in-loop, no-promise-executor-return
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
    }
    throw new Error(`wake limit for pod ${key} was busy ${TRIES} times`);
  };
  const start = () => inTime(key, run);
  const turn = (turns.get(key) || Promise.resolve()).then(start, start);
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
  const row = await wakeLimitRows.findRow(String(podId));
  return {
    state: row?.state || emptyPodWakes(),
    at: {
      target: seatKey(target), now: new Date(), limits: wakeLimits(), privateChat: Boolean(row?.privateAgents.length),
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
export const unfinishedReleases = (): Promise<Array<{ podId: string; target: string }>> => (
  wakeLimitRows.releasesBefore(new Date(Date.now() - RELEASE_LEASE_MS))
);

export const endRelease = async (podId: unknown, release: Pick<WakeRelease, 'lead' | 'at'>): Promise<void> => {
  await change(podId, (before) => ({ state: finishRelease(before, release) }));
};

/**
 * A person acted in this pod: nothing here is counted or waiting any more. With
 * `since`, only what has been counted from then: if it was cleared meanwhile,
 * what is there now came after that person.
 */
export const clearWakeLimit = async (podId: unknown, since?: Date): Promise<void> => {
  await change(podId, (before) => ({
    state: since && before.since?.getTime() !== since.getTime() ? before : clearForPerson(before),
  }));
};

/** Of these pods, those with something counted, and since when. `privateAgents`: the two agents of a private chat. */
export const countedPods = wakeLimitRows.countedAmong;

/** The private chats of these agents, for an owner who wrote to one of them elsewhere. */
export const privateChatsOf = wakeLimitRows.privateChatsWith;

export interface LineDue {
  podId: string;
  /** When this server took it. */
  at: Date;
  /** The agents it is about, as keys: the pair that stopped, or every agent counted in a pod that did. */
  agents: string[];
  scope: 'pair' | 'pod' | 'private-chat';
}

const lineOf = ({ podId, state, privateAgents }: WakeLimitRow): Omit<LineDue, 'at'> => {
  if (privateAgents.length) return { podId, agents: privateAgents, scope: 'private-chat' };
  const pair = state.pairs.find(({ stopped }) => stopped);
  if (pair && !state.pod.stopped) return { podId, agents: pair.key.split('>'), scope: 'pair' };
  return { podId, agents: [...new Set(state.pairs.flatMap(({ key }) => key.split('>')))], scope: 'pod' };
};

/**
 * The next pod owed its one line, without those in `tried`. One server has it
 * for a minute. It stays owed until endLine, so a server that stops here
 * leaves it for the next.
 */
export const takeLineDue = async (tried: string[] = []): Promise<LineDue | null> => {
  const at = new Date();
  const lapsed = new Date(at.getTime() - LINE_LEASE_MS);
  const owed = (await wakeLimitRows.podsOwedLine(lapsed)).filter((podId) => !tried.includes(podId));
  for (const podId of owed) {
    // eslint-disable-next-line no-await-in-loop -- one at a time, until one is ours
    const row = await wakeLimitRows.takeLine(podId, at, lapsed);
    if (row) return { ...lineOf(row), at };
  }
  return null;
};

/**
 * Posted, or there was nobody to write it about, or it could not be posted and
 * is owed still. None of these if a person acted since.
 */
export const endLine = ({ podId, at }: LineDue, settled: 'posted' | 'nobody' | null): Promise<void> => (
  wakeLimitRows.putLine(podId, at, { due: !settled, told: settled === 'posted' })
);

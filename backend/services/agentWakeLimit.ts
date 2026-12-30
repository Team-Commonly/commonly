/**
 * How often agents may wake one another when no person acts (ADR-018 D6.6).
 *
 * Two agents that answer each other never stop on their own: each reply starts
 * the other's turn (#508). So every wake one agent causes in another is counted
 * here, whatever caused it: a mention, a new or changed task, a private
 * question, a message in their private chat. There are two limits, each per
 * pair (one agent waking another, in that direction) and per pod. The short one
 * is hard: so many in any five minutes. The slow one is so many since a person
 * last acted in the pod, for loops whose turns are too long to meet the first.
 *
 * Over either, a wake is held (heldWakeService). The first wait is five
 * minutes and each next one twice as long; after the last one it stays held
 * until a person acts, which clears every count and wait in the pod. Whichever
 * limit was hit decides who waits: that pair, or the whole pod.
 *
 * A private chat between two agents has a third, stricter one. Nobody is there
 * to see it run on, so the eighth message in half an hour is held (ADR-012).
 *
 * Everything in this file is pure. agentWakeLimitStore saves each decision in
 * one step with the count it was made from, so two servers can't both take the
 * last place.
 */

/** What the server states about itself, and what each deployment can set. */
export interface WakeLimits {
  windowSeconds: number;
  perPair: number;
  perPod: number;
  perPairSincePerson: number;
  perPodSincePerson: number;
  firstWaitSeconds: number;
  waits: number;
  /** In a private chat between two agents, on top of the others. */
  privateChatWindowSeconds: number;
  perPrivateChat: number;
}

type Env = Record<string, string | undefined>;

/** Whole numbers from 1 up. Anything else keeps the default, so no typo switches the limit off. */
const setting = (value: string | undefined, fallback: number): number => (
  /^[1-9]\d{0,6}$/.test(String(value ?? '').trim()) ? Number(value) : fallback
);

export const wakeLimits = (env: Env = process.env): WakeLimits => ({
  windowSeconds: setting(env.AGENT_WAKE_WINDOW_SECONDS, 300),
  perPair: setting(env.AGENT_WAKES_PER_PAIR, 4),
  perPod: setting(env.AGENT_WAKES_PER_POD, 12),
  perPairSincePerson: setting(env.AGENT_WAKES_PER_PAIR_SINCE_PERSON, 20),
  perPodSincePerson: setting(env.AGENT_WAKES_PER_POD_SINCE_PERSON, 60),
  firstWaitSeconds: setting(env.AGENT_WAKE_FIRST_WAIT_SECONDS, 300),
  waits: setting(env.AGENT_WAKE_WAITS, 5),
  privateChatWindowSeconds: setting(env.AGENT_PRIVATE_CHAT_WAKE_WINDOW_SECONDS, 1800),
  perPrivateChat: setting(env.AGENT_WAKES_PER_PRIVATE_CHAT, 7),
});

/** The counts and the wait of one pair, or of the whole pod. */
export interface WakeScope {
  /** The wakes of the last window, by event id: the same event is never counted twice. */
  recent: Array<{ id: string; at: Date }>;
  /** Wakes since a person last acted, without the first one for a person's task. */
  total: number;
  /** Waits started since a person last acted. */
  waits: number;
  until?: Date | null;
  /** The last wait is over and was not enough: only a person ends this. */
  stopped?: boolean;
}

/** What one server is sending on for one agent. It outlives a crash, so another can finish it. */
export interface WakeRelease { target: string; lead: string; ids: string[]; at: Date }

export interface PodWakes {
  /** When counting began: the first wake since a person last acted. Null while nothing is counted. */
  since?: Date | null;
  pod: WakeScope;
  pairs: Array<WakeScope & { key: string }>;
  releases: WakeRelease[];
  /** A pair or the pod has stopped, and the pod's one line about it is still to be posted. */
  lineDue: boolean;
  /** When a server began to post that line. A minute later another may. */
  lineAt?: Date | null;
  /** That line has been posted since a person last acted. */
  told: boolean;
}

/**
 * 'addressed' names its target and is held over a limit. 'ambient' reaches an
 * agent only because it listens to every message; over a limit it is read later
 * and nothing waits for it. 'free' is the first wake for a task a person made.
 */
export type WakeKind = 'addressed' | 'ambient' | 'free';

export interface HeldAnswer {
  limit: 'pair' | 'pod';
  /** When it may go out. Null once only a person can send it on. */
  until: Date | null;
  stopped: boolean;
  /** This wake is the one that went over, so a new wait began. */
  began: boolean;
}

const emptyScope = (): WakeScope => ({ recent: [], total: 0, waits: 0 });
export const emptyPodWakes = (): PodWakes => ({
  since: null, pod: emptyScope(), pairs: [], releases: [], lineDue: false, lineAt: null, told: false,
});

/**
 * Of the pod's short limit, what wakes that name nobody may not use. In a pod
 * where several agents listen to every message, a few posts would otherwise
 * fill the limit and hold up the next hand-off.
 */
const KEPT_FOR_ADDRESSED = 1 / 3;

/** How long one server has to finish a release before another takes it over. */
export const RELEASE_LEASE_MS = 60_000;

const within = <T extends WakeScope>(scope: T, now: Date, seconds: number): T => {
  const since = now.getTime() - seconds * 1000;
  const recent = scope.recent.filter(({ at }) => new Date(at).getTime() > since);
  return recent.length === scope.recent.length ? scope : { ...scope, recent };
};

/** The pod's wakes, kept for as long as any of its limits looks back. */
const podScope = (state: PodWakes, now: Date, limits: WakeLimits, privateChat: boolean): WakeScope => (
  within(state.pod, now, privateChat ? Math.max(limits.windowSeconds, limits.privateChatWindowSeconds) : limits.windowSeconds)
);

const waiting = (scope: WakeScope, now: Date): boolean => (
  Boolean(scope.stopped) || Boolean(scope.until && new Date(scope.until).getTime() > now.getTime())
);

/** When a full window next has a place. */
const roomAt = (scope: WakeScope, allowed: number, limits: WakeLimits): Date => {
  const times = scope.recent.map(({ at }) => new Date(at).getTime()).sort((x, y) => x - y);
  return new Date(times[Math.max(0, times.length - allowed)] + limits.windowSeconds * 1000);
};

const pairIn = (state: PodWakes, key: string) => (
  state.pairs.find((pair) => pair.key === key) || { key, ...emptyScope() }
);

/** Puts these pairs back, without the ones that have nothing left to remember. */
const withPairs = (state: PodWakes, changed: PodWakes['pairs'], now: Date, limits: WakeLimits): PodWakes['pairs'] => {
  const keys = new Set(changed.map(({ key }) => key));
  return [
    ...state.pairs.map((pair) => (keys.has(pair.key) ? changed.find(({ key }) => key === pair.key)! : within(pair, now, limits.windowSeconds))),
    ...changed.filter(({ key }) => !state.pairs.some((pair) => pair.key === key)),
  ].filter((pair) => pair.recent.length || pair.total || pair.waits || pair.stopped);
};

const beginWait = <T extends WakeScope>(scope: T, now: Date, limits: WakeLimits): T => (
  scope.waits >= limits.waits
    ? { ...scope, stopped: true, until: null }
    : {
      ...scope,
      waits: scope.waits + 1,
      until: new Date(now.getTime() + limits.firstWaitSeconds * 1000 * 2 ** scope.waits),
    }
);

const heldBy = (limit: 'pair' | 'pod', scope: WakeScope, began = false): HeldAnswer => ({
  limit, until: scope.stopped ? null : new Date(scope.until as Date), stopped: Boolean(scope.stopped), began,
});

/** Whether this wake may go out now. Counts it if so; starts the next wait if it is the one that went over. */
export const decideWake = (state: PodWakes, {
  id, pair: key, kind, now, limits, privateChat = false,
}: {
  id: string; pair: string; kind: WakeKind; now: Date; limits: WakeLimits; privateChat?: boolean;
}): { state: PodWakes; held: HeldAnswer | null } => {
  const pod = podScope(state, now, limits, privateChat);
  const pair = within(pairIn(state, key), now, limits.windowSeconds);
  if (pair.recent.some((entry) => entry.id === id)) return { state, held: null };

  const podNow = within(pod, now, limits.windowSeconds);
  const pairFull = pair.recent.length >= limits.perPair;
  const podFull = podNow.recent.length >= limits.perPod;

  if (kind === 'free') {
    // Its own rule: it waits for room, and for nothing else.
    const full: Array<['pair' | 'pod', Date]> = [
      ...(pairFull ? [['pair', roomAt(pair, limits.perPair, limits)] as ['pair', Date]] : []),
      ...(podFull ? [['pod', roomAt(podNow, limits.perPod, limits)] as ['pod', Date]] : []),
    ];
    if (full.length) {
      const [limit, until] = full.reduce((later, one) => (one[1] > later[1] ? one : later));
      return {
        state,
        held: {
          limit, until, stopped: false, began: false,
        },
      };
    }
  } else {
    if (waiting(pod, now)) return { state, held: heldBy('pod', pod) };
    if (waiting(pair, now)) return { state, held: heldBy('pair', pair) };
    const pairOver = pairFull || pair.total >= limits.perPairSincePerson;
    const podOver = podFull || pod.total >= limits.perPodSincePerson
      || (privateChat && within(pod, now, limits.privateChatWindowSeconds).recent.length >= limits.perPrivateChat);
    if (kind === 'ambient') {
      const podAlmost = podNow.recent.length >= limits.perPod - Math.floor(limits.perPod * KEPT_FOR_ADDRESSED);
      if (pairOver || podOver || podAlmost) {
        const [limit, scope, allowed] = pairOver
          ? ['pair' as const, pair, limits.perPair] as const : ['pod' as const, podNow, limits.perPod] as const;
        return {
          state,
          held: {
            limit,
            until: scope.recent.length ? roomAt(scope, Math.min(allowed, scope.recent.length), limits) : null,
            stopped: false,
            began: false,
          },
        };
      }
    } else if (pairOver || podOver) {
      const over = beginWait<WakeScope>(pairOver ? pair : pod, now, limits);
      const lineDue = Boolean(over.stopped) && !state.told;
      return {
        state: {
          ...state,
          pod: pairOver ? pod : over,
          pairs: withPairs(state, pairOver ? [{ ...over, key }] : [], now, limits),
          lineDue: state.lineDue || lineDue,
        },
        held: heldBy(pairOver ? 'pair' : 'pod', over, true),
      };
    }
  }

  const counted = <T extends WakeScope>(scope: T): T => ({
    ...scope, recent: [...scope.recent, { id, at: now }], total: scope.total + (kind === 'free' ? 0 : 1),
  });
  return {
    state: {
      ...state, since: state.since || now, pod: counted(pod), pairs: withPairs(state, [counted(pair)], now, limits),
    },
    held: null,
  };
};

/** A held wake, as the limit sees it. */
export interface HeldRow { id: string; pair: string; free: boolean }

/**
 * What may go out now of everything held for one agent, as one wake. `rows`
 * come in the order they may lead: the first one that may go gives the event
 * its id. The wake counts once in the pod and once for each agent that sent
 * part of it. It needs room under the short limit and nothing else: having
 * waited is what the slow limit asked of it. With no room it just stays.
 */
export const decideRelease = (state: PodWakes, {
  target, rows, now, limits, privateChat = false,
}: {
  target: string; rows: HeldRow[]; now: Date; limits: WakeLimits; privateChat?: boolean;
}): {
  state: PodWakes; go: WakeRelease | null; busy?: boolean;
} => {
  const underway = state.releases.find((release) => release.target === target);
  if (underway) {
    if (now.getTime() - new Date(underway.at).getTime() < RELEASE_LEASE_MS) return { state, go: null, busy: true };
    // Whoever began it stopped halfway. Same event, same parts, already counted.
    const resumed = { ...underway, at: now };
    return { state: { ...state, releases: state.releases.map((one) => (one === underway ? resumed : one)) }, go: resumed };
  }
  const pod = podScope(state, now, limits, privateChat);
  if (!rows.length || within(pod, now, limits.windowSeconds).recent.length >= limits.perPod) return { state, go: null };
  const pairs = new Map([...new Set(rows.map((row) => row.pair))]
    .map((key) => [key, within(pairIn(state, key), now, limits.windowSeconds)]));
  const mayGo = rows.filter((row) => {
    const pair = pairs.get(row.pair)!;
    return pair.recent.length < limits.perPair && (row.free || (!waiting(pod, now) && !waiting(pair, now)));
  });
  if (!mayGo.length) return { state, go: null };

  const go = {
    target, lead: mayGo[0].id, ids: mayGo.map(({ id }) => id), at: now,
  };
  const counted = <T extends WakeScope>(scope: T, parts: HeldRow[]): T => ({
    ...scope,
    recent: [...scope.recent, { id: go.lead, at: now }],
    total: scope.total + (parts.every(({ free }) => free) ? 0 : 1),
  });
  return {
    state: {
      ...state,
      since: state.since || now,
      pod: counted(pod, mayGo),
      pairs: withPairs(state, [...new Set(mayGo.map((row) => row.pair))]
        .map((key) => counted(pairs.get(key)!, mayGo.filter((row) => row.pair === key))), now, limits),
      releases: [...state.releases, go],
    },
    go,
  };
};

/** Whose held wakes for one agent may go out now, so the rows that can't aren't read. */
export interface OpenSenders {
  /** The whole pod is waiting: only the first wake for a person's task may go. */
  onlyFree: boolean;
  /** Agents whose pair with the target is waiting. The same exception holds. */
  waiting: string[];
  /** Agents whose pair with the target has no room. */
  full: string[];
}

/** Null when nothing may go out for this agent now. decideRelease still decides what goes. */
export const openSenders = (state: PodWakes, {
  target, now, limits, privateChat = false,
}: {
  target: string; now: Date; limits: WakeLimits; privateChat?: boolean;
}): OpenSenders | null => {
  if (state.releases.some((release) => release.target === target)) return null;
  const pod = podScope(state, now, limits, privateChat);
  if (within(pod, now, limits.windowSeconds).recent.length >= limits.perPod) return null;
  const pairs = state.pairs.filter(({ key }) => key.endsWith(`>${target}`)).map((pair) => within(pair, now, limits.windowSeconds));
  const senders = (some: typeof pairs): string[] => some.map(({ key }) => key.slice(0, -target.length - 1));
  return {
    onlyFree: waiting(pod, now),
    waiting: senders(pairs.filter((pair) => waiting(pair, now))),
    full: senders(pairs.filter((pair) => pair.recent.length >= limits.perPair)),
  };
};

/** A server that was slow and has been taken over changes nothing: the release is the other server's by then. */
export const finishRelease = (state: PodWakes, { lead, at }: Pick<WakeRelease, 'lead' | 'at'>): PodWakes => {
  const releases = state.releases.filter((release) => release.lead !== lead || release.at.getTime() !== at.getTime());
  return releases.length === state.releases.length ? state : { ...state, releases };
};

/** A person acted: every count and wait is gone. What is on its way goes on. */
export const clearForPerson = (state: PodWakes): PodWakes => {
  const { pod } = state;
  const clear = !state.pairs.length && !pod.recent.length && !pod.total && !pod.waits && !pod.stopped
    && !state.lineDue && !state.told && !state.since;
  return clear ? state : { ...emptyPodWakes(), releases: state.releases };
};

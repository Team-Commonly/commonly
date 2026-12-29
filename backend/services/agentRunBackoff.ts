/**
 * F853: when a hosted agent keeps failing, its scheduled runs slow down and
 * its owner hears of it once. This file decides; it reads no database, no clock
 * and no timer of its own. `history` says what ran, `notices` remembers and
 * says who was told, and every time comes in as an argument, so the same code
 * runs in production (agentRunBackoffService) and in the shared-work simulator.
 *
 * Nothing is counted in a store of its own. A streak is the failed runs since
 * the agent's last run that ended without an error, whatever started it, and an
 * outage is worked out from the runs too. So a restart or a missed pass can't
 * leave a wrong count behind.
 */
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export const BACKOFF = {
  /** Failed runs in a row before the schedule slows and the owner hears. */
  failures: 5,
  /** The wait after the fifth failure, then after each scheduled one. The last stays. */
  waitsMs: [1, 2, 4, 8, 16, 24].map((hours) => hours * HOUR),
  /** So many different agents, one cause, in this time: the cause is shared. */
  outage: { agents: 3, ms: HOUR },
  /** Owners hear of a shared cause only once it has lasted this long. A pause
   *  starts it over for the agents it let work, and for no others. */
  outageLastsMs: 24 * HOUR,
  /** While a shared cause lasts and agents wait for it, one of them tries at least this often. */
  retryMs: HOUR,
  /** After a shared cause ends, its last agent is back on its schedule by then. */
  backMs: HOUR,
};
// Inside the hour we promise, whatever minute the schedule is looked at.
const PROBE_AFTER_MS = 50 * MINUTE;
const SPREAD_MS = 45 * MINUTE;
// An agent sent to try may be stopped on the way (its own daily limit, a wake
// it just had). With no run by then, another agent goes.
const TRY_STARTS_MS = 10 * MINUTE;
/** How far back an agent's last failure may lie for it to be looked at at all. */
export const LOOK_BACK_MS = 8 * 24 * HOUR;

export interface FailedRun { at: number; cause: string; service: string; scheduled: boolean }
/**
 * The failed runs since the agent's last good one, oldest first, and how many
 * there are. A long list may leave runs out, but never one of the first five,
 * one of the last six scheduled ones or the newest.
 */
export interface Streak { count: number; runs: FailedRun[] }
export interface Outage { cause: string; service: string; since: number; over: number | null }
export interface FailingAgent { agent: string; cause: string; at: number }

export interface RunHistory {
  /** Agents with a failed run since then, each with the causes and services of those runs. */
  failedSince(since: number, agents?: string[]): Promise<Array<{ agent: string; cause: string; service: string }>>;
  streak(agent: string): Promise<Streak>;
  /** When the agent last had a run that ended without an error. */
  lastWorked(agent: string): Promise<number | null>;
  /** The last time before `before`, and the first after `after`, that a run through the service worked. */
  lastOk(service: string, before: number): Promise<number | null>;
  firstOk(service: string, after: number): Promise<number | null>;
  /** The failures with this cause through this service in between, oldest first. */
  failures(cause: string, service: string, after: number, before: number): Promise<Array<{ agent: string; at: number }>>;
  /** When a run last went through the service, whatever came of it. */
  lastTry(service: string): Promise<number | null>;
}

/** When a try was last sent, for each service and each agent: its run isn't in the history until it starts. */
export interface Picks { services: Map<string, number>; agents: Map<string, number> }

/** The owner of an agent nobody owns: the site's admins stand in for one. */
export const ADMINS = 'the site\'s admins';

export interface Notices {
  /** The agents an owner has been told keep failing, and not yet told work again. */
  toldAgents(): Promise<Array<{ agent: string; owner: string; at: number }>>;
  /** The shared causes the admins have been told of, and not yet that they're over. */
  toldOutages(): Promise<Array<{ cause: string; service: string; since: number }>>;
  ownerOf(agent: string): Promise<string | null>;
  ownerHears(owner: string, agents: FailingAgent[], says: 'failing' | 'working'): Promise<void>;
  adminsHear(outage: { cause: string; service: string; since: number }, says: 'failing' | 'working'): Promise<void>;
}

export interface BackoffPass { failing: number; working: number; outages: number; over: number }

/** The moment three different agents had failed within the hour, or null. */
export const outageStart = (failures: Array<{ agent: string; at: number }>): number | null => {
  const last = new Map<string, number>();
  for (const { agent, at } of failures) {
    last.set(agent, at);
    if ([...last.values()].filter((one) => Math.floor(at - one) <= BACKOFF.outage.ms).length >= BACKOFF.outage.agents) return at;
  }
  return null;
};

/** Where in the window after an outage this agent comes back: fixed for each agent, spread over all of them. */
export const spreadOf = (agent: string): number => {
  let hash = 0;
  for (let i = 0; i < agent.length; i += 1) hash = (hash * 31 + agent.charCodeAt(i)) % 1000003;
  // The golden ratio of the window, so names that differ by one land far apart.
  return (hash * 1668692) % SPREAD_MS;
};

/** When the agent's schedule may start it again; 0 while it hasn't failed often enough to wait. */
export const waitsUntil = (agent: string, streak: Streak, outage: Outage | null): number => {
  if (streak.count < BACKOFF.failures) return 0;
  // The wait grows with scheduled runs only. A person who keeps writing to an
  // agent that can't answer doesn't push its next scheduled run further away.
  const scheduled = streak.runs.slice(BACKOFF.failures).filter((run) => run.scheduled);
  const from = scheduled[scheduled.length - 1] || streak.runs[BACKOFF.failures - 1];
  const until = from.at + BACKOFF.waitsMs[Math.min(scheduled.length, BACKOFF.waitsMs.length - 1)];
  // What it waited for is over: back to its schedule, a little apart from the others.
  return outage?.over ? Math.min(until, outage.over + spreadOf(agent)) : until;
};

const newest = (streak: Streak): FailedRun | null => streak.runs[streak.runs.length - 1] || null;

export const createRunBackoff = ({
  history, notices, sharedCause, picks = { services: new Map(), agents: new Map() },
}: {
  history: RunHistory;
  notices: Notices;
  /** Whether the site's admins can mend this cause. Any other cause is never an outage. */
  sharedCause: (cause: string) => boolean;
  /** Pass the same one each time, so a look remembers what the last one sent. */
  picks?: Picks;
}) => {
  /** The outage this moment of this cause belongs to, if three agents made it one.
   *  `starts` keeps what one pass has read: its agents mostly share their outages. */
  const outageAt = async (
    cause: string, service: string, at: number, starts: Map<string, number | null> = new Map(),
  ): Promise<Outage | null> => {
    if (!sharedCause(cause)) return null;
    const from = await history.lastOk(service, at);
    const over = await history.firstOk(service, at);
    const key = [cause, service, from, over].join(' ');
    if (!starts.has(key)) starts.set(key, outageStart(await history.failures(cause, service, from ?? 0, over ?? Infinity)));
    const since = starts.get(key) ?? null;
    return since === null ? null : { cause, service, since, over };
  };
  const outageOf = async (streak: Streak, starts?: Map<string, number | null>): Promise<Outage | null> => {
    const last = newest(streak);
    return last ? outageAt(last.cause, last.service, last.at, starts) : null;
  };

  /**
   * When the shared trouble began for this agent: the start of the first outage
   * in its streak. Another agent's good run ends an outage, and the next one
   * starts later, but to the owner of an agent that never got one it's all one.
   * That also covers the minutes after a pause, before three have failed again.
   */
  const troubleSince = async (agent: string, streak: Streak, starts: Map<string, number | null>): Promise<number | null> => {
    for (const run of streak.runs) {
      const outage = await outageAt(run.cause, run.service, run.at, starts);
      // Its last good run may have gone through another service.
      if (outage) return Math.max(outage.since, (await history.lastWorked(agent)) ?? 0);
    }
    return null;
  };

  /** The shared causes that still last, by cause and service. */
  const lasting = async (recent: Array<{ cause: string; service: string }>): Promise<Map<string, Outage>> => {
    const down = new Map<string, Outage>();
    const seen = new Set<string>();
    for (const { cause, service } of recent) {
      const key = `${cause} ${service}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const outage = await outageAt(cause, service, Infinity);
      if (outage && outage.over === null) down.set(key, outage);
    }
    return down;
  };

  /**
   * Which of these agents, all due by their schedule, have to wait. While a
   * shared cause lasts, one of them runs once an hour for all of them:
   * otherwise nothing would notice that it's over. A real run and not a check
   * of our own, since a service can answer a check and still refuse every run.
   * The one that hasn't tried for longest goes, so that an agent with trouble
   * of its own can't be the only one that ever tries. One that was sent and
   * didn't run goes after all the others.
   */
  const waiting = async (due: string[], now: number): Promise<Set<string>> => {
    const held = new Set<string>();
    if (!due.length) return held;
    const failed = new Set((await history.failedSince(now - LOOK_BACK_MS, due)).map(({ agent }) => agent));
    const probes = new Map<string, { agent: string; at: number; idle: boolean }>();
    for (const agent of due.filter((one) => failed.has(one))) {
      const streak = await history.streak(agent);
      if (streak.count < BACKOFF.failures) continue;
      const outage = await outageOf(streak);
      if (now >= waitsUntil(agent, streak, outage)) continue;
      held.add(agent);
      if (!outage || outage.over !== null) continue;
      const { service } = outage;
      const failedAt = newest(streak)?.at ?? 0;
      const sentAt = picks.agents.get(agent) ?? 0;
      const one = { agent, at: Math.max(failedAt, sentAt), idle: sentAt > failedAt };
      const other = probes.get(service);
      const goes = other
        ? (one.idle === other.idle ? one.at < other.at : other.idle)
        : now - (picks.services.get(service) ?? 0) >= TRY_STARTS_MS
          && now - ((await history.lastTry(service)) ?? 0) >= PROBE_AFTER_MS;
      if (goes) probes.set(service, one);
    }
    probes.forEach(({ agent }, service) => {
      held.delete(agent);
      picks.agents.set(agent, now);
      picks.services.set(service, now);
    });
    return held;
  };

  /** The periodic pass: says what has changed. It starts no agent. */
  const pass = async (now: number): Promise<BackoffPass> => {
    const did: BackoffPass = {
      failing: 0, working: 0, outages: 0, over: 0,
    };
    const recent = await history.failedSince(now - LOOK_BACK_MS);

    const down = await lasting(recent);

    // What works again comes first, so a new streak is never said before the old one ended.
    const told = await notices.toldAgents();
    const still = new Set<string>();
    const working = new Map<string, FailingAgent[]>();
    for (const { agent, owner, at } of told) {
      const worked = await history.lastWorked(agent);
      if (worked === null || worked <= at) { still.add(agent); continue; }
      working.set(owner, [...(working.get(owner) || []), { agent, cause: '', at: worked }]);
    }
    for (const [owner, agents] of working) {
      await notices.ownerHears(owner, agents, 'working');
      did.working += agents.length;
    }
    const known = new Set<string>();
    for (const outage of await notices.toldOutages()) {
      const over = await history.firstOk(outage.service, outage.since);
      if (over === null) { known.add(`${outage.cause} ${outage.service}`); continue; }
      await notices.adminsHear(outage, 'working');
      did.over += 1;
    }
    for (const [key, outage] of down) {
      if (known.has(key)) continue;
      await notices.adminsHear(outage, 'failing');
      did.outages += 1;
    }

    const due = new Map<string, FailingAgent[]>();
    const starts = new Map<string, number | null>();
    for (const agent of new Set(recent.map((one) => one.agent))) {
      if (still.has(agent)) continue;
      const streak = await history.streak(agent);
      const last = newest(streak);
      if (!last || streak.count < BACKOFF.failures) continue;
      const outage = await outageOf(streak, starts);
      // A shared cause that is over: its next run says whether it still fails.
      if (outage && outage.over !== null) continue;
      const since = sharedCause(last.cause) ? await troubleSince(agent, streak, starts) : null;
      if (since !== null && now - since < BACKOFF.outageLastsMs) continue;
      const owner = await notices.ownerOf(agent);
      // The admins know of the shared cause itself.
      if (outage && owner === ADMINS) continue;
      if (owner) due.set(owner, [...(due.get(owner) || []), { agent, cause: last.cause, at: last.at }]);
    }
    for (const [owner, agents] of due) {
      await notices.ownerHears(owner, agents, 'failing');
      did.failing += agents.length;
    }
    return did;
  };

  return { waiting, pass };
};
export type RunBackoff = ReturnType<typeof createRunBackoff>;

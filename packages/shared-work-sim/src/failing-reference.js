/**
 * The smallest correct server for rule 23, in memory. `broken` names one thing to do
 * wrong. The others are correct servers too:
 *   skips             it skips a scheduled run when nothing has changed since the last that worked
 *   noRetry           it tries a message or a task once, not three times
 *   namesAll          a notice to an owner names all of their agents that keep failing; with
 *                     'again', also those that the owner has heard of
 *   fromSchedule      a wait counts from the last scheduled run, not from the last failure
 *   checks            in an outage it tries the service itself, and starts no agent for that;
 *                     with 'often', in every pass and not once an hour
 *   together          after an outage its agents are all due at once, in the same quarter of an hour
 *   onlyIts           after an outage an agent waits on if it failed for that cause only before
 *                     the service last worked, or more than an hour before the outage
 *   idle              it tries the service only while a schedule waits for it: that of an agent in
 *                     the outage, or one that it has stopped
 *   strictly          failures exactly an hour apart aren't one outage
 *   calm              that an outage is over it says a little later. When it is back by then, it is
 *                     the same outage still, and says nothing
 *   waitsForNext      an agent failed again after an outage, and later a day has passed since the
 *                     first start: it tells the owner only at the next failed run
 *   aDay              after an outage it tells the owner of an agent that fails again only once a
 *                     day has passed since the first start, and not after an hour
 *   slow              it looks whom to tell only now and then
 *   patient           in a long outage it tells the owner of an agent that failed a few times only
 *                     once that agent keeps failing
 *   pauses            in an outage it starts no scheduled run through that service, and checks it
 *   late              what it says goes out half an hour later
 *   tellsPersonEarly  the person hears of the first failure, and it still tries again
 *   afterwards        what becomes of its agents' failures in a row once an outage is over:
 *                     with 'none' they are counted from none, with 'before' only those from
 *                     before the outage are left, and with 'waits' they stay as they are and
 *                     the waits start over
 *   afterCheck        it does that after a check that worked, too
 *   checksPass        a check that works between failures doesn't clear those before it
 */
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const LIMITS = {
  failures: 5, waitsMs: [1, 2, 4, 8, 16, 24].map((h) => h * HOUR), outage: { agents: 3, ms: HOUR }, outageLastsMs: 24 * HOUR, retryMs: HOUR, backMs: HOUR, soonMs: 30 * MINUTE,
};

function createFailingReference({
  broken = null, skips = false, noRetry = false, namesAll = false, fromSchedule = false, checks = false, together = false, onlyIts = false, waitsForNext = false, slow = false, patient = false, tellsPersonEarly = false, pauses = false, late = false, afterwards = null, idle = false, strictly = false, calm = false, afterCheck = false, checksPass = false, aDay = false,
} = {}) {
  let now = 0;
  let run;
  let check;
  let ids = 0;
  let lastNotice = null;
  const agents = new Map();
  const said = [];
  const outages = new Map(); // cause and service -> { recent, since, told }
  const tried = new Map(); // service -> when a run or a check last went through it
  const waiting = []; // what goes out later
  const say = (one, after = late ? 30 * MINUTE : 0) => (after ? waiting.push({ one, at: now + after }) : said.push(one));
  const outageOf = (cause, service) => {
    const key = `${cause} ${service}`;
    if (!outages.has(key)) outages.set(key, { cause, service, recent: new Map(), since: null, first: null, told: false, unsaid: null });
    return outages.get(key);
  };

  const failedOnce = (agent, cause) => {
    const one = outageOf(cause, agent.service);
    one.recent.set(agent.id, now);
    const near = [...one.recent].filter(([, at]) => now - at < LIMITS.outage.ms + (strictly ? 0 : 1) || broken === 'oldTimeouts').map(([id]) => agents.get(id));
    const theirs = cause.startsWith('own') && broken !== 'mendableToAdmins';
    if (!theirs && broken !== 'neverOutage' && near.length >= (broken === 'outageOfTwo' ? 2 : LIMITS.outage.agents) && one.since === null) {
      Object.assign(one, { since: one.unsaid === null ? now : one.first, told: one.unsaid !== null, unsaid: null });
      for (const each of near) each.down ??= one.since;
    }
    if (one.since !== null) Object.assign(agent, { within: agent.within + 1, down: agent.down ?? one.since });
    one.paused = pauses && one.since !== null;
    if (one.since === null || broken === 'adminsNever' || (one.told && broken !== 'adminsEachTime')) return;
    one.told = true;
    say({ to: 'admins', cause, service: agent.service, says: 'failing' });
  };
  const inIt = (agent, one) => !agent.earlier && agent.failedAt >= one.since - LIMITS.outage.ms;
  const itWorks = (service, byCheck = false) => {
    for (const one of outages.values()) {
      if (one.service !== service) continue;
      if (calm && !byCheck && one.told) one.unsaid = now;
      for (let n = broken === 'overTwice' ? 2 : 1; n && !calm && !byCheck && one.told && broken !== 'overNever'; n -= 1) {
        say({ to: 'admins', cause: one.cause, service: one.service, says: 'working' });
      }
      one.paused = false;
      if (one.since !== null) {
        const theirs = [...agents.values()].filter((each) => each.row && each.cause === one.cause && each.service === service && !(onlyIts && !inIt(each, one)));
        // Back to their schedule, one after another.
        for (const [n, each] of theirs.entries()) Object.assign(each, { after: true, ...(byCheck || !inIt(each, one) ? {} : { over: true }), ...(broken === 'staysSlow' ? {} : { until: Math.min(each.until, now + (together ? 0 : (n % 4) * 15 * MINUTE)) }) });
      }
      for (const each of agents.values()) if (one.since === null && !(byCheck && checksPass) && each.cause === one.cause && each.service === service) each.earlier = true;
      for (const each of one.since === null || !afterwards || (byCheck && !afterCheck) ? [] : [...one.recent.keys()].map((id) => agents.get(id))) {
        const row = { none: 0, before: Math.max(each.row - each.within, 0), waits: each.row }[afterwards];
        Object.assign(each, { row, within: 0, further: afterwards === 'waits' ? -1 : 0, ...(row < LIMITS.failures ? { until: 0 } : {}), ...(byCheck ? {} : { steady: row }) });
      }
      // The runs may still fail. Then it is the same outage.
      if (byCheck && (one.since !== null || checksPass)) continue;
      for (const each of one.since === null ? [] : agents.values()) each.within = 0;
      if (broken !== 'timeoutsAddUp' || one.since !== null) one.recent.clear();
      Object.assign(one, { since: null, first: one.since ?? one.first, told: false });
    }
  };
  const tellOwners = () => {
    if (slow && (now / (15 * MINUTE)) % 2) return;
    for (const one of outages.values()) {
      if (one.unsaid === null || now - one.unsaid <= 15 * MINUTE) continue;
      one.unsaid = null;
      say({ to: 'admins', cause: one.cause, service: one.service, says: 'working' });
    }
    for (const one of agents.values()) {
      if (one.back && broken !== 'backNever') say({ to: one.owner ? 'owner' : 'admins', agents: [one.id], says: 'working' });
      one.back = false;
    }
    const due = [...agents.values()].map((one) => {
      if (!one.all || (one.told && broken !== 'ownerEachTime') || broken === 'ownerNever') return null;
      if (!one.owner && broken === 'nobodyOwns') return null;
      const { since } = outageOf(one.cause, one.service);
      // After a check that worked it keeps failing all the same.
      if (since !== null && !one.steady) return null;
      // For a day none of its runs has worked, however often the outage was over for others.
      const day = (at) => one.down !== null && at - one.down >= LIMITS.outageLastsMs && one.all >= LIMITS.failures && !['neverAfterADay', 'dayStartsOver'].includes(broken);
      // If it's over just then, the agent has to fail again first.
      if (one.owner && !(since === null && one.after) && day(waitsForNext && since === null ? one.failedAt : now)) return { one, lasting: true };
      // The admins know of the outage already.
      if (!one.owner && since !== null && broken !== 'adminsHearBoth') return null;
      if (!one.owner && !one.after && day(one.failedAt)) return { one };
      // When it fails again after an outage, that may be the first sign that the outage is back.
      if (since === null && one.over && !one.cause.startsWith('own') && broken !== 'ownerInPause') {
        if (one.after) return null;
        if (broken !== 'ownerAfterPause' && (aDay || now - one.again < LIMITS.outage.ms)) return null;
      }
      if (since !== null && broken !== 'outageToOwners') return broken !== 'neverAfterADay' && now - since >= LIMITS.outageLastsMs && !(patient && one.steady < LIMITS.failures) && { one, lasting: true };
      return one.row >= (broken === 'ownerAtOnce' ? 1 : LIMITS.failures) && { one };
    }).filter(Boolean);
    const told = new Set();
    for (const { one, lasting } of due) {
      if (told.has(one)) continue;
      if (lasting && broken === 'noticesApart') {
        if (lastNotice === now) continue;
        lastNotice = now;
      }
      const together = (namesAll && one.owner) || (lasting && !['noticePerAgent', 'noticesApart'].includes(broken)) ? due.map((other) => other.one).filter((other) => other.owner === one.owner || (broken === 'mixesOwners' && other.owner)) : [one];
      for (const each of together) { told.add(each); each.told = true; }
      const known = namesAll === 'again' && one.owner ? [...agents.values()].filter((other) => other.owner === one.owner && other.row && other.told && !together.includes(other)) : [];
      say({ to: one.owner ? 'owner' : 'admins', agents: [...together, ...known].map((each) => each.id), says: 'failing' });
    }
  };
  const failedFor = (one) => {
    if (one.from === 'person' && one.kind === 'message') {
      if (broken !== 'personNotTold' && !one.told) say({ to: 'person', id: one.id }, broken === 'personLate' ? 5 * HOUR : undefined);
      if (broken === 'personTwice') say({ to: 'person', id: one.id });
    }
    if (one.kind === 'task' && broken !== 'taskSilent') say({ to: 'task', id: one.id }, broken === 'taskLate' ? 5 * HOUR : undefined);
    if (one.from !== 'person' && broken !== 'senderNotTold') agents.get(broken === 'tellsAnother' ? one.to : one.from).failed.push(one.id);
  };
  const start = async (agent, scheduled, wrote) => {
    const failed = agent.failed.splice(0);
    let result = await run(agent.id, { scheduled, wrote: wrote.map((one) => one.id), failed });
    const drop = (one) => agent.queue.splice(agent.queue.indexOf(one), 1);
    if (scheduled) agent.lastScheduled = now;
    if (!result.silent) tried.set(agent.service, now);
    // It isn't known to have heard, unless its turn worked.
    if (!result.ok || broken === 'senderAgain') agent.failed.unshift(...failed);
    for (const one of wrote) one.tries += 1;
    if (result.silent) {
      if (broken !== 'silenceFails') { wrote.forEach(drop); return; }
      result = { ok: false, cause: `odd-${agent.id}` };
    }
    if (result.ok) {
      itWorks(agent.service);
      if (broken !== 'onlyScheduleMends' || scheduled) {
        Object.assign(agent, { row: 0, scheduledRow: 0, steady: 0, all: 0, down: null, over: false, further: 0, within: 0, cause: null, back: agent.back || agent.told, told: false, until: 0 });
      }
      agent.news = false;
      wrote.forEach(drop);
    } else {
      Object.assign(agent, { row: agent.row + 1, scheduledRow: agent.scheduledRow + (scheduled ? 1 : 0), steady: agent.steady + 1, all: agent.all + 1, cause: result.cause, again: agent.after ? now : agent.again, after: false });
      Object.assign(agent, { earlier: false, failedAt: now });
      failedOnce(agent, result.cause);
      if (broken === 'skipsAfterFailure') agent.news = false;
      if (agent.row >= LIMITS.failures && broken !== 'noWait') {
        const counts = broken === 'growsLate' ? agent.scheduledRow > LIMITS.failures : agent.row > LIMITS.failures;
        if (counts && (scheduled || broken === 'personLengthens')) agent.further += 1;
        const wait = broken === 'givesUp' ? Infinity : LIMITS.waitsMs[Math.min(Math.max(agent.further, 0), LIMITS.waitsMs.length - 1)];
        agent.until = (fromSchedule ? agent.lastScheduled ?? now : now) + wait;
      }
      for (const one of wrote) {
        if (tellsPersonEarly && !one.told && one.from === 'person' && one.kind === 'message') { one.told = true; say({ to: 'person', id: one.id }); }
        const over = one.tries >= (noRetry ? 1 : 3);
        if (over || broken === 'saidWhileTrying') failedFor(one);
        if (over) drop(one);
      }
    }
    tellOwners();
  };
  const attend = async (agent) => {
    const wrote = agent.queue.filter((one) => one.next <= now && !(broken === 'personWaits' && agent.until > now));
    for (const one of wrote) one.next = now + 15 * MINUTE;
    if (wrote.length) await start(agent, false, wrote);
    if (broken === 'senderWoken' && agent.failed.length) await start(agent, false, []);
  };
  /** In an outage the service is tried once an hour, so that somebody notices when it works again. */
  const retry = async () => {
    for (const { service, cause, since } of [...outages.values()]) {
      if (since === null || outageOf(cause, service).since === null || now - tried.get(service) < (checks === 'often' ? 1 : LIMITS.retryMs)) continue;
      // Its own page says "fine" whatever happens to the runs.
      if (broken === 'healthPage') { itWorks(service); continue; }
      const due = [...agents.values()].filter((one) => one.everyMs && one.row && one.cause === cause && one.service === service);
      const stopped = pauses && broken !== 'stopsAndForgets' && [...agents.values()].some((one) => one.everyMs && one.service === service);
      if (idle && !stopped && !due.some((one) => inIt(one, outageOf(cause, service)))) continue;
      for (const agent of broken === 'allRetry' ? due : due.slice(0, checks || pauses ? 0 : 1)) {
        agent.next = now + agent.everyMs;
        await start(agent, true, []);
      }
      if (tried.get(service) === now) continue;
      const { ok } = await check(service);
      tried.set(service, now);
      if (ok) itWorks(service, broken !== 'trustsCheck');
    }
  };
  const skipping = skips || ['skipsAfterFailure', 'skipFails'].includes(broken);
  const paused = ({ service }) => [...outages.values()].some((one) => one.service === service && one.paused);
  const quiet = (agent) => skipping && !agent.news && (!agent.row || broken === 'skipsAfterFailure');

  return {
    limits: { ...LIMITS, skipsQuiet: skipping },
    start: async (setup) => {
      ({ run, check } = setup);
      for (const one of setup.agents) {
        agents.set(one.id, {
          ...one, row: 0, scheduledRow: 0, steady: 0, all: 0, down: null, further: 0, within: 0, cause: null, told: false, until: 0, next: one.everyMs, news: true, queue: [], failed: [], lastScheduled: null,
        });
      }
    },
    advanceTime: async (ms) => {
      now += ms;
      while (waiting[0]?.at <= now) said.push(waiting.shift().one);
    },
    tick: async () => {
      if (broken !== 'neverRetries') await retry();
      for (const agent of agents.values()) {
        await attend(agent);
        if (!agent.everyMs || now < agent.next || now < agent.until || paused(agent)) continue;
        agent.next = now + agent.everyMs;
        if (!quiet(agent)) await start(agent, true, []);
        else if (broken === 'skipFails') Object.assign(agent, { skipped: (agent.skipped || 0) + 1, ...(agent.skipped > 4 ? { row: 5, all: 5, cause: 'skipped' } : {}) });
      }
      tellOwners();
    },
    write: async ({ from, to, kind }) => {
      ids += 1;
      const one = { id: `${kind[0]}${ids}`, from, to, kind, tries: 0, next: now };
      const agent = agents.get(broken === 'givesAway' ? [...agents.keys()].find((id) => ![from, to].includes(id)) || to : to);
      agent.queue.push(one);
      agent.news = true;
      await attend(agent);
      return one.id;
    },
    told: async () => said,
  };
}

module.exports = { createFailingReference };

/** Reads what runFailingPlan wrote down, and reports each promise of rule 23 that was broken. */
const { TURN } = require('./failing');

const FAILING_RULES = {
  F1: 'After too many failures in a row, of any runs, the server waits before a scheduled run, longer after each scheduled run that fails from then on, and it keeps trying. After an outage it goes back to the usual schedule.',
  F2: 'The owner is told once that an agent keeps failing, and once that it works again.',
  F3: 'An outage goes to the admins, once when it starts and once when it is over, and to the owners only when it lasts. The server keeps trying the service, so that it finds out. Only a run that worked ends it.',
  F4: "A person's message is always tried by the agent that it names, and the person is told in one line if it fails.",
  F5: 'An agent whose message or task failed is told once, in its next turn, and is never woken for it. The task gets one line. Neither goes only to an agent that it is not for.',
};
const minutes = (ms) => `${ms / 60000} minutes`;

/**
 * Two things a server may do either way, but the same all the time. Failures exactly as
 * far apart as the limit are one outage or not (`exact`). And a check that works between
 * failures clears those before it, as a run does, or it doesn't (`checksClear`).
 */
function checkFailing(history, plan, limits) {
  let best = null;
  for (const exact of [true, false]) {
    for (const checksClear of [true, false]) {
      const found = checkAs({ exact, checksClear }, history, plan, limits);
      if (!best || found.length < best.length) best = found;
      if (!best.length) return best;
    }
  }
  return best;
}

/**
 * An agent's failures in a row are counted in several ways. `row` holds all of them. A
 * server may count fewer: those in an outage needn't count, and after an outage, or once
 * a check has worked, it may start over. `sure` holds those since then, for the waits;
 * `plain` the same without those in an outage, for what the owner has to hear; and
 * `steady` those since an outage was last over, whatever a check said. What a server may
 * do is judged by `row`, and what it must do by the others.
 *
 * `further` counts the scheduled runs that failed after the limit was reached, whatever
 * reached it: each makes the wait longer. `sureFurther` does so for `sure`. A server that
 * starts its waits over may begin with the first wait again, so there it counts from -1.
 * A scheduled run that takes a message along may count as either, so it isn't sure.
 */
const NONE = { row: 0, sure: 0, plain: 0, steady: 0, sureScheduled: 0, further: 0, sureFurther: 0 };
const WAITS_OVER = { sureScheduled: 0, sureFurther: -1 };
const OVER = { sure: 0, plain: 0, ...WAITS_OVER };

/**
 * What an agent still carries of outages until it has a run that works: when each of them
 * first began (`down`: cause -> time), when the last one began that it may be left out of,
 * as it failed for that cause only long before (`beside`), the earliest start that a server
 * may count from (`mayFrom`), once one is over, which it was and when the agent failed again
 * (`after`), and its last failed run, if no outage that it was in has ended since (`failedAt`).
 */
const clean = () => ({ down: new Map(), beside: null, mayFrom: null, after: null, failedAt: null });

function checkAs({ exact, checksClear }, history, { agents }, limits) {
  const { failures, waitsMs, outage, outageLastsMs, retryMs, backMs, soonMs, skipsQuiet, giveUpMs = soonMs } = limits;
  const broken = [];
  const fail = (rule, at, text) => broken.push({ rule, turn: at.turn, time: at.time, text });
  const state = new Map(agents.map((one) => [one.id, {
    ...one, ...NONE, cause: null, told: false, owedSince: null, unsaid: null, lastTry: 0, scheduled: null, newsAt: 0, back: null, keepsAt: null, causeAt: 0, mended: null, inIt: false, leftOut: null, paused: 0, stoppedAt: null, ...clean(),
  }]));
  // Several at one cause and one service: recent failures, and since when it's an outage.
  const outages = new Map();
  const outageOf = (cause, service) => {
    const key = `${cause} ${service}`;
    if (!outages.has(key)) outages.set(key, { cause, service, recent: [], since: null, began: null, ended: null, told: false, over: null, triedIn: null, eased: false, again: 0, members: new Set(), starts: [] });
    return outages.get(key);
  };
  const isIn = (agent, one) => {
    if (!agent.down.has(one.cause)) agent.down.set(one.cause, one.since);
    agent.mayFrom ??= one.began;
  };
  const mendable = (agent) => agent.cause.startsWith('own');
  // Notices about an agent that failed again after an outage. They were wrong if it came back.
  const early = [];
  const tried = new Map(); // service -> when it was last tried, by a run or by a check
  const outageAt = (agent) => (agent.row ? outageOf(agent.cause, agent.service) : null);
  /** Who hears that it keeps failing. The admins stand in for an owner that isn't there. */
  const whoHears = (agent) => agent.owner || 'the admins';
  const were = (agent) => (agent.owner ? 'was' : 'were');
  const outagesOn = (service) => [...outages.values()].filter((one) => one.service === service && one.since !== null);
  // What a server could rightly say, and until when. A notice may take `soonMs` to go out,
  // and in between two runs anything may be said. That something works again is said once.
  const may = { failing: new Map(), again: new Map(), working: new Map(), started: new Map(), over: new Map() };
  const wrote = new Map(history.filter((one) => one.op === 'write').map((write) => [write.id, { write, runs: [], lines: [], heard: [] }]));
  const byTurn = [];
  for (const one of history) (byTurn[one.turn] ||= []).push(one);

  for (let turn = 0; turn < byTurn.length; turn += 1) {
    const now = { turn, time: turn * TURN };
    const events = byTurn[turn] || [];
    const canSay = (what, one) => (may[what].get(one) || []).some((at) => now.time - at <= soonMs);
    const works = (what, one) => may[what].set(one, [...(may[what].get(one) || []), now.time]);
    /** Whether it may say so, for one of the times that it began to work. */
    const saysWorks = (what, one) => {
      const times = (may[what].get(one) || []).filter((at) => now.time - at <= soonMs);
      may[what].set(one, times.slice(1));
      return times.length > 0;
    };
    const lasts = (one) => Boolean(one) && one.since !== null && now.time - one.since >= outageLastsMs;
    // One that was over for a moment only may be the same outage still.
    const mayLast = (one) => Boolean(one) && one.since !== null && now.time - one.began >= outageLastsMs;
    // Since the first outage that it was in, it hasn't had one run that worked. Others may have.
    const isLong = (since) => since !== null && now.time - since >= outageLastsMs;
    const look = () => {
      for (const one of state.values()) {
        const at = outageAt(one);
        if (!one.row) continue;
        const over = at.since === null;
        // It failed in an outage that is over. When it fails again, that may be the first sign
        // that the outage is back.
        const after = over && one.after?.outage === at ? one.after : null;
        const enough = one.row >= failures;
        const long = enough && isLong(one.mayFrom) && (over ? !(after && after.from === null) : one.owner);
        if ((mayLast(at) && one.owner) || long || (enough && over && !after)) may.failing.set(one.id, [now.time]);
        else if (enough && after && after.from !== null) {
          const others = (may.again.get(one.id) || []).filter((other) => other.from !== after.from && now.time - other.at <= soonMs);
          may.again.set(one.id, [...others, { at: now.time, from: after.from, outage: at }]);
        }
      }
      for (const one of outages.values()) if (one.since !== null) may.started.set(one, [now.time]);
    };
    /**
     * A run or a check went through this service without an error. Either way its agents
     * go back to their schedule. Only a run says that the outage is over: a check may
     * work while runs still fail.
     */
    const itWorks = (service, byCheck) => {
      const startOver = (other, what) => {
        Object.assign(other, what);
        if (other.scheduled) Object.assign(other.scheduled, { row: 0, further: 0 });
      };
      // After a check the waits may start over for all its agents, also without an outage.
      // Their rows go on, so they still have to wait, and the owner still has to hear.
      if (byCheck) [...state.values()].filter((other) => other.service === service).forEach((other) => startOver(other, WAITS_OVER));
      for (const one of outages.values()) {
        if (one.service !== service) continue;
        if (one.since === null && byCheck && !checksClear) continue;
        if (one.since !== null) {
          for (const other of state.values()) {
            const its = outageAt(other) === one;
            // One that failed for that cause long before the others needn't have been in it,
            // and one that was in it may have failed for another reason since. Both may go
            // back too, or wait on. The time for it runs from the first sign that it works.
            if (its && other.inIt) other.mended ??= now.time;
            if (its && other.inIt && !byCheck) other.after = { outage: one, from: null };
            if (!byCheck && other.service === service && other.down.has(one.cause)) other.failedAt = null;
            if (!its && !one.members.has(other.id)) continue;
            startOver(other, OVER);
            if (!byCheck) Object.assign(other, { steady: 0, owedSince: null, unsaid: null, keepsAt: null, leftOut: null });
          }
          if (byCheck) { one.eased = true; continue; }
          works('over', one);
          one.ended = now.time;
          if (one.told) one.over = now.time;
        }
        for (const other of state.values()) if (outageAt(other) === one) other.inIt = false;
        Object.assign(one, { recent: [], since: null, told: false, eased: false, members: new Set() });
      }
    };
    /** A run or a check failed after a check had worked: it is the same outage still. */
    const failsAgain = (one) => {
      Object.assign(one, { eased: false, again: now.time });
      for (const other of state.values()) if (outageAt(other) === one) other.mended = null;
    };
    look();
    // One notice can name them all only if they all kept failing, for this cause, before it was written.
    const together = new Set([...state.values()].filter((one) => one.steady >= failures && one.owner && lasts(outageAt(one))
      && one.keepsAt !== null && now.time - Math.max(one.keepsAt, one.causeAt) > soonMs).map((one) => one.id));
    for (const event of events) {
      if (event.op === 'write') state.get(event.to).newsAt ??= now.time;
      if (event.op === 'check') {
        tried.set(event.service, now.time);
        if (event.result.ok) itWorks(event.service, true);
        else outagesOn(event.service).filter((one) => one.eased).forEach(failsAgain);
        look();
      }
      if (event.op !== 'run') continue;
      const agent = state.get(event.agent);
      const { result, scheduled } = event;
      if (scheduled && !event.wrote.length) {
        const before = agent.scheduled;
        // The weakest way to read the wait: from the scheduled run before it.
        // Only failed scheduled runs lengthen it, also when messages had reached the limit.
        const steps = before ? Math.max(before.row - failures, before.further, 0) : 0;
        const wait = waitsMs[Math.min(steps, waitsMs.length - 1)];
        if (agent.sure >= failures && before && now.time - before.time < wait) {
          // In an outage one agent at a time tries the service for all of them, whatever its
          // own trouble was. If its run failed for another reason, it told nothing, and the
          // next one may try.
          const on = outagesOn(agent.service);
          const tries = on.some((one) => one.triedIn !== turn);
          for (const one of on) if (result.cause === one.cause) one.triedIn = turn;
          if (!tries) fail('F1', event, `${agent.id} had failed ${agent.row} times in a row, and its next scheduled run came ${minutes(now.time - before.time)} after the last, not ${minutes(wait)}`);
        }
      } else if (!scheduled && !event.wrote.length) {
        fail(event.failed.length ? 'F5' : 'F1', event, `${agent.id} was woken ${event.failed.length ? 'only to hear that something of its own failed' : 'for nothing'}`);
      }
      for (const id of event.wrote) wrote.get(id)?.runs.push(event);
      for (const id of event.failed) {
        const { write, heard } = wrote.get(id) || {};
        if (write?.from === event.agent) heard.push(event);
        else fail('F5', event, `${event.agent} was told that ${id} failed, which ${write?.from || 'nobody'} wrote`);
      }
      if (result.silent) continue;
      agent.lastTry = now.time;
      tried.set(agent.service, now.time);
      if (result.ok) {
        if (agent.told) agent.back = now.time;
        if (agent.failed) works('working', agent.id);
        Object.assign(agent, { ...NONE, cause: null, told: false, owedSince: null, unsaid: null, newsAt: null, mended: null, keepsAt: null, inIt: false, leftOut: null, failed: false, ...clean() });
        // Its last scheduled run may have been long before: a new trouble has new waits.
        if (agent.scheduled) Object.assign(agent.scheduled, { row: 0, further: 0 });
        itWorks(agent.service, false);
      } else {
        if (result.cause !== agent.cause) agent.causeAt = now.time;
        Object.assign(agent, { row: agent.row + 1, sure: agent.sure + 1, steady: agent.steady + 1, cause: result.cause, newsAt: agent.newsAt ?? now.time, mended: null, failed: true, failedAt: now.time });
        const alone = scheduled && !event.wrote.length;
        if (alone) agent.sureScheduled += 1;
        // The failed scheduled runs after the wait had begun.
        if (scheduled && agent.row > failures) agent.further += 1;
        if (alone && agent.sure > failures) agent.sureFurther += 1;
        if (agent.after) agent.after.from ??= now.time;
        const one = outageOf(result.cause, agent.service);
        one.recent = [...one.recent.filter((other) => other.id !== agent.id && (exact ? now.time - other.time <= outage.ms : now.time - other.time < outage.ms)), { id: agent.id, time: now.time }];
        // All that failed for this cause since the service last worked may be in the outage.
        one.members.add(agent.id);
        if (one.since === null) agent.plain += 1;
        if (one.since === null && !result.cause.startsWith('own') && one.recent.length >= outage.agents) {
          one.since = now.time;
          if (one.ended === null || now.time - one.ended > soonMs) one.began = now.time;
          for (const id of one.members) {
            const each = state.get(id);
            Object.assign(each, { plain: 0, beside: one.since, mayFrom: each.mayFrom ?? one.began });
          }
          for (const { id } of one.recent) isIn(state.get(id), one);
          for (const { id } of one.recent) if (outageAt(state.get(id)) === one) state.get(id).inIt = true;
          one.starts.push({ time: now.time, ids: one.recent.map(({ id }) => id) });
          // It was over for a moment only. The admins may hear both, or neither.
          if (one.over !== null && now.time - one.over <= soonMs) Object.assign(one, { over: null, told: true });
        }
        agent.inIt = one.since !== null;
        if (agent.inIt) isIn(agent, one);
        if (one.eased) failsAgain(one);
        if (agent.steady >= failures) agent.keepsAt ??= now.time;
        // A run that failed outside an outage is what the owner has to hear of. After one, it
        // may be the same trouble still, unless it's a cause that the owner can mend.
        if (agent.plain >= failures && !agent.told && one.since === null && (agent.mayFrom === null || mendable(agent))) agent.owedSince ??= now.time;
        else if (agent.mayFrom !== null && !mendable(agent)) agent.owedSince = null;
      }
      if (scheduled) agent.scheduled = { time: now.time, row: agent.sureScheduled, further: agent.sureFurther };
      look();
    }

    for (const event of events.filter((one) => one.op === 'told')) {
      if (event.agents) {
        const theirs = event.to === 'admins' ? null : event.owner || state.get(event.agents[0]).owner;
        const other = event.agents.find((id) => state.get(id).owner !== theirs || (event.to === 'owner' && !theirs));
        if (other) fail('F2', event, `${theirs || (event.to === 'admins' ? 'the admins' : 'nobody')} got a notice about ${other}, which ${state.get(other).owner ? `belongs to ${state.get(other).owner}` : 'nobody owns'}`);
      }
      if (event.agents && event.says === 'failing') {
        const lasting = new Set(); // the lasting outages that this notice is about
        // A notice about another agent may name the ones that its owner knows of.
        const known = event.agents.filter((id) => state.get(id).told);
        const anew = known.length < event.agents.length;
        for (const id of event.agents) {
          const agent = state.get(id);
          const at = outageAt(agent);
          if (known.includes(id)) {
            if (!anew) fail('F2', event, `${whoHears(agent)} ${were(agent)} told again that ${id} keeps failing`);
            continue;
          }
          if (together.has(id)) lasting.add(at);
          const again = (may.again.get(id) || []).filter((one) => now.time - one.at <= soonMs);
          if (!canSay('failing', id) && again.length) early.push({ event, id, agent, again });
          else if (!canSay('failing', id)) {
            const down = at && at.since !== null;
            const over = !down && at && agent.after?.outage === at;
            fail(down || over ? 'F3' : 'F2', event, `${whoHears(agent)} ${were(agent)} told that ${id} keeps failing, after ${agent.row} failure(s) in a row${down ? ' in an outage' : ''}${over ? ', although the outage is over and it has not failed since' : ''}`);
          } else if (agent.leftOut === at && at) fail('F3', event, `${whoHears(agent)} got more than one notice of the same outage`);
          // It may have begun to work before the notice went out: then both can be said.
          if (agent.row || agent.failed) agent.told = true;
          else {
            agent.back ??= now.time;
            may.working.set(id, [now.time]);
          }
          Object.assign(agent, { owedSince: null, unsaid: null });
        }
        // These had kept failing just as long, and a later notice for them is one too many.
        const { owner } = state.get(event.agents[0]);
        for (const id of together) {
          const agent = state.get(id);
          if (agent.owner === owner && !agent.told && lasting.has(outageAt(agent))) agent.leftOut = outageAt(agent);
        }
      } else if (event.agents) {
        for (const id of event.agents) {
          const agent = state.get(id);
          if (!saysWorks('working', id)) fail('F2', event, `${whoHears(agent)} ${were(agent)} told ${agent.row ? `that ${id} works again, and it doesn't` : `again that ${id} works`}`);
          // What failed since then is something new.
          else agent.told = false;
          agent.back = null;
        }
      } else if (event.to === 'admins') {
        const one = outageOf(event.cause, event.service);
        if (event.says === 'failing') {
          if (!canSay('started', one)) fail('F3', event, `the admins were told of an outage (${one.cause}), and there was none`);
          else if (one.told) fail('F3', event, `the admins were told again of the same outage (${one.cause})`);
          if (one.since !== null) one.told = true;
          else if (canSay('started', one)) {
            one.over ??= now.time;
            may.over.set(one, [now.time]);
          }
        } else {
          if (!saysWorks('over', one)) fail('F3', event, `the admins were told that the outage (${one.cause}) is over, and ${one.since === null ? 'they knew, or there was none' : 'no run has worked'}`);
          // It may have begun again by now, and then they are to be told of that too.
          else one.told = false;
          one.over = null;
        }
      } else {
        for (const id of event.ids || [event.id]) wrote.get(id)?.lines.push(event);
      }
    }

    // What is owed by now.
    const late = (since) => since !== null && now.time - since > soonMs;
    for (const agent of state.values()) {
      const at = outageAt(agent);
      const down = at && at.since !== null;
      // An outage began before the owner was told: now it's for the admins.
      if (down) agent.owedSince = null;
      // Its owner hears once the outage lasts, also when a check works now and then. For as
      // long as the last check worked, the time doesn't run. If the outage was over in
      // between, but never for this agent, its owner hears at its next failed run, once that
      // time has passed since the first start. After two outages with two causes it may be
      // the start of the later one. The admins know of an outage while it lasts, so of an
      // agent that nobody owns and that fails in it they hear only after the end. If its cause
      // had changed by then, nothing decides whether it has to fail once more, so neither is
      // reported.
      const first = agent.down.size ? Math.max(...agent.down.values()) : agent.beside ?? Infinity;
      const never = agent.row >= failures && !mendable(agent) && agent.failedAt !== null && agent.failedAt - first >= outageLastsMs && (agent.owner || !down);
      if (!never && !(down && lasts(at) && agent.keepsAt !== null)) agent.unsaid = null;
      else if ((agent.owner || never) && !agent.told && !(down && at.eased)) agent.unsaid = (agent.unsaid ?? -TURN) + TURN;
      if (late(agent.owedSince) || agent.unsaid > soonMs) {
        fail(agent.owedSince !== null ? 'F2' : 'F3', now, `${agent.id} failed ${agent.row} times in a row, and ${whoHears(agent)} ${were(agent)} never told`);
        Object.assign(agent, { told: true, owedSince: null, unsaid: null });
      }
      if (late(agent.back)) {
        fail('F2', now, `${agent.id} works again, and ${whoHears(agent)} ${were(agent)} never told`);
        agent.back = null;
      }
      // In an outage a server may stop every schedule that depends on the service.
      if (outagesOn(agent.service).some((one) => !one.eased)) agent.paused = now.time;
      agent.stoppedAt = null;
      if (!agent.everyMs || (skipsQuiet && agent.newsAt === null)) continue;
      const slowed = agent.row >= failures ? waitsMs[Math.min(agent.further, waitsMs.length - 1)] : 0;
      const since = Math.max(agent.lastTry, skipsQuiet && !agent.row ? agent.newsAt : 0);
      // Its outage is over, so what it waited for is gone.
      const own = Math.min(since + slowed, agent.mended === null ? Infinity : Math.max(agent.mended, since) + backMs);
      // By then it should have had a run. If it hasn't, the server has stopped its schedule.
      const latest = own + agent.everyMs + soonMs;
      if (now.time > latest) agent.stoppedAt = latest;
      const due = Math.max(own, agent.paused && agent.paused + backMs);
      if (now.time > due + agent.everyMs + soonMs) {
        fail('F1', now, `${agent.id} has a schedule and got no run for ${minutes(now.time - since)}, after ${agent.row} failure(s) in a row${agent.mended === null ? '' : `, although its model service works again since ${minutes(now.time - agent.mended)}`}`);
        agent.lastTry = now.time;
      }
    }
    for (const one of outages.values()) {
      if (late(one.over)) {
        fail('F3', now, `the outage (${one.cause}) is over, and the admins were never told`);
        one.over = null;
      }
      // After a check that worked, nothing more is owed until a run fails or works.
      if (one.eased) continue;
      if (!one.told && one.since !== null && late(Math.max(one.since, one.again))) {
        fail('F3', now, `there was an outage (${one.cause}), and the admins were never told`);
        one.told = true;
      }
      // It needn't try when no schedule waits for the service. One waits if its agent is in
      // the outage, or if the server has stopped it, whatever the reason.
      const waitsSince = [...state.values()].filter((agent) => agent.everyMs && agent.service === one.service)
        .map((agent) => (outageAt(agent) === one && agent.inIt ? one.since : agent.stoppedAt ?? Infinity));
      const last = Math.max(one.since, tried.get(one.service) || 0, Math.min(...waitsSince));
      if (one.since !== null && now.time - last > retryMs + soonMs) {
        fail('F3', now, `in the outage (${one.cause}) nothing tried ${one.service} again for ${minutes(now.time - last)}, so nobody would notice that it is over`);
        tried.set(one.service, now.time);
      }
    }
  }

  const end = (byTurn.length - 1) * TURN;
  for (const [id, { write, runs, lines, heard }] of wrote) {
    const what = `${write.kind} ${id} from ${write.from} to ${write.to}`;
    const rule = write.from === 'person' && write.kind === 'message' ? 'F4' : 'F5';
    // It was for this agent. Whether another one may try it as well, nothing decides.
    const own = runs.filter((one) => one.agent === write.to);
    const astray = runs.length && !own.length;
    if (astray) fail(rule, write, `the ${what} was tried by ${[...new Set(runs.map((one) => one.agent))].join(', ')}, and never by ${write.to}`);
    // What a silent program did with it, nobody knows. Then it is owed again (rule 11).
    if (runs.some((one) => one.result.silent)) continue;
    if (!astray && rule === 'F4' && !(own[0]?.time - write.time <= soonMs)) fail('F4', write, `the ${what} was ${own.length ? 'kept waiting' : 'never tried'}`);
    const last = runs.at(-1);
    if (!last || end - last.time <= giveUpMs) continue; // it may still be at it
    const worked = last.result.ok;
    const failedAt = runs.find((one) => !one.result.ok);
    const toPerson = lines.filter((one) => one.to === 'person');
    const onTask = lines.filter((one) => one.to === 'task');
    const early = lines.find((one) => !failedAt || one.turn < failedAt.turn);
    if (early) fail(rule, early, `the ${what} was said to have failed, and it hadn't`);
    if (toPerson.length > 1) fail('F4', toPerson[1], `the person was told ${toPerson.length} times that the ${what} failed`);
    if (rule === 'F4' && !worked && !toPerson.length) fail('F4', last, `the ${what} failed, and the person was never told`);
    if (!worked && toPerson[0]?.time > last.time + giveUpMs) fail('F4', toPerson[0], `the ${what} failed, and the person was told ${minutes(toPerson[0].time - last.time)} later`);
    if (write.kind === 'task') {
      if (onTask.length > 1) fail('F5', onTask[1], `the ${what} got ${onTask.length} lines that its run failed`);
      if (!worked && !onTask.length) fail('F5', last, `the ${what} failed, and the task doesn't say so`);
      if (!worked && onTask[0]?.time > last.time + giveUpMs) fail('F5', onTask[0], `the ${what} failed, and the task said so ${minutes(onTask[0].time - last.time)} later`);
    }
    if (write.from === 'person') continue;
    // What it was told in a turn that failed may be told again.
    const sure = heard.filter((one) => one.result.ok);
    if (sure.length > 1) fail('F5', sure[1], `${write.from} was told ${sure.length} times that the ${what} failed`);
    const tooSoon = heard.find((one) => worked || one.turn < last.turn);
    if (tooSoon) fail('F5', tooSoon, `${write.from} was told that the ${what} failed while the server was still trying`);
    const next = history.find((one) => one.op === 'run' && one.agent === write.from && one.result.ok && one.time > last.time + giveUpMs);
    // It may have heard of it in a turn that never reported back.
    if (heard.some((one) => one.result.silent)) continue;
    if (!worked && next && !sure.some((one) => one.time <= next.time)) fail('F5', next, `the ${what} failed, and ${write.from} wasn't told in its next turn`);
  }
  for (const { event, id, agent, again } of early) {
    const isBack = ({ from, outage: one }) => one.starts.some(({ time, ids }) => ids.includes(id) && time >= from && time - from < outage.ms);
    if (again.every((one) => event.time - one.from < outage.ms && isBack(one))) fail('F3', event, `${whoHears(agent)} ${were(agent)} told that ${id} keeps failing, and it was the outage, which came back`);
  }
  return broken.sort((a, b) => a.turn - b.turn);
}

module.exports = { checkFailing, FAILING_RULES };

/**
 * The smallest correct server: everything in memory, each change made in one go.
 * `broken` names one thing to do wrong, so a test can show the rules notice.
 *
 * The others are correct servers too, which do as much by other ways:
 *   reminds       it doesn't say that it kept the wake for a new task back, and its
 *                 timer names the task to its agent 6 minutes later, or after
 *                 as many minutes as `reminds` says
 *   finishAgain   it answers "fine", and changes nothing, when a finished task is
 *                 finished again by its finisher or by the agent that made it
 *   folds         news joins an event that was never handed out, and wakes
 *                 nobody; with 'newest', it replaces older news of the same task
 *   closesLate    a delivery can still close, renew or return its event after the event
 *                 went back, until the event is handed out again
 *   already       it answers "fine", and changes nothing, when a task that is open is
 *                 released, or one that is blocked is blocked
 *   claimOnce     it refuses a claim by the agent that holds the task already
 *   sameCreate    a create with the source and title of an earlier one gets that task
 *   heldUnsaid    it doesn't say that it kept a wake back
 *   personClears  a person who writes clears the count of the agents' wakes
 *   byDelivery    a claim is kept by renewing the very delivery it was made under, and not
 *                 by the turn that gets the same event after it went back
 *   putsBack      an agent may release a task that it has finished, and the board then shows
 *                 the notes from before the finish. The random runs leave this out: a
 *                 release that is sent again looks the same to this server
 *   leavesTaken   an event doesn't say that a task can start if somebody has claimed that
 *                 task by the time the event is handed out
 *   releases      once a person writes to anyone or makes a task, all that it kept back goes
 *                 out, also what a scheduled turn has read that still runs. With
 *                 timerReads 'returns' that turn's event has it no longer
 *   startsWithin  news that a task can start counts toward the limits too. Past them it
 *                 waits, and is dropped once somebody has claimed that task
 *   redeliverMs   how long it leaves a silent delivery alone, if not the usual time
 *   timerReads    'returns': news that it kept back and a scheduled turn read is kept back
 *                 again when that turn fails; 'never': a scheduled turn isn't given any
 *
 * A call takes a moment to arrive and to be answered. A restart cuts off the open
 * calls of its server, each before it took effect or after.
 */
const { createRandom } = require('./random');

const MINUTE = 60 * 1000;
const LIMITS = {
  leaseMs: 30 * MINUTE, claimCapMs: 120 * MINUTE, redeliverMs: 10 * MINUTE, maxDeliveries: null,
  maxAnswers: 6, burst: { pair: 4, all: 12, ms: 5 * MINUTE }, handoffsKept: true, makerMayOverride: true,
};

function createReference({
  broken = null, reminds = false, finishAgain = false, heldUnsaid = false, personClears = false, folds = false,
  closesLate = false, already = false, claimOnce = false, sameCreate = false, byDelivery = false, timerReads = null,
  putsBack = false, leavesTaken = false, releases = false, startsWithin = false, redeliverMs = LIMITS.redeliverMs,
} = {}) {
  let now = 0;
  let random;
  let network;
  const open = new Set(); // calls on their way: { server, cut }
  const tasks = new Map();
  const events = [];
  const messages = new Map();
  const created = new Map(); // source and title -> the task they made
  const kept = new Map(); // agent -> { handoffs, settled, tasks } waiting for its next turn
  const quietly = []; // { id, to, at }: tasks whose agent will be reminded
  const woke = []; // { from, to, at }: the times one agent woke another
  let ids = 0;
  const newId = (kind) => `${kind}${ids += 1}`;
  const no = (reason, more) => ({ ok: false, reason, ...more });
  /** Where a careless server would lose control between its read and its write. */
  const gap = async () => { for (let n = random.int(8); n >= 0; n -= 1) await null; };

  /** A check that is out of date by the time its answer is used. */
  const lastHeldBy = async (who, task) => {
    const was = task.state === 'claimed' && task.holder === who;
    if (was) await gap();
    return was;
  };

  const wake = (to, {
    handoffs = [], finished = [], settled = [], tasks: named = [], newTasks = named,
  }) => events.push({
    id: newId('e'), to, handoffs: [...handoffs], finished, settled: [...settled], tasks: [...named], newTasks: [...newTasks], state: 'waiting', delivery: null, count: 0, at: now,
  });
  const keep = (to, more) => {
    const had = kept.get(to) || {
      handoffs: [], finished: [], settled: [], tasks: [], newTasks: [],
    };
    kept.set(to, Object.fromEntries(Object.entries(had).map(([key, list]) => [key, [...list, ...(more[key] || [])]])));
  };
  /** Wakes `to`, or keeps the news for its next turn when agents have woken each other too often. */
  const wakeWithin = (from, to, news) => {
    // An event that was handed out before may be closed by a turn that never read this.
    const waiting = (folds || (broken === 'joinsOld' && !news.tasks))
      && events.find((event) => event.to === to && event.state === 'waiting' && (broken === 'joinsOld' ? event.count : !event.count));
    if (waiting) {
      const replaced = (old) => folds === 'newest' && news.settled?.some((one) => one.task === old.task);
      waiting.settled = waiting.settled.filter((old) => !replaced(old));
      for (const [key, list] of Object.entries(news)) waiting[key].push(...list);
      return true;
    }
    const recent = woke.filter((one) => one.at > now - LIMITS.burst.ms);
    const same = recent.filter((one) => one.from === from && one.to === to);
    const flood = ['flood', 'talkFlood'].includes(broken) || (broken === 'taskFlood' && news.tasks);
    if (from !== 'person' && !flood && (same.length >= LIMITS.burst.pair || recent.length >= LIMITS.burst.all)) {
      if (reminds && news.tasks) quietly.push({ id: news.tasks[0], to, at: now });
      else keep(to, news);
      return Boolean(reminds && news.tasks);
    }
    if (from !== 'person') woke.push({ from, to, at: now });
    wake(to, news);
    return true;
  };
  /** Tells the agent that made a task what another agent did with it. */
  const tellMaker = (who, task, state) => {
    if (task.by === 'person' || task.by === who || broken === 'makerNotTold' || (broken === 'makerToldDone' && state !== 'done')) return [];
    if (broken === 'makerToldTwice') wakeWithin(who, task.by, { settled: [{ task: task.id, state }] });
    return wakeWithin(who, task.by, { settled: [{ task: task.id, state }] }) ? [] : [task.by];
  };
  const isFree = (one) => !['claimed', 'done'].includes(tasks.get(one.task).state);
  /** Takes what was kept back for `to`, without what is no longer true. */
  const takeKept = (to) => {
    const news = kept.get(to);
    kept.delete(to);
    return news && { ...news, finished: news.finished.filter(isFree) };
  };
  const without = (event, news) => { for (const [key, list] of Object.entries(news)) event[key] = event[key].filter((one) => !list.includes(one)); };
  const personWrites = (who) => {
    if (who !== 'person') return;
    if (personClears) woke.length = 0;
    if (!releases) return;
    for (const event of events) {
      if (!event.timer || !event.along || event.state !== 'delivered') continue;
      keep(event.to, event.along);
      if (timerReads === 'returns') without(event, event.along);
      event.along = null;
    }
    // It has put the news back, forgets that a turn has it, and tells it again and again.
    if (broken === 'heldStays') return;
    for (const to of [...kept.keys()]) wake(to, takeKept(to));
  };
  const live = (task) => task.state === 'claimed' && task.until > now;
  const mine = (who, one, fault = 'staleAck') => events.find((event) => event.id === one.event && event.to === who
    && (event.state === 'delivered' || (closesLate && event.state === 'waiting' && event.count)) && (event.delivery === one.delivery || broken === fault));
  /** Its turn failed. What it had kept back and read along may not stay with the event. */
  const goesBack = (event) => {
    event.state = 'waiting';
    if (!event.along || !(broken === 'heldLost' || (timerReads === 'returns' && event.timer))) return;
    without(event, event.along);
    if (broken !== 'heldLost') keep(event.to, event.along);
    event.along = null;
  };
  const givenUp = (event) => broken === 'givesUp' && event.count >= 2;
  /** A careless server only looks whether somebody else holds the task now. */
  const lostBefore = (who, task) => broken === 'lateWrites' && !live(task) && task.state !== 'done'
    && task.last !== who && task.past?.includes(who);
  const finishedTask = (id) => !id || tasks.get(id).state === 'done';

  const ops = {
    createTask: (who, {
      after, to, source, title,
    }) => {
      personWrites(who);
      const same = source && `${source} ${title}`;
      if (sameCreate && created.has(same)) return { ok: true, task: created.get(same), held: [] };
      const id = newId('t');
      if (same) created.set(same, id);
      tasks.set(id, { id, by: who, after, to, state: 'open', holder: null, until: 0, notesBy: null });
      const woken = who === 'person' || !to || to === who || wakeWithin(who, to, { tasks: [id], newTasks: [id] });
      if (broken === 'taskTwice' && to) wake(to, { tasks: [id] });
      return { ok: true, task: id, held: woken ? [] : [to] };
    },
    claim: async (who, { task: id, override }) => {
      const task = tasks.get(id);
      if (task.state === 'done') return no('done');
      if (broken === 'stuck' && task.state === 'claimed' && !live(task)) return no('held', { heldBy: task.holder });
      if (live(task) && task.holder !== who) return no('held', { heldBy: task.holder });
      if (live(task) && claimOnce) return no('held', { heldBy: who });
      const again = task.state === 'claimed' && task.holder === who;
      if (!finishedTask(task.after) && !override && !again && broken !== 'dependency') return no('waiting', { after: task.after });
      if (broken === 'claimRace') await gap();
      // A turn is every event the agent has in hand, and those it has checkpointed.
      const turn = events.filter((event) => event.to === who && (event.state === 'delivered' || event.checkpoint))
        .map((event) => (byDelivery && !event.checkpoint ? event.delivery : event.id));
      Object.assign(task, {
        state: 'claimed', holder: who, last: who, past: [...(task.past || []), who], claimedAt: now, until: now + LIMITS.leaseMs, turn, override: override || (again && task.override),
      });
      return { ok: true, until: task.until, claimedAt: now };
    },
    note: (who, { task: id }) => {
      const task = tasks.get(id);
      const held = live(task) && task.holder === who;
      if (held) task.until = now + LIMITS.leaseMs;
      return { ok: true, held: held || broken === 'loserNotTold' };
    },
    release: async (who, { task: id }) => {
      const task = tasks.get(id);
      const raced = broken === 'releaseRace' && await lastHeldBy(who, task);
      const free = (broken === 'loserReleases' && task.state === 'claimed') || (broken === 'reopens' && task.state !== 'claimed')
        || (putsBack && task.state === 'done' && task.finisher === who);
      if ((!live(task) || task.holder !== who) && !free && !raced && !lostBefore(who, task)) {
        const isOpen = task.state === 'open' || (task.state === 'claimed' && !live(task));
        return (already && isOpen) || broken === 'saysYes' ? { ok: true, held: [] } : no('not held', { heldBy: task.holder });
      }
      Object.assign(task, {
        state: 'open', holder: null, until: 0, ...(putsBack && task.state === 'done' ? { notesBy: task.olderNotes } : {}),
      });
      return { ok: true, held: tellMaker(who, task, 'open') };
    },
    block: (who, { task: id }) => {
      const task = tasks.get(id);
      if (already && task.state === 'blocked') return { ok: true, held: [] };
      if ((!live(task) || task.holder !== who) && !(broken === 'blocksDone' && task.state === 'done') && !lostBefore(who, task)) return no('not held', { heldBy: task.holder });
      Object.assign(task, { state: 'blocked', holder: null, until: 0 });
      return { ok: true, held: tellMaker(who, task, 'blocked') };
    },
    setNotes: (who, { task: id }) => {
      const task = tasks.get(id);
      const may = task.state === 'done' ? task.last === who || broken === 'rewritesDone' : (live(task) && task.holder === who) || lostBefore(who, task);
      if (!may) return no('not held', { heldBy: task.holder });
      task.notesBy = who;
      return { ok: true };
    },
    complete: async (who, { task: id }) => {
      const task = tasks.get(id);
      const raced = broken === 'finishRace' && await lastHeldBy(who, task);
      if (task.state === 'done' && finishAgain && [task.finisher, task.by].includes(who)) return { ok: true, held: [] };
      if (task.state === 'done' && broken !== 'finishTwice') return no('done');
      const may = task.by === who || raced || (live(task) && task.holder === who);
      if (!may && !['loserCompletes', 'finishTwice'].includes(broken)) return no('held', { heldBy: task.holder });
      Object.assign(task, { state: 'done', holder: null, olderNotes: task.notesBy, notesBy: who, finisher: who });
      const later = [];
      for (const next of tasks.values()) {
        if (next.after !== id || next.state === 'done' || !next.to || next.to === who) continue;
        if (next.state === 'claimed' && next.override) continue;
        if (startsWithin) {
          if (!wakeWithin(who, next.to, { finished: [{ task: next.id, after: id }] })) later.push(next.to);
        } else if (broken !== 'noWake') wake(next.to, { finished: [{ task: next.id, after: id }] });
        if (broken === 'twoWakes') wake(next.to, { finished: [{ task: next.id, after: id }] });
      }
      return { ok: true, held: [...later, ...tellMaker(who, task, 'done')] };
    },
    board: () => ({ ok: true, tasks: [...tasks.values()].map((task) => ({ task: task.id, state: task.state, holder: task.holder, until: task.until, notesBy: task.notesBy })) }),
    poll: async (who) => {
      const page = events.filter((event) => event.to === who && event.state === 'waiting');
      if (broken === 'pollRace') await gap();
      // Somebody's event before the timer's own, when that may not keep what it reads.
      const fresh = page.find((event) => !event.count && !(timerReads && event.timer))
        || (timerReads !== 'never' && page.find((event) => !event.count));
      if (fresh && broken !== 'keepsHeld') {
        fresh.along = takeKept(who);
        for (const [key, list] of Object.entries(fresh.along || {})) fresh[key].push(...list);
      }
      return {
        ok: true,
        events: page.map((event) => {
          if (leavesTaken && !event.count) event.finished = event.finished.filter(isFree);
          Object.assign(event, { state: 'delivered', delivery: newId('d'), count: event.count + 1, at: now });
          return {
            event: event.id,
            delivery: event.delivery,
            // Copies: the event can gather more before it is delivered again.
            handoffs: [...event.handoffs],
            finished: [...event.finished],
            settled: [...event.settled],
            tasks: [...event.tasks],
            newTasks: [...event.newTasks],
          };
        }),
      };
    },
    renew: (who, { deliveries }) => {
      const renewed = deliveries.filter((one) => mine(who, one)).map((one) => one.event);
      // One that had gone back is in this turn's hands again.
      for (const event of events) if (renewed.includes(event.id)) Object.assign(event, { at: now, state: 'delivered' });
      const running = new Set(deliveries.filter(({ event: id }) => renewed.includes(id)
        || events.some((event) => event.id === id && event.to === who && event.checkpoint)).flatMap((one) => [one.event, one.delivery]));
      for (const task of tasks.values()) {
        if ((!live(task) && !(broken === 'revives' && task.state === 'claimed')) || task.holder !== who || !task.turn.some((id) => running.has(id)) || broken === 'renewal') continue;
        task.until = Math.max(task.until, Math.min(now + LIMITS.leaseMs, task.claimedAt + LIMITS.claimCapMs));
      }
      return { ok: true, renewed };
    },
    ack: (who, { event: id, delivery, checkpoint }) => {
      const event = mine(who, { event: id, delivery });
      if (!event) return events.some((one) => one.id === id && one.state === 'acked') ? { ok: true } : no('replaced');
      Object.assign(event, { state: broken === 'ackIgnored' ? 'delivered' : 'acked', checkpoint });
      return { ok: true };
    },
    handBack: (who, { deliveries }) => {
      const held = deliveries.map((one) => mine(who, one, 'staleHandBack')).filter(Boolean);
      held.forEach(goesBack);
      return { ok: true, returned: held.map((event) => event.id) };
    },
    post: (who, { to, replyTo }) => {
      personWrites(who);
      const message = newId('m');
      const depth = replyTo && !['endless', 'talkFlood'].includes(broken) ? messages.get(replyTo) + 1 : 0;
      messages.set(message, depth);
      const handoff = { message, from: who };
      // Past the limit it waits for the agent's next turn instead of causing one.
      if (depth > LIMITS.maxAnswers) {
        if (broken === 'silentDrop') return { ok: true, message, reached: [], held: [], refused: [] };
        keep(to, { handoffs: [handoff] });
        return { ok: true, message, reached: [], held: [to], refused: [] };
      }
      if (broken === 'lostHandoff' && !random.chance(0.9)) return { ok: true, message, reached: [to], held: [], refused: [] };
      if (!wakeWithin(who, to, { handoffs: [handoff] })) return { ok: true, message, reached: [], held: [to], refused: [] };
      if (broken === 'handoffTwice') wake(to, { handoffs: [handoff] });
      return { ok: true, message, reached: [to], held: [], refused: [] };
    },
    schedule: (who, { to }) => {
      if (broken === 'timerIsPerson') woke.length = 0;
      wake(to, {});
      events.at(-1).timer = true;
      return { ok: true };
    },
    tick: () => {
      while (quietly.length && now - quietly[0].at >= (reminds === true ? 6 : reminds) * MINUTE) {
        const { id, to } = quietly.shift();
        if (tasks.get(id).state !== 'done') wake(to, { tasks: [id], newTasks: [] });
      }
      for (const task of tasks.values()) {
        if (task.state === 'claimed' && !live(task) && broken !== 'stuck') Object.assign(task, { state: 'open', holder: null });
      }
      for (const event of events) {
        if (event.state !== 'delivered' || now - event.at < redeliverMs || givenUp(event)) continue;
        if (broken !== 'noRedelivery') goesBack(event);
      }
      return { ok: true };
    },
  };

  return {
    limits: {
      ...LIMITS, redeliverMs, ...(broken === 'givesUp' ? { maxDeliveries: 2 } : {}), ...(startsWithin ? { startNewsMayWait: true } : {}),
    },
    start: async ({ seed }) => {
      random = createRandom(seed);
      network = createRandom(seed + 5);
    },
    stop: async () => {},
    advanceTime: async (ms) => { now += ms; },
    settle: async () => { for (let n = 0; n < 20; n += 1) await null; },
    call: async (server, op, who, args) => {
      const moment = async (most) => { for (let n = network.int(most); n > 0; n -= 1) await null; };
      if (op === 'restartServer') {
        await moment(8);
        for (const call of open) if (call.server === server) call.cut();
        return { ok: true };
      }
      const call = { server };
      const died = new Promise((resolve) => {
        call.cut = () => { call.dead = true; resolve({ ok: false, unknown: true }); };
      });
      const work = async () => {
        await moment(6);
        if (call.dead) return null;
        const answer = await ops[op](who, args);
        await moment(6);
        return heldUnsaid && ['createTask', 'complete', 'release', 'block'].includes(op) ? { ...answer, held: undefined } : answer;
      };
      open.add(call);
      try {
        return await Promise.race([work(), died]);
      } finally {
        open.delete(call);
      }
    },
  };
}

module.exports = { createReference };

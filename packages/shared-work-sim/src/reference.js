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
 *   timerReads    'returns': news that it kept back and a scheduled turn read is kept back
 *                 again when that turn fails; 'never': a scheduled turn isn't given any
 *   waits         it does all that rule 13 asks (wake-limit.js): what is over a limit waits,
 *                 longer each time, and then goes out. A person's task wakes its agent, and
 *                 one that is still open after half an hour gets one reminder. An object with
 *                 both, lateMs and fromRecords as in wake-limit.js; `rides`: what is held for an
 *                 agent goes along with whatever wakes it next; `numbers`: other limits
 *
 * A call takes a moment to arrive and to be answered. A restart cuts off the open
 * calls of its server, each before it took effect or after.
 */
const { createRandom } = require('./random');
const { createWakeLimit } = require('./wake-limit');

const MINUTE = 60 * 1000;
const LIMITS = {
  leaseMs: 30 * MINUTE, claimCapMs: 120 * MINUTE, redeliverMs: 10 * MINUTE, maxDeliveries: null,
  maxAnswers: 6, burst: { pair: 4, all: 12, ms: 5 * MINUTE }, handoffsKept: true, makerMayOverride: true,
};

const RULE_13 = {
  slow: { pair: 20, all: 60 }, waitsMs: [5, 10, 20, 40, 80].map((one) => one * MINUTE), soonMs: 2 * MINUTE, maxAnswers: null,
};
const REMIND_MS = 30 * MINUTE;
const isPerson = (who) => who === 'person' || who.startsWith('owner:');

function createReference({
  broken = null, reminds = false, finishAgain = false, heldUnsaid = false, personClears = false, folds = false,
  closesLate = false, already = false, claimOnce = false, sameCreate = false, byDelivery = false, timerReads = null, waits = null,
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
  }) => {
    const event = {
      id: newId('e'), to, handoffs: [...handoffs], finished, settled: [...settled], tasks: [...named], newTasks: [...newTasks], state: 'waiting', delivery: null, count: 0, at: now,
    };
    events.push(event);
    for (const news of waits?.rides ? limiters.pod.take(to) : []) {
      for (const [key, list] of Object.entries(news)) if (list) event[key] = [...event[key], ...list];
    }
  };
  /** One for the pod, and one for the private chat of the first two agents. */
  const limiters = waits && Object.fromEntries(['pod', 'private'].map((pod) => [pod, createWakeLimit({
    ...waits, limits: { ...LIMITS, ...RULE_13, ...waits.numbers }, clock: () => now, send: wake, gap, finished: (id) => tasks.get(id).state === 'done', broken,
  })]));
  const keep = (to, more) => {
    const had = kept.get(to) || {
      handoffs: [], settled: [], tasks: [], newTasks: [],
    };
    kept.set(to, Object.fromEntries(Object.entries(had).map(([key, list]) => [key, [...list, ...(more[key] || [])]])));
  };
  /** Wakes `to`, or keeps the news for its next turn when agents have woken each other too often. */
  const wakeWithin = (from, to, news, { pod = 'pod', own = false } = {}) => {
    if (limiters) {
      if (!isPerson(from) || broken === 'personHeld') return limiters[pod].ask(from, to, news, { own });
      wake(to, news);
      return true;
    }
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
  const later = []; // what a careless server only does once the act itself is saved
  const personWrites = (who, to) => {
    if (!isPerson(who)) return;
    if (personClears) woke.length = 0;
    if (!limiters || broken === 'personHeld') return;
    const clear = () => {
      limiters.pod.personActs(to);
      // In a private chat of two agents it is an owner who writes to their own, anywhere.
      if (who === `owner:${to}` && broken !== 'privateOnlyThere') limiters.private.personActs();
    };
    if (broken === 'clearsLater') later.push(clear);
    else clear();
  };
  const live = (task) => task.state === 'claimed' && task.until > now;
  const mine = (who, one, fault = 'staleAck') => events.find((event) => event.id === one.event && event.to === who
    && (event.state === 'delivered' || (closesLate && event.state === 'waiting' && event.count)) && (event.delivery === one.delivery || broken === fault));
  /** Its turn failed. What it had kept back and read along may not stay with the event. */
  const goesBack = (event) => {
    event.state = 'waiting';
    if (!event.along || !(broken === 'heldLost' || (timerReads === 'returns' && event.timer))) return;
    for (const [key, list] of Object.entries(event.along)) event[key] = event[key].filter((one) => !list.includes(one));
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
      personWrites(who, to);
      const same = source && `${source} ${title}`;
      if (sameCreate && created.has(same)) return { ok: true, task: created.get(same), held: [] };
      const id = newId('t');
      if (same) created.set(same, id);
      tasks.set(id, { id, by: who, after, to, state: 'open', holder: null, until: 0, notesBy: null, at: now });
      const quiet = who === 'person' && !(limiters && finishedTask(after) && broken !== 'taskUnsaid');
      const woken = quiet || !to || to === who || wakeWithin(who, to, { tasks: [id], newTasks: [id] });
      if (broken === 'taskTwice' && to) wake(to, { tasks: [id] });
      return { ok: true, task: id, held: woken ? [] : [to] };
    },
    /** A person gives a task to an agent. */
    assign: (who, { task: id, to }) => {
      personWrites(who, to);
      Object.assign(tasks.get(id), { to, at: now });
      if (broken === 'assignUnsaid') return { ok: true, held: [] };
      return { ok: true, held: wakeWithin(who, to, { tasks: [id], newTasks: [id] }) ? [] : [to] };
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
      const free = (broken === 'loserReleases' && task.state === 'claimed') || (broken === 'reopens' && task.state !== 'claimed');
      if ((!live(task) || task.holder !== who) && !free && !raced && !lostBefore(who, task)) {
        const isOpen = task.state === 'open' || (task.state === 'claimed' && !live(task));
        return (already && isOpen) || broken === 'saysYes' ? { ok: true, held: [] } : no('not held', { heldBy: task.holder });
      }
      Object.assign(task, { state: 'open', holder: null, until: 0 });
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
      Object.assign(task, { state: 'done', holder: null, notesBy: who, finisher: who });
      const waiting = [];
      for (const next of tasks.values()) {
        if (next.after !== id || next.state === 'done' || !next.to || next.to === who) continue;
        if (next.state === 'claimed' && next.override) continue;
        if (limiters) {
          if (!wakeWithin(who, next.to, { finished: [{ task: next.id, after: id }] }, { own: next.by === 'person' })) waiting.push(next.to);
          continue;
        }
        if (broken !== 'noWake') wake(next.to, { finished: [{ task: next.id, after: id }] });
        if (broken === 'twoWakes') wake(next.to, { finished: [{ task: next.id, after: id }] });
      }
      return { ok: true, held: [...waiting, ...tellMaker(who, task, 'done')] };
    },
    board: () => ({ ok: true, tasks: [...tasks.values()].map((task) => ({ task: task.id, state: task.state, holder: task.holder, until: task.until, notesBy: task.notesBy })) }),
    poll: async (who) => {
      const page = events.filter((event) => event.to === who && event.state === 'waiting');
      if (broken === 'pollRace') await gap();
      // Somebody's event before the timer's own, when that may not keep what it reads.
      const fresh = page.find((event) => !event.count && !(timerReads && event.timer))
        || (timerReads !== 'never' && page.find((event) => !event.count));
      if (fresh && broken !== 'keepsHeld') {
        fresh.along = kept.get(who);
        for (const [key, list] of Object.entries(kept.get(who) || {})) fresh[key].push(...list);
        kept.delete(who);
      }
      return {
        ok: true,
        events: page.map((event) => {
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
    post: (who, { to, replyTo, pod }) => {
      personWrites(who, to);
      const message = newId('m');
      const depth = replyTo && !limiters && !['endless', 'talkFlood'].includes(broken) ? messages.get(replyTo) + 1 : 0;
      messages.set(message, depth);
      const handoff = { message, from: who };
      // Past the limit it waits for the agent's next turn instead of causing one.
      if (depth > LIMITS.maxAnswers) {
        if (broken === 'silentDrop') return { ok: true, message, reached: [], held: [], refused: [] };
        keep(to, { handoffs: [handoff] });
        return { ok: true, message, reached: [], held: [to], refused: [] };
      }
      if (broken === 'lostHandoff' && !random.chance(0.9)) return { ok: true, message, reached: [to], held: [], refused: [] };
      if (!wakeWithin(who, to, { handoffs: [handoff] }, { pod })) return { ok: true, message, reached: [], held: [to], refused: [] };
      if (broken === 'handoffTwice') wake(to, { handoffs: [handoff] });
      return { ok: true, message, reached: [to], held: [], refused: [] };
    },
    schedule: (who, { to }) => {
      if (broken === 'timerIsPerson') {
        woke.length = 0;
        limiters?.pod.personActs(to);
      }
      wake(to, {});
      events.at(-1).timer = true;
      return { ok: true };
    },
    /** How many lines have said in the pod that agents' wakes stay held until a person acts. */
    lines: () => ({ ok: true, lines: limiters ? limiters.pod.lines() : 0 }),
    tick: () => {
      while (quietly.length && now - quietly[0].at >= (reminds === true ? 6 : reminds) * MINUTE) {
        const { id, to } = quietly.shift();
        if (tasks.get(id).state !== 'done') wake(to, { tasks: [id], newTasks: [] });
      }
      for (const task of tasks.values()) {
        if (task.state === 'claimed' && !live(task) && broken !== 'stuck') Object.assign(task, { state: 'open', holder: null });
      }
      for (const event of events) {
        if (event.state !== 'delivered' || now - event.at < LIMITS.redeliverMs || givenUp(event)) continue;
        if (broken !== 'noRedelivery') goesBack(event);
      }
      if (!limiters) return { ok: true };
      for (const task of tasks.values()) {
        if (!task.to || task.to === task.by || task.state !== 'open' || task.reminded || !finishedTask(task.after) || now - task.at < REMIND_MS) continue;
        if (broken !== 'reminderWakes' && limiters.pod.holdsTask(task.id)) continue;
        task.reminded = true;
        wake(task.to, { tasks: [task.id], newTasks: [] });
      }
      return Promise.all([limiters.pod.due(), limiters.private.due()]).then(() => ({ ok: true }));
    },
  };

  return {
    limits: {
      ...LIMITS, ...(broken === 'givesUp' ? { maxDeliveries: 2 } : {}), ...(waits ? { ...RULE_13, ...waits.numbers } : {}),
    },
    ...(waits ? { offers: ['assign', 'lines', 'private'] } : {}),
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
        if (broken === 'heldInMemory') limiters?.pod.forget();
        return { ok: true };
      }
      const call = { server };
      const died = new Promise((resolve) => {
        call.cut = () => { call.dead = true; resolve({ ok: false, unknown: true }); };
      });
      const work = async () => {
        await moment(6);
        if (call.dead) return null;
        if (broken === 'countThenSave' && limiters) {
          const seen = limiters.pod.count();
          await gap();
          limiters.pod.use(seen);
        }
        const answering = ops[op](who, args);
        limiters?.pod.use(null);
        const rest = later.splice(0);
        const answer = await answering;
        await moment(6);
        if (!call.dead) rest.forEach((one) => one());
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

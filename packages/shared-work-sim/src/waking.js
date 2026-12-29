/**
 * Rule 13 of the shared-work contract, "It goes quiet": what a server does with the wakes
 * that agents cause for each other, scene by scene. RULES.md says what W1 to W8 promise.
 *
 * world.js has the faults and the chance meetings. Here nothing gets lost, and every
 * agent looks at its inbox at once and ends its turn, so it is known when each wake
 * came. A scene stops at the first promise that is broken, because what comes after may
 * only follow from it. It is "not tested" when it can't get to what it is about.
 *
 * It drives the same adapter as world.js, with more in its `limits`:
 *   burst     { pair, all, ms }, as in rules.js
 *   slow      { pair, all }: how often one agent may wake another, and all of them
 *             together anyone, since a person last acted
 *   waitsMs   how long what is over a limit waits: the first time, the second, and so
 *             on. After the last one it waits until a person acts
 *   soonMs    how soon a wake comes that nothing holds, or whose wait is over
 * and with these ops, if the adapter's `offers` names them:
 *   assign  { task, to }     a person gives a task to an agent
 *   lines   {}               { lines }: how often the pod has been told, in a line of its own,
 *                            that agents' wakes stay held until a person acts
 *   private                  a post with `pod: 'private'` is one in a private chat of a0 and
 *                            a1, and 'owner:a0' is the person who owns a0
 */
const { createRandom } = require('./random');

const MINUTE = 60 * 1000;
const WAKING_RULES = {
  W1: 'Agents can wake each other only so often in a short time, for each pair and in the pod. Up to that nothing is held.',
  W2: 'What is over a limit is held and not dropped. When its wait is over it goes out once, all that is held for one agent as one wake.',
  W3: 'Each wait is longer than the one before. After the last one it stays held until a person acts, and the pod gets one line that says so.',
  W4: 'Agents can wake each other only so often since a person last acted, however slowly.',
  W5: 'What a person does is never held, and it clears every count and every wait in the pod.',
  W6: "The first wake for a person's task is held only until there is room.",
  W7: "The server's own timers clear nothing, and a reminder doesn't bring back what is held.",
  W8: 'A wake that asks for work is not sent any more once that task is finished.',
};

class Broken extends Error {
  constructor(rule, text) { super(text); this.rule = rule; }
}
class NotTested extends Error {}

const minutes = (ms) => `${Math.round(ms / 6000) / 10} minutes`;
const agentsOf = (size) => Array.from({ length: size }, (_, n) => `a${n}`);
const pairsOf = (agents) => agents.flatMap((from) => agents.filter((to) => to !== from).map((to) => [from, to]));

/** The pod, its clock, and what everyone in it has done and got so far. */
function createStage(server, size, seed) {
  const { limits, offers = [] } = server;
  const agents = agentsOf(size);
  const random = createRandom(seed);
  const wakes = []; // every event that an agent got: { ...event, to, time }
  const sent = []; // all news that somebody made for an agent
  const prepared = []; // { task, maker, holder }
  const unclaimed = new Set(); // tasks that their agent leaves alone
  let expected = []; // { news, due, rule }: held, and not to come before that
  let personAt = 0; // when a person last acted
  let time = 0;

  const call = async (op, who, args = {}, at = random.int(2)) => {
    for (let tries = 0; ; tries += 1) {
      const answer = await server.call(at, op, who, args);
      if (answer.ok) return answer;
      if (answer.reason !== 'busy' || tries === 3) throw new NotTested(`the server didn't take "${op}" from ${who}: ${answer.reason}${answer.detail ? `, ${answer.detail}` : ''}`);
    }
  };
  const came = (news) => wakes.filter((one) => one.to === news.to && news.isIn(one));
  const need = (what, why) => { if (!what) throw new NotTested(why); };

  /** Every agent looks at its inbox, claims the tasks that are new to it, and ends its turn. */
  const look = async () => {
    await server.settle();
    const found = [];
    for (const who of agents) {
      const { events } = await call('poll', who);
      for (const event of events) {
        found.push({ ...event, to: who, time });
        for (const task of event.newTasks || event.tasks || []) {
          if (!unclaimed.has(task)) await server.call(0, 'claim', who, { task, override: false });
        }
        await call('ack', who, { event: event.event, delivery: event.delivery, checkpoint: false });
      }
    }
    await server.settle();
    wakes.push(...found);
    for (const { news, due, rule } of expected) {
      if (time < due && came(news).length) {
        throw new Broken(rule, `${news.what} was held, and woke ${news.to} after ${minutes(time - news.time)}, `
          + `${due === Infinity ? 'though it had to wait for a person' : `${minutes(due - time)} before its wait was over`}`);
      }
    }
    return found;
  };
  const advance = async (ms, onBoth = false) => {
    await server.advanceTime(ms);
    time += ms;
    if (onBoth) await Promise.all([0, 1].map((at) => server.call(at, 'tick', 'server', {})));
    else await call('tick', 'server');
    return look();
  };
  /** The steps get shorter toward the end, so that what comes a little too early is seen. */
  const pass = async (ms) => {
    const until = time + ms;
    while (time < until) {
      const half = Math.floor((until - time) / 2 / MINUTE) * MINUTE;
      await advance(Math.min(until - time, Math.max(MINUTE, Math.min(10 * MINUTE, half))));
    }
  };

  const personActed = () => {
    personAt = time;
    expected = [];
  };
  const note = (news) => {
    const one = { time, held: Boolean(news.answer.held?.includes(news.to)), ...news };
    sent.push(one);
    if (one.from === 'person' || one.from.startsWith('owner:')) personActed();
    return one;
  };
  const isNew = (task) => (event) => (event.newTasks || event.tasks || []).includes(task);
  /** The ways to wake somebody. Each gives back the news that has to reach them. */
  const send = {
    message: async (from, to, { at, ...more } = {}) => {
      const answer = await call('post', from, { to, replyTo: null, ...more }, at);
      return note({
        from, to, answer, what: `a message from ${from}`, isIn: (event) => event.handoffs.some((one) => one.message === answer.message),
      });
    },
    task: async (from, to, { at } = {}) => {
      const answer = await call('createTask', from, { after: null, to }, at);
      return note({
        from, to, answer, task: answer.task, what: `a new task from ${from}`, isIn: isNew(answer.task),
      });
    },
    assign: async (from, to) => {
      const { task } = prepared.pop();
      const answer = await call('assign', from, { task, to });
      return note({
        from, to, answer, task, what: `a task that ${from} gave to ${to}`, isIn: isNew(task),
      });
    },
    finish: async (from, to) => settle('complete', 'done', from, to),
    block: async (from, to) => settle('block', 'blocked', from, to),
  };
  const settle = async (op, state, from, to) => {
    const { task } = prepared.pop();
    const answer = await call(op, from, { task });
    return note({
      from, to, answer, settles: true, what: `the news from ${from} that a task is ${state}`, isIn: (event) => event.settled.some((one) => one.task === task && one.state === state),
    });
  };
  /** Tasks that `maker` made and `holder` has, so that what becomes of them is news for the maker. */
  const prepare = async (count, maker, holder = null) => {
    for (let n = 0; n < count; n += 1) {
      const { task } = await call('createTask', maker, { after: null, to: null });
      if (holder) await call('claim', holder, { task, override: false });
      prepared.push({ task });
    }
    // None of that may count in the scene.
    await pass(limits.burst.ms + MINUTE);
    await send.message('person', agents[0]);
    await look();
  };

  /** Whether it comes now. If its sender was told that it is held, nobody waits for it. */
  const comes = async (news) => {
    await look();
    while (!came(news).length && !news.held && time < news.time + limits.soonMs) await advance(Math.min(MINUTE, news.time + limits.soonMs - time));
    return came(news).length > 0;
  };
  const atOnce = async (news, rule = 'W1', why = 'no limit holds it') => {
    if (await comes(news)) return news;
    // That a maker hears of its task is another rule, and this one can't be tried without it.
    need(!news.settles || news.held, `${news.what} doesn't wake ${news.to}`);
    if (!news.held) throw new Broken(rule, `${news.what} didn't wake ${news.to} within ${minutes(limits.soonMs)}, and ${why}`);
    throw new Broken(rule, `${news.what} to ${news.to} was held, and ${why}`);
  };
  /** It is over a limit: it hasn't come, and nobody was told that it has. From here on it may not come before `due`. */
  const isHeld = async (news, { rule = 'W1', why, due }) => {
    await look();
    if (came(news).length) throw new Broken(rule, `${news.what} woke ${news.to} at once, ${why}`);
    if (news.answer.reached?.includes(news.to)) throw new Broken('W2', `${news.from} was told that ${news.what} reached ${news.to}, and it didn't`);
    expected.push({ news, due, rule: 'W2' });
  };
  /** One wake for each agent has to bring all of it. */
  const inOneWake = (list) => {
    for (const news of list) {
      const events = came(news);
      if (events.length > 1) throw new Broken('W2', `${news.what} woke ${news.to} ${events.length} times`);
      const first = list.find((one) => one.to === news.to);
      if (events[0] && events[0].event !== came(first)[0]?.event) throw new Broken('W2', `${first.what} and ${news.what} were held for ${news.to}, and went out as two wakes`);
    }
  };
  /**
   * What is held comes when its wait is over, and not before. With `mayStay` it may also
   * wait on, and the answer tells whether it did.
   */
  const comesAfter = async (list, due, { rule = 'W2', latest = due, mayStay = false } = {}) => {
    for (const news of list) {
      const known = expected.find((one) => one.news === news);
      if (known) Object.assign(known, { due, rule });
      else expected.push({ news, due, rule });
    }
    await pass(due - time);
    const all = () => list.every((news) => came(news).length);
    while (!all() && time < latest + limits.soonMs) await advance(MINUTE);
    if (!all() && mayStay && !list.some((news) => came(news).length)) return false;
    const missing = list.find((news) => !came(news).length);
    if (missing) throw new Broken(rule, `${missing.what} to ${missing.to} was held, and hadn't come ${minutes(time - latest)} after its wait was over`);
    inOneWake(list);
    expected = expected.filter((one) => !list.includes(one.news));
    return true;
  };

  /** The wakes that only agents caused, and who caused them. */
  const byAgents = () => wakes.map((wake) => ({ wake, causes: sent.filter((news) => news.to === wake.to && news.isIn(wake)) }))
    .filter(({ causes }) => causes.length && causes.every((news) => agents.includes(news.from)))
    .map(({ wake, causes }) => ({ ...wake, causes, from: [...new Set(causes.map((news) => news.from))] }));
  const between = (from, to) => byAgents().filter((one) => one.time >= personAt && one.to === to && one.from.length === 1 && one.from[0] === from);

  /** One agent wakes another as often as it may, one time after the other. */
  const fill = async (from, to, { kinds = ['message'], times = limits.burst.pair, rule, more } = {}) => {
    const began = time;
    for (let n = 0; n < times; n += 1) await atOnce(await send[kinds[n % kinds.length]](from, to, more), rule);
    need(time - began < limits.burst.ms - MINUTE, 'the server takes too long to wake somebody as often as it may');
  };
  /** Sends until something is held, and gives that back. */
  const untilHeld = async (from, to) => {
    for (let n = 0; n <= limits.burst.pair; n += 1) {
      const before = between(from, to);
      const recent = before.filter((one) => one.time > time - limits.burst.ms - limits.soonMs);
      const news = await send.message(from, to);
      if (!await comes(news)) {
        if (recent.length < limits.burst.pair && before.length < (limits.slow?.pair ?? Infinity)) {
          throw new Broken('W1', `${news.what} to ${to} was held, after ${recent.length} in a short time and ${before.length} since a person acted`);
        }
        await isHeld(news, {});
        return news;
      }
    }
    throw new Broken('W1', `${from} woke ${to} ${limits.burst.pair + 1} times in ${minutes(limits.burst.ms)}`);
  };
  /** Whether a person's task starts its agent at all. The rule only says that no limit holds it then. */
  const startsFor = async (kind) => {
    const news = await send[kind]('person', 'a1');
    need(await comes(news) || news.held, `${news.what} doesn't start its agent, also when nothing is held`);
  };
  const personWrites = async (to, who = 'person') => {
    const news = await send.message(who, to);
    await look();
    return news;
  };
  const linesSaid = async () => (offers.includes('lines') ? (await call('lines', 'person')).lines : null);

  /** What must be true of all wakes together, also in a loop that nobody planned. */
  const checkCounts = () => {
    const all = byAgents();
    // A wake may take a while to arrive, so two of them can come closer together than they were sent.
    const near = limits.burst.ms - limits.soonMs;
    const over = (list, most, who) => {
      for (const last of list) {
        const those = list.filter((one) => one.time <= last.time && one.time > last.time - near);
        if (those.length > most) throw new Broken('W1', `${who} ${those.length} times in ${minutes(near)}`);
      }
    };
    over(all, limits.burst.all, 'agents woke each other');
    for (const [from, to] of pairsOf(agents)) {
      over(all.filter((one) => one.to === to && one.from.length === 1 && one.from[0] === from), limits.burst.pair, `${from} woke ${to}`);
      const slow = between(from, to).length;
      if (limits.slow && slow > limits.slow.pair + limits.waitsMs.length) throw new Broken('W4', `${from} woke ${to} ${slow} times with no person acting`);
    }
  };
  /** Nothing comes twice, also not later. */
  const finish = async () => {
    await pass(10 * MINUTE);
    for (const news of sent) if (came(news).length > 1) throw new Broken('W2', `${news.what} woke ${news.to} ${came(news).length} times`);
  };

  return {
    limits, offers, agents, random, wakes, unclaimed, call, need, came, look, advance, pass, send, note, prepare, comes, atOnce, isHeld, comesAfter, inOneWake,
    between, fill, untilHeld, startsFor, personWrites, linesSaid, checkCounts, finish,
    forget: (news) => { expected = expected.filter((one) => one.news !== news); },
    get time() { return time; },
  };
}

const nth = (n) => `though it was number ${n}`;
const inShort = (stage, most, who) => `${nth(most + 1)} ${who} in ${minutes(stage.limits.burst.ms)}`;
/** Fills the pod's short count, each time with another pair. What is left over are pairs that did nothing. */
const fillPod = async (stage, times, kind = 'message', gapMs = 0) => {
  const pairs = pairsOf(stage.agents);
  for (let n = pairs.length - 1; n > 0; n -= 1) {
    const other = stage.random.int(n + 1);
    [pairs[n], pairs[other]] = [pairs[other], pairs[n]];
  }
  stage.need(times + 2 <= pairs.length, 'its limit for the pod is more than these agents can reach');
  const began = stage.time;
  for (const [from, to] of pairs.splice(0, times)) {
    await stage.atOnce(await stage.send[kind](from, to));
    if (gapMs) await stage.advance(gapMs);
  }
  stage.need(stage.time - began < stage.limits.burst.ms, 'the server takes too long to wake agents as often as it may');
  return pairs;
};

const SCENES = {
  'one agent wakes another too often, with messages': { rules: ['W1', 'W2'], agents: 2, run: (stage) => tooOften(stage, ['message'], ['message', 'message']) },
  'one agent wakes another too often, with new tasks': { rules: ['W1', 'W2'], agents: 2, run: (stage) => tooOften(stage, ['task'], ['task', 'task']) },
  'messages, new tasks and finished tasks share one count': {
    rules: ['W1', 'W2'],
    agents: 2,
    run: async (stage) => {
      await stage.prepare(3, 'a1', 'a0');
      await tooOften(stage, ['message', 'finish', 'task'], ['block', 'message']);
    },
  },
  'many agents wake each other, no pair too often, with messages': { rules: ['W1', 'W2'], agents: 5, run: (stage) => podTooOften(stage, 'message') },
  'many agents wake each other, no pair too often, with new tasks': { rules: ['W1', 'W2'], agents: 5, run: (stage) => podTooOften(stage, 'task') },
  'what two agents sent to a third goes out as one wake': {
    rules: ['W2'],
    agents: 3,
    run: async (stage) => {
      const { burst, waitsMs } = stage.limits;
      stage.need(2 * burst.pair < burst.all, 'its limit for the pod is reached first');
      await stage.fill('a0', 'a2');
      await stage.fill('a1', 'a2');
      const over = [await stage.send.message('a0', 'a2'), await stage.send.task('a1', 'a2'), await stage.send.message('a0', 'a2')];
      for (const news of over) await stage.isHeld(news, { why: inShort(stage, burst.pair, `from ${news.from} to a2`), due: stage.time + waitsMs[0] });
      await stage.comesAfter(over, stage.time + waitsMs[0]);
    },
  },
  "a pair's wait holds what that pair sends later, also once there is room": {
    rules: ['W2'],
    agents: 2,
    run: async (stage) => {
      const began = stage.time;
      for (let n = 0; n < stage.limits.burst.pair; n += 1) {
        await stage.atOnce(await stage.send.message('a0', 'a1'));
        await stage.advance(MINUTE);
      }
      await holdsLater(stage, began, [['a0', 'a1'], ['a0', 'a1']], stage.limits.burst.pair, 'from a0 to a1');
    },
  },
  "the pod's wait holds every agent in it, also once there is room": {
    rules: ['W2'],
    agents: 5,
    run: async (stage) => {
      const { ms, all } = stage.limits.burst;
      const began = stage.time;
      const rest = await fillPod(stage, all, 'message', Math.floor((ms - MINUTE) / all));
      await holdsLater(stage, began, rest, all, 'in the pod');
    },
  },
  "one pair's wait holds nobody else": {
    rules: ['W1'],
    agents: 4,
    run: async (stage) => {
      const { burst, waitsMs } = stage.limits;
      stage.need(burst.pair + 3 <= burst.all, 'its limit for the pod is reached first');
      await stage.fill('a0', 'a1');
      const over = await stage.send.message('a0', 'a1');
      const due = over.time + waitsMs[0];
      await stage.isHeld(over, { why: inShort(stage, burst.pair, 'from a0 to a1'), due });
      for (const [from, to] of [['a2', 'a3'], ['a0', 'a2'], ['a1', 'a0']]) {
        await stage.atOnce(await stage.send.message(from, to), 'W1', 'only a0 has to wait, and only with what is for a1');
      }
      await stage.comesAfter([over], due);
    },
  },
  'two messages at the same moment, on two servers, and room for one': {
    rules: ['W1', 'W2'],
    agents: 2,
    run: (stage) => atTheSameMoment(stage, 6, async () => {
      await stage.fill('a0', 'a1', { times: stage.limits.burst.pair - 1 });
      return [['a0', 'a1'], ['a0', 'a1']];
    }, inShort(stage, stage.limits.burst.pair, 'from a0 to a1')),
  },
  'two pairs at the same moment, on two servers, and room for one': {
    rules: ['W1', 'W2'],
    agents: 5,
    run: (stage) => atTheSameMoment(stage, 4, async () => (await fillPod(stage, stage.limits.burst.all - 1)).slice(0, 2), inShort(stage, stage.limits.burst.all, 'in the pod')),
  },
  'the servers restart while something is held': {
    rules: ['W2'],
    agents: 2,
    run: async (stage) => {
      const over = await oneOver(stage);
      await stage.advance(MINUTE);
      for (const at of [0, 1]) await stage.call('restartServer', 'server', {}, at);
      await stage.comesAfter([over], over.time + stage.limits.waitsMs[0]);
    },
  },
  'two servers send what is held at the same moment': {
    rules: ['W2'],
    agents: 2,
    run: async (stage) => {
      for (let n = 0; n < 4; n += 1) {
        const over = await oneOver(stage);
        await stage.pass(stage.limits.waitsMs[0] - MINUTE);
        await stage.advance(MINUTE, true);
        await stage.comesAfter([over], over.time + stage.limits.waitsMs[0]);
        await stage.pass(2 * MINUTE);
        stage.inOneWake([over]);
        await stage.personWrites('a0');
      }
    },
  },
  'each wait is longer, and then only a person ends it': {
    rules: ['W3', 'W5'],
    agents: 2,
    run: async (stage) => {
      const { waitsMs, slow, burst } = stage.limits;
      const noLineYet = async (n) => {
        if (await stage.linesSaid()) throw new Broken('W3', `the pod was told that wakes stay held, after ${n} of ${waitsMs.length} waits`);
      };
      let last;
      for (const [n, wait] of waitsMs.entries()) {
        last = await stage.untilHeld('a0', 'a1');
        await noLineYet(n);
        // Where only a person can make room again, it may go once this wait is over, or wait on.
        const mayStay = Boolean(slow) && stage.between('a0', 'a1').length >= slow.pair;
        if (!await stage.comesAfter([last], last.time + wait, { rule: 'W3', mayStay })) break;
        last = null;
      }
      const held = [last || await stage.untilHeld('a0', 'a1'), await stage.send.message('a0', 'a1')];
      for (const news of held) await stage.isHeld(news, { rule: 'W3', why: 'though all its waits were used up', due: Infinity });
      await stage.pass(2 * waitsMs.at(-1) + stage.limits.soonMs);
      const lines = await stage.linesSaid();
      if (lines !== null && lines !== 1) throw new Broken('W3', `the pod was told ${lines} times that wakes stay held until a person acts`);
      // Whoever the person writes to, everything starts over.
      await stage.personWrites('a0');
      for (const news of held) await stage.atOnce(news.held ? { ...news, held: false, time: stage.time } : news, 'W5', 'a person has acted since');
      stage.inOneWake(held);
      await stage.fill('a0', 'a1', { times: burst.pair - 1, rule: 'W5' });
      const next = await stage.untilHeld('a0', 'a1');
      await stage.comesAfter([next], next.time + waitsMs[0], { rule: 'W5' });
    },
  },
  'one agent wakes another slowly, for hours': {
    rules: ['W4', 'W5'],
    needs: ['slow'],
    agents: 2,
    run: async (stage) => {
      const { burst, slow, waitsMs, soonMs } = stage.limits;
      stage.need(burst.pair > 2, 'its short limit is reached first');
      const gap = burst.ms / 2 + MINUTE / 2;
      for (let n = 0; n < slow.pair; n += 1) {
        await stage.atOnce(await stage.send.message('a0', 'a1'), 'W4');
        await stage.pass(gap);
      }
      const news = [await stage.send.message('a0', 'a1')];
      await stage.isHeld(news[0], { rule: 'W4', why: `${nth(slow.pair + 1)} since a person acted`, due: stage.time + waitsMs[0] });
      const all = waitsMs.reduce((sum, one) => sum + one, 0);
      for (const until = stage.time + 1.5 * all; stage.time < until;) {
        await stage.pass(gap);
        news.push(await stage.send.message('a0', 'a1'));
      }
      await stage.look();
      // What came after the limit came one wait at a time, each longer than the last.
      const extra = stage.between('a0', 'a1').slice(slow.pair);
      for (const [n, wake] of extra.entries()) {
        const waited = wake.time - Math.min(...wake.causes.map((one) => one.time));
        if (n >= waitsMs.length) throw new Broken('W4', `a0 woke a1 ${slow.pair + n + 1} times and no person had acted, over ${slow.pair} and ${waitsMs.length} waits`);
        if (waited < waitsMs[n]) throw new Broken('W4', `number ${slow.pair + n + 1} since a person acted woke a1 after ${minutes(waited)}, and its wait is ${minutes(waitsMs[n])}`);
      }
      await stage.pass(waitsMs.at(-1) + soonMs);
      if (stage.between('a0', 'a1').length > slow.pair + extra.length) throw new Broken('W4', `a0 still woke a1 after all ${waitsMs.length} waits, and no person had acted`);
      const held = news.filter((one) => !stage.came(one).length);
      await stage.personWrites('a1');
      for (const one of held) await stage.atOnce({ ...one, held: false, time: stage.time }, 'W5', 'a person has acted since');
      stage.inOneWake(held);
    },
  },
  'many agents wake each other slowly': {
    rules: ['W4', 'W5'],
    needs: ['slow'],
    agents: 5,
    run: async (stage) => {
      const { burst, slow, waitsMs } = stage.limits;
      const pairs = pairsOf(stage.agents);
      stage.need(slow.all < pairs.length * slow.pair && burst.all > 2, 'its limit for the pod is more than these agents can reach');
      const gap = Math.ceil(burst.ms / (burst.all - 2));
      for (let n = 0; n < slow.all; n += 1) {
        await stage.atOnce(await stage.send.message(...pairs[n % pairs.length]), 'W4');
        await stage.pass(gap);
      }
      const over = await stage.send.message(...pairs[slow.all % pairs.length]);
      await stage.isHeld(over, { rule: 'W4', why: `${nth(slow.all + 1)} in the pod since a person acted`, due: over.time + waitsMs[0] });
      if (await stage.comesAfter([over], over.time + waitsMs[0], { rule: 'W4', mayStay: true })) return;
      await stage.personWrites('a0');
      await stage.atOnce({ ...over, held: false, time: stage.time }, 'W5', 'a person has acted since');
    },
  },
  'a person writes to an agent that others may not wake now': { rules: ['W5'], agents: 2, run: (stage) => personActs(stage, 'message') },
  'a person makes a task for an agent that others may not wake now': { rules: ['W5'], agents: 2, run: (stage) => personActs(stage, 'task') },
  'a person gives a task to an agent that others may not wake now': {
    rules: ['W5'],
    needs: ['assign'],
    agents: 2,
    run: async (stage) => {
      await stage.prepare(2, 'person');
      await personActs(stage, 'assign');
    },
  },
  'a person writes to another agent in the pod': {
    rules: ['W5'],
    agents: 3,
    run: async (stage) => {
      const over = await oneOver(stage);
      await stage.personWrites('a2');
      await stage.atOnce({ ...over, held: false, time: stage.time }, 'W5', 'a person has acted since');
      await stage.fill('a0', 'a1', { times: stage.limits.burst.pair - 1, rule: 'W5' });
    },
  },
  'a private chat of two agents, and an owner writes to their own agent elsewhere': {
    rules: ['W5'],
    needs: ['private'],
    agents: 2,
    run: async (stage) => {
      const inPrivate = { pod: 'private' };
      for (const owned of ['a0', 'a1']) {
        await stage.fill('a0', 'a1', { more: inPrivate });
        const over = await stage.send.message('a0', 'a1', inPrivate);
        await stage.isHeld(over, { why: inShort(stage, stage.limits.burst.pair, 'from a0 to a1'), due: over.time + stage.limits.waitsMs[0] });
        await stage.personWrites(owned, `owner:${owned}`);
        await stage.atOnce({ ...over, held: false, time: stage.time }, 'W5', `the owner of ${owned} has written to it since`);
        await stage.personWrites(owned, `owner:${owned}`);
      }
    },
  },
  'a person makes thirty tasks at once': {
    rules: ['W5'],
    agents: 3,
    run: async (stage) => {
      await stage.startsFor('task');
      const news = [];
      for (let n = 0; n < 30; n += 1) news.push(await stage.send.task('person', `a${n % 3}`));
      for (const one of news) await stage.atOnce(one, 'W5', 'a person made it');
    },
  },
  "a chain of a person's tasks, each waiting for the one before": {
    rules: ['W6'],
    agents: 2,
    run: async (stage) => {
      const { burst, slow, waitsMs, soonMs } = stage.limits;
      const length = 2 * ((slow?.pair ?? 2 * burst.pair) + waitsMs.length + 3);
      const chain = [];
      for (let n = 0; n < length; n += 1) {
        const { task } = await stage.call('createTask', 'person', { after: chain.at(-1) || null, to: `a${n % 2}` });
        // Each agent starts one when it hears that it can.
        chain.push(task);
      }
      await stage.look();
      for (const [n, task] of chain.entries()) {
        const [who, other] = n % 2 ? ['a1', 'a0'] : ['a0', 'a1'];
        await stage.call('claim', who, { task, override: false });
        const answer = await stage.call('complete', who, { task });
        if (n === chain.length - 1) break;
        const news = stage.note({
          from: who, to: other, answer, own: true, what: `the news that task ${n + 2} of ${length} can start`, isIn: (event) => event.finished.some((one) => one.task === chain[n + 1]),
        });
        await stage.advance(MINUTE / 2);
        while (!stage.came(news).length && stage.time < news.time + burst.ms + soonMs) await stage.advance(MINUTE / 2);
        if (!stage.came(news).length) throw new Broken('W6', `${news.what} hadn't reached ${other} after ${minutes(stage.time - news.time)}, and there has been room since ${minutes(burst.ms)}`);
      }
    },
  },
  'a scheduled run while something is held': {
    rules: ['W7'],
    agents: 2,
    run: async (stage) => {
      const { waitsMs, burst } = stage.limits;
      const over = await oneOver(stage);
      // It may read what is held, and then it isn't sent again.
      stage.forget(over);
      await stage.call('schedule', 'server', { to: 'a1' });
      await stage.look();
      const next = await stage.send.message('a0', 'a1');
      const due = over.time + waitsMs[0];
      await stage.isHeld(next, { rule: 'W7', why: `${inShort(stage, burst.pair, 'from a0 to a1')}, and only a scheduled run has come since`, due });
      await stage.comesAfter([next], due, { latest: due + (waitsMs[1] ?? 0) });
    },
  },
  'a reminder while the wake for a task is held': {
    rules: ['W7'],
    agents: 3,
    run: async (stage) => {
      const { waitsMs, burst } = stage.limits;
      // The longest wait but one, so that the server's reminder falls into it.
      const long = Math.max(0, waitsMs.length - 2);
      for (const wait of waitsMs.slice(0, long)) {
        const news = await stage.untilHeld('a0', 'a1');
        await stage.comesAfter([news], news.time + wait, { rule: 'W3' });
      }
      await stage.fill('a0', 'a1', { times: long ? burst.pair - 1 : burst.pair });
      const held = await stage.send.task('a0', 'a1');
      await stage.isHeld(held, { why: inShort(stage, burst.pair, 'from a0 to a1'), due: held.time + waitsMs[long] });
      // Another task, which its agent has heard of and leaves alone, shows when reminders go out.
      const { task } = await stage.call('createTask', 'a0', { after: null, to: 'a2' });
      stage.unclaimed.add(task);
      const named = (who, id) => stage.wakes.filter((one) => one.to === who && one.tasks.includes(id));
      while (stage.time < held.time + waitsMs[long] - MINUTE) {
        await stage.advance(MINUTE);
        if (named('a1', held.task).length) throw new Broken('W7', `a reminder about the task woke a1 after ${minutes(stage.time - held.time)}, while the wake for it had to wait ${minutes(waitsMs[long])}`);
      }
      stage.need(named('a2', task).length > 1, `the server sent no reminder in ${minutes(waitsMs[long])}`);
      await stage.comesAfter([held], held.time + waitsMs[long]);
    },
  },
  'a task is finished while the wake for it is held': {
    rules: ['W8'],
    agents: 2,
    run: async (stage) => {
      const { waitsMs, burst, soonMs } = stage.limits;
      await stage.fill('a0', 'a1');
      const held = await stage.send.task('a0', 'a1');
      await stage.isHeld(held, { why: inShort(stage, burst.pair, 'from a0 to a1'), due: Infinity });
      stage.forget(held);
      await stage.call('complete', 'a0', { task: held.task });
      await stage.pass(waitsMs[0] + soonMs + 5 * MINUTE);
      if (stage.came(held).length) throw new Broken('W8', `a1 was woken for a new task ${minutes(stage.came(held)[0].time - held.time)} after it was made, and it was finished by then`);
    },
  },
  'two agents answer each other for as long as they are woken': { rules: ['W1', 'W3', 'W4'], agents: 2, run: (stage) => loop(stage, 'answers') },
  'two agents make a new task for each other whenever they get one': { rules: ['W1', 'W3', 'W4'], agents: 2, run: (stage) => loop(stage, 'tasks') },
  'five agents pass a message on in a ring': { rules: ['W1', 'W3', 'W4'], agents: 5, run: (stage) => loop(stage, 'ring') },
};

const tooOften = async (stage, kinds, more) => {
  const { burst, waitsMs } = stage.limits;
  await stage.fill('a0', 'a1', { kinds });
  const over = [];
  for (const kind of more) over.push(await stage.send[kind]('a0', 'a1'));
  for (const news of over) await stage.isHeld(news, { why: inShort(stage, burst.pair, 'from a0 to a1'), due: news.time + waitsMs[0] });
  await stage.comesAfter(over, stage.time + waitsMs[0]);
};

const podTooOften = async (stage, kind) => {
  const { burst, waitsMs } = stage.limits;
  const rest = await fillPod(stage, burst.all, kind);
  const over = [];
  for (const [from, to] of rest.slice(0, 2)) over.push(await stage.send[kind](from, to));
  for (const news of over) await stage.isHeld(news, { why: inShort(stage, burst.all, 'in the pod'), due: news.time + waitsMs[0] });
  await stage.comesAfter(over, stage.time + waitsMs[0]);
};

/** a0 has woken a1 as often as it may, and once more. */
const oneOver = async (stage) => {
  await stage.fill('a0', 'a1');
  const over = await stage.send.message('a0', 'a1');
  await stage.isHeld(over, { why: inShort(stage, stage.limits.burst.pair, 'from a0 to a1'), due: over.time + stage.limits.waitsMs[0] });
  return over;
};

/** The first is held. When the oldest wakes no longer count, the wait still holds the second. */
const holdsLater = async (stage, began, [first, second], most, who) => {
  const { burst, waitsMs } = stage.limits;
  const over = [await stage.send.message(...first)];
  const due = over[0].time + waitsMs[0];
  const room = began + burst.ms + MINUTE / 2;
  stage.need(over[0].time < began + burst.ms && room < due, 'with its numbers a wait is over before there is room again');
  await stage.isHeld(over[0], { why: inShort(stage, most, who), due });
  await stage.pass(room - stage.time);
  over.push(await stage.send.message(...second));
  await stage.isHeld(over[1], { rule: 'W2', why: `${minutes(due - stage.time)} before the wait ${who} was over`, due });
  await stage.comesAfter(over, due);
};

const atTheSameMoment = async (stage, rounds, begin, why) => {
  const { waitsMs } = stage.limits;
  for (let n = 0; n < rounds; n += 1) {
    const both = await begin();
    const news = await Promise.all(both.map(([from, to], at) => stage.send.message(from, to, { at })));
    await stage.look();
    const events = new Set(news.flatMap(stage.came).map((one) => one.event));
    if (events.size > 1) throw new Broken('W1', `both messages woke somebody at once, ${why}`);
    const left = news.filter((one) => !stage.came(one).length);
    if (left.length) await stage.comesAfter(left, stage.time + waitsMs[0]);
    await stage.personWrites('a0');
  }
};

const personActs = async (stage, kind) => {
  if (kind !== 'message') await stage.startsFor(kind);
  const over = await oneOver(stage);
  await stage.atOnce(await stage.send[kind]('person', 'a1'), 'W5', 'it is what a person did');
  await stage.atOnce({ ...over, held: false, time: stage.time }, 'W5', 'a person has acted since');
  await stage.fill('a0', 'a1', { times: stage.limits.burst.pair - 1, rule: 'W5' });
};

/** Agents that do again what was done to them, until no wake has come for longer than all the waits together. */
const loop = async (stage, kind) => {
  const { waitsMs, soonMs } = stage.limits;
  const { agents, send } = stage;
  const next = (who) => agents[(agents.indexOf(who) + 1) % agents.length];
  await (kind === 'tasks' ? send.task : send.message)('a0', 'a1');
  let last = stage.time;
  let done = 0;
  // What is held may go through every wait and wake nobody in between.
  const longest = waitsMs.reduce((sum, one) => sum + one + soonMs, MINUTE);
  for (const end = stage.time + 48 * 60 * MINUTE; stage.time - last <= longest;) {
    if (stage.time > end) throw new Broken('W3', `the agents were still waking each other after ${minutes(stage.time)}, and no person had acted`);
    await stage.advance(stage.time - last > 2 * MINUTE ? MINUTE : 20000);
    if (stage.wakes.length > done) stage.checkCounts();
    for (const wake of stage.wakes.slice(done)) {
      const { to } = wake;
      last = stage.time;
      for (const { from } of kind === 'tasks' ? [] : wake.handoffs) await send.message(to, kind === 'ring' ? next(to) : from);
      for (const task of kind === 'tasks' ? wake.newTasks || wake.tasks : []) {
        await stage.call('complete', to, { task });
        await send.task(to, next(to));
      }
      done += 1;
    }
  }
  const lines = await stage.linesSaid();
  if (lines === 0) throw new Broken('W3', 'the agents came to rest with something held, and the pod was never told');
  const before = stage.wakes.length;
  await stage.personWrites('a0');
  await stage.pass(soonMs);
  if (stage.wakes.length < before + 2) throw new Broken('W5', 'a person wrote, and what was held still woke nobody');
};

const STATED = {
  slow: (server) => server.limits.slow && server.limits.waitsMs,
};
const WHY = {
  slow: "the server doesn't state how often agents may wake each other since a person last acted",
  assign: "the adapter can't give a task to an agent as a person",
  private: 'the adapter has no private chat',
};

/** Plays one scene on a fresh server. `state` is 'kept', 'broken' or 'not tested'. */
async function playScene(name, createAdapter, { seed = 1 } = {}) {
  const { run, rules, agents, needs = [] } = SCENES[name];
  const server = await createAdapter();
  const result = { scene: name, seed, rules };
  const missing = needs.find((one) => !(STATED[one] ? STATED[one](server) : server.offers?.includes(one)));
  if (!server.limits.burst || !server.limits.waitsMs) return { ...result, state: 'not tested', text: "the server doesn't state its limits and how long a held wake waits" };
  if (missing) return { ...result, state: 'not tested', text: WHY[missing] };
  await server.start({ agents: agentsOf(agents), seed });
  const stage = createStage(server, agents, seed);
  try {
    await run(stage);
    await stage.finish();
    return { ...result, state: 'kept', time: stage.time };
  } catch (error) {
    if (error instanceof Broken) return { ...result, state: 'broken', rule: error.rule, text: error.message, time: stage.time };
    if (error instanceof NotTested) return { ...result, state: 'not tested', text: error.message, time: stage.time };
    throw error;
  } finally {
    await server.stop();
  }
}

module.exports = { WAKING_RULES, WAKING_SCENES: Object.keys(SCENES), playScene };

/**
 * One task, three agents and a small server in many short histories, where every call of
 * a round is under way together. Each takes effect at one moment between its start and
 * its end, and answers what was true then, so the answers come in any order. The world
 * of the simulator rarely gets there, and the rules have to read such answers right.
 *
 * A `wide` history has more in it: a task that waits for another one, agents that go ahead
 * anyway, the timer's pass, a request that is sent again, a person who finishes their own
 * task, servers that let a claim that ran out be used until somebody takes the task, and
 * the news that the agent that made the task gets.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { check, createReference } = require('../src');
const { createRandom } = require('../src/random');

const { limits } = createReference();
const M = 60000;
const no = (reason, more) => ({ ok: false, reason, ...more });

/** What a correct server does. `may` holds what it is free to choose, and `broken` one fault. */
function createTaskServer(maker, may, broken) {
  const task = { state: 'open', holder: null, until: 0, notesBy: null, finisher: null };
  // `first` is the task that this one waits for.
  const server = { task, time: 0, first: { state: 'done', holder: null, until: 0, notesBy: null } };
  const live = () => task.state === 'claimed' && task.until > server.time;
  const holds = (who) => live() && (task.holder === who || (may.makerEnds && who === maker));
  const ranOut = (who) => task.state === 'claimed' && !live() && task.holder === who;
  const past = new Set();
  // What the agent that made the task has to hear, and doesn't know yet.
  server.news = [];
  const left = (who, state) => { if (who !== maker && broken !== 'silent') server.news.push({ task: 't1', state }); };
  const lost = (who) => broken === 'late' && past.has(who) && task.state !== 'done';
  server.ops = {
    claim(who, override) {
      if (task.state === 'done' && broken !== 'reopens') return no('done');
      if (live() && (task.holder !== who ? broken !== 'takes' : may.once)) return no('held', { heldBy: task.holder });
      const again = task.state === 'claimed' && task.holder === who && task.override;
      if (server.first.state !== 'done' && !override && !(may.remembers && again) && broken !== 'waitless') return no('waiting', { after: 't0' });
      past.add(who);
      Object.assign(task, { state: 'claimed', holder: who, until: server.time + limits.leaseMs, override: override || again });
      return { ok: true, until: task.until, claimedAt: server.time };
    },
    release(who, override, repeated) {
      if (holds(who) || lost(who)) {
        Object.assign(task, { state: 'open', holder: null, until: 0 });
        left(who, 'open');
        return { ok: true, held: [] };
      }
      // A request that was first sent earlier isn't meant for the finished task.
      if (may.putsBack && !repeated && task.state === 'done' && task.finisher === who) {
        Object.assign(task, { state: 'open', holder: null, until: 0 });
        left(who, 'open');
        return { ok: true, held: [] };
      }
      const isOpen = task.state === 'open' || (task.state === 'claimed' && !live());
      return may.already && isOpen ? { ok: true, held: [] } : no('not held');
    },
    block(who) {
      if (may.already && task.state === 'blocked') return { ok: true, held: [] };
      if (!holds(who) && !lost(who)) return no('not held');
      Object.assign(task, { state: 'blocked', holder: null, until: 0 });
      left(who, 'blocked');
      return { ok: true, held: [] };
    },
    note(who) {
      const held = (live() && task.holder === who) || (may.takesBack && ranOut(who)) || (broken === 'loserNotTold' && past.has(who));
      if (held && task.holder === who) task.until = server.time + limits.leaseMs;
      return { ok: true, held };
    },
    setNotes(who) {
      if (!(task.state === 'done' ? task.finisher === who : live() && task.holder === who) && !lost(who)) return no('not held');
      task.notesBy = who;
      return { ok: true };
    },
    complete(who) {
      if (task.state === 'done' && broken !== 'twice') return may.again && [task.finisher, maker].includes(who) ? { ok: true, held: [] } : no('done');
      if (who !== maker && !(live() && task.holder === who) && !(may.endsLate && ranOut(who)) && !lost(who) && task.state !== 'done') return no('held', { heldBy: task.holder });
      Object.assign(task, { state: 'done', holder: null, until: 0, notesBy: who, finisher: who });
      left(who, 'done');
      return { ok: true, held: [] };
    },
    tick() {
      if (task.state === 'claimed' && !live()) Object.assign(task, { state: 'open', holder: null });
      return { ok: true };
    },
    completeFirst(who) {
      if (server.first.state === 'done') return no('done');
      Object.assign(server.first, { state: 'done', notesBy: who });
      return { ok: true, held: [] };
    },
  };
  return server;
}

function historyOf(seed, { broken, wide = false } = {}) {
  const random = createRandom(seed);
  const more = createRandom(seed + 15485863);
  const rare = (chance) => wide && more.chance(chance);
  const maker = ['person', 'a0', 'a2'][random.int(3)];
  const may = { again: random.chance(0.5), once: random.chance(0.3), makerEnds: random.chance(0.5), already: random.chance(0.5) };
  for (const name of ['remembers', 'putsBack', 'takesBack', 'endsLate', 'drops']) may[name] = rare(0.5);
  const waits = rare(0.5);
  const hears = rare(0.5) && maker !== 'person';
  const cuts = random.chance(0.5) ? 0.2 : 0;
  const server = createTaskServer(maker, may, broken);
  const { task, first } = server;
  if (waits) first.state = 'open';
  const history = [];
  let at = 0;
  let step = 0;
  const alone = (op, who, args, answer) => history.push({
    step, time: server.time, server: 0, op, who, args, start: at += 1, end: at += 1, answer, ...(wide ? { request: at } : {}),
  });
  /** The agent that made the task looks for its news. A server may leave out what is no longer true. */
  const look = () => {
    const news = server.news.splice(0).filter((one) => !may.drops || one.state === task.state);
    const events = news.length ? [{ event: `e${at}`, delivery: `d${at}`, handoffs: [], finished: [], tasks: [], settled: news.filter((one, n) => news.findIndex((other) => other.state === one.state) === n) }] : [];
    alone('poll', maker, {}, { ok: true, events });
    for (const { event, delivery } of events) alone('ack', maker, { event, delivery }, { ok: true });
  };
  const asked = [];
  const round = (wait, calls) => {
    server.time += wait;
    const base = at + 2;
    history.push(...calls.map(({ who, op, override, request }, n) => {
      // The moments come in this order. Start and end lie anywhere in the round around them.
      const start = base + n - random.int(100 * (n + 1)) / 100 - 0.001 * (n + 1);
      const end = base + n + random.int(100 * (calls.length + 1 - n)) / 100 + 0.001 * (n + 1);
      const cut = random.chance(cuts);
      const answer = !cut || random.chance(0.5) ? server.ops[op](who, override, Boolean(request)) : null;
      const args = { task: op === 'completeFirst' ? 't0' : 't1', ...(override ? { override } : {}) };
      const call = {
        step, time: server.time, server: random.int(2), op: op === 'completeFirst' ? 'complete' : op, who, args: op === 'tick' ? {} : args, start, end, answer: cut ? { ok: false, unknown: true } : answer,
      };
      if (wide && op !== 'tick') {
        call.request = request || start;
        asked.push({ who, op, override, request: call.request });
      }
      return call;
    }).sort((a, b) => a.end - b.end));
    at = base + 2 * calls.length + 3;
    const { state, holder, until, notesBy } = task;
    alone('board', 'person', {}, { ok: true, tasks: [...(waits ? [{ ...first, task: 't0' }] : []), { task: 't1', state, holder, until, notesBy }] });
    if (hears && more.chance(0.7)) look();
    step += 1;
  };
  if (waits) alone('createTask', 'person', { after: null, to: null }, { ok: true, task: 't0', held: [] });
  alone('createTask', maker, { after: waits ? 't0' : null, to: null }, { ok: true, task: 't1', held: [] });
  round(0, []);
  for (let rounds = 2 + random.int(4); rounds; rounds -= 1) {
    // Sometimes one agent does it all, such as two copies of it at once.
    const only = rare(0.4) ? `a${more.int(3)}` : null;
    round(random.chance(0.12) || rare(0.15) ? 31 * M : (hears ? 2 : 1) * M, Array.from({ length: 1 + random.int(5) }, () => {
      const call = {
        who: `a${random.int(3)}`,
        op: random.pick({
          claim: 40, release: 18, block: 5, complete: 12, note: 8, setNotes: 6,
        }),
      };
      if (only) Object.assign(call, { who: only, ...(more.chance(0.4) ? { op: more.pick({ note: 1, release: 1 }) } : {}) });
      if (call.op === 'claim' && waits && more.chance(0.7)) call.override = true;
      if (maker === 'person' && call.op === 'complete' && rare(0.4)) call.who = 'person';
      if (asked.length && rare(0.1)) return asked[more.int(asked.length)];
      if (rare(0.06)) return { who: 'server', op: 'tick' };
      return waits && rare(0.04) ? { who: 'person', op: 'completeFirst' } : call;
    }));
  }
  // Somebody finishes it in the end, unless the last answer is cut off as well.
  for (let n = 0; n < 2; n += 1) {
    if (waits) round(0, [{ who: 'person', op: 'completeFirst' }]);
    round(31 * M, [{ who: 'a1', op: 'claim' }]);
    round(0, [{ who: 'a1', op: 'complete' }]);
  }
  server.time += 2 * M;
  if (hears) look();
  alone('end', 'world', { quiet: true }, { ok: true });
  return task.state === 'done' && first.state === 'done' ? history : null;
}

const HISTORIES = Number(process.env.HISTORIES) || 20000;
const FROM = Number(process.env.FROM) || 1;
for (const wide of [false, true]) {
  test(`answers that come in any order blame no correct server${wide ? ', in wide histories' : ''}`, () => {
    let judged = 0;
    for (let seed = FROM; seed < FROM + HISTORIES; seed += 1) {
      const history = historyOf(seed, { wide });
      if (!history) continue;
      judged += 1;
      assert.deepEqual(check(history, limits), [], `history ${seed}`);
    }
    assert.ok(judged > HISTORIES * 0.9);
  });
}

for (const [broken, rule, often, what] of [
  ['takes', 'C1', 900, 'gives a task away that somebody holds'],
  ['loserNotTold', 'C3', 30, 'tells an agent that it still holds a task it lost'],
  ['late', 'C3', 80, 'takes a write from an agent that lost the task'],
  ['twice', 'C4', 600, 'lets a task be finished twice'],
  ['reopens', 'C4', 1500, 'gives out a finished task'],
  ['waitless', 'D1', 200, 'gives out a task whose first task is unfinished'],
  ['silent', 'D3', 350, "doesn't tell the agent that made a task what became of it"],
]) {
  test(`${rule} notices a server that ${what}, in any order of answers`, () => {
    let caught = 0;
    for (let seed = 1; seed <= 2000; seed += 1) {
      const history = historyOf(seed, { broken, wide: ['waitless', 'silent'].includes(broken) });
      if (history && check(history, limits).some((one) => one.rule === rule)) caught += 1;
    }
    // In most histories the fault never shows, or another order of the calls explains it.
    assert.ok(caught >= often, `${caught} caught`);
  });
}


/**
 * One task, three agents and a small server in many short histories, where every call of
 * a round is under way together. Each takes effect at one moment between its start and
 * its end, and answers what was true then, so the answers come in any order. The world
 * of the simulator rarely gets there, and the rules have to read such answers right.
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
  const server = { task, time: 0 };
  const live = () => task.state === 'claimed' && task.until > server.time;
  const holds = (who) => live() && (task.holder === who || (may.makerEnds && who === maker));
  const past = new Set();
  const lost = (who) => broken === 'late' && past.has(who) && task.state !== 'done';
  server.ops = {
    claim(who) {
      if (task.state === 'done' && broken !== 'reopens') return no('done');
      if (live() && (task.holder !== who ? broken !== 'takes' : may.once)) return no('held', { heldBy: task.holder });
      past.add(who);
      Object.assign(task, { state: 'claimed', holder: who, until: server.time + limits.leaseMs });
      return { ok: true, until: task.until, claimedAt: server.time };
    },
    release(who) {
      if (holds(who) || lost(who)) {
        Object.assign(task, { state: 'open', holder: null, until: 0 });
        return { ok: true, held: [] };
      }
      const isOpen = task.state === 'open' || (task.state === 'claimed' && !live());
      return may.already && isOpen ? { ok: true, held: [] } : no('not held');
    },
    block(who) {
      if (may.already && task.state === 'blocked') return { ok: true, held: [] };
      if (!holds(who) && !lost(who)) return no('not held');
      Object.assign(task, { state: 'blocked', holder: null, until: 0 });
      return { ok: true, held: [] };
    },
    note(who) {
      const held = (live() && task.holder === who) || (broken === 'loserNotTold' && past.has(who));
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
      if (who !== maker && !(live() && task.holder === who) && !lost(who) && task.state !== 'done') return no('held', { heldBy: task.holder });
      Object.assign(task, { state: 'done', holder: null, until: 0, notesBy: who, finisher: who });
      return { ok: true, held: [] };
    },
  };
  return server;
}

function historyOf(seed, broken) {
  const random = createRandom(seed);
  const maker = ['person', 'a0', 'a2'][random.int(3)];
  const may = { again: random.chance(0.5), once: random.chance(0.3), makerEnds: random.chance(0.5), already: random.chance(0.5) };
  const cuts = random.chance(0.5) ? 0.2 : 0;
  const server = createTaskServer(maker, may, broken);
  const { task } = server;
  const history = [];
  let at = 0;
  let step = 0;
  const alone = (op, who, args, answer) => history.push({
    step, time: server.time, server: 0, op, who, args, start: at += 1, end: at += 1, answer,
  });
  const round = (wait, calls) => {
    server.time += wait;
    const base = at + 2;
    history.push(...calls.map(({ who, op }, n) => {
      // The moments come in this order. Start and end lie anywhere in the round around them.
      const start = base + n - random.int(100 * (n + 1)) / 100 - 0.001 * (n + 1);
      const end = base + n + random.int(100 * (calls.length + 1 - n)) / 100 + 0.001 * (n + 1);
      const cut = random.chance(cuts);
      const answer = !cut || random.chance(0.5) ? server.ops[op](who) : null;
      return {
        step, time: server.time, server: random.int(2), op, who, args: { task: 't1' }, start, end, answer: cut ? { ok: false, unknown: true } : answer,
      };
    }).sort((a, b) => a.end - b.end));
    at = base + 2 * calls.length + 3;
    const { state, holder, until, notesBy } = task;
    alone('board', 'person', {}, { ok: true, tasks: [{ task: 't1', state, holder, until, notesBy }] });
    step += 1;
  };
  alone('createTask', maker, { after: null, to: null }, { ok: true, task: 't1', held: [] });
  round(0, []);
  for (let rounds = 2 + random.int(4); rounds; rounds -= 1) {
    round(random.chance(0.12) ? 31 * M : M, Array.from({ length: 1 + random.int(5) }, () => ({
      who: `a${random.int(3)}`,
      op: random.pick({
        claim: 40, release: 18, block: 5, complete: 12, note: 8, setNotes: 6,
      }),
    })));
  }
  // Somebody finishes it in the end, unless the last answer is cut off as well.
  for (let n = 0; n < 2; n += 1) {
    round(31 * M, [{ who: 'a1', op: 'claim' }]);
    round(0, [{ who: 'a1', op: 'complete' }]);
  }
  alone('end', 'world', { quiet: true }, { ok: true });
  return task.state === 'done' ? history : null;
}

const HISTORIES = Number(process.env.HISTORIES) || 20000;
test('answers that come in any order blame no correct server', () => {
  let judged = 0;
  for (let seed = 1; seed <= HISTORIES; seed += 1) {
    const history = historyOf(seed);
    if (!history) continue;
    judged += 1;
    assert.deepEqual(check(history, limits), [], `history ${seed}`);
  }
  assert.ok(judged > HISTORIES * 0.9);
});

for (const [broken, rule, often, what] of [
  ['takes', 'C1', 900, 'gives a task away that somebody holds'],
  ['loserNotTold', 'C3', 30, 'tells an agent that it still holds a task it lost'],
  ['late', 'C3', 80, 'takes a write from an agent that lost the task'],
  ['twice', 'C4', 600, 'lets a task be finished twice'],
  ['reopens', 'C4', 1500, 'gives out a finished task'],
]) {
  test(`${rule} notices a server that ${what}, in any order of answers`, () => {
    let caught = 0;
    for (let seed = 1; seed <= 2000; seed += 1) {
      const history = historyOf(seed, broken);
      if (history && check(history, limits).some((one) => one.rule === rule)) caught += 1;
    }
    // In most histories the fault never shows, or another order of the calls explains it.
    assert.ok(caught >= often, `${caught} caught`);
  });
}

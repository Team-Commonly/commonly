const test = require('node:test');
const assert = require('node:assert/strict');
const {
  makeFailingPlan, simulateFailing, checkFailing, FAILING_RULES, createFailingReference,
} = require('../src');
const { TURN } = require('../src/failing');

const judge = (plan, options) => simulateFailing(plan, () => createFailingReference(options));

test('a plan writes only to its own agents, also when none of them uses the service that is down', () => {
  // In the plan of seed 2633 none does.
  assert.deepEqual(makeFailingPlan({ seed: 2633 }).trouble[0].agents, []);
  for (const seed of [2633, ...Array(500).keys()]) {
    const { agents, steps } = makeFailingPlan({ seed });
    const names = ['person', ...agents.map((one) => one.id)];
    const strangers = steps.flatMap((step) => step.writes).filter(({ from, to }) => !names.includes(from) || !names.slice(1).includes(to));
    assert.deepEqual(strangers, [], `seed ${seed}`);
  }
});

// Each of these is correct, and none may be blamed.
const CORRECT = [
  {}, { skips: true }, { noRetry: true }, { namesAll: true }, { fromSchedule: true }, { checks: true }, { checks: 'often' }, { together: true }, { onlyIts: true }, { waitsForNext: true }, { aDay: true },
  { slow: true }, { patient: true }, { tellsPersonEarly: true }, { pauses: true }, { late: true }, { slow: true, namesAll: true, patient: true },
  { afterwards: 'none' }, { afterwards: 'before' }, { afterwards: 'waits' }, { afterwards: 'none', checks: true, late: true }, { afterwards: 'before', pauses: true, slow: true }, { afterwards: 'waits', checks: 'often', patient: true },
  { strictly: true }, { idle: true }, { calm: true }, { namesAll: 'again' }, { idle: true, onlyIts: true, pauses: true }, { calm: true, checks: true, strictly: true }, { namesAll: 'again', late: true, onlyIts: true },
  { checksPass: true, checks: 'often' }, { afterwards: 'none', afterCheck: true, checks: true }, { afterwards: 'before', afterCheck: true, pauses: true, patient: true }, { afterwards: 'waits', afterCheck: true, checks: 'often', late: true }, { aDay: true, afterwards: 'none', late: true }, { aDay: true, onlyIts: true, calm: true }, { aDay: true, slow: true },
  {
    skips: true, noRetry: true, namesAll: true, fromSchedule: true, checks: true, together: true, onlyIts: true, waitsForNext: true, slow: true, patient: true, tellsPersonEarly: true,
  },
];
for (const options of CORRECT) {
  test(`a correct server breaks no promise: ${Object.keys(options).join(', ') || 'plain'}`, async () => {
    const seen = { row: 0, outages: 0 };
    const seeds = Number(process.env.SEEDS) || 100;
    const blamed = [];
    for (let seed = 1; seed <= seeds; seed += 1) {
      const { broken, history } = await judge(makeFailingPlan({ seed }), options);
      if (broken.length) blamed.push(`seed ${seed}, turn ${broken[0].turn}, ${broken[0].rule}: ${broken[0].text}`);
      const told = history.filter((one) => one.op === 'told' && one.says === 'failing');
      seen.row += told.filter((one) => one.to === 'owner').length;
      seen.outages += told.filter((one) => one.to === 'admins').length;
    }
    assert.deepEqual(blamed.slice(0, 5), [], `${blamed.length} seeds`);
    // Quiet runs prove nothing: agents did keep failing, and there were outages.
    assert.ok(seen.row > seeds && seen.outages > seeds * 0.3, JSON.stringify(seen));
  });
}

// What it does wrong, and the promise that has to report it.
const BROKEN = {
  noWait: ['F1', 'scheduled runs go on as before'],
  personLengthens: ['F1', "a person's messages that fail make the wait for the next scheduled run longer"],
  growsLate: ['F1', 'the waits grow only once scheduled runs alone have reached the limit'],
  givesUp: ['F1', 'it stops trying for good'],
  staysSlow: ['F1', 'after an outage its agents keep waiting as long as before'],
  allRetry: ['F1', 'in an outage every agent tries again, and not one for all'],
  skipsAfterFailure: ['F1', 'a pod that is quiet after a failed run is never tried again'],
  skipFails: ['F2', 'a run that was skipped counts as a failure'],
  ownerEachTime: ['F2', 'the owner hears of every failure'],
  ownerNever: ['F2', 'the owner is never told'],
  ownerAtOnce: ['F2', 'the owner hears of the first failure'],
  backNever: ['F2', 'the owner is never told that it works again'],
  nobodyOwns: ['F2', 'an agent that nobody owns fails alone, and nobody is told'],
  mixesOwners: ['F2', "an owner hears of somebody else's agent", { namesAll: true }],
  onlyScheduleMends: ['F2', 'only a scheduled run that works counts as working again'],
  silenceFails: ['F2', "a program that doesn't report counts as failing"],
  mendableToAdmins: ['F3', 'the admins hear of a cause that only the owner can mend'],
  neverOutage: ['F3', 'an outage is taken for many single failures'],
  outageOfTwo: ['F3', 'two agents make an outage'],
  timeoutsAddUp: ['F3', 'three timeouts are an outage, although runs worked in between'],
  oldTimeouts: ['F3', 'three timeouts are an outage, however far apart'],
  adminsNever: ['F3', 'the admins are never told'],
  adminsEachTime: ['F3', 'the admins hear of every failure in an outage'],
  overNever: ['F3', 'the admins are never told that it is over'],
  overTwice: ['F3', 'the admins hear twice that it is over'],
  adminsHearBoth: ['F3', 'in an outage the admins also hear of each agent that nobody owns'],
  neverRetries: ['F3', 'in an outage nothing tries the service again, so nobody notices that it is over'],
  healthPage: ['F3', 'a page that always says "fine" ends an outage, while every run fails'],
  trustsCheck: ['F3', 'a check that worked ends an outage for the admins, before any run has', { checks: true }],
  outageToOwners: ['F3', 'owners are told of an outage at once'],
  ownerInPause: ['F3', 'owners hear that their agents keep failing just when an outage is over'],
  ownerAfterPause: ['F3', 'the first agents that fail after a pause in an outage are taken for trouble of their own'],
  dayStartsOver: ['F3', 'a pause in an outage starts the day over for every owner'],
  neverAfterADay: ['F3', 'owners are never told of an outage that lasts'],
  noticePerAgent: ['F3', 'an owner gets one notice for each agent in an outage that lasts'],
  noticesApart: ['F3', 'an owner gets those notices one after the other'],
  personWaits: ['F4', "a person's message waits like a scheduled run"],
  givesAway: ['F4', 'it gives a message to another agent than the one it names'],
  personNotTold: ['F4', 'the person is never told'],
  personLate: ['F4', 'the person is told hours later'],
  personTwice: ['F4', 'the person is told twice'],
  senderNotTold: ['F5', "the agent whose message failed isn't told"],
  tellsAnother: ['F5', 'it tells another agent'],
  senderAgain: ['F5', 'it is told in every turn'],
  senderWoken: ['F5', 'it is woken to be told'],
  saidWhileTrying: ['F5', 'it is told while the server still tries'],
  taskSilent: ['F5', "the task doesn't say that its run failed"],
  taskLate: ['F5', 'the task says so hours later'],
};
for (const [broken, [rule, says, options]] of Object.entries(BROKEN)) {
  test(`${rule} notices when ${says}`, async () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const found = (await judge(makeFailingPlan({ seed }), { ...options, broken })).broken;
      if (found.some((one) => one.rule === rule)) return;
    }
    assert.fail(`${broken} was never noticed`);
  });
}
test('every promise has a fault of its own', () => {
  assert.deepEqual([...new Set(Object.values(BROKEN).map(([rule]) => rule))].sort(), Object.keys(FAILING_RULES));
});

/** Agents that nobody writes to, and slips at the given turns: [turn, agent]. */
const scene = (agents, slips, { turns = 80, trouble = [] } = {}) => ({
  agents: Array.from({ length: agents }, (_, n) => ({ id: `a${n}`, owner: `o${n}`, service: 'm1', everyMs: 2 * TURN })),
  trouble,
  steps: Array.from({ length: turns }, (_, turn) => ({ writes: [], slips: slips.filter((one) => one[0] === turn).map((one) => one[1]) })),
});

test('a pod that goes quiet right after a failed run is tried again', async () => {
  const plan = scene(1, [[2, 'a0']]);
  const right = await judge(plan, { skips: true });
  assert.deepEqual(right.broken, []);
  // It fails, is tried again and works, and then there is nothing to do.
  assert.deepEqual(right.history.filter((one) => one.op === 'run' && one.scheduled).map((one) => [one.turn, one.result.ok]), [[2, false], [4, true]]);
  const [first] = (await judge(plan, { broken: 'skipsAfterFailure' })).broken;
  assert.equal(first.rule, 'F1');
  assert.match(first.text, /a0 has a schedule and got no run for \d+ minutes, after 1 failure/);
});

test('the admins hear of an agent that nobody owns, once, and once when it works again', async () => {
  const plan = scene(2, [], { turns: 300, trouble: [{ agents: ['a0'], cause: 'odd', from: 2, to: 260 }] });
  plan.agents[0].owner = null;
  const { broken, history } = await judge(plan, {});
  assert.deepEqual(broken, []);
  const told = history.filter((one) => one.op === 'told').map((one) => [one.to, one.agents, one.says]);
  assert.deepEqual(told, [['admins', ['a0'], 'failing'], ['admins', ['a0'], 'working']]);
  const wrong = await judge(plan, { broken: 'nobodyOwns' });
  assert.match(wrong.broken[0]?.text || '', /a0 failed \d+ times in a row, and the admins were never told/);
});

test("a person's messages that fail don't make the next scheduled run wait longer", async () => {
  const plan = scene(2, [], { turns: 120, trouble: [{ agents: ['a0'], cause: 'odd', from: 2, to: 100 }] });
  // It has failed five times in a row by turn 10. Then somebody writes six times.
  for (let turn = 11; turn < 17; turn += 1) plan.steps[turn].writes.push({ from: 'person', to: 'a0', kind: 'message' });
  assert.deepEqual((await judge(plan, { noRetry: true })).broken, []);
  const [first] = (await judge(plan, { noRetry: true, broken: 'personLengthens' })).broken;
  assert.equal(first?.rule, 'F1');
});

test('each scheduled run that fails makes the wait longer, also when messages had reached the limit', async () => {
  const plan = scene(1, [], { turns: 80, trouble: [{ agents: ['a0'], cause: 'odd', from: 1, to: 60 }] });
  for (let n = 0; n < 5; n += 1) plan.steps[1].writes.push({ from: 'person', to: 'a0', kind: 'message' });
  const { broken, history } = await judge(plan, { noRetry: true });
  assert.deepEqual(broken, []);
  const runs = (all) => all.filter((one) => one.op === 'run' && one.scheduled).map((one) => one.turn).slice(0, 3);
  // An hour after the fifth message, then two hours, then four.
  assert.deepEqual(runs(history), [5, 13, 29]);
  const wrong = await judge(plan, { noRetry: true, broken: 'growsLate' });
  assert.deepEqual(runs(wrong.history), [5, 9, 13]);
  assert.deepEqual([wrong.broken[0]?.rule, wrong.broken[0]?.turn], ['F1', 9]);
  assert.match(wrong.broken[0].text, /came 60 minutes after the last, not 120 minutes/);
});

test('after an outage the waits may start over, also when messages reach the limit again', async () => {
  // The outage is over at turn 8, and a0 goes on failing by itself. At once somebody writes to it.
  const plan = scene(3, [], { turns: 120, trouble: [{ agents: ['a0', 'a1', 'a2'], cause: 'down', from: 2, to: 8 }, { agents: ['a0'], cause: 'odd', from: 8, to: 100 }] });
  for (let n = 0; n < 5; n += 1) plan.steps[8].writes.push({ from: 'person', to: 'a0', kind: 'message' });
  for (const [afterwards, next] of [[null, 20], ['none', 20], ['waits', 16]]) {
    const { broken, history } = await judge(plan, { noRetry: true, afterwards });
    assert.deepEqual(broken, [], String(afterwards));
    const turns = history.filter((one) => one.op === 'run' && one.agent === 'a0' && one.scheduled && one.turn > 8).map((one) => one.turn);
    assert.deepEqual(turns.slice(0, 2), [12, next], String(afterwards));
  }
});

test('a message or a task goes to the agent that it is for', async () => {
  for (const [kind, from, rule] of [['message', 'person', 'F4'], ['message', 'a1', 'F5'], ['task', 'person', 'F5'], ['task', 'a1', 'F5']]) {
    const plan = scene(3, []);
    plan.steps[3].writes.push({ from, to: 'a0', kind });
    assert.deepEqual((await judge(plan, {})).broken, []);
    const broken = (await judge(plan, { broken: 'givesAway' })).broken.filter((one) => one.turn === 3);
    assert.deepEqual(broken.map((one) => one.rule), [rule], `${kind} from ${from}`);
    assert.match(broken[0].text, /to a0 was tried by a[12], and never by a0/);
  }
});

test('nothing decides whether another agent may try a message too, once its own has failed', async () => {
  const plan = scene(2, [], { turns: 40, trouble: [{ agents: ['a0'], cause: 'odd', from: 2, to: 30 }] });
  plan.steps[3].writes.push({ from: 'person', to: 'a0', kind: 'message' });
  const { history, broken } = await judge(plan, { noRetry: true });
  assert.deepEqual(broken, []);
  const { id } = history.find((one) => one.op === 'write' && one.to === 'a0');
  const at = history.findIndex((one) => one.op === 'run' && one.wrote.includes(id));
  // a1 tries it in the same turn and it works, so nobody has to be told that it failed.
  const stands = { ...history[at], agent: 'a1', failed: [], result: { ok: true } };
  const rest = history.filter((one) => !(one.op === 'told' && one.id === id));
  const { limits } = createFailingReference();
  assert.deepEqual(checkFailing([...rest.slice(0, at + 1), stands, ...rest.slice(at + 1)], plan, limits), []);
});

test('an agent that failed before the service last worked need not go back after an outage', async () => {
  // a0 has trouble of its own, and then one timeout. Six hours later the others have a short outage of timeouts.
  const last = 70;
  const outage = ['a1', 'a2', 'a3'].map((agent) => [last + 24, agent]);
  const plan = scene(4, [[last, 'a0'], ...outage], { turns: 200, trouble: [{ agents: ['a0'], cause: 'odd', from: 2, to: last }] });
  for (const options of [{}, { onlyIts: true }]) {
    const { broken, history } = await judge(plan, options);
    assert.deepEqual(broken, [], JSON.stringify(options));
    const runs = history.filter((one) => one.op === 'run' && one.agent === 'a0');
    assert.equal(runs.find((one) => one.turn === last).result.cause, 'timeout');
    // It goes back with them, or it waits on.
    assert.equal(runs.find((one) => one.turn > last).turn > last + 32, Boolean(options.onlyIts));
  }
});

test('an agent that failed long before an outage need not go back after it, nor be waited for', async () => {
  // a0 is the only one with a schedule, and has waited longer and longer. Hours after its
  // last failure, messages to three others fail for the same cause.
  for (const end of [84, 100]) {
    const plan = scene(4, [], { turns: 200, trouble: [{ agents: ['a0'], cause: 'down', from: 2, to: end }, { agents: ['a1', 'a2', 'a3'], cause: 'down', from: 80, to: end }] });
    for (const one of plan.agents.slice(1)) one.everyMs = 0;
    for (const [turn, to] of [[80, 'a1'], [80, 'a2'], [80, 'a3'], [end, 'a1']]) plan.steps[turn].writes.push({ from: 'person', to, kind: 'message' });
    for (const options of [{ noRetry: true }, { noRetry: true, idle: true, onlyIts: true }]) {
      const { broken, history } = await judge(plan, options);
      assert.deepEqual(broken, [], JSON.stringify([end, options]));
      const next = history.find((one) => one.op === 'run' && one.agent === 'a0' && one.turn > 70).turn;
      assert.equal(next > end + 20, Boolean(options.onlyIts), `a0 ran at ${next}`);
    }
  }
});

test('a schedule that the server has stopped waits for the service, also if its agent had nothing to do with the outage', async () => {
  // Only a0 has a schedule. Messages to the others fail, and a0 is stopped before it could fail.
  const plan = scene(4, [], { turns: 80, trouble: [{ agents: ['a0', 'a1', 'a2', 'a3'], cause: 'down', service: 'm1', from: 9, to: 50 }] });
  for (const one of plan.agents.slice(1)) {
    one.everyMs = 0;
    plan.steps[9].writes.push({ from: 'person', to: one.id, kind: 'message' });
  }
  const options = { noRetry: true, idle: true, onlyIts: true, pauses: true };
  const { broken, history } = await judge(plan, options);
  assert.deepEqual(broken, []);
  assert.ok(!history.some((one) => one.op === 'run' && one.agent === 'a0' && one.turn > 8 && one.turn < 50), 'a0 was stopped');
  assert.ok(history.some((one) => one.op === 'check'));
  const [first] = (await judge(plan, { ...options, broken: 'stopsAndForgets' })).broken;
  assert.equal(first?.rule, 'F3');
  assert.match(first.text, /nothing tried m1 again/);
});

test('an outage that is over for a moment may last from its first start or from its second', async () => {
  // It works once, at turn 60, for a0, and a quarter of an hour later everybody fails again.
  const all = ['a0', 'a1', 'a2'];
  const plan = scene(3, [], { turns: 200, trouble: [{ agents: all, cause: 'down', service: 'm1', from: 2, to: 60 }, { agents: all, cause: 'down', service: 'm1', from: 61, to: 170 }] });
  for (const [turn, to] of [[60, 'a0'], [61, 'a0'], [61, 'a1'], [61, 'a2']]) plan.steps[turn].writes.push({ from: 'person', to, kind: 'message' });
  // A day is 96 turns.
  for (const [options, second] of [[{ calm: true }, 98], [{}, 157]]) {
    const { broken, history } = await judge(plan, { noRetry: true, ...options });
    assert.deepEqual(broken, [], JSON.stringify(options));
    const told = Object.fromEntries(history.filter((one) => one.op === 'told' && one.to === 'owner' && one.says === 'failing').map((one) => [one.agents[0], one.turn]));
    // The other two never worked in between.
    for (const [id, from] of [['a0', second], ['a1', 98], ['a2', 98]]) assert.ok(told[id] >= from && told[id] <= from + 4, `${JSON.stringify(options)}: ${JSON.stringify(told)}`);
  }
});

test('an outage that comes back again and again is told to the owner of an agent that never worked in between', async () => {
  // Every four hours a1 to a3 fail for two and a half hours, and then they work. a0 fails all the time.
  const others = Array.from({ length: 12 }, (_, n) => ({ agents: ['a1', 'a2', 'a3'], cause: 'down', service: 'm1', from: 16 * n + 2, to: 16 * n + 12 }));
  const plan = scene(4, [], { turns: 210, trouble: [{ agents: ['a0'], cause: 'down', from: 2, to: 194 }, ...others] });
  for (const options of CORRECT) assert.deepEqual((await judge(plan, options)).broken, [], JSON.stringify(options));
  // This one counts from none each time that the outage is over.
  const { history } = await judge(plan, { afterwards: 'none' });
  const told = history.filter((one) => one.op === 'told' && one.to === 'owner' && one.says === 'failing').map((one) => [one.agents, one.turn]);
  assert.equal(told.length, 1);
  assert.deepEqual(told[0][0], ['a0']);
  assert.ok(told[0][1] >= 98 && told[0][1] <= 102, `told at ${told[0][1]}`);
  const [first] = (await judge(plan, { afterwards: 'none', broken: 'dayStartsOver' })).broken;
  assert.equal(first?.rule, 'F3');
  assert.match(first.text, /^a0 failed \d+ times in a row, and o0 was never told$/);
});

/**
 * What a server did, written by hand: [turn, entry]. `turns` is how long it is watched.
 * `agents` is how many there are, or a plan.
 */
const written = (agents, turns, entries) => checkFailing(
  [...entries, [turns, { op: 'end' }]].map(([turn, one]) => ({ ...one, turn, time: turn * TURN })),
  typeof agents === 'number' ? scene(agents, []) : agents,
  createFailingReference().limits,
);
const failed = (agent, cause = 'down') => ({ op: 'run', agent, scheduled: true, wrote: [], failed: [], result: { ok: false, cause } });
const checked = (ok) => ({ op: 'check', service: 'm1', result: ok ? { ok } : { ok, cause: 'down' } });
const inOutage = [...['a0', 'a1', 'a2'].map((id) => [2, failed(id)]), [2, { op: 'told', to: 'admins', cause: 'down', service: 'm1', says: 'failing' }],
  ...[6, 10, 14, 18].map((turn) => [turn, checked(false)])];
test('F1: a scheduled run with a message, or a check that works, need not make the wait longer', () => {
  const message = (turn, id, scheduled = false) => [
    [turn, { op: 'write', from: 'person', to: 'a0', kind: 'message', id }],
    [turn, { ...failed('a0', 'odd'), scheduled, wrote: [id] }],
    [turn, { op: 'told', to: 'person', id }],
  ];
  // Five messages fail, then a scheduled run at turn 5, and the next one an hour later.
  const waits = (...then) => written(1, 9, [
    ...['w1', 'w2', 'w3', 'w4', 'w5'].flatMap((id) => message(1, id)),
    [1, { op: 'told', to: 'owner', agents: ['a0'], says: 'failing' }], ...then, [9, failed('a0', 'odd')],
  ]).map((one) => one.rule);
  assert.deepEqual(waits([5, failed('a0', 'odd')]), ['F1']);
  assert.deepEqual(waits(...message(5, 'w6', true)), []);
  assert.deepEqual(waits([5, failed('a0', 'odd')], [6, checked(true)]), []);
});
test('F1 and F2: checks that work do not excuse an agent that never waits, or an owner who never hears', () => {
  const runs = Array.from({ length: 30 }, (_, n) => [2 * n + 2, failed('a0', 'odd')]);
  const checks = Array.from({ length: 7 }, (_, n) => [8 * n + 8, checked(true)]);
  const inOrder = [...runs, ...checks].sort((a, b) => a[0] - b[0]);
  assert.deepEqual([...new Set(written(1, 60, inOrder).map((one) => one.rule))].sort(), ['F1', 'F2']);
});
test('F4: a message that only another agent got is reported, also when nobody knows what became of it', () => {
  for (const result of [{ ok: true }, { silent: true }]) {
    const got = (...agents) => written(2, 2, [[1, { op: 'write', from: 'person', to: 'a0', kind: 'message', id: 'w1' }],
      ...agents.map((agent) => [1, { op: 'run', agent, scheduled: false, wrote: ['w1'], failed: [], result }])]).map((one) => one.rule);
    assert.deepEqual(got('a1'), ['F4']);
    assert.deepEqual(got('a0'), []);
    assert.deepEqual(got('a0', 'a1'), []);
  }
});
test('a check that works between three failures clears those before it, or it does not', () => {
  const toAdmins = { op: 'told', to: 'admins', cause: 'down', service: 'm1', says: 'failing' };
  const three = (between) => [[2, failed('a0')], [3, failed('a1')], [4, between], [5, failed('a2')]];
  assert.deepEqual(written(3, 6, [...three(checked(true)), [5, toAdmins]]), []);
  assert.deepEqual(written(3, 9, [...three(checked(true)), ...[6, 7, 8].map((turn, n) => [turn, { ...failed(`a${n}`, `own-${n}`) }])]), []);
  // A run that worked does clear them, and without either they are an outage.
  const worked = { ...failed('a0'), result: { ok: true } };
  assert.match(written(3, 6, [...three(worked), [5, toAdmins]])[0]?.text || '', /there was none/);
  const untold = written(3, 9, [...three(checked(false)), ...[6, 7, 8].map((turn, n) => [turn, { ...failed(`a${n}`, `own-${n}`) }])]);
  assert.match(untold[0]?.text || '', /there was an outage \(down\), and the admins were never told/);
});
test('when agents fail again one by one after a pause in an outage, no owner hears of it', async () => {
  // a3 works at turn 30, and the others fail again at 32, 33 and 34.
  const three = ['a0', 'a1', 'a2'];
  const down = (agents, from, to) => ({ agents, cause: 'down', service: 'm1', from, to });
  const plan = scene(4, [], { turns: 60, trouble: [down(three, 2, 50)] });
  for (const one of plan.agents) one.everyMs = 0;
  const write = (turn, to) => plan.steps[turn].writes.push({ from: 'person', to, kind: 'message' });
  for (const turn of [2, 4, 6, 8, 10, 12]) for (const to of three) write(turn, to);
  write(30, 'a3');
  for (const [n, to] of three.entries()) write(32 + n, to);
  for (const to of three) write(52, to);
  const ofOwners = ({ history }) => history.filter((one) => one.op === 'told' && one.to === 'owner').map((one) => [one.turn, one.agents[0]]);
  for (const options of CORRECT) {
    const seen = await judge(plan, { ...options, noRetry: true });
    assert.deepEqual(seen.broken, [], JSON.stringify(options));
    assert.deepEqual(ofOwners(seen), [], JSON.stringify(options));
  }
  const atOnce = await judge(plan, { noRetry: true, broken: 'ownerAfterPause' });
  assert.deepEqual(ofOwners(atOnce).slice(0, 2), [[32, 'a0'], [33, 'a1']]);
  assert.deepEqual(atOnce.broken.map((one) => [one.rule, one.turn]), [['F3', 32], ['F3', 33]]);
  assert.match(atOnce.broken[0].text, /^o0 was told that a0 keeps failing, and it was the outage, which came back$/);
  const inPause = await judge(plan, { noRetry: true, broken: 'ownerInPause' });
  assert.deepEqual(inPause.broken.map((one) => [one.rule, one.turn]), three.map(() => ['F3', 30]));
  assert.match(inPause.broken[0].text, /although the outage is over and it has not failed since$/);
});

test('a notice that waited an hour is right, also when the outage came back in that hour', () => {
  const plan = scene(4, []);
  for (const one of plan.agents) one.everyMs = 0;
  const toAdmins = (says) => ({ op: 'told', to: 'admins', cause: 'down', service: 'm1', says });
  // The outage is over at turn 8. a0 fails again at 12, and at 15 the outage is back.
  const toldAt = (turn) => written(plan, 20, [
    ...['a0', 'a1', 'a2'].map((id) => [2, failed(id)]), [2, toAdmins('failing')], ...[3, 4, 5, 6].map((at) => [at, failed('a0')]),
    [8, { ...failed('a1'), result: { ok: true } }], [8, toAdmins('working')],
    [12, failed('a0')], [14, failed('a1')], [15, failed('a2')], [15, toAdmins('failing')],
    [turn, { op: 'told', to: 'owner', agents: ['a0'], says: 'failing' }],
  ]);
  assert.deepEqual(toldAt(16), []);
  assert.deepEqual(toldAt(15).map((one) => [one.rule, one.turn]), [['F3', 15]]);
  assert.match(toldAt(15)[0].text, /which came back$/);
});

test('a server that says it gives up late is not blamed for what it has not said by the end', async () => {
  const plan = scene(1, [], { trouble: [{ agents: ['a0'], cause: 'odd', from: 2, to: 200 }] });
  plan.steps[2].writes.push({ from: 'person', to: 'a0', kind: 'message' });
  const { history, broken } = await judge(plan, { broken: 'personNotTold' });
  assert.deepEqual([...new Set(broken.map((one) => one.rule))], ['F4']);
  const { limits } = createFailingReference();
  assert.deepEqual(checkFailing(history, plan, { ...limits, giveUpMs: 1000 * 60 * 60 * 1000 }), []);
});

test('an agent that goes on failing after an outage, when no other does, is told of an hour later or a day after the start', async () => {
  const all = ['a0', 'a1', 'a2'];
  const trouble = (cause) => [{ agents: all, cause: 'down', service: 'm1', from: 2, to: 20 }, { agents: ['a0'], cause, from: 20, to: 130 }];
  const toldOf = async (cause, options) => {
    const { broken, history } = await judge(scene(3, [], { turns: 150, trouble: trouble(cause) }), options);
    assert.deepEqual(broken, [], JSON.stringify([cause, options]));
    return history.filter((one) => one.op === 'told' && one.to === 'owner' && one.says === 'failing').map((one) => one.turn);
  };
  // It fails again at turn 20 or a little later.
  const [[anHour], [aDay], [atOnce]] = [await toldOf('down', {}), await toldOf('down', { aDay: true }), await toldOf('own-key', { aDay: true })];
  assert.ok(anHour >= 24 && anHour <= 34, `an hour later: ${anHour}`);
  assert.ok(aDay >= 98 && aDay <= 110, `a day after the start: ${aDay}`);
  // The owner can mend that one.
  assert.ok(atOnce >= 20 && atOnce <= 26, `a cause that the owner can mend: ${atOnce}`);
});

test('the owner hears of such an agent at its first failed run after a day, and not before it failed five times', () => {
  // The outage is over at turn 8, and a day since its start has passed at turn 98.
  const plan = scene(4, []);
  for (const one of plan.agents) one.everyMs = 0;
  const toAdmins = (says) => ({ op: 'told', to: 'admins', cause: 'down', service: 'm1', says });
  const worked = { ...failed('a1'), result: { ok: true } };
  const watch = (a0, more = []) => written(plan, 112, [
    ...['a0', 'a1', 'a2'].map((id) => [2, failed(id)]), [2, toAdmins('failing')], ...a0.map((turn) => [turn, failed('a0')]), [8, worked], [8, toAdmins('working')], ...more,
  ]);
  const toOwner = [105, { op: 'told', to: 'owner', agents: ['a0'], says: 'failing' }];
  assert.deepEqual(watch([3, 4, 5, 6, 80]), [], 'it has not failed again since the day has passed');
  assert.deepEqual(watch([3, 80, 104]), [], 'it has failed four times');
  assert.deepEqual(watch([3, 4, 5, 6, 80, 104], [toOwner]), []);
  assert.deepEqual(watch([3, 4, 5, 6, 80, 104]).map((one) => [one.rule, one.turn]), [['F3', 107]]);
  // When the day is over it may be told of without another failure, unless it has had none since the outage.
  const onTheDay = [98, toOwner[1]];
  assert.deepEqual(watch([3, 4, 5, 6, 80], [onTheDay]), []);
  const [tooSoon, ...more] = watch([3, 4, 5, 6], [onTheDay]);
  assert.match(tooSoon?.text || '', /^o0 was told that a0 keeps failing, .* although the outage is over and it has not failed since$/);
  assert.deepEqual([tooSoon.rule, tooSoon.turn, more], ['F3', 98, []]);
});
for (const owner of ['o0', null]) {
  test(`when a long outage ends, ${owner ? 'the owner of an agent hears' : 'the admins hear of an agent that nobody owns'} only once it has failed again`, () => {
    // The outage lasts from turn 2 to turn 101, which is more than a day. a0 fails in it until turn 100.
    const plan = scene(4, []);
    for (const one of plan.agents) one.everyMs = 0;
    plan.agents[0].owner = owner;
    const toAdmins = (says) => ({ op: 'told', to: 'admins', cause: 'down', service: 'm1', says });
    const ofIt = (turn) => [turn, { op: 'told', to: owner ? 'owner' : 'admins', agents: ['a0'], says: 'failing' }];
    const watch = (last, ...more) => written(plan, 112, [
      ...['a0', 'a1', 'a2'].map((id) => [2, failed(id)]), [2, toAdmins('failing')], ...[3, 4, 5, 6].map((turn) => [turn, failed('a0')]), [100, failed('a0', last)],
      [101, { ...failed('a1'), result: { ok: true } }], [101, toAdmins('working')], ...more,
    ]);
    assert.deepEqual(watch('down'), [], 'it has not failed since the outage was over');
    assert.deepEqual(watch('down', [104, failed('a0')], ofIt(105)), []);
    assert.deepEqual(watch('down', [104, failed('a0')]).map((one) => [one.rule, one.turn]), [['F3', 107]]);
    const [tooSoon] = watch('down', ofIt(104));
    assert.equal(tooSoon?.rule, 'F3');
    assert.match(tooSoon.text, / told that a0 keeps failing, .* although the outage is over and it has not failed since$/);
    // Not decided: at the end it failed for another cause that agents share.
    assert.deepEqual(watch('timeout'), []);
    assert.deepEqual(watch('timeout', ofIt(102)), []);
  });
}
test('a schedule that stops after an outage is one broken promise, and not two', () => {
  const plan = scene(4, []);
  for (const one of plan.agents) one.everyMs = 0;
  plan.agents[0].everyMs = 4 * TURN;
  const toAdmins = (says) => ({ op: 'told', to: 'admins', cause: 'down', service: 'm1', says });
  const broken = written(plan, 200, [
    ...['a0', 'a1', 'a2'].map((id) => [2, failed(id)]), [2, toAdmins('failing')], ...[3, 4, 5, 6].map((turn) => [turn, failed('a0')]),
    [8, { ...failed('a1'), result: { ok: true } }], [8, toAdmins('working')],
  ]);
  assert.ok(broken.some((one) => one.turn > 98), 'it is reported until the end');
  assert.deepEqual([...new Set(broken.map((one) => one.rule))], ['F1']);
});
test('an agent that failed only long before an outage need not have been in it, and its day may start with the next one', () => {
  // a3 fails at turn 2, the outage of the others lasts from 20 to 21, and all four are in the one from 40.
  const plan = scene(4, []);
  for (const one of plan.agents) one.everyMs = 0;
  const toAdmins = (says) => ({ op: 'told', to: 'admins', cause: 'down', service: 'm1', says });
  const watch = (...more) => written(plan, 130, [
    [2, failed('a3')], ...['a0', 'a1', 'a2'].map((id) => [20, failed(id)]), [20, toAdmins('failing')],
    [21, { ...failed('a0'), result: { ok: true } }], [21, toAdmins('working')],
    ...['a0', 'a1', 'a2', 'a3'].map((id) => [40, failed(id)]), [40, toAdmins('failing')], ...[41, 42, 43, 117].map((turn) => [turn, failed('a3')]), ...more,
  ]);
  assert.deepEqual(watch(), []);
  assert.deepEqual(watch([118, { op: 'told', to: 'owner', agents: ['a3'], says: 'failing' }]), []);
});
test('one notice has to name only those that kept failing, for that cause, before it was written', async () => {
  // One owner has six agents. a0 to a2 are in an outage for a day, and a3 to a5 fail for another cause.
  const plan = scene(6, []);
  for (const one of plan.agents) Object.assign(one, { owner: 'o0', everyMs: 0 });
  const toAdmins = (cause) => ({ op: 'told', to: 'admins', cause, service: 'm1', says: 'failing' });
  const toOwner = (...agents) => ({ op: 'told', to: 'owner', agents, says: 'failing' });
  const five = (from, agents, cause) => [0, 1, 2, 3, 4].flatMap((n) => agents.map((id) => [from + n, failed(id, cause)]));
  const day = (joins) => written(plan, 102, [
    ...five(2, ['a0', 'a1', 'a2'], 'down'), [2, toAdmins('down')], ...five(80, ['a3', 'a4', 'a5'], 'slow'), [80, toAdmins('slow')],
    [joins, failed('a3')], [99, toOwner('a0', 'a1', 'a2')], [100, toOwner('a3')],
  ]);
  // It came to fail for that cause a moment before the notice, and then hours before it.
  assert.deepEqual(day(98), []);
  assert.deepEqual(day(90).map((one) => [one.rule, one.text]), [['F3', 'o0 got more than one notice of the same outage']]);
  // The same with a server that runs.
  const outage = scene(3, [], { turns: 200, trouble: [{ agents: ['a0', 'a1', 'a2'], cause: 'down', service: 'm1', from: 2, to: 140 }] });
  for (const one of outage.agents) one.owner = 'o0';
  assert.deepEqual((await judge(outage, {})).broken, []);
  const { broken } = await judge(outage, { broken: 'noticesApart' });
  assert.match(broken[0]?.text || '', /o0 got more than one notice of the same outage/);
});
test('when a check fails after one that worked, the schedules may stay stopped, and it has to go on trying', () => {
  const hourly = [23, 27, 31, 35, 39, 43].map((turn) => [turn, checked(false)]);
  assert.deepEqual(written(3, 45, [...inOutage, [21, checked(true)], ...hourly]), []);
  const stops = written(3, 45, [...inOutage, [21, checked(true)], [23, checked(false)]]);
  assert.equal(stops[0]?.rule, 'F3');
  assert.match(stops[0].text, /nothing tried m1 again/);
});
test('a check that works is enough to send agents back, and later ones give no more time', async () => {
  // They have failed so often that they would wait until turn 38. A check works at 26, and then every hour.
  const again = [4, 6, 8, 10, 14, 22].flatMap((turn) => ['a0', 'a1', 'a2'].map((id) => [turn, failed(id)]));
  const hourly = [26, 30, 34, 38, 42].map((turn) => [turn, checked(true)]);
  const stays = written(3, 43, [...inOutage.slice(0, 4), ...again, [18, checked(false)], ...hourly]);
  // An hour to go back, then its schedule, and the time that every notice and run may take.
  assert.deepEqual(stays.map((one) => [one.rule, one.turn]), [['F1', 35], ['F1', 35], ['F1', 35]]);
  assert.match(stays[0].text, /although its model service works again since 135 minutes/);
  // The same with a server that runs: when the service is back, the next wait would end at turn 70.
  const plan = scene(3, [], { turns: 120, trouble: [{ agents: ['a0', 'a1', 'a2'], cause: 'down', service: 'm1', from: 2, to: 45 }] });
  assert.deepEqual((await judge(plan, { checks: true })).broken, []);
  const [first] = (await judge(plan, { checks: true, broken: 'staysSlow' })).broken;
  assert.equal(first?.rule, 'F1');
});

test('two services that are down at the same time are two outages', async () => {
  const [one, other] = [['a0', 'a1', 'a2'], ['a3', 'a4', 'a5']];
  const plan = scene(6, [], { turns: 120, trouble: [{ agents: one, cause: 'down', service: 'm1', from: 10, to: 40 }, { agents: other, cause: 'down', service: 'm2', from: 20, to: 60 }] });
  for (const agent of plan.agents) if (other.includes(agent.id)) agent.service = 'm2';
  // A server that skips quiet pods has something to do then, too.
  for (const [turn, all] of [[10, one], [20, other]]) plan.steps[turn].writes.push(...all.map((to) => ({ from: 'person', to, kind: 'message' })));
  for (const options of CORRECT) {
    const { broken, history } = await judge(plan, options);
    assert.deepEqual(broken, [], JSON.stringify(options));
    const told = history.filter((entry) => entry.op === 'told' && entry.to === 'admins').map((entry) => [entry.service, entry.says]);
    assert.deepEqual(told, [['m1', 'failing'], ['m2', 'failing'], ['m1', 'working'], ['m2', 'working']], JSON.stringify(options));
  }
});

test('three timeouts are no outage when runs work in between, or when they are hours apart', async () => {
  // Two agents a turn apart, and the others work.
  const between = scene(4, [[2, 'a0'], [4, 'a1'], [6, 'a2']]);
  // The only three agents, so that nothing works in between; each fails 5 turns after the last.
  const apart = { ...scene(3, [[2, 'a0'], [7, 'a1'], [12, 'a2']]) };
  apart.agents = apart.agents.map((one) => ({ ...one, everyMs: 0 }));
  for (const [turn, agent] of [[2, 'a0'], [7, 'a1'], [12, 'a2']]) apart.steps[turn].writes.push({ from: 'person', to: agent, kind: 'message' });
  for (const [plan, broken, options] of [[between, 'timeoutsAddUp', {}], [apart, 'oldTimeouts', { noRetry: true }]]) {
    assert.deepEqual((await judge(plan, options)).broken, []);
    const found = (await judge(plan, { ...options, broken })).broken;
    assert.match(found[0]?.text || '', /the admins were told of an outage \(timeout\), and there was none/, broken);
  }
  // Within the hour, with nothing in between, it is one.
  const outage = scene(3, [], { trouble: [{ agents: ['a0', 'a1', 'a2'], cause: 'down', service: 'm1', from: 2, to: 8 }] });
  const { broken, history } = await judge(outage, {});
  assert.deepEqual(broken, []);
  assert.deepEqual(history.filter((one) => one.op === 'told').map((one) => [one.to, one.says]), [['admins', 'failing'], ['admins', 'working']]);
});

test('an outage in which checks work and runs fail is told once, and is over when a run has worked', async () => {
  const outage = scene(3, [], { trouble: [{ agents: ['a0', 'a1', 'a2'], cause: 'down', service: 'm1', checksWork: true, from: 2, to: 60 }] });
  const toAdmins = (history) => history.filter((one) => one.op === 'told' && one.to === 'admins').map((one) => [one.says, one.turn >= 60]);
  for (const checks of [true, 'often']) {
    const { broken, history } = await judge(outage, { checks });
    assert.deepEqual(broken, []);
    assert.ok(history.some((one) => one.op === 'check' && one.result.ok));
    assert.deepEqual(toAdmins(history), [['failing', false], ['working', true]]);
  }
  // It would tell them "over" and "broken" again and again.
  const wrong = await judge(outage, { checks: true, broken: 'trustsCheck' });
  assert.ok(toAdmins(wrong.history).length > 4);
  assert.match(wrong.broken[0].text, /is over, and no run has worked/);
});

test('a new trouble has new waits, also when the last scheduled run was in an old one', async () => {
  // a0 is on a schedule of an hour, keeps failing, and works again when somebody writes. Then
  // the pod is quiet, so no scheduled run comes before the next trouble.
  const plan = scene(1, [], { turns: 200, trouble: [{ agents: ['a0'], cause: 'odd', from: 2, to: 61 }, { agents: ['a0'], cause: 'odd', from: 64, to: 150 }] });
  plan.agents[0].everyMs = 4 * TURN;
  for (const turn of [61, 64, 64, 65, 66]) plan.steps[turn].writes.push({ from: 'person', to: 'a0', kind: 'message' });
  for (const options of [{ skips: true }, { skips: true, fromSchedule: true }]) {
    assert.deepEqual((await judge(plan, options)).broken, [], JSON.stringify(options));
  }
});

test('a new trouble has new waits, also for an agent whose old one ended with an outage', async () => {
  // a0 made the hourly try for all of them. When a run of another agent has ended the
  // outage, a0 keeps failing for a reason of its own.
  const plan = scene(3, [], { turns: 160, trouble: [{ agents: ['a0', 'a1', 'a2'], cause: 'down', service: 'm1', from: 2, to: 42 }, { agents: ['a0'], cause: 'odd', from: 42, to: 140 }] });
  for (const one of plan.agents) one.everyMs = 4 * TURN;
  for (const [turn, to] of [[42, 'a1'], [42, 'a0'], [42, 'a0'], [43, 'a0'], [43, 'a0']]) plan.steps[turn].writes.push({ from: 'person', to, kind: 'message' });
  for (const options of [{}, { afterwards: 'none' }, { afterwards: 'before' }, { afterwards: 'waits' }]) {
    assert.deepEqual((await judge(plan, options)).broken, [], JSON.stringify(options));
  }
});

test('two outages close together are told one after the other, however late', async () => {
  const slips = ['a0', 'a1', 'a2'].map((agent) => [4, agent]);
  const plan = scene(4, slips, { trouble: [{ agents: ['a0', 'a1', 'a2', 'a3'], cause: 'timeout', service: 'm1', from: 6, to: 20 }] });
  plan.agents.forEach((one, n) => { one.everyMs = n < 3 ? TURN : 0; });
  for (const options of [{}, { late: true }]) {
    const { broken, history } = await judge(plan, options);
    assert.deepEqual(broken, [], JSON.stringify(options));
    assert.deepEqual(history.filter((one) => one.op === 'told' && one.to === 'admins').map((one) => one.says), ['failing', 'working', 'failing', 'working']);
  }
  // One that waits a moment before it says "over" may take the two for one.
  const { broken, history } = await judge(plan, { calm: true });
  assert.deepEqual(broken, []);
  assert.deepEqual(history.filter((one) => one.op === 'told' && one.to === 'admins').map((one) => one.says), ['failing', 'working']);
});

test('the owners hear of an outage that lasts, also when a check works every hour', async () => {
  const outage = scene(3, [], { turns: 260, trouble: [{ agents: ['a0', 'a1', 'a2'], cause: 'down', service: 'm1', checksWork: true, from: 2, to: 240 }] });
  for (const options of [{ checks: true }, { checks: 'often' }, { checks: true, patient: true, late: true }]) {
    assert.deepEqual((await judge(outage, options)).broken, [], JSON.stringify(options));
    const { broken } = await judge(outage, { ...options, broken: 'neverAfterADay' });
    assert.match(broken[0]?.text || '', /and o\d was never told/, JSON.stringify(options));
    assert.equal(broken[0].rule, 'F3');
  }
});

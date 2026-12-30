const test = require('node:test');
const assert = require('node:assert/strict');
const {
  simulate, makePlan, createReference, check,
} = require('../src');
const saved = require('../seeds/reference.json');

const planFor = (seed) => makePlan({
  seed, agents: 2 + (seed % 4), steps: 120, restarts: true, alwaysAnswer: seed % 5 === 0,
});

// Each of these is correct, and none may be blamed: neither for random steps, with
// servers that restart, nor for agents that keep making tasks or answering.
const CORRECT = [
  {}, { reminds: true }, { reminds: 3 }, { finishAgain: true }, { heldUnsaid: true }, { personClears: true },
  { folds: true }, { folds: 'newest' }, { folds: true, reminds: 3 },
  { closesLate: true }, { already: true }, { claimOnce: true }, { sameCreate: true }, { byDelivery: true },
  { timerReads: 'never' }, { timerReads: 'returns' }, { leavesTaken: true }, { releases: true }, { releases: true, timerReads: 'returns' },
  { startsWithin: true }, {
    startsWithin: true, personClears: true, folds: true, releases: true, timerReads: 'returns',
  },
  {
    reminds: true, finishAgain: true, heldUnsaid: true, personClears: true, folds: 'newest', closesLate: true, already: true, claimOnce: true, sameCreate: true, byDelivery: true, timerReads: 'returns', leavesTaken: true, releases: true,
  },
];
const LOOPS = [[2, { taskLoop: 'back' }], [4, { taskLoop: 'on' }], [5, { taskLoop: 'on' }],
  [2, { talk: 'answers' }], [5, { talk: 'answers' }], [2, { talk: 'burst' }], [5, { talk: 'burst' }]];
for (const [n, options] of CORRECT.entries()) {
  // The first and the last run long enough for what is rare.
  const seeds = Number(process.env.SEEDS) || (n % (CORRECT.length - 1) ? 60 : 300);
  const name = Object.keys(options).join(', ') || 'plain';
  test(`a correct server breaks no rule: ${name}`, async () => {
    let cut = 0;
    for (let seed = 1; seed <= seeds; seed += 1) {
      const plan = makePlan({
        seed, agents: 2 + (seed % 4), steps: 120, restarts: seed % 3 > 0, alwaysAnswer: seed % 5 === 0, agentTasks: seed % 4 > 0,
      });
      const { broken, history } = await simulate(plan, () => createReference(options));
      assert.deepEqual(broken, [], `seed ${seed}`);
      cut += history.filter((call) => call.answer.unknown).length;
    }
    assert.ok(cut > 100, `${cut} calls were cut off`);
  });
  test(`a correct server breaks no rule in a loop: ${name}`, async () => {
    for (let seed = 1; seed <= 10; seed += 1) {
      for (const [agents, more] of LOOPS) {
        const { broken } = await simulate(makePlan({ seed, agents, steps: 0, ...more }), () => createReference(options));
        assert.deepEqual(broken, [], `seed ${seed}, ${agents} agents, ${JSON.stringify(more)}`);
      }
    }
  });
}

test('a correct server breaks no rule where calls overlap in rare ways', async () => {
  // Two copies of a claim both cut off, and a finish answered after a later one.
  for (const [seed, options] of [[650, {}], [713, { finishAgain: true }]]) {
    const plan = makePlan({ seed, agents: 2 + (seed % 4), steps: 120, restarts: true, agentTasks: true });
    assert.deepEqual((await simulate(plan, () => createReference(options))).broken, [], `seed ${seed}`);
  }
});

test('E1 and E2 catch agents that answer each other without a limit', async () => {
  const rulesFor = async (agents, talk, broken) => {
    const plan = makePlan({ seed: 1, agents, steps: 0, talk });
    return [...new Set((await simulate(plan, () => createReference({ broken }))).broken.map((one) => `${one.rule} ${one.text.replace(/\d+/g, '_')}`))];
  };
  const answers = await rulesFor(2, 'answers', 'talkFlood');
  assert.ok(answers.includes('E1 agents that answer each other were still waking each other when the loop was cut off'), answers.join('\n'));
  // One pair over its limit, and a ring with no pair over it.
  const burst = await rulesFor(5, 'burst', 'flood');
  assert.deepEqual(burst, ['E2 a_ woke a_ _ times in _ ms by messages alone', 'E2 agents woke each other _ times in _ ms by messages alone']);
  // A scheduled run clears no count, whoever it is for.
  for (const agents of [2, 5]) assert.deepEqual(await rulesFor(agents, 'burst', 'timerIsPerson'), ['E2 a_ woke a_ _ times in _ ms by messages alone'], `${agents} agents`);
});

test('H1 catches held news that is lost because the scheduled turn that read it failed', async () => {
  for (let seed = 1; seed <= 10; seed += 1) {
    const plan = makePlan({ seed, agents: 2 + (seed % 4), steps: 0, talk: 'burst' });
    const { broken } = await simulate(plan, () => createReference({ broken: 'heldLost' }));
    assert.deepEqual([...new Set(broken.map((one) => one.rule))], ['H1'], `seed ${seed}`);
    assert.match(broken[0].text, /was lost with a turn that failed/);
  }
});

for (const [agents, taskLoop] of [[2, 'back'], [5, 'on']]) {
  test(`E1 and E2 catch ${agents} agents that make tasks for each other without a limit`, async () => {
    const plan = makePlan({ seed: 1, agents, steps: 0, taskLoop });
    const wrong = await simulate(plan, () => createReference({ broken: 'taskFlood' }));
    assert.deepEqual([...new Set(wrong.broken.map((one) => one.rule))].sort(), ['E1', 'E2']);
    // The report says which wakes it counted.
    for (const { wakes, text } of wrong.broken.filter((one) => one.rule === 'E2')) assert.equal(wakes.length, Number(text.match(/(\d+) times/)[1]));
    const right = await simulate(plan, () => createReference());
    assert.deepEqual(right.broken, []);
    // It did go round before it stopped.
    assert.ok(right.history.filter((call) => call.op === 'createTask').length > 5);
  });
}

test('E2 blames no agent for a reminder of a task whose own wake was kept back', async () => {
  const plan = makePlan({ seed: 1, agents: 2, steps: 0, taskLoop: 'back' });
  const { history, broken } = await simulate(plan, () => createReference({ reminds: true }));
  assert.deepEqual(broken, []);
  // The reminder did come, once the loop had stopped.
  const end = history.find((call) => call.op === 'loopEnd');
  assert.ok(end.args.quiet);
  assert.ok(history.some((call) => call.op === 'poll' && call.time > end.time && call.answer.events.some((event) => event.tasks.length)));
});

test('E2 counts an event for a new task unless its text says that no task in it is new', async () => {
  const plan = makePlan({ seed: 1, agents: 2, steps: 0, taskLoop: 'back' });
  const { limits } = createReference();
  const { history } = await simulate(plan, () => createReference({ broken: 'taskFlood' }));
  const e2With = (newTasks) => check(history.map((call) => (call.op !== 'poll' ? call : {
    ...call, answer: { ...call.answer, events: call.answer.events.map((event) => ({ ...event, newTasks: newTasks(event) })) },
  })), limits).filter((one) => one.rule === 'E2').length;
  assert.ok(e2With((event) => event.tasks) > 0);
  assert.equal(e2With(() => []), 0);
});

test('news that a task can start is kept back past the limit, and goes out once a person writes', async () => {
  for (const taken of [false, true]) {
    const server = createReference({ startsWithin: true, personClears: true, releases: true });
    await server.start({ agents: ['a0', 'a1'], seed: 1 });
    const call = (op, who, args = {}) => server.call(0, op, who, args);
    /** Everything the agent finds, and it is done with it. */
    const look = async (who) => {
      const { events } = await call('poll', who);
      for (const { event, delivery } of events) await call('ack', who, { event, delivery, checkpoint: false });
      return events;
    };
    const { task: first } = await call('createTask', 'person', { after: null, to: 'a0' });
    const { task: next } = await call('createTask', 'person', { after: first, to: 'a1' });
    for (let n = 0; n < 4; n += 1) {
      await call('post', 'a0', { to: 'a1', replyTo: null });
      assert.equal((await look('a1')).length, 1);
    }
    await call('claim', 'a0', { task: first, override: false });
    assert.deepEqual(await call('complete', 'a0', { task: first }), { ok: true, held: ['a1'] });
    assert.deepEqual(await look('a1'), []);
    if (taken) await call('claim', 'a1', { task: next, override: false });
    await call('post', 'person', { to: 'a1', replyTo: null });
    assert.deepEqual((await look('a1')).flatMap((event) => event.finished), taken ? [] : [{ task: next, after: first }]);
  }
});

// Chance alone rarely gets there, so every plan has arranged rounds for these two.
for (const [fault, rule, agentTasks] of [['staleHandBack', 'H4', false], ['makerToldDone', 'D3', true]]) {
  test(`${rule} notices the fault "${fault}" on every seed`, async () => {
    for (let seed = 1; seed <= 10; seed += 1) {
      const plan = makePlan({
        seed, agents: 2 + (seed % 4), steps: 100, agentTasks,
      });
      const { broken } = await simulate(plan, () => createReference({ broken: fault }));
      assert.ok(broken.some((one) => one.rule === rule), `seed ${seed}`);
    }
  });
}

test('the same seed gives the same history', async () => {
  const [one, two] = [await simulate(planFor(7), createReference), await simulate(planFor(7), createReference)];
  assert.deepEqual(one.history, two.history);
});

// Each entry is one way to get shared work wrong, the rule that must notice,
// and a short plan that shows it.
for (const { broken: fault, rule, plan } of saved) {
  test(`${rule} catches a server with the fault "${fault}"`, async () => {
    const wrong = await simulate(plan, () => createReference({ broken: fault }));
    assert.ok(wrong.broken.some((one) => one.rule === rule), JSON.stringify(wrong.broken));
    const right = await simulate(plan, () => createReference());
    assert.deepEqual(right.broken, []);
  });
}

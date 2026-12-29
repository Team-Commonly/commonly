const test = require('node:test');
const assert = require('node:assert/strict');
const {
  simulate, makePlan, createReference, check,
} = require('../src');
const saved = require('../seeds/reference.json');

const planFor = (seed) => makePlan({
  seed, agents: 2 + (seed % 4), steps: 120, restarts: true, alwaysAnswer: seed % 5 === 0,
});

test('a correct server breaks no rule', async () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const { broken } = await simulate(planFor(seed), () => createReference());
    assert.deepEqual(broken, [], `seed ${seed}`);
  }
});

test('a correct server breaks no rule when agents make tasks too', async () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const plan = makePlan({
      seed, agents: 2 + (seed % 4), steps: 120, agentTasks: true, taskLoop: [null, 'back', 'on'][seed % 3],
    });
    const { broken } = await simulate(plan, () => createReference());
    assert.deepEqual(broken, [], `seed ${seed}`);
  }
});

for (const [agents, taskLoop] of [[2, 'back'], [5, 'on']]) {
  test(`E1 and E2 catch ${agents} agents that make tasks for each other without a limit`, async () => {
    const plan = makePlan({ seed: 1, agents, steps: 0, taskLoop });
    const wrong = await simulate(plan, () => createReference({ broken: 'taskFlood' }));
    assert.deepEqual([...new Set(wrong.broken.map((one) => one.rule))].sort(), ['E1', 'E2']);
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

const test = require('node:test');
const assert = require('node:assert/strict');
const { simulate, makePlan, createReference } = require('../src');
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

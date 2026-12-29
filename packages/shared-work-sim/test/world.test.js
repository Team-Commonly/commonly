/**
 * What the simulated agents and the last phase of a run do, where a mistake of theirs
 * would hide a server's fault or blame a correct one.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  simulate, createReference, shrink,
} = require('../src');

const MINUTE = 60000;
const act = (who, op, more) => ({
  server: 0, delay: 0, who, op, pick: 0, to: 0, net: 'ok', ...more,
});
/** Each step is a minute after the last, and holds one act or more. */
const planOf = (...steps) => ({
  seed: 1, agents: 2, maxOpen: 5, alwaysAnswer: false, steps: steps.map((acts) => ({ wait: MINUTE, acts: [acts].flat() })),
});
const rules = (broken) => broken.map((one) => one.rule);

test('a task that its finisher put back is done again in the last phase', async () => {
  const plan = planOf(
    act('person', 'createTask', { to: 2 }),
    act(0, 'claim'),
    // It never hears that this worked. The other agent hears it.
    act(0, 'complete', { net: 'cut', pick: 1 }),
    act(1, 'claim'),
    act(0, 'release'),
  );
  const { history, broken } = await simulate(plan, () => createReference({ putsBack: true }));
  const states = history.filter((call) => call.op === 'board').map((call) => call.answer.tasks[0]?.state);
  assert.deepEqual(states.slice(2, 5), ['done', 'done', 'open']);
  assert.equal(states.at(-1), 'done');
  assert.deepEqual(broken, []);
});

test('an answer goes to the process that asked, also when another has taken its place', async () => {
  /** A look at the inbox is answered long after everything else in its step. */
  const slow = () => {
    const server = createReference();
    return {
      ...server,
      call: async (...args) => {
        const answer = await server.call(...args);
        if (args[1] === 'poll') for (let n = 0; n < 50; n += 1) await null;
        return answer;
      },
    };
  };
  const acksBeforeCalm = async (...more) => {
    const { history } = await simulate(planOf(act('person', 'post'), [act(0, 'poll'), ...more], act(0, 'ack'), act(0, 'late', { what: 'ack' })), slow);
    return history.slice(0, history.findIndex((call) => call.op === 'calm')).filter((call) => call.op === 'ack').map((call) => call.step);
  };
  assert.deepEqual(await acksBeforeCalm(), [2]);
  assert.deepEqual(await acksBeforeCalm(act(0, 'restart', { delay: 1 })), [3]);
});

test('the last phase waits as long as the server says that it may take', async () => {
  // The only look at this event was cut off.
  const plan = planOf({ op: 'schedule', server: 0, delay: 0, to: 0 }, act(0, 'poll', { net: 'cut', pick: 1 }));
  for (const minutes of [10, 60, 200]) {
    const redeliverMs = minutes * MINUTE;
    assert.deepEqual((await simulate(plan, () => createReference({ redeliverMs }))).broken, [], `${minutes} minutes`);
    assert.deepEqual(rules((await simulate(plan, () => createReference({ redeliverMs, broken: 'noRedelivery' }))).broken), ['H5'], `${minutes} minutes`);
  }
});

test('the shrinker may take the last act out of a step and keep its wait', async () => {
  const waited = (plan) => plan.steps.reduce((sum, step) => sum + step.wait, 0);
  const short = await shrink(planOf(act(0, 'look')), async (plan) => waited(plan) >= MINUTE);
  assert.deepEqual(short.steps, [{ wait: MINUTE, acts: [] }]);
});

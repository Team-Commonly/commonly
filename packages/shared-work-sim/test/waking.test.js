const test = require('node:test');
const assert = require('node:assert/strict');
const {
  makePlan, simulate, createReference, playScene, WAKING_RULES, WAKING_SCENES,
} = require('../src');

const MINUTE = 60 * 1000;
const play = (name, options, seed) => playScene(name, () => createReference({ waits: {}, ...options }), { seed });

// Each of these keeps rule 13, and none may be blamed.
const STRICT = { burst: { pair: 3, all: 8, ms: 5 * MINUTE }, slow: { pair: 9, all: 30 }, waitsMs: [6, 40, 70].map((one) => one * MINUTE) };
const CORRECT = [
  {}, { both: true }, { lateMs: MINUTE }, { fromRecords: true }, { rides: true }, { numbers: STRICT },
  { both: true, rides: true, lateMs: MINUTE }, { both: true, rides: true, fromRecords: true, numbers: STRICT },
];
const nameOf = (options) => Object.keys(options).join(', ') || 'plain';
for (const waits of CORRECT) {
  test(`a correct server keeps every promise about waking: ${nameOf(waits)}`, async () => {
    for (const name of WAKING_SCENES) {
      for (const seed of [1, 2, 3]) {
        const result = await play(name, { waits }, seed);
        // A scene that couldn't get to its point would pass for nothing.
        assert.equal(result.state, 'kept', `${name}, seed ${seed}: ${result.rule || ''} ${result.text}`);
      }
    }
  });
  test(`a server that holds wakes like that breaks no other rule: ${nameOf(waits)}`, async () => {
    let held = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const plan = makePlan({
        seed, agents: 2 + (seed % 4), steps: 120, restarts: seed % 3 > 0, alwaysAnswer: seed % 5 === 0, agentTasks: seed % 4 > 0,
      });
      const { broken, history } = await simulate(plan, () => createReference({ waits }));
      assert.deepEqual(broken, [], `seed ${seed}`);
      held += history.filter((call) => call.answer.held?.length).length;
    }
    assert.ok(held > 20, `only ${held} wakes were held`);
  });
}

// What it does wrong, and the promise that has to report it.
const BROKEN = {
  noPairLimit: ['W1', 'one agent can wake another without a limit'],
  noPodLimit: ['W1', 'there is no limit for the pod'],
  kindsApart: ['W1', 'messages, tasks and finished tasks are counted apart'],
  countThenSave: ['W1', 'two servers count, and then both send'],
  pairHoldsAll: ['W1', "one pair's wait holds everybody"],
  neverSent: ['W2', 'what is held never goes out'],
  lastOnly: ['W2', 'only the last of what is held goes out'],
  eachAlone: ['W2', 'what is held goes out as one wake each'],
  heldInMemory: ['W2', 'a restart loses what is held'],
  jobTwice: ['W2', 'two servers both send what is held'],
  overtakes: ['W2', 'something newer goes out while a wait is on'],
  roomOnly: ['W2', 'what is held goes out as soon as there is room, before its wait is over'],
  staysHeld: ['W2', 'when a wait is over it still holds what is over the slow limit'],
  dropsSettled: ['W2', 'news that a task is finished is dropped, because nobody has to do it any more'],
  podHoldsOne: ['W2', "the pod's limit holds only the pair that reached it"],
  sameWait: ['W3', 'every wait is as long as the first'],
  rowsApart: ['W3', 'each of its two limits begins with the first wait'],
  oneRow: ['W3', "one pair's waits make another pair's longer"],
  neverStops: ['W3', 'after the last wait there is another'],
  noLine: ['W3', "the pod isn't told that wakes stay held"],
  lineEachWait: ['W3', 'the pod is told of every wait'],
  noSlowPair: ['W4', 'one agent can wake another for ever, if it is slow'],
  noSlowPod: ['W4', 'all together can wake each other for ever, if they are slow'],
  personHeld: ['W5', 'a wake that a person causes is held too'],
  clearsTarget: ['W5', 'a person clears only what is held for the agent they write to'],
  clearsNothing: ['W5', 'a person clears nothing'],
  keepsWaits: ['W5', 'the next wait is long, although a person has acted'],
  clearsLater: ['W5', 'the server stops after a person has acted, and what was held stays held'],
  taskUnsaid: ['W5', "a person's new task wakes nobody, and the answer doesn't say so"],
  assignUnsaid: ['W5', "a task that a person gives to an agent wakes nobody, and the answer doesn't say so"],
  privateOnlyThere: ['W5', 'a private chat of two agents starts over only when somebody writes in it'],
  ownIsSlow: ['W6', "wakes for a person's tasks count since a person last acted"],
  ownWaits: ['W6', "the first wake for a person's task waits like any other"],
  ownSitsOut: ['W6', "the first wake for a person's task sits out a wait that is on"],
  timerIsPerson: ['W7', 'a scheduled run clears the counts'],
  reminderWakes: ['W7', 'a reminder brings back a wake that is held'],
  sendsFinished: ['W8', 'a wake for a finished task still goes out'],
};
for (const [broken, [rule, says]] of Object.entries(BROKEN)) {
  test(`${rule} notices when ${says}`, async (t) => {
    const found = [];
    for (const name of WAKING_SCENES) {
      const result = await play(name, { broken }, 1);
      if (result.state === 'broken') found.push(`${result.rule} in "${name}": ${result.text}`);
    }
    found.forEach((one) => t.diagnostic(one));
    assert.ok(found.some((one) => one.startsWith(rule)), `${broken} was reported as ${JSON.stringify(found, null, 2)}`);
  });
}
test('every promise about waking has a fault of its own', () => {
  assert.deepEqual([...new Set(Object.values(BROKEN).map(([rule]) => rule))].sort(), Object.keys(WAKING_RULES));
});

test("what a server doesn't offer is not tested, and not passed", async () => {
  const without = (change) => () => {
    const server = createReference({ waits: {} });
    return { ...server, ...change(server) };
  };
  const cases = [
    ['one agent wakes another slowly, for hours', ({ limits }) => ({ limits: { ...limits, slow: undefined } }), /doesn't state how often/],
    ['one agent wakes another too often, with messages', ({ limits }) => ({ limits: { ...limits, waitsMs: undefined } }), /doesn't state its limits/],
    ['a person gives a task to an agent that others may not wake now', () => ({ offers: [] }), /can't give a task/],
    ['a private chat of two agents, and an owner writes to their own agent elsewhere', () => ({ offers: [] }), /no private chat/],
  ];
  for (const [name, change, why] of cases) {
    const { state, text } = await playScene(name, without(change));
    assert.equal(state, 'not tested', name);
    assert.match(text, why);
  }
});

test("an agent that can't be woken for a person's task is no fault, if the answer says so", async () => {
  // As if every agent ran on its owner's own login.
  const adapter = () => {
    const server = createReference({ waits: {} });
    const call = async (at, op, who, args) => {
      if (op !== 'createTask' || who !== 'person' || !args.to) return server.call(at, op, who, args);
      return { ...await server.call(at, op, who, { ...args, to: null }), refused: [args.to] };
    };
    return { ...server, call };
  };
  assert.equal((await playScene('a person makes a task for an agent', adapter)).state, 'kept');
  const { state, text } = await playScene('a person makes thirty tasks at once', adapter);
  assert.equal(state, 'not tested');
  assert.match(text, /doesn't wake its agent, also when nothing is held/);
});

test('a server that only keeps what is over its limit for the next turn is told so', async () => {
  // The plain reference has a short limit and no waits. It is held to these numbers.
  const adapter = () => {
    const server = createReference();
    return { ...server, limits: { ...server.limits, slow: { pair: 20, all: 60 }, waitsMs: [5 * MINUTE, 10 * MINUTE], soonMs: 2 * MINUTE } };
  };
  const { state, rule, text } = await playScene('one agent wakes another too often, with messages', adapter);
  assert.deepEqual([state, rule], ['broken', 'W2'], text);
  assert.match(text, /was held, and hadn't come/);
});

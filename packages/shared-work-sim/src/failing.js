/**
 * Rule 23 of the shared-work contract, "An agent that keeps failing says so": a
 * small world of its own, in which agents run on a schedule, their runs fail for a
 * while, and people and other agents write to them. `checkFailing` reads what the
 * server did. RULES.md says what F1 to F5 promise.
 *
 * A server adapter has `limits` (the numbers it states) and:
 *
 *   start({ agents, run, check })  agents is [{ id, owner, service, everyMs }]; `service`
 *                              is the model service its runs go through, and without
 *                              everyMs it has no schedule. An agent that nobody owns, such as
 *                              one that the server ships itself, has owner null
 *   advanceTime(ms)            moves the server's clock; nothing else moves it
 *   tick()                     its periodic work, until nothing is in flight
 *   write({ from, to, kind })  a message that names this agent, or a task that it is given;
 *                              `from` is an agent or 'person'. Answers its id
 *   told()                     all it has said so far, oldest first:
 *                              { to: 'owner', agents, says }, with `owner` if it isn't the
 *                              owner of the first one; { to: 'admins', agents, says } for agents
 *                              that nobody owns; { to: 'admins', cause, service, says } for an
 *                              outage, with the `cause` as the run gave it. `says` is 'failing'
 *                              or 'working'. { to: 'person', id } or { to: 'task', id } says that
 *                              the run for this message or task failed; `ids` if for several
 *
 * The server calls `run(agent, { scheduled, wrote, failed })` for each run it starts:
 * `wrote` are the ids of the messages and tasks the run is about, and `failed` those
 * of this agent's own that it is told have failed. A scheduled run may also be about
 * messages. `write` may start a run before it answers, and no two ids are the same. The answer is { ok: true },
 * { ok: false, cause }, or { silent: true }: a program on somebody's own computer
 * that never reports back. `check(service)` is a cheap try of the server's own, which
 * wakes nobody. It stands for one that goes the same way a run does, with the same key
 * and model, and gets a real answer: { ok: true } or { ok: false, cause }. It can work
 * while runs still fail. A check that goes another way, such as a health page, isn't
 * reported here, and counts for nothing.
 *
 * limits: failures (in a row), waitsMs (a list; the last one stays), outage ({ agents,
 * ms }: so many agents, with one cause, in this time), outageLastsMs (until the owners
 * are told of one too), retryMs (in an outage it tries the service again at least this often),
 * backMs (how long after a run or a check that works the last agent is back on its schedule), soonMs (how
 * soon it does what it owes, a notice as well as a run; within it, what it says may be out of date), skipsQuiet (whether it skips a scheduled run when nothing
 * has changed since the agent's last run that worked).
 * giveUpMs, if given, is how long after the last failure it says that it gave up; else soonMs.
 * A cause that begins with 'own' is one that the owner can mend.
 */
const { createRandom } = require('./random');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TURN = 15 * MINUTE;

/** Plain data, so that a failing plan can be read and cut down. */
function makeFailingPlan({ seed, hours = 96 }) {
  const random = createRandom(seed);
  const size = 4 + random.int(3);
  const agents = Array.from({ length: size }, (_, n) => ({
    id: `a${n}`, owner: `o${random.int(size)}`, service: random.chance(0.8) ? 'm1' : 'm2', everyMs: Number(random.pick({ [30 * MINUTE]: 5, [HOUR]: 3, 0: 2 })), ...(n && random.chance(0.2) ? { remote: true, everyMs: 0 } : {}),
  }));
  // Drawn apart from the rest, so that the other choices of a seed stay as they were.
  const unowned = createRandom(seed + 104729);
  for (const one of agents) if (unowned.chance(0.2) && !one.remote) one.owner = null;
  const turns = (hours * HOUR) / TURN;
  const trouble = [];
  // Trouble of one agent's own, and then one that all agents on a service have, short or
  // long: the service is down, or each has a key that its owner has to mend.
  for (const { id } of agents) {
    if (random.chance(0.6)) {
      const from = random.int(turns);
      trouble.push({ agents: [id], cause: random.chance(0.5) ? `own-${id}` : `odd-${id}`, from, to: from + 4 + random.int(160) });
    }
  }
  const from = random.int(turns / 2);
  const down = random.chance(0.75);
  const hit = agents.filter((one) => one.service === 'm1').map((one) => one.id);
  trouble.unshift({ agents: hit, cause: down ? 'down' : 'own-key', ...(down ? { service: 'm1' } : {}), from, to: from + (random.chance(0.5) ? 4 + random.int(60) : 110 + random.int(60)) });
  // A check may get a good answer while every run still fails.
  if (down && createRandom(seed + 7919).chance(0.4)) trouble[0].checksWork = true;
  // And the service may work for a moment in between, so that the outage is over and comes back.
  const flicker = createRandom(seed + 32452843);
  const long = trouble[0].to - from;
  if (down && long > 12 && flicker.chance(0.5)) {
    const at = from + 6 + flicker.int(long - 10);
    trouble[0].pause = { from: at, to: at + 1 + flicker.int(4) };
  }
  const steps = Array.from({ length: turns }, () => ({
    writes: Array.from({ length: random.chance(0.12) ? 1 + random.int(2) : 0 }, () => {
      const to = random.int(size);
      const by = random.int(size);
      return { from: random.chance(0.5) || by === to ? 'person' : `a${by}`, to: `a${to}`, kind: random.chance(0.6) ? 'message' : 'task' };
    }),
    // A run now and then fails by itself.
    slips: agents.filter(() => random.chance(0.04)).map((one) => one.id),
  }));
  // Somebody keeps writing to an agent that keeps failing. Drawn apart too.
  const keen = createRandom(seed + 15485863);
  const stuck = trouble[keen.int(trouble.length)];
  // No agent may use the service that is down, and then nobody is stuck.
  for (let n = 0, turn = stuck.from + 8 + keen.int(12); stuck.agents.length && keen.chance(0.8) && n < 6; n += 1, turn += 1 + keen.int(3)) {
    steps[turn]?.writes.push({ from: 'person', to: stuck.agents[0], kind: 'message' });
  }
  return { seed, agents, trouble, steps };
}

async function runFailingPlan(plan, server) {
  const history = [];
  let turn = 0;
  let heard = 0;
  const note = (entry) => { history.push(Object.assign(entry, { turn, time: turn * TURN })); return entry; };
  const quiet = () => turn >= plan.steps.length;
  const lasts = ({ from, to, pause }) => !quiet() && from <= turn && turn < to && !(pause && pause.from <= turn && turn < pause.to);
  const resultOf = (id) => {
    const why = plan.trouble.find((one) => one.agents.includes(id) && lasts(one));
    const remote = plan.agents.find((one) => one.id === id).remote;
    if (why) return remote && why.from % 2 ? { silent: true } : { ok: false, cause: why.cause };
    return !quiet() && plan.steps[turn].slips.includes(id) ? { ok: false, cause: 'timeout' } : { ok: true };
  };
  const check = async (service) => {
    const why = plan.trouble.find((one) => one.service === service && !one.checksWork && lasts(one));
    const result = why ? { ok: false, cause: why.cause } : { ok: true };
    note({ op: 'check', service, result });
    return result;
  };
  const listen = async () => {
    const all = await server.told();
    for (const one of all.slice(heard)) note({ ...one, op: 'told' });
    heard = all.length;
  };
  await server.start({
    check,
    agents: plan.agents.map(({ id, owner, service, everyMs }) => ({ id, owner, service, everyMs })),
    run: async (agent, { scheduled = false, wrote = [], failed = [] }) => {
      const result = resultOf(agent);
      note({ op: 'run', agent, scheduled, wrote: [...wrote], failed: [...failed], result });
      return result;
    },
  });
  try {
    // At the end nothing fails any more, and a person writes to every agent.
    for (; turn < plan.steps.length + 100; turn += 1) {
      if (turn) await server.advanceTime(TURN);
      await server.tick();
      const writes = quiet() ? plan.agents.filter(() => turn === plan.steps.length + 90).map(({ id }) => ({ from: 'person', to: id, kind: 'message' })) : plan.steps[turn].writes;
      for (const write of writes) {
        // Noted first: the run may start before the answer is here.
        const entry = note({ ...write, op: 'write' });
        entry.id = await server.write(write);
      }
      await listen();
    }
  } finally {
    await server.stop?.();
  }
  return history;
}

module.exports = { makeFailingPlan, runFailingPlan, TURN };

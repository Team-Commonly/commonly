/**
 * The world: a clock, a network that fails, people, and 2 to 5 agents that each
 * belong to a different owner. It drives any server through the interface below
 * and writes down every call. It makes no judgement; rules.js reads the history.
 *
 * A server adapter has `limits` (the numbers it promises, see rules.js) and:
 *
 *   start({ agents, seed })    agents is ['a0', 'a1', ...]
 *   stop()
 *   advanceTime(ms)            moves the server's clock; nothing else moves it
 *   settle()                   resolves once the server has no work in flight
 *   call(server, op, who, args)
 *
 * `server` is 0 or 1: two instances over one store. `who` is an agent, or
 * 'person'. The ops and what they answer (always with `ok`; when it is false,
 * `reason`, and `heldBy` when another agent holds the task):
 *
 *   createTask { after, to, source, title }  { task, held }
 *   claim      { task, override }        { until, claimedAt }, in ms of the clock
 *   note       { task }                  { held }   progress on a task
 *   release    { task }              the task is open again
 *   block      { task }              the task can't go on; anyone may claim it
 *   setNotes   { task }              replaces what the task says came out of it
 *   complete   { task }
 *   board      {}                        { tasks: [{ task, state, holder, until, notesBy }] }
 *   poll       {}                        { events: [{ event, delivery, handoffs, finished,
 *                                                     settled, tasks, newTasks, news }] }
 *   renew      { deliveries }            { renewed: [event] }
 *   ack        { event, delivery, checkpoint }
 *   handBack   { deliveries }            { returned: [event] }
 *   post       { to, replyTo }           { message, reached, held, refused }
 *   schedule   { to }                    the server's own timer wakes an agent
 *   tick                                 one pass of the server's periodic work
 *   restartServer                        kills what that server is doing; its open
 *                                        calls answer { ok: false, unknown: true }
 *
 * A create may name the source it comes from and a title. When the same create comes
 * again the server may answer with the first task. An adapter may leave both out.
 * A poll hands over everything that waits for the agent. On the board `state` is open,
 * claimed, blocked or done, and the adapter translates its server's own words.
 * `deliveries` is [{ event, delivery }]. An event's `handoffs` are the messages
 * it hands to this agent; `finished` is [{ task, after }], "your task `task` can
 * start, because `after` is done". `settled` is [{ task, state }], "the task you
 * made is now `state`": done, blocked or open. `tasks` are the ids of all tasks
 * its text names, and `newTasks` those it says were just made; it is left out
 * when the text can't tell. `news`, which may be left out, is any other news in the
 * text, each in words that stay the same when it comes again. `held`, in the answer to createTask, complete, release or
 * block, lists the agents that this change should wake but doesn't wake yet.
 * A server that fails, and doesn't refuse, answers { ok: false, reason: 'error',
 * detail }, and one that asks the agent to send the same request again answers
 * with the reason 'busy'.
 *
 * In the history, `heard: false` marks an answer the agent never got, and calls
 * with the same `request` are one request that was sent more than once. `request`
 * is when it was first sent, on the same scale as `start`.
 */
const { createRandom } = require('./random');

const MINUTE = 60 * 1000;
const WAITS = {
  0: 30, 10000: 20, 60000: 22, 240000: 12, 660000: 8, 1500000: 4, 1860000: 3, 7500000: 1,
};
/**
 * lostAnswer   it landed, nothing came back, and the agent tries again at once or gives up
 * lostRequest  it never landed, and the agent does nothing about it
 * cut          the connection broke: it landed or it didn't, the agent can't tell,
 *              and it sends the same request again some time later ('retry')
 * twice        two copies land together, one on each server
 * twiceSame    two copies land together on one server
 */
const NETWORK = {
  ok: 66, lostAnswer: 8, lostRequest: 5, cut: 8, twice: 7, twiceSame: 6,
};
const AGENT_OPS = {
  poll: 20, claim: 22, renew: 14, note: 5, complete: 14, release: 5, block: 2, setNotes: 3, ack: 9,
  handBack: 3, post: 8, answer: 4, restart: 4, late: 5, retry: 8, sleep: 5, look: 3,
};
/** Added when agents make tasks: for each other, and closing one they made that another may hold. */
const TASK_OPS = { createTask: 10, closeOwn: 3 };
/** What a computer that slept does from memory before it looks at anything new. */
const ON_WAKE = {
  complete: 5, release: 4, block: 2, setNotes: 2, note: 3, renew: 3, reclaim: 3, ack: 2, handBack: 1,
};
const SLEEPS = { [12 * MINUTE]: 1, [31 * MINUTE]: 4, [45 * MINUTE]: 3, [125 * MINUTE]: 1 };
/** What an agent whose hold ran out still sends, just as another agent claims the task. */
const LATE_OPS = {
  complete: 5, claim: 4, release: 3, setNotes: 2, block: 1, note: 1,
};
/** A server restart is aimed at one of these: its call starts with the restart. */
const HIT_BY_RESTART = { claim: 1, complete: 1, renew: 1, ack: 1, poll: 1 };

/**
 * A plan is plain data: a seed and a list of steps. A step waits, then runs its
 * acts at the same time. An act that makes no sense when its turn comes (an ack
 * with nothing to ack) does nothing, so steps can be cut out of a failing plan.
 *
 * `agentTasks` lets agents make tasks too. `taskLoop` adds a stretch after the
 * steps in which every agent that is woken for a new task makes another one, for
 * the agent that made it ('back') or for the next agent ('on'). A reminder of an
 * old task isn't such a wake. `talk` adds one of
 * messages: every agent answers every message ('answers'), or, with no answers, one
 * agent writes to another again and again, a turn that may have read what was kept
 * back for that one fails, and later all write in a ring ('burst').
 */
function makePlan({
  seed, agents, steps, restarts = false, alwaysAnswer = false, posts = true,
  agentTasks = false, taskLoop = null, talk = null,
}) {
  const random = createRandom(seed);
  const meetings = createRandom(seed + 7919);
  const scenes = createRandom(seed + 104729);
  const returns = createRandom(seed + 15485863);
  const agentOps = agentTasks ? { ...AGENT_OPS, ...TASK_OPS } : AGENT_OPS;
  // Fewer open tasks make the agents compete for the same one.
  const maxOpen = 1 + random.int(8);
  const list = [];
  for (let n = 0; n < steps; n += 1) {
    const acts = [];
    const size = Number(random.pick({ 1: 45, 2: 30, 3: 15, 4: 10 }));
    for (let k = 0; k < size; k += 1) {
      const act = { server: random.int(2), delay: random.int(4) };
      const kind = random.pick({ agent: 82, person: 10, tick: 7, schedule: posts ? 2 : 0, restartServer: restarts ? 3 : 0 });
      if (kind === 'person') {
        Object.assign(act, { who: 'person', op: random.chance(posts ? 0.7 : 1) ? 'createTask' : 'post', pick: random.int(1000), to: random.int(1000) });
      } else if (kind === 'agent') {
        Object.assign(act, {
          who: random.int(agents), op: random.pick(agentOps), pick: random.int(1000), net: random.pick(NETWORK),
        });
        if (act.op === 'claim' && random.chance(0.15)) act.override = true;
        if (act.op === 'ack' && random.chance(0.5)) act.checkpoint = true;
        if (act.op === 'post' || act.op === 'createTask') act.to = random.int(1000);
        if (act.op === 'sleep') {
          act.ms = Number(random.pick(SLEEPS));
          act.onWake = Array.from({ length: 1 + random.int(4) }, () => ({
            op: random.pick(ON_WAKE), pick: random.int(1000), net: random.pick(NETWORK), checkpoint: random.chance(0.5),
          }));
        }
        if (!posts && (act.op === 'post' || act.op === 'answer')) act.op = 'poll';
      } else {
        act.op = kind;
        if (kind === 'schedule') act.to = random.int(1000);
        if (kind === 'restartServer') {
          act.delay = 0;
          acts.push({
            server: act.server, delay: 0, who: random.int(agents), op: random.pick(HIT_BY_RESTART), pick: random.int(1000), net: 'ok',
          });
        }
      }
      acts.push(act);
    }
    list.push({ wait: Number(random.pick(WAITS)), acts });
    // Chance alone rarely brings these two together: a hold that ran out, and in
    // the same moment its old holder's last write and another agent's claim.
    if (n % 8 === 7) {
      const who = meetings.int(agents);
      const pick = meetings.int(1000);
      list.push({ wait: 60000, acts: [{ server: meetings.int(2), delay: 0, who, op: 'claim', pick, net: 'ok' }] }, {
        wait: 31 * MINUTE,
        acts: [{
          server: meetings.int(2), delay: 0, who, op: 'meet', late: meetings.pick(LATE_OPS), with: meetings.int(1000),
          delays: [meetings.int(4), meetings.int(4)], net: 'ok',
        }],
      });
    }
    // Nor does chance often keep one turn renewing for longer than a claim may last.
    if (posts && n % 40 === 20) {
      const who = meetings.int(agents);
      const act = (op, more) => ({ server: meetings.int(2), delay: 0, who, op, pick: meetings.int(1000), net: 'ok', ...more });
      list.push(
        { wait: 60000, acts: [act('createTask', { who: 'person', to: 1000 }), act('post', { who: 'person', to: who })] },
        { wait: 0, acts: [act('poll')] },
        // It may say early that it has read everything, and work on.
        ...(meetings.chance(0.5) ? [{ wait: 0, acts: [act('checkpointAll')] }] : []),
        { wait: 0, acts: [act('claim')] },
        ...Array.from({ length: 5 }, () => ({ wait: 29 * MINUTE, acts: [act('renew')] })),
      );
    }
    const scene = (who, op, more) => ({ server: scenes.int(2), delay: 0, who, op, pick: scenes.int(1000), net: 'ok', ...more });
    // A replaced process hands back what its successor has since been given.
    if (posts && n % 40 === 5) {
      const who = scenes.int(agents);
      list.push(
        { wait: 60000, acts: [scene('person', 'post', { to: who })] },
        { wait: 0, acts: [scene(who, 'poll')] },
        { wait: 0, acts: [scene(who, 'restart')] },
        { wait: 11 * MINUTE, acts: [scene('server', 'tick')] },
        { wait: 60000, acts: [scene(who, 'poll')] },
        { wait: 60000, acts: [scene(who, 'late', { what: 'handBack' })] },
      );
    }
    // More comes from the same person while an event that went back waits.
    if (posts && n % 40 === 33) {
      const who = returns.int(agents);
      for (const [by, op] of [['person', 'post'], [who, 'poll'], [who, 'handBack'], ['person', 'post'], [who, 'poll']]) {
        list.push({
          wait: 20000,
          acts: [{
            server: returns.int(2), delay: 0, who: by, op, pick: returns.int(1000), net: 'ok', ...(op === 'post' ? { to: who } : {}),
          }],
        });
      }
    }
    // An agent gives up another's task, and the maker looks before anyone takes it.
    if (agentTasks && n % 20 === 12) {
      const maker = scenes.int(agents);
      const who = (maker + 1 + scenes.int(agents - 1)) % agents;
      list.push(
        { wait: 60000, acts: [scene(maker, 'createTask', { pick: 0, to: 0, anyway: true })] },
        { wait: 60000, acts: [scene(who, 'giveUp', { from: maker, what: scenes.chance(0.5) ? 'release' : 'block' })] },
        { wait: 60000, acts: [scene(maker, 'poll')] },
      );
    }
  }
  return {
    seed, agents, alwaysAnswer, posts, maxOpen, ...(restarts ? { restarts } : {}), ...(taskLoop ? { taskLoop } : {}), ...(talk ? { talk } : {}), steps: list,
  };
}

/**
 * What one process remembers: the deliveries and tasks it has in hand, the tasks
 * it was told are done, and the requests it sent and never got an answer to.
 */
const newMemory = () => ({
  events: new Map(), handoffs: [], tasks: new Set(), done: new Set(), unsure: [],
});

async function runPlan(plan, server) {
  const agents = Array.from({ length: plan.agents }, (_, n) => ({
    // `now` is what its process remembers, and `old` what a process that was replaced
    // still does: it may act late. An answer goes to the one that asked.
    id: `a${n}`, now: newMemory(), old: newMemory(), asleepUntil: 0, onWake: [],
  }));
  const history = [];
  const tasks = [];
  let time = 0;
  let step = 0;
  let sequence = 0;
  let faults = true;

  const record = async (at, op, who, args, heard = true, request = undefined) => {
    const entry = { step, time, server: at, op, who, args, start: sequence += 1 };
    if (!heard) entry.heard = false;
    if (request) entry.request = request;
    entry.answer = await server.call(at, op, who, args);
    entry.end = sequence += 1;
    history.push(entry);
    // The board shows a task to everyone, even if its maker never got the answer.
    if (op === 'createTask' && entry.answer.ok && !tasks.some((one) => one.id === entry.answer.task)) tasks.push({ id: entry.answer.task, by: who, to: args.to });
    return entry.answer;
  };
  const gotAnswer = (answer) => !answer.unknown && !['error', 'busy'].includes(answer.reason);

  /**
   * One call over a network that may lose it. `hear` is what the agent does with
   * the answer, and runs only if the answer reaches it.
   */
  const send = async (act, op, agent, memory, args, hear, request = sequence += 1) => {
    const net = faults ? act.net : 'ok';
    const again = () => memory.unsure.push({ op, args, hear, request });
    const ask = async (at) => {
      const answer = await record(at, op, agent.id, args, true, request);
      if (gotAnswer(answer)) hear(answer); else again();
    };
    if (net === 'lostRequest') return;
    if (net === 'cut') {
      if (act.pick % 2) await record(act.server, op, agent.id, args, false, request);
      again();
    } else if (net === 'lostAnswer') {
      await record(act.server, op, agent.id, args, false, request);
      if (act.pick % 3) await ask(1 - act.server);
    } else if (net === 'twice' || net === 'twiceSame') {
      const copy = record(net === 'twice' ? 1 - act.server : act.server, op, agent.id, args, false, request);
      await ask(act.server);
      await copy;
    } else {
      await ask(act.server);
    }
  };

  const heldBy = (memory) => [...memory.events].map(([event, delivery]) => ({ event, delivery }));
  const pickFrom = (list, act) => list[act.pick % list.length];
  const isDone = (memory, id) => {
    memory.done.add(id);
    memory.tasks.delete(id);
    tasks.find((one) => one.id === id).known = true;
  };

  const tooManyOpen = () => tasks.filter((task) => !task.known).length >= plan.maxOpen;
  const waitsOn = (act) => (tasks.length && act.pick % 3 ? tasks[tasks.length - 1 - (act.pick % Math.min(3, tasks.length))].id : null);

  const agentOps = {
    async createTask(agent, act, memory = agent.now) {
      if (tooManyOpen() && !act.anyway) return;
      const others = agents.filter((one) => one !== agent);
      const to = act.to % 6 ? pickFrom(others, { pick: act.to }).id : null;
      // Some come from a source, which can lead to more than one task. A create that is
      // sent again is the same one, with the same title.
      const from = act.pick % 2 ? { source: `s${act.pick % 5}`, title: `errand ${sequence}` } : {};
      await send(act, 'createTask', agent, memory, { after: waitsOn(act), to, ...from }, () => {});
    },
    /** Closes a task it made, whoever holds it. */
    async closeOwn(agent, act, memory = agent.now) {
      const own = tasks.filter((task) => task.by === agent.id && !memory.done.has(task.id));
      if (!own.length) return;
      const task = pickFrom(own, act).id;
      await send(act, 'complete', agent, memory, { task }, (answer) => {
        if (answer.ok || answer.reason === 'done') isDone(memory, task);
      });
    },
    async poll(agent, act, memory = agent.now) {
      await send(act, 'poll', agent, memory, {}, (answer) => {
        for (const event of answer.events || []) {
          memory.events.set(event.event, event.delivery);
          memory.handoffs.push(...event.handoffs);
        }
      });
    },
    async renew(agent, act, memory = agent.now) {
      const deliveries = heldBy(memory);
      if (deliveries.length) await send(act, 'renew', agent, memory, { deliveries }, () => {});
    },
    async claim(agent, act, memory = agent.now, only = null) {
      // Mostly work that is still open, sometimes a task it doesn't know is done.
      const open = tasks.filter((task) => !memory.done.has(task.id) && (!task.known || act.pick % 5 === 0));
      if (!open.length) return;
      const id = only || pickFrom(open, act).id;
      await send(act, 'claim', agent, memory, { task: id, override: Boolean(act.override) }, (answer) => {
        if (answer.ok) memory.tasks.add(id);
        else if (answer.reason === 'done') isDone(memory, id);
        else memory.tasks.delete(id);
      });
    },
    /** Claims a task it believes it has, as a turn does to keep it. */
    async reclaim(agent, act, memory = agent.now) {
      if (memory.tasks.size) await agentOps.claim(agent, act, memory, pickFrom([...memory.tasks], act));
    },
    async note(agent, act, memory = agent.now) {
      if (!memory.tasks.size) return;
      const task = pickFrom([...memory.tasks], act);
      // Told it no longer holds the task, the agent stops working on it.
      await send(act, 'note', agent, memory, { task }, (answer) => { if (!answer.held) memory.tasks.delete(task); });
    },
    async complete(agent, act, memory = agent.now) {
      if (!memory.tasks.size) return;
      const task = pickFrom([...memory.tasks], act);
      await send(act, 'complete', agent, memory, { task }, (answer) => {
        memory.tasks.delete(task);
        if (answer.ok || answer.reason === 'done') isDone(memory, task);
      });
    },
    async release(agent, act, memory = agent.now) {
      if (!memory.tasks.size) return;
      const task = pickFrom([...memory.tasks], act);
      await send(act, 'release', agent, memory, { task }, () => { memory.tasks.delete(task); });
    },
    async block(agent, act, memory = agent.now) {
      if (!memory.tasks.size) return;
      const task = pickFrom([...memory.tasks], act);
      await send(act, 'block', agent, memory, { task }, () => { memory.tasks.delete(task); });
    },
    /** Claims the last task that `from` made, and releases or blocks it at once. */
    async giveUp(agent, act, memory = agent.now) {
      const task = tasks.filter((one) => one.by === agents[act.from % agents.length].id && !one.known).at(-1);
      if (!task || task.by === agent.id) return;
      await agentOps.claim(agent, act, memory, task.id);
      const pick = [...memory.tasks].indexOf(task.id);
      if (pick >= 0) await agentOps[act.what](agent, { ...act, pick }, memory);
    },
    async setNotes(agent, act, memory = agent.now) {
      if (!memory.tasks.size) return;
      const task = pickFrom([...memory.tasks], act);
      await send(act, 'setNotes', agent, memory, { task }, (answer) => { if (!answer.ok) memory.tasks.delete(task); });
    },
    async ack(agent, act, memory = agent.now) {
      const held = heldBy(memory);
      if (!held.length) return;
      const one = pickFrom(held, act);
      await send(act, 'ack', agent, memory, { ...one, checkpoint: Boolean(act.checkpoint) }, () => {
        // A turn that has checkpointed an event keeps renewing it until it ends.
        if (!act.checkpoint && memory.events.get(one.event) === one.delivery) memory.events.delete(one.event);
      });
    },
    async checkpointAll(agent, act, memory = agent.now) {
      for (const one of heldBy(memory)) await send(act, 'ack', agent, memory, { ...one, checkpoint: true }, () => {});
    },
    async handBack(agent, act, memory = agent.now) {
      const deliveries = heldBy(memory);
      if (!deliveries.length) return;
      memory.events.clear();
      await send(act, 'handBack', agent, memory, { deliveries }, () => {});
    },
    async post(agent, act, memory = agent.now) {
      const others = agents.filter((one) => one !== agent);
      await send(act, 'post', agent, memory, { to: pickFrom(others, { pick: act.to }).id, replyTo: null }, () => {});
    },
    async answer(agent, act, memory = agent.now) {
      const handoff = memory.handoffs.shift();
      if (!handoff || handoff.from === 'person') return;
      await send(act, 'post', agent, memory, { to: handoff.from, replyTo: handoff.message }, () => {});
    },
    /** Sends again a request that got no answer, after whatever has happened since. */
    async retry(agent, act, memory = agent.now) {
      if (!memory.unsure.length) return;
      const [one] = memory.unsure.splice(act.pick % memory.unsure.length, 1);
      await send(act, one.op, agent, memory, one.args, one.hear, one.request);
    },
    /** Looks at the board while others are writing to it. */
    async look(agent, act) {
      await record(act.server, 'board', agent.id, {});
    },
    /** Its hold ran out: it still writes, while another agent claims the task. */
    async meet(agent, act, memory = agent.now) {
      if (!memory.tasks.size) return;
      const other = pickFrom(agents.filter((one) => one !== agent), { pick: act.with });
      const last = { ...act, pick: memory.tasks.size - 1 };
      const id = [...memory.tasks].at(-1);
      const after = async (turns, work) => {
        for (let n = 0; n < turns; n += 1) await null;
        await work();
      };
      await Promise.all([
        after(act.delays[0], () => agentOps[act.late](agent, last, memory, id)),
        after(act.delays[1], () => agentOps.claim(other, { ...act, server: 1 - act.server }, other.now, id)),
      ]);
    },
    /** The process dies and a new one starts with nothing. The old one may still be running. */
    async restart(agent) {
      agent.old = agent.now;
      agent.now = newMemory();
    },
    /** The replaced process, or a turn that ran far too long, finishes its last act. */
    async late(agent, act) {
      const op = act.what || ['complete', 'ack', 'renew', 'note', 'release', 'reclaim', 'block', 'setNotes'][act.pick % 8];
      await agentOps[op](agent, act, agent.old);
    },
    /**
     * The computer sleeps with work in hand. When it wakes it carries on from
     * memory, before it polls: that is `onWake`, in order.
     */
    async sleep(agent, act) {
      if (!agent.now.tasks.size && !agent.now.events.size) return;
      agent.asleepUntil = time + act.ms;
      agent.onWake = act.onWake;
    },
  };
  const wakeUp = async (agent, act) => {
    const { onWake } = agent;
    agent.onWake = [];
    for (const one of onWake) await agentOps[one.op](agent, { ...one, server: act.server });
  };

  const perform = async (act) => {
    for (let n = 0; n < act.delay; n += 1) await null;
    if (act.op === 'tick') { await record(act.server, 'tick', 'server', {}); return; }
    if (act.op === 'restartServer') { await record(act.server, 'restartServer', 'server', {}); return; }
    if (act.op === 'schedule') {
      await record(act.server, 'schedule', 'server', { to: agents[act.to % agents.length].id });
      return;
    }
    if (act.who !== 'person') {
      const agent = agents[act.who % agents.length];
      if (time < agent.asleepUntil) return;
      if (agent.onWake.length) await wakeUp(agent, act);
      else await agentOps[act.op](agent, act);
      return;
    }
    const to = act.to % (agents.length + 1);
    if (act.op === 'post') {
      await record(act.server, 'post', 'person', { to: agents[act.to % agents.length].id, replyTo: null });
      return;
    }
    if (tooManyOpen()) return;
    await record(act.server, 'createTask', 'person', { after: waitsOn(act), to: agents[to]?.id || null });
  };

  const runStep = async (wait, work) => {
    time += wait;
    await server.advanceTime(wait);
    await work();
    await server.settle();
    // What anyone looking at the board sees once the step is over.
    await record(0, 'board', 'person', {});
    step += 1;
  };

  /**
   * Agents that make tasks for each other, in short turns, with nobody else
   * writing. It ends once no agent has been woken for a while.
   */
  // Long enough for a chain, one late reminder and the quiet after each.
  const LOOP = { turn: 20000, quiet: 12, most: 40 };
  const runTaskLoop = async () => {
    faults = false;
    const seen = new Set();
    let quiet = 0;
    await runStep(0, () => record(0, 'createTask', agents[0].id, { after: null, to: agents[1].id }));
    for (let n = 0; n < LOOP.most && quiet < LOOP.quiet; n += 1) {
      let woken = 0;
      await runStep(LOOP.turn, async () => {
        const everyone = [...agents.entries()];
        // Whoever looks right after the timer shows which wakes aren't the timer's. What
        // they find there may be the timer's, so it comes late enough to excuse little.
        const looks = n % 3 === 2 ? [...everyone, null, ...everyone] : everyone;
        for (const look of looks) {
          if (!look) {
            await record(0, 'tick', 'server', {});
            continue;
          }
          const [at, agent] = look;
          const { events = [] } = await record(0, 'poll', agent.id, {});
          woken += events.length;
          const isNew = ({ id, by, to }) => to === agent.id && by !== 'person' && !seen.has(id)
            && events.some((event) => (event.newTasks || event.tasks)?.includes(id));
          for (const task of tasks.filter(isNew)) {
            seen.add(task.id);
            await record(0, 'claim', agent.id, { task: task.id, override: false });
            const done = await record(0, 'complete', agent.id, { task: task.id });
            if (done.ok) isDone(agent.now, task.id);
            const to = plan.taskLoop === 'back' ? task.by : agents[(at + 1) % agents.length].id;
            await record(0, 'createTask', agent.id, { after: null, to });
          }
          for (const { event, delivery } of events) await record(0, 'ack', agent.id, { event, delivery, checkpoint: false });
        }
      });
      quiet = woken ? 0 : quiet + 1;
    }
    history.push({ step, time, op: 'loopEnd', who: 'world', args: { quiet: quiet >= LOOP.quiet }, start: sequence += 1, end: sequence += 1, answer: { ok: true } });
  };

  /**
   * Agents that write to each other in short turns, with nobody else writing. Each
   * reads its inbox and ends its turn at once, so no two messages share an event.
   */
  const runTalk = async () => {
    faults = false;
    let quiet = 0;
    const turn = (wait, writes, timer = null) => runStep(wait, async () => {
      if (timer) await record(0, 'schedule', 'server', { to: timer.id });
      for (const [from, to] of writes) await record(0, 'post', agents[from].id, { to: agents[to].id, replyTo: null });
      let woken = 0;
      for (const agent of agents) {
        const { events = [] } = await record(0, 'poll', agent.id, {});
        woken += events.length;
        for (const { message, from } of plan.talk === 'answers' ? events.flatMap((event) => event.handoffs) : []) {
          if (from !== 'person') await record(0, 'post', agent.id, { to: from, replyTo: message });
        }
        for (const { event, delivery } of events) await record(0, 'ack', agent.id, { event, delivery, checkpoint: false });
      }
      quiet = woken ? 0 : quiet + 1;
    });
    if (plan.talk === 'answers') {
      await turn(0, [[0, 1]]);
      for (let n = 0; n < LOOP.most && quiet < LOOP.quiet; n += 1) await turn(LOOP.turn, []);
    } else {
      // More than one agent may wake another, and then, once that is long ago,
      // more than all may wake each other, with no pair over its own limit.
      // The server's timer wakes the last agent in the middle: that is no person.
      for (let n = 0; n < 7; n += 1) await turn(LOOP.turn, [[0, 1]], n === 4 && agents.at(-1));
      // It wakes the second agent too, which may read what was kept back for it. That
      // turn fails: it hands everything back, or it goes silent for good.
      await runStep(LOOP.turn, async () => {
        await record(0, 'schedule', 'server', { to: agents[1].id });
        const { events = [] } = await record(0, 'poll', agents[1].id, {});
        const deliveries = events.map(({ event, delivery }) => ({ event, delivery }));
        if (deliveries.length && plan.seed % 2) await record(0, 'handBack', agents[1].id, { deliveries });
      });
      await runStep(11 * MINUTE, () => record(0, 'tick', 'server', {}));
      const ring = agents.map((_, from) => [from, (from + 1) % agents.length]);
      for (let n = 0; n < 4; n += 1) await turn(n ? LOOP.turn : 6 * MINUTE, ring);
      for (let n = 0; n < LOOP.quiet; n += 1) await turn(LOOP.turn, []);
    }
    history.push({
      step, time, op: 'loopEnd', who: 'world', args: { quiet: quiet >= LOOP.quiet, talk: plan.talk }, start: sequence += 1, end: sequence += 1, answer: { ok: true },
    });
  };

  await server.start({ agents: agents.map((agent) => agent.id), seed: plan.seed });
  try {
    for (const { wait, acts } of plan.steps) await runStep(wait, () => Promise.all(acts.map(perform)));
    if (plan.taskLoop) await runTaskLoop();
    if (plan.talk) await runTalk();

    // The faults stop and people stop writing. Every agent now runs plain turns:
    // take what is in the inbox, do the work that can be done, finish the turn.
    faults = false;
    history.push({ step, time, op: 'calm', who: 'world', args: {}, start: sequence += 1, end: sequence += 1, answer: { ok: true } });
    const calm = { server: 0, delay: 0, net: 'ok', pick: 0 };
    // Quiet has to last longer than anything the server may still be waiting for: a
    // delivery that nobody answered, or a claim that has to run out.
    const { redeliverMs = 0, leaseMs = 0 } = server.limits || {};
    const enough = Math.max(4, 1 + Math.ceil(Math.max(redeliverMs, leaseMs) / (11 * MINUTE)));
    const rounds = 30 + 3 * (enough - 4) + tasks.length + (plan.alwaysAnswer ? 60 : 0);
    let quiet = 0;
    let written = false;
    for (let n = 0; n < rounds && quiet < enough; n += 1) {
      const before = history.length;
      // The board says what is left to do: an agent may have put a task back that it had
      // finished. The last requests that can do so are sent in the first of these rounds.
      if (n < 2) {
        const { tasks: rows = [] } = history.findLast(({ op, who }) => op === 'board' && who === 'person')?.answer || {};
        for (const task of tasks) if (rows.some((row) => row.task === task.id && row.state !== 'done')) task.known = false;
      }
      // Once it is quiet, a person writes to every agent. Whatever a server held
      // back until somebody writes has to arrive after this.
      const write = quiet === enough - 1 && !written && plan.posts !== false;
      await runStep(11 * MINUTE, async () => {
        await record(0, 'tick', 'server', {});
        if (n === 0) {
          for (const agent of agents) {
            await wakeUp(agent, calm);
            for (let left = agent.now.unsure.length; left; left -= 1) await agentOps.retry(agent, calm);
          }
        }
        if (write) {
          written = true;
          for (const agent of agents) await record(0, 'post', 'person', { to: agent.id, replyTo: null });
        }
        for (const agent of agents) {
          await agentOps.poll(agent, calm);
          for (const task of tasks.filter((one) => !one.known)) {
            const answer = await record(0, 'claim', agent.id, { task: task.id, override: false });
            if (answer.ok) agent.now.tasks.add(task.id);
            if (answer.reason === 'done') isDone(agent.now, task.id);
          }
          for (let tries = agent.now.tasks.size; tries && agent.now.tasks.size; tries -= 1) await agentOps.complete(agent, calm);
          if (plan.alwaysAnswer) while (agent.now.handoffs.length) await agentOps.answer(agent, calm);
          for (const [event, delivery] of [...agent.now.events]) {
            await record(0, 'ack', agent.id, { event, delivery, checkpoint: false });
            agent.now.events.delete(event);
          }
        }
      });
      const busy = history.slice(before).some(({ op, answer }) => (op === 'poll' && answer.events?.length) || (op === 'complete' && answer.ok));
      quiet = busy ? 0 : quiet + 1;
    }
    history.push({ step, time, op: 'end', who: 'world', args: { quiet: quiet >= enough }, start: sequence += 1, end: sequence += 1, answer: { ok: true } });
  } finally {
    await server.stop();
  }
  return history;
}

module.exports = { makePlan, runPlan };

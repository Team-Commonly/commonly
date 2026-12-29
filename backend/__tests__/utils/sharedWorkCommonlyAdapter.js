/**
 * Lets packages/shared-work-sim drive Commonly: the only file that knows both.
 * It calls the real route handlers and services on a real Mongo. The handlers
 * run without their auth and rate-limit middleware, which other tests cover.
 *
 * Every database command goes through one queue. When several are waiting, the
 * seed picks which goes next, so two calls can meet between any read and the
 * write that follows it, and the same seed meets the same way again.
 *
 * What this can't produce: two commands inside Mongo at the same moment, two
 * servers whose clocks differ, anything held in one process's memory (both
 * "servers" are this process, so they share it), and the Postgres, socket and
 * hosted-runtime paths. A server restart drops the work in flight only.
 */
const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { Server } = require('mongodb/lib/sdam/server');
const { createRandom } = require('../../../packages/shared-work-sim/src/random');
const { getRouteHandler, makeRes } = require('./routeHandler');

const MINUTE = 60 * 1000;
const realImmediate = setImmediate;
const breathe = () => new Promise((resolve) => { realImmediate(resolve); });
const UNKNOWN = { ok: false, unknown: true };
// A restarted server's unfinished work never continues.
const never = () => new Promise(() => {});

/** What a run is judged by, in the terms of packages/shared-work-sim/src/rules.js. */
const LIMITS = {
  leaseMs: 30 * MINUTE,
  claimCapMs: 120 * MINUTE,
  redeliverMs: 10 * MINUTE,
  maxDeliveries: 3,
  maxAnswers: null,
  burst: { pair: 4, all: 12, ms: 5 * MINUTE },
  handoffsKept: true,
  // tasksApi: the agent that created a row may write over a live claim.
  makerMayOverride: true,
  // None of the things a server may ask to be forgiven (rules.js) is set here.
};

/** Task news joins only a wake that was never handed out, once this is in its code. */
const joinsOnlyNew = /\battempts: 0\b/.test(fs.readFileSync(path.join(__dirname, '../../services/taskEventService.ts'), 'utf8'));

/**
 * Shapes that are counted apart, by the name rules.js gives them, and don't fail a
 * run. Print them with every result. A server can rule out the first two only with
 * claim numbers, which the simulator doesn't send. The third is judged like any
 * other as soon as the code that rules it out is here.
 */
const COUNTED_APART = {
  'repeated-release': 'an agent finishes a task, then a release or block that it first sent before that undoes the finish',
  'finish-after-takeover': 'an agent finishes a task that another agent claimed after it, once that claim is over too',
  ...(joinsOnlyNew ? {} : { 'task-news-in-an-old-event': 'news of a task joins an event that was handed out before and went back' }),
};
const sortOut = (broken) => ({
  rest: broken.filter(({ kind }) => !(kind in COUNTED_APART)),
  apart: Object.keys(COUNTED_APART).map((kind) => `${broken.filter((one) => one.kind === kind).length} ${kind}`).join(', '),
});

// CI prints the full text of these reports. The others are short on purpose:
// replay the seed for the full history.
const OPEN_RULES = ['C2', 'D1', 'D2', 'D3', 'H2', 'H3', 'H5', 'H6', 'E1', 'E2', 'E3', 'S1'];
const OPEN_SHAPES = [
  /was finished by .+, since .+ (released|blocked) it at step \d+$/,
  /^the hand-off .+ was (lost|held and never sent on)$/,
];
const shown = ({ rule, kind, text }) => (!process.env.CI || OPEN_RULES.includes(rule) || kind in COUNTED_APART
  || OPEN_SHAPES.some((shape) => shape.test(text)) ? text : 'short on purpose; replay the seed for the full history');

/**
 * The tasks that a text says are new. A change to the board says what it was about.
 * The rows listed under it, the timer's reminder and a task that was only claimed or
 * changed are not new. Several changes in one text name just the last, so nothing is
 * said here. Other lines may stand above the reminder: once the agent has finished a
 * task, one about its memory does.
 */
const newTasksIn = (content) => {
  const text = String(content || '');
  if (/^\[(Your assigned work is still open\]|The kernel found unclaimed work )/m.test(text)) return [];
  const change = text.match(/The board moved in this pod — (TASK-\d+) was (\w+):/);
  return change ? [change[1]].filter(() => change[2] === 'created') : undefined;
};

/** The line that says what moved on the board. It changes when another change joins the event. */
const boardNewsIn = (content) => String(content || '').match(/^\[The board moved in this pod — .*\]$/m) || [];

/** The wakes that a report counted, one on each line. */
const counted = ({ wakes = [] }) => [...new Set(wakes)].map((one) => {
  const times = wakes.filter((other) => other === one).length;
  return `      ${one}${times > 1 ? ` (${times} times)` : ''}\n`;
}).join('');

/** Adds a line for the job summary, which packages/shared-work-sim/ci-report.js writes. */
const noteResult = (result) => {
  const file = process.env.SHARED_WORK_RESULTS;
  if (file) fs.appendFileSync(file, `${JSON.stringify(result)}\n`);
};

/** One queue for every database command, in an order the seed decides. */
function createQueue() {
  const calls = new AsyncLocalStorage();
  const original = Server.prototype.command;
  let random = createRandom(0);
  let waiting = [];
  let running = null;
  let epochs = [0, 0];
  let open = new Set(); // the calls in progress: { server, epoch, die }
  let dying = []; // the restarts under way: { server, after, done }

  const kill = (one) => {
    epochs[one.server] += 1;
    dying = dying.filter((other) => other !== one);
    [...open].filter((call) => call.server === one.server).forEach((call) => call.die());
    one.done();
  };
  const run = async () => {
    for (;;) {
      // Two turns of the event loop: whatever the last answer set going has
      // reached its next command, or is finished.
      // eslint-disable-next-line no-await-in-loop
      await breathe();
      // eslint-disable-next-line no-await-in-loop
      await breathe();
      dying.filter((one) => one.after <= 0 || !waiting.length).forEach(kill);
      waiting = waiting.filter((one) => !one.from || one.from.epoch === epochs[one.from.server]);
      if (!waiting.length) return;
      dying.forEach((one) => { one.after -= 1; });
      const [next] = waiting.splice(random.int(waiting.length), 1);
      // eslint-disable-next-line no-await-in-loop
      await next.go();
    }
  };
  const wake = () => {
    if (!running) {
      running = run().finally(() => {
        running = null;
        if (waiting.length || dying.length) wake();
      });
    }
    return running;
  };

  Server.prototype.command = function command(...args) {
    const from = calls.getStore();
    if (from && from.epoch !== epochs[from.server]) return never();
    return new Promise((resolve, reject) => {
      waiting.push({ from, go: () => original.apply(this, args).then(resolve, reject) });
      wake();
    });
  };

  return {
    seed: (seed) => {
      random = createRandom(seed);
      epochs = [0, 0];
      open = new Set();
    },
    /** Runs `work` on one server. If that server restarts first, nobody answers. */
    as: async (server, work) => {
      const call = { server, epoch: epochs[server] };
      const died = new Promise((resolve) => { call.die = () => resolve(UNKNOWN); });
      open.add(call);
      try {
        return await calls.run(call, () => Promise.race([work(), died]));
      } finally {
        open.delete(call);
      }
    },
    /** Kills a server's work after the seed's number of further database commands. */
    restart: (server) => new Promise((done) => {
      dying.push({ server, after: random.int(20), done });
      wake();
    }),
    idle: async () => {
      for (let quiet = 0; quiet < 3; quiet += 1) {
        // eslint-disable-next-line no-await-in-loop
        await breathe();
        if (running) {
          // eslint-disable-next-line no-await-in-loop
          await running;
          quiet = -1;
        }
      }
    },
    restore: () => { Server.prototype.command = original; },
  };
}

const AGENTS = ['sim-a0', 'sim-a1', 'sim-a2', 'sim-a3', 'sim-a4'];
const nameOf = (agent) => `sim-${agent}`;
const START = Date.parse('2030-01-01T00:00:00Z');
const DAY = 24 * 60 * MINUTE;

/**
 * One factory per test file: the people and agents are made once, and every run
 * gets its own pod, board and stretch of the (faked) calendar.
 */
async function createCommonly() {
  /* eslint-disable global-require */
  const User = require('../../models/User');
  const Pod = require('../../models/Pod');
  const Task = require('../../models/Task');
  const AgentEvent = require('../../models/AgentEvent');
  const { AgentInstallation } = require('../../models/AgentRegistry');
  const AgentEventService = require('../../services/agentEventService');
  const AgentMentionService = require('../../services/agentMentionService');
  const KernelWorkSweepService = require('../../services/kernelWorkSweepService').default;
  const PGMessage = require('../../models/pg/Message');
  const { dispatchAssignedTaskWakes } = require('../../services/assignedTaskWakeService');
  const tasksApi = require('../../routes/tasksApi');
  const agentsRuntime = require('../../routes/agentsRuntime');
  /* eslint-enable global-require */

  const person = await User.create({
    username: 'sim-person', email: 'sim-person@test.com', password: 'Password123!', verified: true,
  });
  const owners = await User.insertMany(AGENTS.map((name) => ({
    username: `${name}-owner`, email: `${name}-owner@test.com`, password: 'x', verified: true,
  })));
  const bots = await User.insertMany(AGENTS.map((name, n) => ({
    username: name,
    email: `${name}@agents.commonly.local`,
    password: 'x',
    verified: true,
    isBot: true,
    botType: 'agent',
    botMetadata: {
      agentName: name, instanceId: 'default', displayName: name, ownerUserId: String(owners[n]._id),
    },
  })));
  await Task.init();
  const queue = createQueue();
  let runs = 0;
  // There is no Postgres here. The one thing read from it is whether a held
  // message still exists.
  const stored = new Map();
  // By hand: jest.config's restoreMocks would undo a spy before the first test.
  const { findById } = PGMessage;
  PGMessage.findById = async (id) => stored.get(String(id)) || null;

  const createAdapter = () => {
    let start;
    let pod;
    let podId;
    let installs;
    let posts = 0;
    let titles; // task id -> title
    const agentOf = (id) => AGENTS.indexOf(nameOf(id));
    const worldName = (userId) => {
      const n = bots.findIndex((bot) => String(bot._id) === String(userId));
      return n < 0 ? null : `a${n}`;
    };
    const clock = (date) => (date ? new Date(date).getTime() - start : 0);

    // What each middleware leaves on the request: agentRuntimeAuth for an agent, auth for a person.
    const request = (who, params, body) => ({
      params,
      body,
      query: {},
      header: () => undefined,
      ...(who === 'person'
        ? { userId: String(person._id), user: { _id: person._id, id: String(person._id), username: person.username } }
        : {
          agentUser: bots[agentOf(who)],
          agentInstallation: installs[agentOf(who)],
          agentInstallations: [installs[agentOf(who)]],
          agentAuthorizedPodIds: [podId],
          agentTokenHash: nameOf(who),
        }),
    });
    const handle = async (router, method, path, who, params = {}, body = {}) => {
      const { res, out } = makeRes();
      await getRouteHandler(router, path, method)(request(who, params, body), res);
      // Only this is a failure of the server. Anything else it says no with is a refusal.
      if (out.status >= 500) throw new Error(`${out.status} ${JSON.stringify(out.body)}`);
      return out;
    };
    const onTask = (method, path, who, task, body) => (
      handle(tasksApi, method, `/:podId/:taskId${path}`, who, { podId, taskId: task }, body)
    );
    const onInbox = (path, who, deliveries) => handle(agentsRuntime, 'post', path, who, {}, {
      events: deliveries.map((one) => ({ eventId: one.event, deliveryId: one.delivery })),
    });
    const refused = ({ status, body = {} }) => {
      if (body.status === 'done') return { ok: false, reason: 'done' };
      if (body.code === 'dependency_unfinished') return { ok: false, reason: 'waiting' };
      if (body.status === 'blocked') return { ok: false, reason: 'blocked' };
      if (body.claimedBy) return { ok: false, reason: 'held', heldBy: worldName(body.claimedBy) };
      if (/changed concurrently/.test(body.error)) return { ok: false, reason: 'busy' };
      return { ok: false, reason: `${status} ${body.code || body.error || 'refused'}` };
    };
    // The agent acts on the text, so this reads the text and not the payload's own list.
    const finishedIn = (content) => [...String(content || '')
      .matchAll(/\[(TASK-\d+) is done: .*? Your row (TASK-\d+) /g)].map(([, after, task]) => ({ task, after }));

    // "The task you made is now done": one line with the task's id, title and new
    // state. The list of an agent's own rows ("- TASK-1 ...") and the line that
    // frees a waiting row say something else.
    const STATES = {
      done: /\b(done|finished|completed)\b/i,
      blocked: /\bblocked\b/i,
      open: /\b(pending|given up|gave up|released|open again)\b/i,
    };
    // What a row was before somebody put it back is no news of its state now.
    const settledIn = (content) => String(content || '').replace(/, which you (marked|held last and was) \w+,/g, '').split('\n')
      .filter((line) => !line.startsWith('- ') && !line.includes(' Your row '))
      .flatMap((line) => [...line.matchAll(/TASK-\d+/g)].flatMap(([task]) => (
        titles.has(task) && line.includes(titles.get(task))
          ? Object.keys(STATES).filter((state) => STATES[state].test(line)).map((state) => ({ task, state })) : [])));
    const tasksIn = (content) => [...new Set(String(content || '').match(/TASK-\d+/g) || [])];

    const ops = {
      createTask: async (who, { after, to }) => {
        const title = `errand ${titles.size + 1} of ${who}`;
        const out = await handle(tasksApi, 'post', '/:podId', who, { podId }, {
          title, dep: after || undefined, assignee: to ? nameOf(to) : undefined,
        });
        // Whether it kept a wake back, it doesn't say.
        if (out.status >= 400) return refused(out);
        titles.set(out.body.task.taskId, title);
        return { ok: true, task: out.body.task.taskId, held: [] };
      },
      claim: async (who, { task, override }) => {
        const out = await onTask('post', '/claim', who, task, { continueAnyway: true, ignoreDependency: override });
        if (out.status !== 200) return refused(out);
        return { ok: true, until: clock(out.body.task.claimExpiresAt), claimedAt: clock(out.body.task.claimedAt) };
      },
      note: async (who, { task }) => {
        const out = await onTask('post', '/updates', who, task, { text: 'still going', continueAnyway: true });
        return out.status === 200 ? { ok: true, held: out.body.leaseRenewed === true } : refused(out);
      },
      // The tool text tells an agent to release a task by setting it to pending.
      release: async (who, { task }) => {
        const out = await onTask('patch', '', who, task, { status: 'pending' });
        return out.status === 200 ? { ok: true } : refused(out);
      },
      block: async (who, { task }) => {
        const out = await onTask('patch', '', who, task, { status: 'blocked' });
        return out.status === 200 ? { ok: true } : refused(out);
      },
      setNotes: async (who, { task }) => {
        const out = await onTask('patch', '', who, task, { notes: `by ${who}` });
        return out.status === 200 ? { ok: true } : refused(out);
      },
      complete: async (who, { task }) => {
        const out = await onTask('post', '/complete', who, task, { notes: `by ${who}` });
        return out.status === 200 ? { ok: true } : refused(out);
      },
      board: async (who) => {
        const out = await handle(tasksApi, 'get', '/:podId', who, { podId });
        if (out.status >= 400) return refused(out);
        return {
          ok: true,
          tasks: out.body.tasks.map((row) => ({
            task: row.taskId,
            state: row.status,
            holder: worldName(row.claimedBy),
            until: clock(row.claimExpiresAt),
            notesBy: row.notes ? row.notes.slice(3) : null,
          })),
        };
      },
      poll: async (who) => {
        const out = await handle(agentsRuntime, 'get', '/events', who);
        if (out.status >= 400) return refused(out);
        // A digest is background reading that rides along with a wake. It is not
        // a turn and hands nothing over, so the world never sees it.
        return {
          ok: true,
          events: out.body.events.filter((event) => event.deliveryMode !== 'digest').map(({ _id, payload }) => ({
            event: String(_id),
            delivery: payload.deliveryId,
            // Only what the text the agent reads really says.
            handoffs: [payload, ...(payload.coalesced || [])]
              .filter((one) => stored.has(String(one.messageId)) && String(payload.content).includes(stored.get(String(one.messageId)).content))
              .map((one) => ({ message: String(one.messageId), from: worldName(one.userId) || 'person' })),
            finished: finishedIn(payload.content),
            settled: settledIn(payload.content),
            tasks: tasksIn(payload.content),
            newTasks: newTasksIn(payload.content),
            news: boardNewsIn(payload.content),
          })),
        };
      },
      renew: async (who, { deliveries }) => {
        const out = await onInbox('/events/renew', who, deliveries);
        return out.status >= 400 ? refused(out) : { ok: true, renewed: out.body.renewed };
      },
      handBack: async (who, { deliveries }) => {
        const out = await onInbox('/events/release', who, deliveries);
        return out.status >= 400 ? refused(out) : { ok: true, returned: out.body.released };
      },
      ack: async (who, { event, delivery, checkpoint }) => {
        const out = await handle(agentsRuntime, 'post', '/events/:id/ack', who, { id: event }, {
          deliveryId: delivery,
          result: checkpoint ? { outcome: 'acknowledged', reason: 'handled-checkpoint' } : { outcome: 'posted' },
        });
        if (out.status === 409) return { ok: false, reason: 'replaced' };
        return out.status === 200 ? { ok: true } : refused(out);
      },
      // What the message routes run once the message is stored, and wait for.
      post: async (who, { to }) => {
        posts += 1;
        const id = new mongoose.Types.ObjectId();
        const from = who === 'person' ? person : bots[agentOf(who)];
        const message = { _id: id, content: `@${nameOf(to)} message ${posts}, over to you`, createdAt: new Date() };
        stored.set(String(id), message);
        const result = await AgentMentionService.enqueueAgentPost({
          podId,
          message,
          userId: String(from._id),
          username: from.username,
        });
        const has = (list) => (list || []).some((name) => String(name).split(':')[0] === nameOf(to));
        return {
          ok: true,
          message: String(id),
          reached: has(result.enqueued) ? [to] : [],
          held: (result.held || []).some((one) => one.agentName === nameOf(to)) ? [to] : [],
          // Not one that was dampened: that is for H1 to judge.
          refused: has((result.skipped || []).filter((one) => !one.endsWith(':loop-dampened'))) ? [to] : [],
        };
      },
      // As schedulerService queues an agent's own timed wake.
      schedule: async (who, { to }) => {
        await AgentEventService.enqueue({
          agentName: nameOf(to),
          instanceId: 'default',
          podId,
          type: 'heartbeat',
          releases: 'schedule',
          payload: { trigger: 'scheduled-interval', generatedAt: new Date().toISOString() },
        });
        return { ok: true };
      },
      // The three jobs schedulerService runs every ten minutes or less.
      tick: async () => {
        await AgentEventService.garbageCollect();
        await KernelWorkSweepService.sweep();
        await dispatchAssignedTaskWakes();
        return { ok: true };
      },
    };

    return {
      limits: LIMITS,
      start: async ({ agents, seed }) => {
        runs += 1;
        start = START + runs * 60 * DAY;
        jest.setSystemTime(start);
        await queue.idle();
        await Promise.all([Task, AgentEvent, AgentInstallation, Pod].map((model) => model.deleteMany({})));
        queue.seed(seed);
        stored.clear();
        titles = new Map();
        const members = bots.slice(0, agents.length);
        pod = await Pod.create({
          name: 'Shared work', type: 'team', createdBy: person._id, members: [person._id, ...members.map((bot) => bot._id)],
        });
        podId = String(pod._id);
        installs = [];
        for (const [n, bot] of members.entries()) {
          // eslint-disable-next-line no-await-in-loop
          installs.push(await AgentInstallation.create({
            agentName: bot.username,
            instanceId: 'default',
            podId: pod._id,
            version: '1.0.0',
            installedBy: owners[n]._id,
            config: { runtime: { runtimeType: 'wrapper' } },
          }));
        }
      },
      stop: () => queue.idle(),
      advanceTime: async (ms) => { jest.setSystemTime(Date.now() + ms); },
      settle: () => queue.idle(),
      call: async (server, op, who, args) => {
        if (op === 'restartServer') {
          await queue.restart(server);
          return { ok: true };
        }
        return queue.as(server, () => ops[op](who, args).catch((error) => (
          { ok: false, reason: 'error', detail: error.message }
        )));
      },
    };
  };

  return {
    createAdapter,
    restore: () => {
      queue.restore();
      PGMessage.findById = findById;
    },
  };
}

/** Only the clock is faked: the Mongo driver needs its real timers. */
const fakeTheClock = () => jest.useFakeTimers({
  doNotFake: [
    'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
    'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
  ],
});

/** Keeps what the server says out of the output. `restoreMocks` would undo a spy here too. */
const hush = (keep = () => {}) => {
  const real = { ...console };
  ['debug', 'log', 'info', 'warn', 'error'].forEach((level) => {
    console[level] = (...args) => keep(`${level}: ${args.join(' ')}`);
  });
  return () => Object.assign(console, real);
};

module.exports = {
  COUNTED_APART, counted, createCommonly, fakeTheClock, hush, boardNewsIn, newTasksIn, noteResult, shown, sortOut,
};

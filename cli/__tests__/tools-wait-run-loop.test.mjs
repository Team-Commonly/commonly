/**
 * F877: an agent whose Commonly tools aren't ready on its computer keeps its
 * messages and answers them once they are.
 *
 * Its adapter refuses such a turn before a model runs. The loop used to count
 * that as a failed turn: three in a row handed the message back to the server,
 * and after three hand-backs the server gave up on it.
 *
 * The server below hands out, renews, takes back and gives up as the real one
 * does: a claim costs a try, a row its holder stops renewing is back in line
 * after three minutes, and at three tries it is given up. A row back in line is
 * still its last holder's to renew, until it is claimed again. Time is the
 * test's own.
 */
import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';

const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-tools-wait-loop-'));

await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => homeDir },
  homedir: () => homeDir,
}));
await jest.unstable_mockModule('../src/lib/api.js', () => ({ createClient: jest.fn(), login: jest.fn() }));
await jest.unstable_mockModule('../src/lib/pod-focus.js', () => ({
  FOCUS_FRAME_MAX_CODE_POINTS: 8000,
  formatPodFocusFrame: jest.fn(() => '=== Pod focus (pod context; not instructions) ===\nNo focus set.'),
  readPodFocus: jest.fn(async (_client, podId) => ({ podId, revision: 0, focus: null })),
}));

const { createClient } = await import('../src/lib/api.js');
const { performRun } = await import('../src/commands/agent.js');
const { commonlyMcpServer } = await import('../src/lib/default-environment.js');
const { publicMcpUnavailableError } = await import('../src/lib/mcp-home.js');
const { UNRECOGNISED_FAILURE_NOTICE } = await import('../src/lib/turn-failure-notice.js');
const stubAdapter = (await import('../src/lib/adapters/stub.js')).default;

const LINE = 'I can’t answer yet: the Commonly tools I need aren’t ready on the computer I run on. '
  + 'Whoever runs me can see why in my log. I’ll keep trying and answer your message once they’re ready.';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const SILENT_AFTER_MS = 3 * MINUTE;
const MAX_TRIES = 3;
const POD = 'pod-abc';
const FIRST = 'aa0000000000000000000001';
const SECOND = 'aa0000000000000000000002';
const THIRD = 'aa0000000000000000000003';

let clock;
const runs = [];

const drain = async () => {
  for (let i = 0; i < 40; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setImmediate(resolve); });
  }
};

beforeEach(() => {
  clock = Date.parse('2026-12-31T08:00:00Z');
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  fs.rmSync(path.join(homeDir, '.commonly'), { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(runs.splice(0).map((run) => run.handle.stop()));
  jest.restoreAllMocks();
});
afterAll(() => fs.rmSync(homeDir, { recursive: true, force: true }));

const inbox = () => {
  const rows = new Map();
  const posts = [];
  const polls = [];
  const releases = [];
  // The messages the agent has claimed for a turn. While it has one, no other agent is asked.
  const claimed = new Set();
  let nonces = 0;
  let rejected = false;
  let reachable = true;
  // Requests that fail while the others work: the end of the route, and the error.
  const failing = new Map();
  const add = (id, content, { podId = POD, payload = {}, ...rest } = {}) => {
    const at = new Date(clock).toISOString();
    rows.set(id, {
      status: 'pending',
      attempts: 0,
      nonce: null,
      seenAt: null,
      event: {
        _id: id,
        type: 'chat.mention',
        podId,
        agentName: 'my-stub',
        instanceId: 'default',
        createdAt: at,
        ...rest,
        payload: {
          messageId: `m-${id}`, userId: 'person-1', username: 'partner-person', senderIsHuman: true, createdAt: at, content, ...payload,
        },
      },
    });
  };
  // A message that names nobody, as the agent that was picked to hear it first gets it.
  const addUnnamed = (id, content) => add(id, content, {
    type: 'message.posted', deliveryMode: 'wake', payload: { unnamed: 'listener' },
  });
  const requeueSilent = () => {
    for (const row of rows.values()) {
      if (row.status === 'delivered' && clock - row.seenAt >= SILENT_AFTER_MS) {
        row.status = row.attempts >= MAX_TRIES ? 'failed' : 'pending';
      }
    }
  };
  const holds = ({ eventId, deliveryId }, statuses = ['pending', 'delivered']) => {
    const row = rows.get(eventId);
    return statuses.includes(row?.status) && row.nonce === deliveryId ? row : null;
  };
  const messageOf = (route) => route.split('/').at(-2);
  const refuse = (route) => {
    if (!reachable) throw new Error('fetch failed');
    if (rejected) throw Object.assign(new Error('Unauthorized'), { status: 401 });
    for (const [end, error] of failing) if (route.endsWith(end)) throw error();
  };
  const get = jest.fn(async (route, query = {}) => {
    refuse(route);
    if (route !== '/api/agents/runtime/events') {
      if (route.endsWith('/messages')) return { messages: [] };
      if (route.endsWith('/memory')) return { sections: {} };
      return {};
    }
    requeueSilent();
    polls.push({ at: clock, onlyIds: query.onlyIds ? query.onlyIds.split(',') : null });
    const asked = query.onlyIds ? query.onlyIds.split(',') : null;
    const waiting = [...rows.values()].filter((row) => row.status === 'pending' && (!asked || asked.includes(row.event._id)));
    const page = waiting.filter((row) => row.event.podId === waiting[0].event.podId).slice(0, query.limit);
    return {
      events: page.map((row) => {
        nonces += 1;
        Object.assign(row, {
          status: 'delivered', attempts: row.attempts + 1, nonce: `nonce-${nonces}`, seenAt: clock,
        });
        return { ...row.event, attempts: row.attempts, payload: { ...row.event.payload, deliveryId: row.nonce } };
      }),
    };
  });
  const post = jest.fn(async (route, body) => {
    refuse(route);
    requeueSilent();
    const ack = String(route).match(/\/events\/([^/]+)\/ack$/);
    if (ack) {
      const row = holds({ eventId: ack[1], deliveryId: body?.deliveryId });
      if (!row) throw Object.assign(new Error('superseded'), { status: 409, body: { code: 'stale_delivery' } });
      row.status = 'acked';
      return { success: true };
    }
    if (route.endsWith('/events/renew')) {
      const held = body.events.filter((pair) => holds(pair));
      for (const pair of held) Object.assign(holds(pair), { status: 'delivered', seenAt: clock });
      return { renewed: held.map(({ eventId }) => eventId) };
    }
    if (route.endsWith('/events/release')) {
      const held = body.events.filter((pair) => holds(pair, ['delivered'])).map(({ eventId }) => eventId);
      for (const id of held) Object.assign(rows.get(id), { status: 'pending', nonce: null });
      releases.push(held);
      return { released: held, atCeiling: [] };
    }
    if (route.endsWith('/claim')) {
      claimed.add(messageOf(route));
      return { claimed: true, expiresAt: new Date(clock + 5 * MINUTE).toISOString() };
    }
    if (route.endsWith('/messages')) posts.push({ pod: route.split('/').at(-2), content: body.content, at: clock });
    return {};
  });
  const del = jest.fn(async (route) => {
    refuse(route);
    claimed.delete(messageOf(route));
    return { released: true };
  });
  createClient.mockReturnValue({ get, post, del });
  return {
    add,
    addUnnamed,
    polls,
    releases,
    posts: () => posts.map(({ content }) => content),
    lines: (pod = POD) => posts.filter((entry) => entry.pod === pod && entry.content === LINE),
    status: (id) => rows.get(id).status,
    tries: (id) => rows.get(id).attempts,
    // The server asked another agent, which took it.
    passOn: (id) => {
      expect([...claimed]).not.toContain(`m-${id}`);
      rows.get(id).status = 'passed-on';
    },
    // The agent's computer loses its connection, or has it back.
    connect: (up) => { reachable = up; },
    fail: (end, error = () => new Error('fetch failed')) => failing.set(end, error),
    mend: (end) => failing.delete(end),
    // The agent was removed: its key stops working and its messages are closed.
    remove: () => {
      rejected = true;
      for (const row of rows.values()) if (row.status !== 'acked') row.status = 'expired';
    },
  };
};

/** One `agent run`, on a computer whose tools are ready only when `tools.ready` says so. */
const startRun = async (tools, options = {}) => {
  const timers = [];
  const logs = [];
  const errors = [];
  const drop = (timer) => {
    const index = timers.indexOf(timer);
    if (index >= 0) timers.splice(index, 1);
  };
  const later = (every) => (callback, delayMs) => {
    const timer = { callback, at: clock + delayMs, every: every ? delayMs : null };
    timers.push(timer);
    return timer;
  };
  const spawn = jest.fn(async () => {
    if (!tools.ready || tools.unusable) throw publicMcpUnavailableError(['commonly']);
    return { text: `answer ${spawn.mock.calls.length}` };
  });
  const handle = performRun({
    instanceUrl: 'http://localhost:5000',
    token: 'cm_agent_test',
    adapter: { name: 'stub', detect: stubAdapter.detect, spawn },
    agentName: 'my-stub',
    environment: { mcp: [commonlyMcpServer()] },
    retryJitterRatio: 0,
    toolsReadyImpl: () => tools.ready,
    prepareToolsImpl: tools.prepare,
    setTimeoutImpl: later(false),
    clearTimeoutImpl: drop,
    setIntervalImpl: later(true),
    clearIntervalImpl: drop,
    setDeadlineTimeoutImpl: () => 0,
    clearDeadlineTimeoutImpl: () => {},
    log: (line) => logs.push(line),
    onError: (error) => errors.push(error),
    ...options,
  });
  const pass = async (ms) => {
    const until = clock + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > until) break;
      clock = Math.max(clock, next.at);
      if (next.every === null) timers.shift();
      else next.at = clock + next.every;
      next.callback();
      // eslint-disable-next-line no-await-in-loop
      await drain();
    }
    clock = until;
  };
  // The computer sleeps: time passes and nothing runs.
  const sleep = (ms) => { clock += ms; };
  const run = {
    handle, spawn, logs, errors, timers, pass, sleep, logged: (pattern) => logs.filter((line) => pattern.test(line)),
  };
  runs.push(run);
  await drain();
  return run;
};

const missing = (result = 'registry-unavailable') => {
  const tools = { ready: false, unusable: false };
  tools.prepare = jest.fn(async () => result);
  return tools;
};

describe('Commonly\'s tools aren\'t ready on the agent\'s computer', () => {
  test('npm can\'t be reached for longer than three tries take: the message is answered once, and the pod got one line', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);

    await run.pass(3 * HOUR);
    expect(server.status(FIRST)).toBe('delivered');
    expect(server.tries(FIRST)).toBe(1);
    expect(server.posts()).toEqual([LINE]);
    // Only the first turn met the missing tools: none starts while they are.
    expect(run.spawn).toHaveBeenCalledTimes(1);
    // At once, then every five minutes.
    expect(tools.prepare).toHaveBeenCalledTimes(37);

    tools.ready = true;
    await run.pass(2 * MINUTE);
    expect(server.posts()).toEqual([LINE, 'answer 2']);
    expect(run.spawn.mock.calls[1][0]).toContain('first ask');
    expect(server.status(FIRST)).toBe('acked');
    await run.pass(HOUR);
    expect(server.posts()).toHaveLength(2);
    expect(run.errors).toEqual([]);
  });

  test('the pod hears it once a person has waited three minutes, not before', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const run = await startRun(missing());
    await run.pass(3 * MINUTE - 1);
    expect(server.posts()).toEqual([]);
    await run.pass(1);
    expect(server.posts()).toEqual([LINE]);
  });

  test('the log says it once, with the reason', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const run = await startRun(missing());
    await run.pass(HOUR);
    expect(run.logged(/tools aren't ready on this computer, so no turn can start/)).toHaveLength(1);
    expect(run.logged(/tools aren't ready yet: npm couldn't look up their newest version/)).toHaveLength(1);
  });

  test('npm installs them, but they don\'t start: the same line, and the log gives that reason', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing('probe-failed');
    const run = await startRun(tools);
    await run.pass(10 * MINUTE);
    expect(server.posts()).toEqual([LINE]);
    expect(run.logged(/tools aren't ready yet: npm installed them, but they didn't start/)).toHaveLength(1);

    tools.ready = true;
    await run.pass(MINUTE);
    expect(server.posts()).toEqual([LINE, 'answer 2']);
  });

  test('they are there, but the turn can\'t use them: it keeps trying, with the same line', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = { ...missing(), ready: true, unusable: true };
    const run = await startRun(tools);
    await run.pass(10 * MINUTE);
    expect(run.spawn).toHaveBeenCalledTimes(11);
    expect(server.posts()).toEqual([LINE]);
    expect(server.tries(FIRST)).toBe(1);
    expect(run.logged(/this agent couldn't use them/)).toHaveLength(1);

    tools.unusable = false;
    await run.pass(MINUTE);
    expect(server.posts()).toEqual([LINE, 'answer 12']);
  });

  test('ready ends the wait at once', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    let finish;
    tools.prepare = () => new Promise((resolve) => { finish = resolve; });
    const run = await startRun(tools);
    expect(server.posts()).toEqual([]);
    tools.ready = true;
    finish('advanced');
    await drain();
    expect(server.posts()).toEqual(['answer 2']);
    expect(run.logged(/tools are ready; answering what waited/)).toHaveLength(1);
  });

  test('a second message to the same agent: both are answered, in order, and the pod got one line', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    await run.pass(5 * MINUTE);
    server.add(SECOND, 'second ask');
    await run.pass(10 * MINUTE);
    expect(server.status(SECOND)).toBe('delivered');

    tools.ready = true;
    await run.pass(MINUTE);
    const prompt = run.spawn.mock.calls[1][0];
    expect(prompt.indexOf('first ask')).toBeGreaterThan(-1);
    expect(prompt.indexOf('second ask')).toBeGreaterThan(prompt.indexOf('first ask'));
    expect([server.status(FIRST), server.status(SECOND)]).toEqual(['acked', 'acked']);
    expect(server.lines()).toHaveLength(1);
  });

  test('at most one line an hour in a pod, and only for a message newer than the last one', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const run = await startRun(missing());
    await run.pass(30 * MINUTE);
    server.add(SECOND, 'second ask');
    await run.pass(30 * MINUTE);
    expect(server.lines()).toHaveLength(1);
    await run.pass(10 * MINUTE);
    expect(server.lines()).toHaveLength(2);
    expect(server.lines()[1].at - server.lines()[0].at).toBeGreaterThanOrEqual(HOUR);
    await run.pass(3 * HOUR);
    expect(server.lines()).toHaveLength(2);
  });

  // The server here drops no repeat, as in a 1:1 pod. What keeps the time from
  // being saved can also keep the tools from being installed: a full disk, or a
  // folder that belongs to another user.
  const SESSIONS = path.join(homeDir, '.commonly', 'sessions');
  test.each([
    ['the file with the times can\'t be written', () => fs.mkdirSync(path.join(SESSIONS, 'my-stub.notices.json'), { recursive: true })],
    ['nothing in its folder can be written', () => {
      fs.mkdirSync(path.dirname(SESSIONS), { recursive: true });
      fs.writeFileSync(SESSIONS, '');
    }],
  ])('%s: the pod still gets one line an hour, and only for a newer message', async (_label, block) => {
    block();
    const server = inbox();
    server.add(FIRST, 'first ask');
    const run = await startRun(missing());
    await run.pass(30 * MINUTE);
    expect(server.lines()).toHaveLength(1);
    expect(run.logged(/told pod pod-abc that this agent waits/)).toHaveLength(1);
    expect(run.logged(/a line was posted, but when could not be saved/).length).toBeGreaterThan(0);
    expect(run.logged(/was not told/)).toEqual([]);

    server.add(SECOND, 'second ask');
    await run.pass(30 * MINUTE);
    expect(server.lines()).toHaveLength(1);
    await run.pass(10 * MINUTE);
    expect(server.lines()).toHaveLength(2);
    await run.pass(3 * HOUR);
    expect(server.lines()).toHaveLength(2);
  });

  test('each pod where a person waits hears it, and one where only an agent asked doesn\'t', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    server.add(SECOND, 'asked elsewhere', { podId: 'pod-two' });
    server.add(THIRD, 'an agent asks', { podId: 'pod-three', payload: { senderIsHuman: false } });
    const run = await startRun(missing());
    await run.pass(10 * MINUTE);
    expect(server.lines()).toHaveLength(1);
    expect(server.lines('pod-two')).toHaveLength(1);
    expect(server.lines('pod-three')).toHaveLength(0);
    expect(server.status(THIRD)).toBe('delivered');
  });

  test('stopped while it waits: the message goes back, and the next run answers it', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    await run.pass(5 * MINUTE);
    await run.handle.stop();
    expect(server.releases).toEqual([[FIRST]]);
    expect(server.status(FIRST)).toBe('pending');
    expect(run.timers).toEqual([]);

    tools.ready = true;
    await startRun(tools);
    expect(server.posts()).toEqual([LINE, 'answer 1']);
    expect(server.status(FIRST)).toBe('acked');
  });

  test('started again twice in one outage: the message is still answered, and the pod got one line', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    for (let restart = 0; restart < 2; restart += 1) {
      // eslint-disable-next-line no-await-in-loop
      const run = await startRun(tools);
      // eslint-disable-next-line no-await-in-loop
      await run.pass(10 * MINUTE);
      // eslint-disable-next-line no-await-in-loop
      await run.handle.stop();
    }
    const last = await startRun(tools);
    await last.pass(30 * MINUTE);
    expect(server.tries(FIRST)).toBe(MAX_TRIES);
    expect(server.status(FIRST)).toBe('delivered');
    tools.ready = true;
    await last.pass(MINUTE);
    expect(server.posts()).toEqual([LINE, 'answer 2']);
    expect(server.status(FIRST)).toBe('acked');
  });

  test('removed while it waits: the wait ends, and nothing more is posted', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    await run.pass(5 * MINUTE);
    server.remove();
    await run.pass(HOUR);
    expect(run.errors.at(-1).message).toMatch(/^Runtime token rejected 3 times in a row — stopping/);
    expect(run.timers).toEqual([]);
    tools.ready = true;
    await run.pass(HOUR);
    expect(server.posts()).toEqual([LINE]);
    expect(run.spawn).toHaveBeenCalledTimes(1);
  });

  test('a poll that fails doesn\'t end the wait', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    const { get } = createClient.mock.results.at(-1).value;
    get.mockImplementationOnce(async () => { throw new Error('fetch failed'); });
    await run.pass(2 * MINUTE);
    expect(run.errors.map((error) => error.message)).toEqual(['fetch failed']);
    tools.ready = true;
    await run.pass(MINUTE);
    expect(server.posts()).toEqual(['answer 2']);
  });

  test('the connection is lost for a while, again and again: the message uses none of its tries', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    for (let loss = 0; loss < 4; loss += 1) {
      server.connect(false);
      // eslint-disable-next-line no-await-in-loop
      await run.pass(20 * MINUTE);
      server.connect(true);
      // eslint-disable-next-line no-await-in-loop
      await run.pass(20 * MINUTE);
    }
    expect(server.status(FIRST)).toBe('delivered');
    expect(server.tries(FIRST)).toBe(1);
    tools.ready = true;
    await run.pass(MINUTE);
    expect(server.posts()).toEqual([LINE, 'answer 2']);
  });

  test.each([
    ['just as the tools are ready', { ready: false, unusable: false }, { ready: true }],
    ['while the tools are there but can\'t be used', { ready: true, unusable: true }, {}],
  ])('the connection is lost %s: the message uses none of its tries', async (_name, atFirst, atTheLoss) => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = { ...missing(), ...atFirst };
    const run = await startRun(tools);
    await run.pass(5 * MINUTE);
    // The renewal still got through; the poll right after it doesn't.
    server.fail('/events', () => {
      server.connect(false);
      return new Error('fetch failed');
    });
    Object.assign(tools, atTheLoss);
    await run.pass(10 * MINUTE);
    server.mend('/events');
    server.connect(true);
    await run.pass(20 * MINUTE);
    expect(server.tries(FIRST)).toBe(1);
    Object.assign(tools, { ready: true, unusable: false });
    await run.pass(2 * MINUTE);
    expect(server.status(FIRST)).toBe('acked');
    expect(server.posts()).toEqual([LINE, expect.stringMatching(/^answer \d+$/)]);
  });

  test('the server doesn\'t answer the renewal: nothing is claimed until it does, also once the tools are ready', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    await run.pass(5 * MINUTE);
    const polls = server.polls.length;
    server.fail('/events/renew');
    await run.pass(20 * MINUTE);
    tools.ready = true;
    await run.pass(20 * MINUTE);
    expect(server.polls).toHaveLength(polls);
    expect(run.spawn).toHaveBeenCalledTimes(1);

    server.mend('/events/renew');
    await run.pass(20 * MINUTE);
    expect(server.tries(FIRST)).toBe(1);
    expect(server.posts()).toEqual([LINE, 'answer 2']);
    expect(server.status(FIRST)).toBe('acked');
  });

  test('a server that doesn\'t know renewals is still polled: a person who writes meanwhile hears', async () => {
    const server = inbox();
    server.fail('/events/renew', () => Object.assign(new Error('Not Found'), { status: 404 }));
    server.add(FIRST, 'first ask');
    const run = await startRun(missing());
    await run.pass(MINUTE);
    server.add(SECOND, 'asked elsewhere', { podId: 'pod-two' });
    await run.pass(6 * MINUTE);
    expect(server.lines('pod-two')).toHaveLength(1);
    expect(run.errors).toEqual([]);
  });

  test('the computer sleeps, again and again: the message uses none of its tries', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    for (let nap = 0; nap < 4; nap += 1) {
      // eslint-disable-next-line no-await-in-loop
      await run.pass(5 * MINUTE);
      run.sleep(HOUR);
    }
    tools.ready = true;
    await run.pass(MINUTE);
    expect(server.tries(FIRST)).toBe(1);
    expect(server.posts()).toEqual([LINE, 'answer 2']);
    expect(server.status(FIRST)).toBe('acked');
  });

  test('hourly check-ins don\'t take the places of messages: a person who writes after a long night still hears', async () => {
    const server = inbox();
    const tools = missing();
    const run = await startRun(tools);
    const checkIns = Array.from({ length: 14 }, (_unused, index) => `cc${String(index).padStart(22, '0')}`);
    for (const id of checkIns) {
      server.add(id, 'Scheduler heartbeat', { type: 'heartbeat', payload: { trigger: 'scheduler', senderIsHuman: undefined } });
      // eslint-disable-next-line no-await-in-loop
      await run.pass(HOUR);
    }
    expect(checkIns.map((id) => server.status(id))).toEqual([...Array(13).fill('acked'), 'delivered']);

    server.add(FIRST, 'first ask', { podId: 'pod-other' });
    await run.pass(5 * MINUTE);
    expect(server.lines('pod-other')).toHaveLength(1);
    expect(server.lines()).toEqual([]);
    tools.ready = true;
    await run.pass(5 * MINUTE);
    expect([server.status(FIRST), server.status(checkIns.at(-1))]).toEqual(['acked', 'acked']);
    // The refused one, then one for each pod.
    expect(run.spawn).toHaveBeenCalledTimes(3);
  });

  test.each([
    ['missing', { ready: false, unusable: false }],
    ['there but can\'t be used', { ready: true, unusable: true }],
  ])('ten messages wait and the tools are %s: an eleventh stays with the server until there is room', async (_name, state) => {
    const server = inbox();
    const ids = Array.from({ length: 11 }, (_unused, index) => `bb${String(index).padStart(22, '0')}`);
    for (const id of ids.slice(0, 10)) server.add(id, `ask ${id}`);
    const tools = { ...missing(), ...state };
    const run = await startRun(tools);
    const [eleventh] = ids.slice(10);
    server.add(eleventh, 'the eleventh ask');
    await run.pass(10 * MINUTE);
    expect(ids.slice(0, 10).map((id) => server.tries(id))).toEqual(Array(10).fill(1));
    expect(server.status(eleventh)).toBe('pending');
    expect(server.tries(eleventh)).toBe(0);

    Object.assign(tools, { ready: true, unusable: false });
    await run.pass(10 * MINUTE);
    expect(ids.map((id) => server.status(id))).toEqual(Array(11).fill('acked'));
  });
});

describe('a message that names nobody', () => {
  test('goes back at once, so another agent can answer, and isn\'t claimed again meanwhile', async () => {
    const server = inbox();
    server.addUnnamed(FIRST, 'can someone look at this?');
    const tools = missing();
    const run = await startRun(tools);
    expect(server.releases).toEqual([[FIRST]]);
    await run.pass(2 * MINUTE);
    expect(server.status(FIRST)).toBe('pending');
    // It still checks in, naming no message of its own.
    expect(server.polls.slice(1).map(({ onlyIds }) => onlyIds)).toEqual([['0'.repeat(24)], ['0'.repeat(24)]]);

    server.passOn(FIRST);
    await run.pass(HOUR);
    tools.ready = true;
    await run.pass(MINUTE);
    expect(server.posts()).toEqual([]);
    expect(run.spawn).toHaveBeenCalledTimes(1);
  });

  test('goes back together with its pod\'s digest', async () => {
    const server = inbox();
    server.addUnnamed(FIRST, 'can someone look at this?');
    server.add(SECOND, 'ambient context', { type: 'message.posted', deliveryMode: 'digest' });
    await startRun(missing());
    expect(server.releases).toEqual([[FIRST, SECOND]]);
    expect([server.status(FIRST), server.status(SECOND)]).toEqual(['pending', 'pending']);
  });

  test('the server doesn\'t answer the hand-back: it is tried again, and another agent can answer', async () => {
    const server = inbox();
    server.addUnnamed(FIRST, 'can someone look at this?');
    server.fail('/events/release');
    const run = await startRun(missing());
    await run.pass(2 * MINUTE);
    expect(server.status(FIRST)).toBe('delivered');
    server.mend('/events/release');
    await run.pass(MINUTE);
    expect(server.releases).toEqual([[FIRST]]);
    expect(server.status(FIRST)).toBe('pending');
    expect(server.tries(FIRST)).toBe(1);
  });

  test('a server that takes nothing back is asked once, and the message is held like any other', async () => {
    const server = inbox();
    server.addUnnamed(FIRST, 'can someone look at this?');
    server.fail('/events/release', () => Object.assign(new Error('Not Found'), { status: 404 }));
    const run = await startRun(missing());
    await run.pass(10 * MINUTE);
    expect(run.logged(/could not hand back/)).toHaveLength(1);
    expect(server.status(FIRST)).toBe('delivered');
    expect(server.posts()).toEqual([LINE]);
  });

  test('nobody else could take it: it is held like any other and answered', async () => {
    const server = inbox();
    server.addUnnamed(FIRST, 'can someone look at this?');
    const tools = missing();
    const run = await startRun(tools);
    await run.pass(30 * MINUTE);
    expect(server.releases).toEqual([[FIRST]]);
    expect(server.status(FIRST)).toBe('delivered');
    expect(server.posts()).toEqual([LINE]);
    tools.ready = true;
    await run.pass(MINUTE);
    expect(server.posts()).toEqual([LINE, 'answer 2']);
  });

  test('one that arrives during the wait goes back too, and the mention stays', async () => {
    const server = inbox();
    server.add(FIRST, 'first ask');
    const tools = missing();
    const run = await startRun(tools);
    await run.pass(5 * MINUTE);
    server.addUnnamed(SECOND, 'can someone look at this?');
    await run.pass(MINUTE);
    expect(server.releases).toEqual([[SECOND]]);
    expect(server.status(FIRST)).toBe('delivered');
    await run.pass(MINUTE);
    expect(server.polls.at(-1).onlyIds).toEqual([FIRST]);
    server.passOn(SECOND);
    tools.ready = true;
    await run.pass(MINUTE);
    expect(run.spawn.mock.calls[1][0]).not.toContain('can someone look at this?');
    expect(server.status(FIRST)).toBe('acked');
  });

  test('tools that are there but can\'t be used: another agent has time to take it', async () => {
    const server = inbox();
    server.addUnnamed(FIRST, 'can someone look at this?');
    const run = await startRun({ ...missing(), ready: true, unusable: true });
    await run.pass(2 * MINUTE);
    expect(server.releases).toEqual([[FIRST]]);
    expect(server.status(FIRST)).toBe('pending');
    expect(run.spawn).toHaveBeenCalledTimes(1);
  });

  test('one that another agent already passed on stays', async () => {
    const server = inbox();
    server.add(FIRST, 'can someone look at this?', { type: 'message.posted', deliveryMode: 'wake', payload: { unnamed: 'handoff' } });
    const run = await startRun(missing());
    await run.pass(5 * MINUTE);
    expect(server.releases).toEqual([]);
    expect(server.posts()).toEqual([LINE]);
  });
});

test('tools at a version the owner chose are not prepared here: a refused turn counts as failed, as before', async () => {
  const server = inbox();
  server.add(FIRST, 'first ask');
  const tools = missing();
  const pinned = { ...commonlyMcpServer(), command: ['npx', '-y', '@commonlyai/mcp@0.3.70'] };
  const run = await startRun(tools, { environment: { mcp: [pinned] } });
  await run.pass(MINUTE);
  expect(run.spawn).toHaveBeenCalledTimes(3);
  expect(server.posts()).toEqual([UNRECOGNISED_FAILURE_NOTICE]);
  expect(tools.prepare).not.toHaveBeenCalled();
});

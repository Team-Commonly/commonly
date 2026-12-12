/**
 * F782: an agent its owner moved to another computer has every key the old
 * copy holds revoked, and the server answers that copy with 401 and code
 * `agent_moved`. The copy was retired on purpose, so both loops stop on the
 * first such answer, with the server's words, instead of counting it as one
 * of three auth failures and advising a key rotation. Any other 401 still
 * gets its three tries.
 */
import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';

const sessionsTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agent-moved-test-'));

await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => sessionsTmpDir },
  homedir: () => sessionsTmpDir,
}));

await jest.unstable_mockModule('../src/lib/api.js', () => ({
  createClient: jest.fn(),
  login: jest.fn(),
}));

const { createClient } = await import('../src/lib/api.js');
const { performRun } = await import('../src/commands/agent.js');
const { startPoller } = await import('../src/lib/poller.js');
const { agentMovedError, isAgentMoved } = await import('../src/lib/agent-moved.js');
const stubAdapter = (await import('../src/lib/adapters/stub.js')).default;

const EVENTS = '/api/agents/runtime/events';
const MOVED_TEXT = 'This agent was moved to another computer by its owner, so this copy has stopped. Nothing here needs fixing; the agent runs where it was moved to.';
const refusal = (body) => Object.assign(new Error('Request failed with status 401'), { status: 401, body });
const movedRefusal = () => refusal({ message: 'Agent moved', code: 'agent_moved', error: MOVED_TEXT });
const plainRefusal = () => refusal({ message: 'Token revoked' });

// A server whose every events poll is refused with `makeError()`.
const refusingServer = (makeError) => {
  const polls = [];
  const get = jest.fn((route, params) => {
    if (route !== EVENTS) return Promise.resolve({});
    polls.push(params);
    return Promise.reject(makeError());
  });
  const post = jest.fn(async () => ({}));
  createClient.mockReturnValue({ get, post });
  return { polls };
};
const drain = async () => {
  for (let i = 0; i < 40; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setImmediate(resolve); });
  }
};

afterAll(() => fs.rmSync(sessionsTmpDir, { recursive: true, force: true }));
beforeEach(() => {
  jest.clearAllMocks();
  fs.rmSync(path.join(sessionsTmpDir, '.commonly'), { recursive: true, force: true });
});

describe('the moved answer', () => {
  test('is a 401 with its code, and nothing else', () => {
    expect(isAgentMoved(movedRefusal())).toBe(true);
    expect(isAgentMoved(plainRefusal())).toBe(false);
    expect(isAgentMoved(Object.assign(new Error('x'), { status: 403, body: { code: 'agent_moved' } }))).toBe(false);
    expect(isAgentMoved(null)).toBe(false);
  });

  test('carries the server\'s words, or plain ones when it sent none', () => {
    const stop = agentMovedError(movedRefusal());
    expect(stop.message).toBe(MOVED_TEXT);
    expect(stop.code).toBe('agent_moved');
    expect(agentMovedError(refusal({ code: 'agent_moved' })).message).toMatch(/moved to another computer/);
  });
});

// A server with work: its first events poll returns `page`; every later poll
// answers with `later()` (nothing, by default). Each pod's context read
// answers with `context(podId)`, a pod with no focus by default, and each ack
// with `ack(eventId)`.
const workServer = ({ page, later, context, ack }) => {
  const polls = [];
  let served = false;
  const get = jest.fn((route, params) => {
    if (route === EVENTS) {
      polls.push(params);
      if (!served) {
        served = true;
        return Promise.resolve({ events: page });
      }
      return later ? later() : Promise.resolve({ events: [] });
    }
    const contextOf = String(route).match(/\/pods\/([^/]+)\/context$/);
    if (contextOf) {
      const podId = decodeURIComponent(contextOf[1]);
      return context ? context(podId) : Promise.resolve({ focus: { podId, revision: 0, focus: null } });
    }
    if (String(route).endsWith('/messages')) return Promise.resolve({ messages: [] });
    if (String(route).endsWith('/memory')) return Promise.resolve({ sections: {} });
    return Promise.resolve({});
  });
  const post = jest.fn(async (route) => {
    const acked = String(route).match(/\/events\/([^/]+)\/ack$/);
    if (acked && ack) return ack(acked[1]);
    return {};
  });
  createClient.mockReturnValue({ get, post });
  return { polls, get, post };
};
const wake = (id, podId) => ({
  _id: id, type: 'chat.mention', podId, agentName: 'my-stub', instanceId: 'default',
  payload: { content: `ask ${id}`, deliveryId: `nonce-${id}` },
});

describe('agent run (performRun)', () => {
  const startRun = ({ spawn = jest.fn(async () => ({ text: 'ok' })) } = {}) => {
    const scheduled = [];
    const errors = [];
    performRun({
      instanceUrl: 'http://localhost:5000',
      token: 'cm_agent_test',
      adapter: { name: 'stub', detect: stubAdapter.detect, spawn },
      agentName: 'my-stub',
      retryJitterRatio: 0,
      intervalMs: 5000,
      setTimeoutImpl: (callback, delayMs) => { scheduled.push({ callback, delayMs }); return 0; },
      setIntervalImpl: () => 0,
      clearIntervalImpl: () => {},
      setDeadlineTimeoutImpl: () => 0,
      clearDeadlineTimeoutImpl: () => {},
      onError: (error) => errors.push(error),
    });
    // Runs every poll the loop schedules, until it schedules none.
    const runScheduled = async () => {
      for (let round = 0; round < 10 && scheduled.length; round += 1) {
        const { callback } = scheduled.shift();
        callback();
        // eslint-disable-next-line no-await-in-loop
        await drain();
      }
    };
    return { errors, scheduled, runScheduled, spawn };
  };

  test('stops on the first moved answer, with the server\'s words', async () => {
    const server = refusingServer(movedRefusal);
    const run = startRun();
    await drain();
    await run.runScheduled();
    expect(server.polls).toHaveLength(1);
    expect(run.errors).toHaveLength(1);
    expect(run.errors[0]).toMatchObject({ message: MOVED_TEXT, code: 'agent_moved' });
    expect(run.scheduled).toHaveLength(0);
  });

  // The move can land while a turn runs: the turn's ack is then the first
  // request to hear it. The next pod's turn must not start on a revoked key.
  test('a moved answer to an ack stops before the next pod\'s turn', async () => {
    const server = workServer({ page: [wake('evt-a', 'pod-a'), wake('evt-b', 'pod-b')], ack: () => Promise.reject(movedRefusal()) });
    const run = startRun();
    await drain();
    await run.runScheduled();
    expect(run.spawn).toHaveBeenCalledTimes(1);
    expect(run.errors).toContainEqual(expect.objectContaining({ message: MOVED_TEXT, code: 'agent_moved' }));
    expect(run.errors.map((error) => error.message)).not.toContainEqual(expect.stringMatching(/^Ack failed/));
    expect(server.polls).toHaveLength(1);
    expect(run.scheduled).toHaveLength(0);
  });

  // One pod's batch ran as one turn; the moved answer comes to its first ack.
  // The batch's later events ran too but were never acked: they go back with
  // the rest of what the stopped run holds, as the turn-time stop hands back.
  test('a moved answer to a batch\'s first ack hands back the batch\'s other events too', async () => {
    const server = workServer({
      page: [wake('evt-a', 'pod-a'), wake('evt-b', 'pod-a')],
      ack: () => Promise.reject(movedRefusal()),
    });
    const run = startRun();
    await drain();
    await run.runScheduled();
    expect(run.spawn).toHaveBeenCalledTimes(1);
    expect(run.errors).toContainEqual(expect.objectContaining({ code: 'agent_moved' }));
    const acks = server.post.mock.calls.filter(([route]) => String(route).endsWith('/ack'));
    expect(acks).toHaveLength(1);
    const released = server.post.mock.calls
      .filter(([route]) => route === '/api/agents/runtime/events/release')
      .flatMap(([, body]) => body.events.map((entry) => entry.eventId));
    expect(released).toEqual(expect.arrayContaining(['evt-b']));
  });

  // A moved answer inside a turn reaches the loop wrapped (the pod's context
  // read wraps its cause). It is still a stop, not a failed turn to retry.
  test('a moved answer inside a turn stops the run instead of scheduling a retry', async () => {
    workServer({ page: [wake('evt-a', 'pod-a')], context: () => Promise.reject(movedRefusal()) });
    const run = startRun();
    await drain();
    await run.runScheduled();
    expect(run.errors).toContainEqual(expect.objectContaining({ message: MOVED_TEXT, code: 'agent_moved' }));
    expect(run.errors.filter((error) => error.code === 'agent_spawn_retry_scheduled')).toHaveLength(0);
    expect(run.spawn).not.toHaveBeenCalled();
    expect(run.scheduled).toHaveLength(0);
  });

  test('a moved answer inside a private ask\'s turn stops the run too', async () => {
    const ask = {
      ...wake('evt-ask', 'pod-a'),
      type: 'agent.ask',
      payload: { requestId: 'req-1', fromAgent: 'peer', question: 'review this?', deliveryId: 'nonce-evt-ask' },
    };
    workServer({ page: [ask], context: () => Promise.reject(movedRefusal()) });
    const run = startRun();
    await drain();
    await run.runScheduled();
    expect(run.errors).toContainEqual(expect.objectContaining({ message: MOVED_TEXT, code: 'agent_moved' }));
    expect(run.errors.filter((error) => error.code === 'agent_spawn_retry_scheduled')).toHaveLength(0);
    expect(run.scheduled).toHaveLength(0);
  });

  // The provider refused one pod's batch for its content, so its items run one
  // at a time; the first one's context read hears the agent moved. That is a
  // stop, not a failure to retry, and the batch's items go back to the server.
  test('a moved answer while a refused batch runs its items alone stops the run and hands both back', async () => {
    let contextReads = 0;
    const server = workServer({
      page: [wake('evt-a', 'pod-a'), wake('evt-b', 'pod-a')],
      context: (podId) => {
        contextReads += 1;
        // The composite turn's read answers; the first item's own read hears the move.
        if (contextReads === 1) return Promise.resolve({ focus: { podId, revision: 0, focus: null } });
        return Promise.reject(movedRefusal());
      },
    });
    const spawn = jest.fn(async () => {
      throw new Error('codex turn failed: This content was flagged for possible cybersecurity risk. '
        + 'If this seems wrong, try rephrasing your request.');
    });
    const run = startRun({ spawn });
    await drain();
    await run.runScheduled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(contextReads).toBe(2);
    expect(run.errors).toContainEqual(expect.objectContaining({ message: MOVED_TEXT, code: 'agent_moved' }));
    expect(run.errors.filter((error) => error.code === 'agent_spawn_retry_scheduled')).toHaveLength(0);
    expect(run.scheduled).toHaveLength(0);
    expect(server.post.mock.calls.filter(([route]) => String(route).endsWith('/ack'))).toHaveLength(0);
    const released = server.post.mock.calls
      .filter(([route]) => route === '/api/agents/runtime/events/release')
      .flatMap(([, body]) => body.events.map((entry) => entry.eventId));
    expect(released).toEqual(expect.arrayContaining(['evt-a', 'evt-b']));
  });

  // An open circuit walks its wait in one-minute inbox checks. A check that
  // hears the agent moved stops there, not after the whole wait.
  test('a moved answer during a circuit wait stops the run at that check', async () => {
    const server = workServer({ page: [wake('evt-a', 'pod-a')], later: () => Promise.reject(movedRefusal()) });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(new Error('claude exited with code 1: Credit balance is too low')) });
    await drain();
    expect(run.errors[0]).toMatchObject({ code: 'agent_spawn_retry_scheduled', circuitOpen: true });
    expect(run.scheduled).toHaveLength(1);
    const { callback } = run.scheduled.shift();
    callback();
    await drain();
    expect(server.polls).toHaveLength(2);
    expect(run.errors.at(-1)).toMatchObject({ message: MOVED_TEXT, code: 'agent_moved' });
    expect(run.scheduled).toHaveLength(0);
  });

  test('any other refusal still gets three tries before it stops', async () => {
    const server = refusingServer(plainRefusal);
    const run = startRun();
    await drain();
    await run.runScheduled();
    expect(server.polls).toHaveLength(3);
    expect(run.errors.at(-1).message).toMatch(/rejected 3 times in a row/);
  });
});

describe('agent connect (startPoller)', () => {
  const poll = (makeError) => {
    const server = refusingServer(makeError);
    const errors = [];
    const handle = startPoller({
      instanceUrl: 'http://localhost:5000',
      token: 'cm_test',
      agentName: 'my-agent',
      intervalMs: 10,
      longPollWaitMs: 0,
      onEvent: async () => ({ outcome: 'acknowledged' }),
      onError: (error) => errors.push(error),
    });
    return { server, errors, handle };
  };
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  test('stops on the first moved answer, with the server\'s words', async () => {
    const { server, errors, handle } = poll(movedRefusal);
    await sleep(200);
    handle.stop();
    expect(server.polls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: MOVED_TEXT, code: 'agent_moved' });
  });

  test('a moved answer to an ack stops before the next event is handled', async () => {
    workServer({
      page: [wake('evt-a', 'pod-a'), wake('evt-b', 'pod-a')],
      later: () => new Promise(() => {}),
      ack: () => Promise.reject(movedRefusal()),
    });
    const errors = [];
    const onEvent = jest.fn(async () => ({ outcome: 'acknowledged' }));
    const handle = startPoller({
      instanceUrl: 'http://localhost:5000',
      token: 'cm_test',
      agentName: 'my-agent',
      intervalMs: 10,
      longPollWaitMs: 0,
      onEvent,
      onError: (error) => errors.push(error),
    });
    await sleep(200);
    handle.stop();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([expect.objectContaining({ message: MOVED_TEXT, code: 'agent_moved' })]);
    expect(createClient.mock.results[0].value.get.mock.calls.filter(([route]) => route === EVENTS)).toHaveLength(1);
  });

  test('any other refusal still gets three tries before it stops', async () => {
    const { server, errors, handle } = poll(plainRefusal);
    await sleep(300);
    handle.stop();
    expect(server.polls).toHaveLength(3);
    expect(errors.at(-1).message).toMatch(/rejected 3 times in a row/);
  });
});

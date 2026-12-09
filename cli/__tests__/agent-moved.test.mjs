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

describe('agent run (performRun)', () => {
  const startRun = () => {
    const scheduled = [];
    const errors = [];
    performRun({
      instanceUrl: 'http://localhost:5000',
      token: 'cm_agent_test',
      adapter: { name: 'stub', detect: stubAdapter.detect, spawn: jest.fn(async () => ({ text: 'ok' })) },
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
    return { errors, scheduled, runScheduled };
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

  test('any other refusal still gets three tries before it stops', async () => {
    const { server, errors, handle } = poll(plainRefusal);
    await sleep(300);
    handle.stop();
    expect(server.polls).toHaveLength(3);
    expect(errors.at(-1).message).toMatch(/rejected 3 times in a row/);
  });
});

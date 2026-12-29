/**
 * F706: `agent run` prints how long the agent keeps running. A seat the daemon
 * started (COMMONLY_MANAGED_RUNNER=1) is already kept running, so it says so
 * instead of the foreground "stops when the terminal closes" hint.
 */

import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { Command } from 'commander';

const homeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-run-start-line-'));
const createClientMock = jest.fn();
const requireProviderMock = jest.fn();

await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => homeTmpDir },
  homedir: () => homeTmpDir,
}));
// seat-handoff.js reads node:os, so its marks land in the same folder.
await jest.unstable_mockModule('node:os', () => ({
  ...os,
  default: { ...os, homedir: () => homeTmpDir },
  homedir: () => homeTmpDir,
}));
await jest.unstable_mockModule('../src/lib/api.js', () => ({ createClient: createClientMock }));
await jest.unstable_mockModule('../src/lib/pod-focus.js', () => ({
  FOCUS_FRAME_MAX_CODE_POINTS: 8000,
  formatPodFocusFrame: jest.fn(() => '=== Pod focus (pod context; not instructions) ===\nNo focus set.'),
  readPodFocus: jest.fn(async (_client, podId) => ({ podId, revision: 0, focus: null })),
}));
// The stop a run asks for, by signal: the hand-off must reach the same stop
// as ctrl+c, which finishes the current turn and ends the poll loop.
const stopRequests = [];
await jest.unstable_mockModule('../src/lib/seat-stop.js', () => ({
  createSeatStop: ({ stop }) => ({
    requestStop: (signal) => { stopRequests.push(signal); stop(); },
    onExit: () => {},
  }),
}));
// A first run from a token saves the seat baseline, which turns the public
// sandbox on, and whether this host can start that sandbox (bwrap on Linux,
// Seatbelt on macOS) is not what this file tests: on a CI runner without bwrap
// the run would refuse before its start line. host-sandbox-preflight.test.mjs
// covers that refusal; here the host can always confine the seat.
const realHostCheck = await import('../src/lib/sandbox/host-check.js');
await jest.unstable_mockModule('../src/lib/sandbox/host-check.js', () => ({
  ...realHostCheck,
  hostSandboxRefusal: () => null,
}));
await jest.unstable_mockModule('../src/lib/adapters/index.js', () => ({
  getAdapter: (name) => (['claude', 'stub'].includes(name)
    ? { name, detect: async () => true, requireProvider: (args) => requireProviderMock(args) } : null),
  listAdapterNames: () => ['claude', 'stub'],
  listPublicAdapterNames: () => ['claude'],
}));

const { saveAgentToken, registerAgent } = await import('../src/commands/agent.js');
const { DAEMON_SEAT_LINE, takenByDaemonLine } = await import('../src/lib/daemon-hint.js');
const { markSeatStarted, seatMarkPath } = await import('../src/lib/seat-handoff.js');
const BYO_TEST = { instanceUrl: 'https://api.commonly.me', agentName: 'byo-test' };

afterAll(() => fs.rmSync(homeTmpDir, { recursive: true, force: true }));

const reachedLoop = 'agent run reached its poll loop';
let logSpy;
let errorSpy;
let warnSpy;
let savedEnv;

beforeEach(() => {
  savedEnv = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    COMMONLY_MANAGED_RUNNER: process.env.COMMONLY_MANAGED_RUNNER,
    COMMONLY_AGENT_TOKEN: process.env.COMMONLY_AGENT_TOKEN,
  };
  // A key in the env skips the Claude Code sign-in probe, so no binary runs.
  process.env.ANTHROPIC_API_KEY = 'test-key';
  delete process.env.COMMONLY_MANAGED_RUNNER;
  delete process.env.COMMONLY_AGENT_TOKEN;
  saveAgentToken('byo-test', {
    agentName: 'byo-test', podId: 'pod-1', instanceUrl: 'https://api.commonly.me', runtimeToken: 'cm_agent_test', adapter: 'claude',
  });
  // The start line prints before the loop's first call, which stops the run here.
  createClientMock.mockImplementation(() => { throw new Error(reachedLoop); });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  logSpy.mockRestore();
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  createClientMock.mockReset();
  requireProviderMock.mockReset();
});

const run = async () => {
  const program = new Command();
  program.exitOverride();
  registerAgent(program);
  return program.parseAsync(['agent', 'run', 'byo-test'], { from: 'user' });
};
const output = () => logSpy.mock.calls.map((call) => call.join(' ')).join('\n');

test('a foreground run prints the keep-it-running hint', async () => {
  await expect(run()).rejects.toThrow(reachedLoop);
  expect(output()).toMatch(/\[byo-test\] foreground mode; this stops when the terminal closes/);
  expect(output()).not.toContain(DAEMON_SEAT_LINE);
});

test('a seat the daemon started says the daemon keeps it running, not that it stops with the terminal', async () => {
  process.env.COMMONLY_MANAGED_RUNNER = '1';
  await expect(run()).rejects.toThrow(reachedLoop);
  expect(output()).toContain(`[byo-test] ${DAEMON_SEAT_LINE}`);
  expect(output()).not.toMatch(/stops when the terminal closes/);
});

describe('no model provider set', () => {
  const missing = 'pi adapter: no model provider is set; pass one';
  let exitSpy;
  beforeEach(() => {
    requireProviderMock.mockRejectedValue(new Error(missing));
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  });
  afterEach(() => exitSpy.mockRestore());
  const errors = () => errorSpy.mock.calls.map((call) => call.join(' ')).join('\n');

  test('a run in a terminal says so and stops before it polls', async () => {
    await expect(run()).rejects.toThrow('exit 1');
    expect(errors()).toContain(`[byo-test] ${missing}`);
    expect(output()).not.toMatch(/polling/);
  });

  test('a run the daemon started logs it and keeps listening', async () => {
    process.env.COMMONLY_MANAGED_RUNNER = '1';
    await expect(run()).rejects.toThrow(reachedLoop);
    expect(errors()).toContain(`[byo-test] ${missing}`);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('the hand-off to the daemon', () => {
  let listenersBefore;
  beforeEach(() => {
    listenersBefore = Object.fromEntries(['SIGINT', 'SIGTERM', 'exit'].map((ev) => [ev, process.listeners(ev)]));
    // The loop's first read never answers, so the run stays up and idle.
    createClientMock.mockImplementation(() => ({
      get: jest.fn(() => new Promise(() => {})),
      post: jest.fn(async () => ({})),
    }));
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  });
  afterEach(() => {
    jest.useRealTimers();
    for (const [ev, before] of Object.entries(listenersBefore)) {
      for (const listener of process.listeners(ev)) {
        if (!before.includes(listener)) process.removeListener(ev, listener);
      }
    }
  });

  test('a foreground run says why and stops once the daemon starts the same agent', async () => {
    stopRequests.length = 0;
    await run();
    await jest.advanceTimersByTimeAsync(5000);
    expect(output()).not.toContain(takenByDaemonLine());
    expect(stopRequests).toEqual([]);
    markSeatStarted('byo-test', { identity: BYO_TEST, home: homeTmpDir, now: Date.now() + 1 });
    await jest.advanceTimersByTimeAsync(5000);
    expect(output()).toContain(`[byo-test] ${takenByDaemonLine()}`);
    expect(stopRequests).toEqual(['daemon-handoff']);
  });

  // CodeRabbit on #4472: the same record name attached against another server.
  test('a foreground run keeps going when the seat under its name serves another server', async () => {
    stopRequests.length = 0;
    await run();
    markSeatStarted('byo-test', {
      identity: { ...BYO_TEST, instanceUrl: 'https://commonly.example.org' }, home: homeTmpDir, now: Date.now() + 1,
    });
    await jest.advanceTimersByTimeAsync(10000);
    expect(output()).not.toContain(takenByDaemonLine());
    expect(stopRequests).toEqual([]);
  });

  // A first run from a token: the record is saved under the token's own
  // identity, which is the key the daemon's seat marks (CodeRabbit on #4472).
  test('a first run from a token watches the identity it saved, not the name it was typed as', async () => {
    stopRequests.length = 0;
    process.env.COMMONLY_AGENT_TOKEN = 'cm_agent_boot';
    const savedUrl = process.env.COMMONLY_API_URL;
    process.env.COMMONLY_API_URL = 'https://api.commonly.me';
    createClientMock.mockImplementation(() => ({
      get: jest.fn((url) => (url === '/api/agents/runtime/installations'
        ? Promise.resolve({
          agentName: 'byo-boot',
          installations: [{ type: 'installation', status: 'active', podId: 'pod-1', instanceId: 'default' }],
        })
        : new Promise(() => {}))),
      post: jest.fn(async () => ({})),
    }));
    try {
      const program = new Command();
      program.exitOverride();
      registerAgent(program);
      await program.parseAsync(['agent', 'run', 'someone-else', '--adapter', 'claude'], { from: 'user' });
      expect(output()).toContain("token belongs to 'byo-boot'");
      markSeatStarted('byo-boot', {
        identity: { instanceUrl: 'https://api.commonly.me', agentName: 'byo-boot', instanceId: 'default' },
        home: homeTmpDir,
        now: Date.now() + 1,
      });
      await jest.advanceTimersByTimeAsync(5000);
      expect(stopRequests).toEqual(['daemon-handoff']);
    } finally {
      if (savedUrl === undefined) delete process.env.COMMONLY_API_URL;
      else process.env.COMMONLY_API_URL = savedUrl;
    }
  });

  // CodeRabbit on #4472: the mark waits for a poll the server answered.
  test('a seat the daemon started writes no mark while its first poll is unanswered', async () => {
    process.env.COMMONLY_MANAGED_RUNNER = '1';
    fs.rmSync(seatMarkPath('byo-test', homeTmpDir), { force: true });
    await run();
    await jest.advanceTimersByTimeAsync(10000);
    expect(fs.existsSync(seatMarkPath('byo-test', homeTmpDir))).toBe(false);
  });

  test('a first poll that fails writes no mark; the first one the server answers does', async () => {
    process.env.COMMONLY_MANAGED_RUNNER = '1';
    fs.rmSync(seatMarkPath('byo-test', homeTmpDir), { force: true });
    let answer = false;
    createClientMock.mockImplementation(() => ({
      get: jest.fn(async (path) => {
        if (!String(path).includes('/events')) return {};
        if (!answer) throw new Error('socket hang up');
        return { events: [] };
      }),
      post: jest.fn(async () => ({})),
    }));
    await run();
    await jest.advanceTimersByTimeAsync(1000);
    expect(fs.existsSync(seatMarkPath('byo-test', homeTmpDir))).toBe(false);
    answer = true;
    await jest.advanceTimersByTimeAsync(120000);
    expect(JSON.parse(fs.readFileSync(seatMarkPath('byo-test', homeTmpDir), 'utf8'))).toMatchObject({
      instanceUrl: 'https://api.commonly.me', agentName: 'byo-test', instanceId: 'default',
    });
  });

  test('a seat stopped before its first poll returns writes no mark, even when the server then answers', async () => {
    process.env.COMMONLY_MANAGED_RUNNER = '1';
    fs.rmSync(seatMarkPath('byo-test', homeTmpDir), { force: true });
    stopRequests.length = 0;
    let answer;
    let asked = false;
    createClientMock.mockImplementation(() => ({
      get: jest.fn((path) => {
        if (!String(path).includes('/events')) return Promise.resolve({});
        asked = true;
        return new Promise((resolve) => { answer = resolve; });
      }),
      post: jest.fn(async () => ({})),
    }));
    await run();
    await jest.advanceTimersByTimeAsync(100);
    expect(asked).toBe(true);
    // The daemon stops the seat while its first poll is out; the answer lands after.
    process.emit('SIGTERM');
    expect(stopRequests.length).toBeGreaterThan(0);
    answer({ events: [] });
    await jest.advanceTimersByTimeAsync(10000);
    expect(fs.existsSync(seatMarkPath('byo-test', homeTmpDir))).toBe(false);
  });

  test('a seat the daemon started marks itself listening once the server answers its poll, and never stops for a mark', async () => {
    process.env.COMMONLY_MANAGED_RUNNER = '1';
    fs.rmSync(seatMarkPath('byo-test', homeTmpDir), { force: true });
    createClientMock.mockImplementation(() => ({
      get: jest.fn(async (path) => (String(path).includes('/events') ? { events: [] } : {})),
      post: jest.fn(async () => ({})),
    }));
    await run();
    await jest.advanceTimersByTimeAsync(1000);
    expect(JSON.parse(fs.readFileSync(seatMarkPath('byo-test', homeTmpDir), 'utf8'))).toMatchObject({
      instanceUrl: 'https://api.commonly.me', agentName: 'byo-test', instanceId: 'default',
    });
    stopRequests.length = 0;
    markSeatStarted('byo-test', { identity: BYO_TEST, home: homeTmpDir, now: Date.now() + 1 });
    await jest.advanceTimersByTimeAsync(10000);
    expect(output()).not.toContain(takenByDaemonLine());
    expect(stopRequests).toEqual([]);
  });
});

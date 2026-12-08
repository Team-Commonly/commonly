/**
 * F706: on the same HOME, the daemon's seat and a foreground run share one
 * token record. The seat marks that it is listening once its run is past its
 * start checks, and that mark tells a foreground run of the same server and
 * agent that started earlier to stop; a run that started after the seat is
 * left alone.
 */
import { jest } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  armForegroundHandoff, markSeatStarted, seatMarkPath, seatStartedSince, watchForDaemonSeat,
} from '../src/lib/seat-handoff.js';
import { createDaemonSupervisor } from '../src/lib/daemon-supervisor.js';
import { DAEMON_SEAT_LINE, takenByDaemonLine } from '../src/lib/daemon-hint.js';

let home;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'seat-handoff-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const ID = { instanceUrl: 'https://api.commonly.me', agentName: 'scout', instanceId: 'default' };

test('a seat started after the run counts; one started before it, or none, does not', () => {
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(false);
  markSeatStarted('scout', { identity: ID, home, now: 2_000 });
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(true);
  expect(seatStartedSince('scout', 2_000, { identity: ID, home })).toBe(false);
  expect(seatStartedSince('scout', 3_000, { identity: ID, home })).toBe(false);
  // Another agent's seat is not this one's.
  expect(seatStartedSince('forge', 1_000, { identity: ID, home })).toBe(false);
});

test('each instance has its own mark, and the mark is private and names its server and agent', () => {
  const laptop = { ...ID, instanceId: 'laptop' };
  markSeatStarted('scout@laptop', { identity: laptop, home, now: 2_000 });
  expect(seatStartedSince('scout@laptop', 1_000, { identity: laptop, home })).toBe(true);
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(false);
  expect(JSON.parse(readFileSync(seatMarkPath('scout@laptop', home), 'utf8'))).toEqual({
    startedAt: new Date(2_000).toISOString(), instanceUrl: 'https://api.commonly.me', agentName: 'scout', instanceId: 'laptop',
  });
  if (process.platform !== 'win32') expect(statSync(seatMarkPath('scout@laptop', home)).mode & 0o777).toBe(0o600);
});

// CodeRabbit on #4472: `detach scout --force` removes only local files, so a
// run of scout against server A keeps going, and scout attached against server
// B reuses the record name. B's seat must not stop A's run.
test('a mark for another server, agent or instance under the same record name counts as none', () => {
  markSeatStarted('scout', { identity: { ...ID, instanceUrl: 'https://commonly.example.org' }, home, now: 2_000 });
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(false);
  markSeatStarted('scout', { identity: { ...ID, agentName: 'scout-two' }, home, now: 2_000 });
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(false);
  markSeatStarted('scout', { identity: { ...ID, instanceId: 'laptop' }, home, now: 2_000 });
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(false);
  // The same server and agent, spelled as the record may spell them, count.
  markSeatStarted('scout', {
    identity: { instanceUrl: 'https://API.commonly.me/', agentName: 'Scout', instanceId: undefined }, home, now: 2_000,
  });
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(true);
  // A run that can't name its own server and agent never stops for a mark.
  expect(seatStartedSince('scout', 1_000, { identity: {}, home })).toBe(false);
});

test('a name with a path in it stays inside the marks folder', () => {
  expect(seatMarkPath('../../etc/x', home)).toBe(join(home, '.commonly', 'daemon', 'seats', '.._.._etc_x.started'));
});

test('a mark that is not one, or names no server and agent, counts as none', () => {
  markSeatStarted('scout', { identity: ID, home, now: 2_000 });
  writeFileSync(seatMarkPath('scout', home), 'not a time');
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(false);
  writeFileSync(seatMarkPath('scout', home), `${new Date(2_000).toISOString()}\n`);
  expect(seatStartedSince('scout', 1_000, { identity: ID, home })).toBe(false);
});

test('the watch calls back once when the daemon takes the agent, then stops checking', () => {
  let tick = () => {};
  const cleared = [];
  const onTaken = jest.fn();
  watchForDaemonSeat({
    recordKey: 'scout', identity: ID, startedAt: 1_000, onTaken, home,
    setIntervalFn: (fn) => { tick = fn; return { unref() {} }; },
    clearIntervalFn: (timer) => cleared.push(timer),
  });
  tick();
  expect(onTaken).not.toHaveBeenCalled();
  markSeatStarted('scout', { identity: ID, home, now: 2_000 });
  tick();
  tick();
  expect(onTaken).toHaveBeenCalledTimes(1);
  expect(cleared).toHaveLength(1);
});

test('a stopped watch never calls back', () => {
  let tick = () => {};
  const onTaken = jest.fn();
  const stop = watchForDaemonSeat({
    recordKey: 'scout', identity: ID, startedAt: 1_000, onTaken, home,
    setIntervalFn: (fn) => { tick = fn; return {}; },
    clearIntervalFn: () => {},
  });
  stop();
  markSeatStarted('scout', { identity: ID, home, now: 2_000 });
  tick();
  expect(onTaken).not.toHaveBeenCalled();
});

// A seat with a saved record and nothing else to check, as the supervisor
// tests set one up. Every side effect is injected.
const supervisorFor = ({ log = () => {}, timers = [], spawnThrows = false }) => {
  const children = [];
  const order = [];
  const supervisor = createDaemonSupervisor({
    record: { machineId: 'machine-a', instanceUrl: 'https://api.commonly.me', daemonToken: 'cm_daemon_x' },
    client: {
      get: jest.fn(async () => ({
        agents: [{ agentName: 'scout', instanceId: 'default', state: 'bound', podIds: ['pod-1'], runtime: { runtimeType: 'wrapper' } }],
      })),
      post: jest.fn(),
    },
    spawnChild: jest.fn((key) => {
      if (spawnThrows) throw new Error('seat log could not open');
      order.push(`spawn ${key}`);
      const child = new EventEmitter();
      child.kill = jest.fn();
      children.push(child);
      return child;
    }),
    loadToken: jest.fn((name) => ({ agentName: name, adapter: 'claude' })),
    saveToken: jest.fn(),
    resolveAdapter: jest.fn(),
    log,
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeoutFn: jest.fn(),
  });
  return { supervisor, children, order };
};

// A foreground run of scout, armed as `agent run` arms it, with its watch
// ticked by hand.
const foregroundRun = () => {
  let tick = () => {};
  const stop = jest.fn();
  const lines = [];
  armForegroundHandoff({
    env: {},
    recordKey: 'scout',
    identity: ID,
    startedAt: Date.now() - 1,
    log: (line) => lines.push(line),
    stop,
    home,
    setIntervalFn: (fn) => { tick = fn; return {}; },
    clearIntervalFn: () => {},
  });
  return { tick: () => tick(), stop, lines };
};
// The seat's own run reaching its loop: what `agent run` does under the daemon.
const seatListens = () => armForegroundHandoff({
  env: { COMMONLY_MANAGED_RUNNER: '1' }, recordKey: 'scout', identity: ID, startedAt: 0, log: () => {}, stop: () => {}, home,
});

describe('only a seat that is listening takes over (CodeRabbit on #4472)', () => {
  test('a seat that spawns and then exits at a start check never stops the foreground run', async () => {
    const timers = [];
    const fg = foregroundRun();
    const { supervisor, children } = supervisorFor({ timers });
    await supervisor.tick();
    children[0].emit('spawn');
    fg.tick();
    // It exits at a preflight check, before its loop: the foreground keeps serving.
    children[0].emit('exit', 1);
    fg.tick();
    expect(fg.stop).not.toHaveBeenCalled();
    expect(existsSync(seatMarkPath('scout', home))).toBe(false);
  });

  test('a foreground run of the same agent stops once the seat it handed to is listening', async () => {
    const fg = foregroundRun();
    const { supervisor, children } = supervisorFor({});
    await supervisor.tick();
    children[0].emit('spawn');
    fg.tick();
    expect(fg.stop).not.toHaveBeenCalled();
    seatListens();
    fg.tick();
    expect(fg.stop).toHaveBeenCalledTimes(1);
    expect(fg.lines).toEqual([takenByDaemonLine()]);
  });

  // Node reports a child that fails to spawn with 'error' and never 'exit'
  // (CodeRabbit on #4472).
  test('a child that fails to spawn is cleared and respawned like an exit', async () => {
    const timers = [];
    const { supervisor, children, order } = supervisorFor({ timers });
    await supervisor.tick();
    children[0].emit('error', Object.assign(new Error('spawn node EAGAIN'), { code: 'EAGAIN' }));
    expect(supervisor.agentStates()[0]).toMatchObject({
      state: 'crashed', restarts: 1, lastError: 'child failed to start: spawn node EAGAIN',
    });
    timers.at(-1).fn();
    children[1].emit('spawn');
    expect(order).toEqual(['spawn scout', 'spawn scout']);
    expect(supervisor.agentStates()[0].state).toBe('running');
  });

  test('an error after the child started is only logged; its exit still decides', async () => {
    const timers = [];
    const lines = [];
    const { supervisor, children } = supervisorFor({ timers, log: (line) => lines.push(line) });
    await supervisor.tick();
    children[0].emit('spawn');
    const armed = timers.length;
    children[0].emit('error', new Error('kill EPERM'));
    expect(lines.join('\n')).toContain('[scout] child error: kill EPERM');
    expect(timers).toHaveLength(armed);
    expect(supervisor.agentStates()[0].state).toBe('running');
    children[0].emit('exit', 1);
    expect(timers).toHaveLength(armed + 1);
  });
});

describe('agent run: the seat marks, the foreground watches', () => {
  test('a seat the daemon started marks that it is listening, for its server and agent, and never watches', () => {
    const watch = jest.fn();
    const mark = jest.fn();
    const armed = armForegroundHandoff({
      env: { COMMONLY_MANAGED_RUNNER: '1' }, recordKey: 'scout', identity: ID, startedAt: 0, log: () => {}, stop: () => {}, watch, mark,
    });
    expect(armed).toBeNull();
    expect(watch).not.toHaveBeenCalled();
    expect(mark).toHaveBeenCalledWith('scout', { identity: ID });
  });

  // CodeRabbit on #4472: a seat whose first poll hangs must not mark, or the
  // foreground run stops while nothing receives the agent's messages.
  test('a seat marks only once its run is serving, and never while its first poll is unanswered', async () => {
    const mark = jest.fn();
    let serve;
    const serving = new Promise((resolve) => { serve = resolve; });
    armForegroundHandoff({
      env: { COMMONLY_MANAGED_RUNNER: '1' }, recordKey: 'scout', identity: ID, startedAt: 0, log: () => {}, stop: () => {}, mark, serving,
    });
    await Promise.resolve();
    expect(mark).not.toHaveBeenCalled();
    serve();
    await serving;
    await Promise.resolve();
    expect(mark).toHaveBeenCalledWith('scout', { identity: ID });
  });

  test('a run that never serves never marks', async () => {
    const mark = jest.fn();
    const serving = Promise.reject(new Error('stopped before a poll was answered'));
    armForegroundHandoff({
      env: { COMMONLY_MANAGED_RUNNER: '1' }, recordKey: 'scout', identity: ID, startedAt: 0, log: () => {}, stop: () => {}, mark, serving,
    });
    await serving.catch(() => {});
    await Promise.resolve();
    expect(mark).not.toHaveBeenCalled();
  });

  test("a mark that can't be written is logged and the seat keeps running", () => {
    const lines = [];
    const armed = armForegroundHandoff({
      env: { COMMONLY_MANAGED_RUNNER: '1' },
      recordKey: 'scout',
      identity: ID,
      startedAt: 0,
      log: (line) => lines.push(line),
      stop: () => { throw new Error('must not stop'); },
      mark: () => { throw new Error('read-only folder'); },
    });
    expect(armed).toBeNull();
    expect(lines).toEqual(['could not mark this seat as listening: read-only folder']);
  });

  test('a foreground run says why it stops, then stops', () => {
    const calls = [];
    let taken;
    const mark = jest.fn();
    armForegroundHandoff({
      env: {},
      recordKey: 'scout@laptop',
      identity: { ...ID, instanceId: 'laptop' },
      startedAt: 5,
      log: (line) => calls.push(`log ${line}`),
      stop: () => calls.push('stop'),
      watch: (opts) => { taken = opts; return () => {}; },
      mark,
    });
    expect(taken).toMatchObject({ recordKey: 'scout@laptop', identity: { instanceId: 'laptop' }, startedAt: 5 });
    expect(mark).not.toHaveBeenCalled();
    taken.onTaken();
    expect(calls).toEqual([`log ${takenByDaemonLine()}`, 'stop']);
  });

  test('the lines say the agent keeps running and promise nothing about a restart', () => {
    expect(takenByDaemonLine()).toMatch(/keeps running/);
    // A turn may still be running when the line prints, so the window waits
    // for the run to exit (CodeRabbit on #4472).
    expect(takenByDaemonLine()).toMatch(/stops after its current turn/);
    expect(takenByDaemonLine()).toMatch(/Close this window once this run has exited/);
    expect(DAEMON_SEAT_LINE).toMatch(/keeps running without a terminal/);
    for (const line of [takenByDaemonLine(), DAEMON_SEAT_LINE]) {
      expect(line).not.toMatch(/reboot|restart|log ?in|stops when the terminal closes/i);
    }
  });
});

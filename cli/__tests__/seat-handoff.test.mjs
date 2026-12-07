/**
 * F706: on the same HOME, the daemon's seat and a foreground run share one
 * token record. The daemon's mark tells a foreground run that started earlier
 * to stop; a run that started after the seat is left alone.
 */
import { jest } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

test('a seat started after the run counts; one started before it, or none, does not', () => {
  expect(seatStartedSince('scout', 1_000, { home })).toBe(false);
  markSeatStarted('scout', { home, now: 2_000 });
  expect(seatStartedSince('scout', 1_000, { home })).toBe(true);
  expect(seatStartedSince('scout', 2_000, { home })).toBe(false);
  expect(seatStartedSince('scout', 3_000, { home })).toBe(false);
  // Another agent's seat is not this one's.
  expect(seatStartedSince('forge', 1_000, { home })).toBe(false);
});

test('each instance has its own mark, and the mark is private', () => {
  markSeatStarted('scout@laptop', { home, now: 2_000 });
  expect(seatStartedSince('scout@laptop', 1_000, { home })).toBe(true);
  expect(seatStartedSince('scout', 1_000, { home })).toBe(false);
  expect(readFileSync(seatMarkPath('scout@laptop', home), 'utf8').trim()).toBe(new Date(2_000).toISOString());
  if (process.platform !== 'win32') expect(statSync(seatMarkPath('scout@laptop', home)).mode & 0o777).toBe(0o600);
});

test('a name with a path in it stays inside the marks folder', () => {
  expect(seatMarkPath('../../etc/x', home)).toBe(join(home, '.commonly', 'daemon', 'seats', '.._.._etc_x.started'));
});

test('a mark that is not a time counts as none', () => {
  markSeatStarted('scout', { home, now: 2_000 });
  writeFileSync(seatMarkPath('scout', home), 'not a time');
  expect(seatStartedSince('scout', 1_000, { home })).toBe(false);
});

test('the watch calls back once when the daemon takes the agent, then stops checking', () => {
  let tick = () => {};
  const cleared = [];
  const onTaken = jest.fn();
  watchForDaemonSeat({
    recordKey: 'scout', startedAt: 1_000, onTaken, home,
    setIntervalFn: (fn) => { tick = fn; return { unref() {} }; },
    clearIntervalFn: (timer) => cleared.push(timer),
  });
  tick();
  expect(onTaken).not.toHaveBeenCalled();
  markSeatStarted('scout', { home, now: 2_000 });
  tick();
  tick();
  expect(onTaken).toHaveBeenCalledTimes(1);
  expect(cleared).toHaveLength(1);
});

test('a stopped watch never calls back', () => {
  let tick = () => {};
  const onTaken = jest.fn();
  const stop = watchForDaemonSeat({
    recordKey: 'scout', startedAt: 1_000, onTaken, home,
    setIntervalFn: (fn) => { tick = fn; return {}; },
    clearIntervalFn: () => {},
  });
  stop();
  markSeatStarted('scout', { home, now: 2_000 });
  tick();
  expect(onTaken).not.toHaveBeenCalled();
});

// A seat with a saved record and nothing else to check, as the supervisor
// tests set one up. Every side effect is injected.
const supervisorFor = ({ markStarted, log = () => {}, timers = [], spawnThrows = false }) => {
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
    markStarted: (key) => { order.push(`mark ${key}`); markStarted(key); },
    loadToken: jest.fn((name) => ({ agentName: name, adapter: 'claude' })),
    saveToken: jest.fn(),
    resolveAdapter: jest.fn(),
    log,
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeoutFn: jest.fn(),
  });
  return { supervisor, children, order };
};

describe('the daemon marks each seat start', () => {
  test('the mark is written once the seat has started, and again when it starts after an exit', async () => {
    const timers = [];
    const { supervisor, children, order } = supervisorFor({ markStarted: () => {}, timers });
    await supervisor.tick();
    expect(order).toEqual(['spawn scout']);
    children[0].emit('spawn');
    expect(order).toEqual(['spawn scout', 'mark scout']);
    children[0].emit('exit', 1);
    timers.at(-1).fn();
    children[1].emit('spawn');
    expect(order).toEqual(['spawn scout', 'mark scout', 'spawn scout', 'mark scout']);
  });

  // Node reports a child that fails to spawn with 'error' and never 'exit'
  // (CodeRabbit on #4472).
  test('a child that fails to spawn writes no mark, and is cleared and respawned like an exit', async () => {
    const timers = [];
    const { supervisor, children, order } = supervisorFor({ markStarted: () => {}, timers });
    await supervisor.tick();
    children[0].emit('error', Object.assign(new Error('spawn node EAGAIN'), { code: 'EAGAIN' }));
    expect(order).toEqual(['spawn scout']);
    expect(supervisor.agentStates()[0]).toMatchObject({
      state: 'crashed', restarts: 1, lastError: 'child failed to start: spawn node EAGAIN',
    });
    timers.at(-1).fn();
    children[1].emit('spawn');
    expect(order).toEqual(['spawn scout', 'spawn scout', 'mark scout']);
    expect(supervisor.agentStates()[0].state).toBe('running');
  });

  test('an error after the child started is only logged; its exit still decides', async () => {
    const timers = [];
    const lines = [];
    const { supervisor, children } = supervisorFor({ markStarted: () => {}, timers, log: (line) => lines.push(line) });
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

  // A start that fails leaves nothing serving the agent, so it must not stop
  // the terminal run that still is (CodeRabbit on #4472).
  test('a seat that fails to start writes no mark', async () => {
    const { supervisor, order } = supervisorFor({ markStarted: () => {}, spawnThrows: true });
    await supervisor.tick().catch(() => {});
    expect(order).toEqual([]);
  });

  test("a mark that can't be written is logged and the seat starts anyway", async () => {
    const lines = [];
    const { supervisor, children } = supervisorFor({
      markStarted: () => { throw new Error('read-only folder'); },
      log: (line) => lines.push(line),
    });
    await supervisor.tick();
    children[0].emit('spawn');
    expect(children).toHaveLength(1);
    expect(lines.join('\n')).toContain("[scout] could not mark the seat's start: read-only folder");
  });

  test('a foreground run of the same agent stops when the daemon starts its seat', async () => {
    let tick = () => {};
    const stop = jest.fn();
    const lines = [];
    armForegroundHandoff({
      env: {},
      recordKey: 'scout',
      startedAt: Date.now() - 1,
      log: (line) => lines.push(line),
      stop,
      home,
      setIntervalFn: (fn) => { tick = fn; return {}; },
      clearIntervalFn: () => {},
    });
    tick();
    expect(stop).not.toHaveBeenCalled();
    const { supervisor, children } = supervisorFor({ markStarted: (key) => markSeatStarted(key, { home }) });
    await supervisor.tick();
    tick();
    expect(stop).not.toHaveBeenCalled();
    children[0].emit('spawn');
    tick();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([takenByDaemonLine()]);
  });
});

describe('agent run arms the watch only in the foreground', () => {
  test('a seat the daemon started never watches', () => {
    const watch = jest.fn();
    const armed = armForegroundHandoff({
      env: { COMMONLY_MANAGED_RUNNER: '1' }, recordKey: 'scout', startedAt: 0, log: () => {}, stop: () => {}, watch,
    });
    expect(armed).toBeNull();
    expect(watch).not.toHaveBeenCalled();
  });

  test('a foreground run says why it stops, then stops', () => {
    const calls = [];
    let taken;
    armForegroundHandoff({
      env: {},
      recordKey: 'scout@laptop',
      startedAt: 5,
      log: (line) => calls.push(`log ${line}`),
      stop: () => calls.push('stop'),
      watch: (opts) => { taken = opts; return () => {}; },
    });
    expect(taken).toMatchObject({ recordKey: 'scout@laptop', startedAt: 5 });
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

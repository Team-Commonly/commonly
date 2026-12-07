/**
 * F738: a seat the daemon started stops when that daemon is gone. The seat
 * claims the variable (and removes it, so nothing below inherits it), and the
 * watch checks at once, then on each interval, and fires once. With real
 * processes, around a real `agent run`: daemon-parent.process.test.mjs.
 */
import { jest } from '@jest/globals';
import {
  closeSync, mkdirSync, mkdtempSync, rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSeatChild } from '../src/commands/daemon.js';
import { daemonLogsDir } from '../src/lib/daemon-logs.js';
import {
  DAEMON_PID_ENV, DAEMON_WATCH_INTERVAL_MS, claimDaemonParent, seatChildEnv, watchDaemonParent,
} from '../src/lib/daemon-parent.js';

const harness = ({ ppid = 4242, platform = 'darwin', alive = () => true } = {}) => {
  const state = { ppid, tick: null, cleared: 0, unref: 0, intervalMs: null };
  const deps = {
    platform,
    parentPid: () => state.ppid,
    alive,
    setIntervalFn: (fn, ms) => {
      state.tick = fn;
      state.intervalMs = ms;
      return { unref: () => { state.unref += 1; } };
    },
    clearIntervalFn: () => { state.cleared += 1; },
  };
  return { state, deps };
};

test('the daemon starts each seat as managed, naming itself', () => {
  expect(seatChildEnv({ HOME: '/h', COMMONLY_MANAGED_RUNNER: '0' }, 4242)).toEqual({
    HOME: '/h', COMMONLY_MANAGED_RUNNER: '1', [DAEMON_PID_ENV]: '4242',
  });
});

describe('claimDaemonParent (F738)', () => {
  test('returns the daemon pid and takes the variable out, so no child inherits it', () => {
    const env = { HOME: '/h', [DAEMON_PID_ENV]: '4242' };
    expect(claimDaemonParent(env)).toBe(4242);
    expect(env).toEqual({ HOME: '/h' });
    expect(claimDaemonParent(env)).toBeNull();
  });

  test('a run nothing started, or a malformed value, has no daemon (and the value is still removed)', () => {
    expect(claimDaemonParent({})).toBeNull();
    for (const raw of ['', 'abc', '0', '-3', '12.5']) {
      const env = { [DAEMON_PID_ENV]: raw };
      expect(claimDaemonParent(env)).toBeNull();
      expect(env).toEqual({});
    }
  });
});

describe('watchDaemonParent (F738)', () => {
  test('nothing to watch without a daemon', () => {
    const { state, deps } = harness();
    expect(watchDaemonParent({ daemonPid: null, onGone: jest.fn(), deps })).toBeNull();
    expect(state.tick).toBeNull();
  });

  test('on POSIX it fires once when this process is re-parented, and never holds the process open', () => {
    const onGone = jest.fn();
    const { state, deps } = harness();
    const stop = watchDaemonParent({ daemonPid: 4242, onGone, deps });
    expect(typeof stop).toBe('function');
    expect(onGone).not.toHaveBeenCalled();
    expect(state.intervalMs).toBe(DAEMON_WATCH_INTERVAL_MS);
    expect(state.unref).toBe(1);
    state.tick();
    expect(onGone).not.toHaveBeenCalled();
    state.ppid = 1; // the daemon died; init (or a subreaper) took this process
    state.tick();
    state.tick();
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith(4242);
    expect(state.cleared).toBe(1);
  });

  test('a daemon that died while the run was starting is found at once, with no interval left behind', () => {
    const onGone = jest.fn();
    const { state, deps } = harness({ ppid: 1 });
    watchDaemonParent({ daemonPid: 4242, onGone, deps });
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith(4242);
    expect(state.tick).toBeNull();
  });

  test('on Windows, which does not re-parent, it asks whether the daemon is still alive', () => {
    let daemonAlive = true;
    const onGone = jest.fn();
    const { state, deps } = harness({ platform: 'win32', alive: (pid) => pid === 4242 && daemonAlive });
    watchDaemonParent({ daemonPid: 4242, onGone, deps });
    state.tick();
    expect(onGone).not.toHaveBeenCalled();
    daemonAlive = false;
    state.tick();
    expect(onGone).toHaveBeenCalledWith(4242);
  });

  test('stopping the watch means it never fires', () => {
    const onGone = jest.fn();
    const { state, deps } = harness();
    const stop = watchDaemonParent({ daemonPid: 4242, onGone, deps });
    stop();
    state.ppid = 1;
    state.tick();
    expect(onGone).not.toHaveBeenCalled();
    expect(state.cleared).toBe(1);
  });
});

test('daemon run starts each seat with its own pid in the seat environment (spawnSeatChild)', () => {
  const home = mkdtempSync(join(tmpdir(), 'cli-f738-spawn-'));
  const calls = [];
  try {
    mkdirSync(daemonLogsDir(home), { recursive: true });
    spawnSeatChild('f738', {
      spawnFn: (...args) => { calls.push(args); return { pid: 4343 }; },
      cliPath: 'cli.js',
      home,
    });
    expect(calls).toHaveLength(1);
    const [command, argv, options] = calls[0];
    closeSync(options.stdio[1]);
    expect(command).toBe(process.execPath);
    expect(argv).toEqual(['cli.js', 'agent', 'run', 'f738']);
    expect(options.env[DAEMON_PID_ENV]).toBe(String(process.pid));
    expect(options.env.COMMONLY_MANAGED_RUNNER).toBe('1');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

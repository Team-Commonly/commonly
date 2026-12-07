/**
 * F738: a seat the daemon started stops when that daemon is gone. The watch
 * is armed only for the daemon's own child, and fires once. With real
 * processes, around a real `agent run`: daemon-parent.process.test.mjs.
 */
import { jest } from '@jest/globals';
import {
  DAEMON_PID_ENV, DAEMON_WATCH_INTERVAL_MS, seatChildEnv, watchDaemonParent,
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

describe('watchDaemonParent (F738)', () => {
  test('is not armed without the variable, or when it names a process other than this one\'s parent', () => {
    for (const env of [{}, { [DAEMON_PID_ENV]: '' }, { [DAEMON_PID_ENV]: 'abc' }, { [DAEMON_PID_ENV]: '1' },
      { [DAEMON_PID_ENV]: '0' }, { [DAEMON_PID_ENV]: '777' }]) {
      const { state, deps } = harness();
      expect(watchDaemonParent({ env, onGone: jest.fn(), deps })).toBeNull();
      expect(state.tick).toBeNull();
    }
  });

  test('on POSIX it fires once when this process is re-parented, and never holds the process open', () => {
    const onGone = jest.fn();
    const { state, deps } = harness();
    const stop = watchDaemonParent({ env: { [DAEMON_PID_ENV]: '4242' }, onGone, deps });
    expect(typeof stop).toBe('function');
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

  test('on Windows, which does not re-parent, it asks whether the daemon is still alive', () => {
    let daemonAlive = true;
    const onGone = jest.fn();
    const { state, deps } = harness({ platform: 'win32', alive: (pid) => pid === 4242 && daemonAlive });
    watchDaemonParent({ env: { [DAEMON_PID_ENV]: '4242' }, onGone, deps });
    state.tick();
    expect(onGone).not.toHaveBeenCalled();
    daemonAlive = false;
    state.tick();
    expect(onGone).toHaveBeenCalledWith(4242);
  });

  test('stopping the watch means it never fires', () => {
    const onGone = jest.fn();
    const { state, deps } = harness();
    const stop = watchDaemonParent({ env: { [DAEMON_PID_ENV]: '4242' }, onGone, deps });
    stop();
    state.ppid = 1;
    state.tick();
    expect(onGone).not.toHaveBeenCalled();
    expect(state.cleared).toBe(1);
  });
});

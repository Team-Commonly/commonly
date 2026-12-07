// F738: a seat the daemon started stops when that daemon is gone.
//
// The daemon starts each seat as its own child and doesn't detach it, so a
// daemon that ends through its stop path stops its seats first, and launchd or
// a terminal's ctrl+c reaches the whole process group. A daemon that dies any
// other way (SIGKILL, the OOM killer, an alarm) leaves its seats running, and
// a daemon started again starts a second seat for the same agent beside the
// first: two seats answer one agent's pods, on the owner's key.
//
// So the daemon names itself to each seat (COMMONLY_DAEMON_PID), and the seat
// checks every few seconds that the daemon is still there. When it isn't, the
// seat stops as it does on SIGTERM: after its current turn.
//
// On POSIX an orphan is re-parented, so its parent pid changes when the
// daemon dies (measured on macOS, Node 22 and 26: `process.ppid` read 1 at the
// first check after a SIGKILL, 300 ms later). Windows doesn't re-parent, so
// there the seat asks whether the daemon's pid still names a live process. A
// Windows pid reused within the interval hides the death, and the seat keeps
// running, as every seat did before this.
//
// The watch is armed only when the variable names this process's own parent
// at start. A process further down (a turn the seat runs, or anything that
// inherits the environment) is not the daemon's seat and is left alone.

export const DAEMON_PID_ENV = 'COMMONLY_DAEMON_PID';
export const DAEMON_WATCH_INTERVAL_MS = 5_000;

/** The environment the daemon starts each seat with. */
export const seatChildEnv = (env = process.env, daemonPid = process.pid) => ({
  ...env,
  COMMONLY_MANAGED_RUNNER: '1',
  [DAEMON_PID_ENV]: String(daemonPid),
});

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
};

/**
 * Returns the function that stops the watch, or null when nothing was armed.
 * `deps` is a test seam.
 */
export const watchDaemonParent = ({
  env = process.env,
  onGone,
  intervalMs = DAEMON_WATCH_INTERVAL_MS,
  deps = {},
} = {}) => {
  const {
    platform = process.platform,
    parentPid = () => process.ppid,
    alive = isAlive,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = deps;
  // An unset or malformed value (NaN, 0) never equals a real parent pid.
  const daemonPid = Number(env?.[DAEMON_PID_ENV]);
  if (parentPid() !== daemonPid) return null;
  const gone = platform === 'win32'
    ? () => !alive(daemonPid)
    : () => parentPid() !== daemonPid;
  let done = false;
  const timer = setIntervalFn(() => {
    if (done || !gone()) return;
    done = true;
    clearIntervalFn(timer);
    onGone(daemonPid);
  }, intervalMs);
  timer?.unref?.();
  return () => {
    done = true;
    clearIntervalFn(timer);
  };
};

// F738: a seat the daemon started stops when that daemon is gone.
//
// The daemon starts each seat as its own child and doesn't detach it, so a
// daemon that ends through its stop path stops its seats first, and launchd or
// a terminal's ctrl+c reaches the whole process group. A daemon that dies any
// other way (SIGKILL, the OOM killer, an alarm) leaves its seats running, and
// a daemon started again starts a second seat for the same agent beside the
// first: two seats answer one agent's pods, on the owner's key.
//
// So the daemon names itself to each seat (COMMONLY_DAEMON_PID). The seat
// reads it first thing, before anything awaits, and takes it out of its own
// environment, so nothing the seat starts inherits it: the variable always
// means "the daemon that started this process". Once the seat is running it
// checks that the daemon is still there, at once and then every few seconds.
// When it isn't, the seat stops as it does on SIGTERM: after its current turn.
//
// On POSIX an orphan is re-parented, so its parent pid changes when the
// daemon dies (measured on macOS, Node 22 and 26: `process.ppid` read 1 at the
// first check after a SIGKILL, 300 ms later). A daemon that died while the
// seat was still starting is caught by the first check. Windows doesn't
// re-parent, so there the seat asks whether the daemon's pid still names a
// live process; a pid reused within the interval hides the death, and the
// seat keeps running, as every seat did before this.

export const DAEMON_PID_ENV = 'COMMONLY_DAEMON_PID';
export const DAEMON_WATCH_INTERVAL_MS = 5_000;

/** The environment the daemon starts each seat with. */
export const seatChildEnv = (env = process.env, daemonPid = process.pid) => ({
  ...env,
  COMMONLY_MANAGED_RUNNER: '1',
  [DAEMON_PID_ENV]: String(daemonPid),
});

/**
 * The daemon's pid, or null when this process wasn't started by a daemon.
 * Call it once, before anything awaits or spawns: it removes the variable from
 * `env`, so no child of this process can read it as its own.
 */
export const claimDaemonParent = (env = process.env) => {
  const raw = env[DAEMON_PID_ENV];
  if (raw === undefined) return null;
  delete env[DAEMON_PID_ENV];
  const daemonPid = Number(raw);
  return Number.isInteger(daemonPid) && daemonPid > 0 ? daemonPid : null;
};

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
};

/**
 * Watches the daemon `claimDaemonParent` returned. Calls `onGone(daemonPid)`
 * once: at once when the daemon is already gone, else at the first check that
 * finds it gone. Returns the function that stops the watch, or null when there
 * is no daemon to watch. `deps` is a test seam.
 */
export const watchDaemonParent = ({
  daemonPid,
  onGone,
  intervalMs = DAEMON_WATCH_INTERVAL_MS,
  deps = {},
} = {}) => {
  if (!daemonPid) return null;
  const {
    platform = process.platform,
    parentPid = () => process.ppid,
    alive = isAlive,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = deps;
  const gone = platform === 'win32'
    ? () => !alive(daemonPid)
    : () => parentPid() !== daemonPid;
  let done = false;
  let timer = null;
  const stop = () => {
    done = true;
    if (timer) clearIntervalFn(timer);
  };
  const check = () => {
    if (done || !gone()) return;
    stop();
    onGone(daemonPid);
  };
  check();
  if (!done) {
    timer = setIntervalFn(check, intervalMs);
    timer?.unref?.();
  }
  return stop;
};

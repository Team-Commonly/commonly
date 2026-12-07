// F706: the Bring your own page's "On my computer" places the agent that is
// already listening in a terminal, under the same name, so the daemon takes it
// over. On the same HOME the daemon's seat reuses the foreground run's token
// record, so nothing tells the foreground to stop, and the two split the
// agent's messages between them.
//
// The daemon stamps a mark each time it starts a seat. A foreground run that
// sees a mark newer than its own start stops after its current turn. A run
// started after the seat is left alone, as before. The mark holds the time as
// text, so it doesn't depend on a filesystem's mtime.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { takenByDaemonLine } from './daemon-hint.js';

export const seatMarksDir = (home = homedir()) => join(home, '.commonly', 'daemon', 'seats');

export const seatMarkPath = (recordKey, home = homedir()) => {
  const safeKey = String(recordKey || 'unknown').replace(/[^A-Za-z0-9@._-]/g, '_');
  return join(seatMarksDir(home), `${safeKey}.started`);
};

/** The daemon, just before it starts the seat for `recordKey`. */
export const markSeatStarted = (recordKey, { home = homedir(), now = Date.now() } = {}) => {
  mkdirSync(seatMarksDir(home), { recursive: true, mode: 0o700 });
  const path = seatMarkPath(recordKey, home);
  writeFileSync(path, `${new Date(now).toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
};

/** Whether the daemon started a seat for `recordKey` after `since` (ms). */
export const seatStartedSince = (recordKey, since, { home = homedir() } = {}) => {
  try {
    const at = Date.parse(readFileSync(seatMarkPath(recordKey, home), 'utf8').trim());
    return Number.isFinite(at) && at > since;
  } catch {
    return false;
  }
};

/**
 * A foreground run checks every `intervalMs` and calls `onTaken` once when the
 * daemon has started a seat for the same record since `startedAt`. Returns the
 * function that stops the check. The timer never holds the process open.
 */
export const watchForDaemonSeat = ({
  recordKey, startedAt, onTaken, intervalMs = 5000, home = homedir(),
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}) => {
  let done = false;
  const timer = setIntervalFn(() => {
    if (done || !seatStartedSince(recordKey, startedAt, { home })) return;
    done = true;
    clearIntervalFn(timer);
    onTaken();
  }, intervalMs);
  timer?.unref?.();
  return () => {
    done = true;
    clearIntervalFn(timer);
  };
};

/**
 * What `agent run` arms once its loop is up. A seat the daemon started
 * (`COMMONLY_MANAGED_RUNNER=1`) never watches: it is the seat. A foreground
 * run prints one line and stops after its turn, as on ctrl+c. Returns the
 * watch's stop function, or null when nothing was armed.
 */
export const armForegroundHandoff = ({
  env = process.env, recordKey, startedAt, log, stop, watch = watchForDaemonSeat, ...rest
}) => {
  if (env.COMMONLY_MANAGED_RUNNER === '1') return null;
  return watch({
    recordKey,
    startedAt,
    onTaken: () => {
      log(takenByDaemonLine());
      stop();
    },
    ...rest,
  });
};

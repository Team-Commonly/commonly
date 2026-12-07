// F706: the Bring your own page's "On my computer" places the agent that is
// already listening in a terminal, under the same name, so the daemon takes it
// over. On the same HOME the daemon's seat reuses the foreground run's token
// record, so nothing tells the foreground to stop, and the two split the
// agent's messages between them.
//
// The daemon's seat stamps a mark once it is listening: its run has passed
// every start check and the server has answered its first inbox poll, before
// any stop. A seat that spawns and then exits at a check, or whose first poll
// hangs or fails, writes nothing, so a working foreground run is never stopped
// for a seat that isn't serving (CodeRabbit on #4472). A foreground run that sees a
// mark newer than its own start, for the same server and agent, stops after its
// current turn. A run started after the seat is left alone, as before. The
// mark holds its time as text, so it doesn't depend on a filesystem's mtime,
// and names the server and agent, so a record name reused for an agent on
// another server never stops this one.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { takenByDaemonLine } from './daemon-hint.js';

export const seatMarksDir = (home = homedir()) => join(home, '.commonly', 'daemon', 'seats');

export const seatMarkPath = (recordKey, home = homedir()) => {
  const safeKey = String(recordKey || 'unknown').replace(/[^A-Za-z0-9@._-]/g, '_');
  return join(seatMarksDir(home), `${safeKey}.started`);
};

// The server and agent a run serves, compared the way the record is: a URL
// with or without its trailing slash, names in any case, no instance as
// 'default'.
const seatIdentity = (identity = {}) => ({
  instanceUrl: String(identity.instanceUrl || '').trim().replace(/\/+$/, '').toLowerCase(),
  agentName: String(identity.agentName || '').trim().toLowerCase(),
  instanceId: String(identity.instanceId || '').trim().toLowerCase() || 'default',
});

/** A daemon seat for `recordKey`, once its run is listening for `identity`. */
export const markSeatStarted = (recordKey, { identity, home = homedir(), now = Date.now() } = {}) => {
  mkdirSync(seatMarksDir(home), { recursive: true, mode: 0o700 });
  const path = seatMarkPath(recordKey, home);
  const mark = { startedAt: new Date(now).toISOString(), ...seatIdentity(identity) };
  writeFileSync(path, `${JSON.stringify(mark)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
};

/**
 * Whether a daemon seat for `recordKey` started listening after `since` (ms),
 * serving the same server and agent as `identity`. A mark that names nothing,
 * or another server or agent, counts as none.
 */
export const seatStartedSince = (recordKey, since, { identity, home = homedir() } = {}) => {
  try {
    const mark = JSON.parse(readFileSync(seatMarkPath(recordKey, home), 'utf8'));
    const at = Date.parse(mark?.startedAt);
    if (!Number.isFinite(at) || at <= since) return false;
    const want = seatIdentity(identity);
    if (!want.instanceUrl || !want.agentName) return false;
    const got = seatIdentity(mark);
    return got.instanceUrl === want.instanceUrl && got.agentName === want.agentName
      && got.instanceId === want.instanceId;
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
  recordKey, identity, startedAt, onTaken, intervalMs = 5000, home = homedir(),
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}) => {
  let done = false;
  const timer = setIntervalFn(() => {
    if (done || !seatStartedSince(recordKey, startedAt, { identity, home })) return;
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
 * What `agent run` does once its loop is up, after every start check. A seat
 * the daemon started (`COMMONLY_MANAGED_RUNNER=1`) is the replacement: it
 * marks that it is listening once `serving` settles (the server answered its
 * first inbox poll), or at once without one, and never watches. A mark that can't be written
 * is logged and the seat keeps running. A foreground run watches for that
 * mark, then prints one line and stops after its turn, as on ctrl+c. Returns
 * the watch's stop function, or null when nothing was armed.
 */
export const armForegroundHandoff = ({
  env = process.env, recordKey, identity, startedAt, log, stop, serving = null,
  watch = watchForDaemonSeat, mark = markSeatStarted, ...rest
}) => {
  if (env.COMMONLY_MANAGED_RUNNER === '1') {
    const write = () => {
      try {
        mark(recordKey, { identity, ...(rest.home ? { home: rest.home } : {}) });
      } catch (error) {
        log(`could not mark this seat as listening: ${error.message}`);
      }
    };
    // `agent run` passes `serving`, which settles once the server has
    // answered the run's first inbox poll. A first poll that hangs or fails
    // writes no mark, so a foreground run keeps serving until one succeeds.
    if (serving) serving.then(write, () => {});
    else write();
    return null;
  }
  return watch({
    recordKey,
    identity,
    startedAt,
    onTaken: () => {
      log(takenByDaemonLine());
      stop();
    },
    ...rest,
  });
};

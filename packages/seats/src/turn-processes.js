/**
 * Processes a turn leaves running.
 *
 * A turn can start work that outlives it. A dev server backgrounded from a
 * shell tool (`npm exec vite &`) is orphaned the moment that shell exits and
 * is reparented to launchd, where no group kill or descendant walk from the
 * turn's child can reach it. Six such trees, one to four days old, took the
 * fleet host's swap to 12 GB (SRE, 2026-11-01).
 *
 * So a turn's child is started with a fresh marker in its environment, which
 * every process it starts inherits however it detaches. When the child has
 * closed, the processes still carrying the marker are stopped: SIGTERM, then
 * SIGKILL after a grace for any still alive. That includes a lasting server
 * the turn started on first use, such as tmux, and a seat it restarted. A
 * process started with COMMONLY_KEEP_PROCESS=1 is left running, and so is
 * anything it starts, even one that clears the setting; the turn's child itself
 * never inherits it. A confined seat's turn does not honour the setting: what
 * a confined turn leaves running is stopped whatever its environment says,
 * because a process that outlives the turn would keep running with the
 * turn's grants after the host has moved on to preparing the next one.
 * COMMONLY_TURN_REAP=0 turns the whole check off.
 *
 * Only processes started since the turn began are read, and each one's
 * environment is only compared against the marker and the keep setting.
 * Their older live ancestors are read too, for the keep setting alone: a kept
 * process keeps what it starts however long ago it started. Each pid is
 * re-read just before it is signalled, and is signalled only while its start
 * time is still the one recorded, so a reused pid is left alone.
 *
 * Process groups, where the turn's child led a session of its own (under the
 * run supervisor, which starts it detached). A session holds only its leader's
 * descendants, and a group never spans sessions, so every process in the
 * child's group was started by the turn, and so was every process in a group
 * with one the turn started. Those are found too, however their environment
 * reads: that covers an Apple platform binary on macOS, whose environment
 * `ps -E` cannot read, and a process that cleared its environment, losing the
 * marker. The marker alone does not show that the turn started a process: a
 * daemon that hands a client's environment to a worker passes it on from
 * outside the turn. So a group is taken only while nothing in it reads as
 * another's: every member started inside the window (one whose start time
 * can't be read counts as older) and is neither this process nor an ancestor
 * of it, none carries another turn's marker, none is a running kept process
 * or under one, and the process whose pid is the group's id has exited, is
 * one found here, or started inside the window with an environment that reads
 * as no one's, holding no NAME=value entry. A running leader whose
 * environment reads as someone else's owns its group. A group id outlives its
 * leader and is not reused while the group has a member, so a group reached
 * through a process found here is still the one its leader made. The child's
 * own group may have emptied, so it is read only while its pid is absent from
 * the table: a live process holding that pid is a stranger it was handed to
 * after the group emptied, or the child itself, whose marker covers it.
 *
 * What it does not catch: an Apple platform binary (sh, bash, sleep) on macOS,
 * or a process that cleared its environment, in a group with nothing else
 * found in it. That is the shape a tool shell started in a group of its own
 * leaves when it backgrounds one and exits, which codex and claude's Bash tool
 * both do; it is also every such process under a child that did not lead its
 * own session. Those are left running, and so is one in a group whose
 * running leader reads as someone else's. On macOS that includes an Apple
 * shell whose command line holds a NAME=value word, since `ps -E` shows the
 * command line with the environment. The same unreadable environment hides
 * a keep setting: a kept Apple binary is not seen as kept, so one in a turn's
 * group is stopped, and a process it starts is kept only if that process
 * keeps the setting itself. And one group is taken that is not the turn's: a
 * daemon from outside any turn, started inside the window, that hands the
 * turn's environment to a worker in a group whose leader has exited or reads
 * as no one's. Its other processes in that group are stopped with the worker.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as childProcess from 'node:child_process';
import {
  LEADS_PROCESS_GROUP, PROCESS_GROUPS_SUPPORTED, readProcesses, readProcessGroupTable, startedMs,
} from './process-group.js';

export const TURN_MARK_ENV = 'COMMONLY_TURN_ID';
export const KEEP_PROCESS_ENV = 'COMMONLY_KEEP_PROCESS';
export const TURN_REAP_ENV = 'COMMONLY_TURN_REAP';
export const TURN_REAP_GRACE_MS = 5_000;
// How far before the turn a process's recorded start may read and still be
// looked at. lstart has one-second resolution, and on Linux ps derives it from
// the boot time, which drifts from the wall clock by a second or more. The
// window only bounds what is read; the marker decides.
export const TURN_START_SLACK_MS = 60_000;

export const turnReapEnabled = (env = process.env) => PROCESS_GROUPS_SUPPORTED && env?.[TURN_REAP_ENV] !== '0';

const PS_ENV = { ...process.env, LC_ALL: 'C' };

// pid -> the set of tokens its environment reads as. A pid whose environment
// could not be read has no entry, or a set without NAME=value pairs.
const readEnvironmentsDarwin = (pids) => {
  const out = new Map();
  const res = childProcess.spawnSync('ps', ['-E', '-ww', '-o', 'pid=,command=', '-p', pids.join(',')], {
    encoding: 'utf8', env: PS_ENV, timeout: 5000, maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) return out;
  for (const line of String(res.stdout || '').split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) out.set(Number(match[1]), new Set(match[2].split(/\s+/)));
  }
  return out;
};

const readEnvironmentsLinux = (pids) => {
  const out = new Map();
  for (const pid of pids) {
    try {
      out.set(pid, new Set(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')));
    } catch { /* gone, or not readable */ }
  }
  return out;
};

export const readEnvironments = (pids) => {
  if (!pids.length || !PROCESS_GROUPS_SUPPORTED) return new Map();
  return process.platform === 'linux' ? readEnvironmentsLinux(pids) : readEnvironmentsDarwin(pids);
};

const selfAndAncestors = (table, pid) => {
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const out = new Set([pid]);
  for (let row = byPid.get(pid); row && row.ppid > 0 && !out.has(row.ppid); row = byPid.get(row.ppid)) {
    out.add(row.ppid);
  }
  return out;
};

/**
 * The processes still carrying `mark`, as { pid, ppid, pgid, started }:
 * started at or after `since` (ms), neither this process nor an ancestor of
 * it, and neither kept nor under a kept one. Each one brings its descendants,
 * except a kept one and everything under it, whose environments may be
 * unreadable. With `group` (the id of the group the turn's child led, see the
 * header), each one also brings the rest of its group, and the child's own
 * group is taken whole, each only while nothing in it reads as another's. The
 * start-time window only limits what is read; the marker and the groups
 * decide. With `honorKeep: false` (a confined turn) nothing is kept, and a row
 * whose environment carried the keep setting is returned with
 * `keepIgnored: true`. `io` is a test seam ({ table, envs, self }).
 */
export const findTurnProcesses = (mark, since, io = {}, { honorKeep = true, group = null } = {}) => {
  const { table = readProcessGroupTable, envs = readEnvironments, self = process.pid } = io;
  if (!mark) return [];
  const rows = table();
  if (!rows) return [];
  const skip = selfAndAncestors(rows, self);
  const floor = Number(since) - TURN_START_SLACK_MS;
  const recent = rows.filter((row) => !skip.has(row.pid) && startedMs(row.started) >= floor);
  const recentPids = new Set(recent.map((row) => row.pid));
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  // Their older ancestors are read for a keep setting. Pid 1 is left out: an
  // orphan is reparented to it, so being under it says nothing.
  const older = new Set();
  if (honorKeep) {
    for (const row of recent) {
      for (let up = byPid.get(row.ppid); up && up.pid > 1 && !skip.has(up.pid) && !recentPids.has(up.pid)
        && !older.has(up.pid); up = byPid.get(up.ppid)) older.add(up.pid);
    }
  }
  const environments = envs([...recentPids, ...older]);
  const marked = `${TURN_MARK_ENV}=${mark}`;
  const keep = `${KEEP_PROCESS_ENV}=1`;
  const askedToKeep = (pid) => environments.get(pid)?.has(keep) === true;
  const kept = (pid) => honorKeep && askedToKeep(pid);
  // A kept process keeps what it starts even when that drops the setting.
  const underKept = (row) => {
    for (let up = byPid.get(row.ppid), seen = new Set(); up && !seen.has(up.pid); up = byPid.get(up.ppid)) {
      if (kept(up.pid)) return true;
      seen.add(up.pid);
    }
    return false;
  };
  const found = new Map();
  for (const row of recent) {
    if (environments.get(row.pid)?.has(marked) && !kept(row.pid) && !underKept(row)) found.set(row.pid, row);
  }
  const byParent = new Map();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row);
  }
  // Groups are read only when the child led a session of its own, and a
  // group is taken only while nothing in it reads as another's (see the header).
  const byGroup = new Map();
  let turnGroup = () => false;
  if (Number.isInteger(group) && group > 0) {
    const otherTurn = (pid) => [...(environments.get(pid) || [])]
      .some((token) => token.startsWith(`${TURN_MARK_ENV}=`) && token !== marked);
    const shared = new Set(rows.filter((row) => !recentPids.has(row.pid) || otherTurn(row.pid)).map((row) => row.pgid));
    const readsAsNoOne = (pid) => recentPids.has(pid)
      && ![...(environments.get(pid) || [])].some((token) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    const holdsKept = new Set(recent.filter((row) => kept(row.pid) || underKept(row)).map((row) => row.pgid));
    for (const row of recent) {
      if (!byGroup.has(row.pgid)) byGroup.set(row.pgid, []);
      byGroup.get(row.pgid).push(row);
    }
    turnGroup = (pgid) => Number.isInteger(pgid) && pgid > 0 && !shared.has(pgid) && !holdsKept.has(pgid)
      && (!byPid.has(pgid) || found.has(pgid) || readsAsNoOne(pgid));
  }
  const stack = [...found.values()];
  const take = (row) => { found.set(row.pid, row); stack.push(row); };
  const groupsTaken = new Set();
  const takeGroup = (pgid) => {
    if (groupsTaken.has(pgid) || !turnGroup(pgid)) return;
    groupsTaken.add(pgid);
    for (const member of byGroup.get(pgid) || []) {
      if (!found.has(member.pid) && !kept(member.pid)) take(member);
    }
  };
  if (!byPid.has(group)) takeGroup(group);
  while (stack.length) {
    const row = stack.pop();
    for (const child of byParent.get(row.pid) || []) {
      if (found.has(child.pid) || skip.has(child.pid) || kept(child.pid)) continue;
      take(child);
    }
    takeGroup(row.pgid);
  }
  const out = [...found.values()];
  return honorKeep ? out : out.map((row) => (askedToKeep(row.pid) ? { ...row, keepIgnored: true } : row));
};

/**
 * Stop what `findTurnProcesses` returns. SIGTERM is sent before this returns;
 * `done` settles after `graceMs`, once anything still alive has had SIGKILL.
 * A pid is signalled only while its start time is the one recorded, read for
 * all of them in one ps call per signal. The grace timer holds the process
 * open until SIGKILL has gone out, so a seat stopped mid-turn still escalates.
 * `io` adds `read` (pids -> rows) and `kill` (pid, signal) to the find seam.
 */
export const reapTurnProcesses = (mark, since, {
  graceMs = TURN_REAP_GRACE_MS, io = {}, honorKeep = true, group = null,
} = {}) => {
  const read = io.read || readProcesses;
  const kill = io.kill || ((pid, name) => process.kill(pid, name));
  const signal = (rows, name) => {
    const now = new Map((read(rows.map((row) => row.pid)) || []).map((row) => [row.pid, row]));
    return rows.filter((row) => {
      if (now.get(row.pid)?.started !== row.started) return false;
      try { kill(row.pid, name); return true; } catch { return false; }
    });
  };
  const termed = signal(findTurnProcesses(mark, since, io, { honorKeep, group }), 'SIGTERM');
  const done = termed.length === 0
    ? Promise.resolve({ killed: [] })
    : new Promise((resolve) => {
      setTimeout(() => resolve({ killed: signal(termed, 'SIGKILL').map((row) => row.pid) }), graceMs);
    });
  return {
    termed: termed.map((row) => row.pid),
    keepIgnored: termed.filter((row) => row.keepIgnored).map((row) => row.pid),
    honorKeep,
    done,
  };
};

/**
 * One turn's marker. `env` is the child's environment with the marker added;
 * `reap(child)` runs once the child has closed, and returns what
 * `reapTurnProcesses` does, or null when the check is off, the child never had
 * a pid, or the turn was already reaped. `confined` marks a confined seat's
 * turn, whose reap does not honour the keep setting. A child started to lead
 * its own group (spawnInOwnGroup) has that group read as well. The spawner's
 * mark is used, not liveness: the child has exited by now, and only ids are
 * read from the group, never signalled as one. Only a real child process
 * counts, so a test double's made-up pid is never read as a group on the host.
 * The class is looked up on the module namespace, not imported by name: a
 * test that mocks the module without it would otherwise fail to load.
 */
export const markTurn = (env, {
  enabled = turnReapEnabled(), now = Date.now, graceMs, confined = false,
} = {}) => {
  if (!enabled) return { env, mark: null, reap: () => null };
  const mark = randomUUID();
  const since = now();
  // A keep setting the seat itself was started with would keep every turn.
  const childEnv = { ...env, [TURN_MARK_ENV]: mark };
  delete childEnv[KEEP_PROCESS_ENV];
  let reaped = false;
  return {
    env: childEnv,
    mark,
    reap: (child, { io } = {}) => {
      if (reaped || !Number.isInteger(child?.pid) || child.pid <= 0) return null;
      reaped = true;
      try {
        const { ChildProcess } = childProcess;
        const group = PROCESS_GROUPS_SUPPORTED && typeof ChildProcess === 'function' && child instanceof ChildProcess
          && child[LEADS_PROCESS_GROUP] === true ? child.pid : null;
        return reapTurnProcesses(mark, since, { graceMs, io, honorKeep: !confined, group });
      } catch { return null; }
    },
  };
};

/**
 * The log line for a reap that stopped something, or null. A confined turn's
 * line offers no keep setting, and says once when one was set and not
 * honoured.
 */
export const describeTurnReap = (result) => {
  if (!result?.termed?.length) return null;
  const n = result.termed.length;
  const stopped = `stopped ${n} process${n === 1 ? '' : 'es'} this turn left running (pid ${result.termed.join(', ')})`;
  if (result.honorKeep !== false) {
    return `${stopped}; start one with ${KEEP_PROCESS_ENV}=1 to keep it across turns`;
  }
  if (!result.keepIgnored?.length) return stopped;
  return `${stopped}; ${KEEP_PROCESS_ENV}=1 was set on pid ${result.keepIgnored.join(', ')} `
    + 'and is not honoured on a confined seat';
};

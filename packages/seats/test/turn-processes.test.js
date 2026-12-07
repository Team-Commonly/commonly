// A turn's leftovers are what its child started and left running after it
// closed. The real-process tests start a "turn" that detaches node children
// and exits at once, so each one is reparented away from the turn before the
// reap looks, which is the shape of `npm exec vite &` from a shell tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRunning, readPids, reap, waitFor } from '../test-support/processes.js';
import {
  describeTurnReap, findTurnProcesses, KEEP_PROCESS_ENV, markTurn, reapTurnProcesses, TURN_MARK_ENV,
  TURN_START_SLACK_MS, turnReapEnabled,
} from '../src/turn-processes.js';
import {
  LEADS_PROCESS_GROUP, readProcess, readProcesses, spawnInOwnGroup, startedMs,
} from '../src/process-group.js';

const POSIX = process.platform !== 'win32';
const PROCESS_GROUP = fileURLToPath(new URL('../src/process-group.js', import.meta.url));
const TURN_PROCESSES = fileURLToPath(new URL('../src/turn-processes.js', import.meta.url));
// A start time as ps prints it: `Sun Nov  1 12:00:00 2026`, in UTC.
const at = (ms) => {
  const [day, date, month, year, time] = new Date(ms).toUTCString().split(' ');
  return `${day.slice(0, 3)} ${month} ${String(Number(date)).padStart(2)} ${time} ${year}`;
};
const inZone = (tz, fn) => {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
};

test('findTurnProcesses takes the marked, their descendants, and nothing kept, old or ours', () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  const table = () => [
    { pid: 400, ppid: 1, started: at(since - 60_000) }, // our parent
    { pid: 500, ppid: 400, started: fresh }, // us
    { pid: 600, ppid: 1, started: fresh }, // orphaned leftover
    { pid: 601, ppid: 600, started: fresh }, // its child, environment unreadable
    { pid: 610, ppid: 1, started: fresh }, // kept
    { pid: 611, ppid: 610, started: fresh }, // kept by inheritance
    { pid: 620, ppid: 1, started: fresh }, // another seat's process
    { pid: 630, ppid: 1, started: at(since - TURN_START_SLACK_MS - 1_000) }, // carries the mark, started before the window
  ];
  const mark = 'm-1';
  const pair = `${TURN_MARK_ENV}=${mark}`;
  const keep = `${KEEP_PROCESS_ENV}=1`;
  const environments = new Map([
    [500, new Set([pair])],
    [600, new Set(['node', pair])],
    [601, new Set(['sh'])],
    [610, new Set([pair, keep])],
    [611, new Set([pair, keep])],
    [620, new Set([`${TURN_MARK_ENV}=other`])],
    [630, new Set([pair])],
  ]);
  const asked = [];
  const envs = (pids) => { asked.push(...pids); return environments; };

  const found = findTurnProcesses(mark, since, { table, envs, self: 500 });

  assert.deepEqual(found.map((row) => row.pid).sort(), [600, 601]);
  // Only processes started since the turn began are read, never us or our parent.
  assert.deepEqual(asked.sort(), [600, 601, 610, 611, 620]);
  assert.deepEqual(findTurnProcesses(null, since, { table, envs, self: 500 }), []);
});

test('a leftover whose recorded start reads a few seconds early is still found', () => {
  // Linux ps derives lstart from the boot time, which drifts from the wall
  // clock: a process started during the turn can read as started before it.
  const since = Date.parse('2026-11-01T12:00:00Z');
  const table = () => [
    { pid: 800, ppid: 1, started: at(since - 3_000) }, // drifted, carries the mark
    { pid: 801, ppid: 1, started: at(since - TURN_START_SLACK_MS - 1_000) }, // outside the window
  ];
  const pair = `${TURN_MARK_ENV}=m-3`;
  const asked = [];
  const envs = (pids) => { asked.push(...pids); return new Map(pids.map((pid) => [pid, new Set([pair])])); };

  const found = findTurnProcesses('m-3', since, { table, envs, self: 500 });

  assert.deepEqual(found.map((row) => row.pid), [800]);
  assert.deepEqual(asked, [800]);
});

test('a start time in the hour daylight saving repeats reads as the hour it was', () => {
  // 01:30 comes twice in Los Angeles on 2026-11-01: at 08:30 and at 09:30 UTC.
  inZone('America/Los_Angeles', () => {
    assert.equal(startedMs(at(Date.parse('2026-11-01T08:30:00Z'))), Date.parse('2026-11-01T08:30:00Z'));
    assert.equal(startedMs(at(Date.parse('2026-11-01T09:30:00Z'))), Date.parse('2026-11-01T09:30:00Z'));
  });
});

test('ps prints start times in UTC whatever zone the seat runs in', { skip: !POSIX }, () => {
  // In a child started east of UTC, so a runner already on UTC proves nothing.
  const script = `import { readProcess, startedMs } from ${JSON.stringify(pathToFileURL(PROCESS_GROUP).href)};
const self = readProcess(process.pid);
process.stdout.write(String(Math.abs(startedMs(self.started) - (Date.now() - process.uptime() * 1000))));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Kolkata' },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.ok(Number(out.stdout) < 5_000, `start time read ${out.stdout} ms from when the process began`);
});

test('a leftover is found in a seat running east of UTC', () => {
  // Read as local time, 12:00:05 UTC would be 06:30:05 UTC here, before the turn.
  const since = Date.parse('2026-11-01T12:00:00Z');
  const table = () => [{ pid: 900, ppid: 1, started: at(since + 5_000) }];
  const pair = `${TURN_MARK_ENV}=m-4`;
  const envs = (pids) => new Map(pids.map((pid) => [pid, new Set([pair])]));

  const found = inZone('Asia/Kolkata', () => findTurnProcesses('m-4', since, { table, envs, self: 500 }));

  assert.deepEqual(found.map((row) => row.pid), [900]);
});

test('a kept process keeps everything under it, even a child whose environment cannot be read', () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  // A marked shell runs `COMMONLY_KEEP_PROCESS=1 npm run dev`: npm -> sh -c vite -> vite.
  const table = () => [
    { pid: 700, ppid: 1, started: fresh }, // the marked shell
    { pid: 701, ppid: 700, started: fresh }, // npm, kept
    { pid: 702, ppid: 701, started: fresh }, // sh, environment unreadable
    { pid: 703, ppid: 702, started: fresh }, // vite, kept by inheritance
    { pid: 704, ppid: 700, started: fresh }, // the shell's other child, environment unreadable
  ];
  const pair = `${TURN_MARK_ENV}=m-2`;
  const keep = `${KEEP_PROCESS_ENV}=1`;
  const envs = () => new Map([
    [700, new Set([pair])],
    [701, new Set([pair, keep])],
    [702, new Set(['sh'])],
    [703, new Set([pair, keep])],
    [704, new Set(['sleep'])],
  ]);

  const found = findTurnProcesses('m-2', since, { table, envs, self: 500 });

  assert.deepEqual(found.map((row) => row.pid).sort(), [700, 704]);
});

test('a marked process under a kept one is kept, even when it dropped the setting', () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  const table = () => [
    { pid: 720, ppid: 1, started: fresh }, // kept, reparented
    { pid: 721, ppid: 720, started: fresh }, // its child, marked, keep cleared
    { pid: 722, ppid: 1, started: fresh }, // a plain leftover
  ];
  const pair = `${TURN_MARK_ENV}=m-5`;
  const envs = () => new Map([
    [720, new Set([pair, `${KEEP_PROCESS_ENV}=1`])],
    [721, new Set([pair])],
    [722, new Set([pair])],
  ]);

  const found = findTurnProcesses('m-5', since, { table, envs, self: 500 });

  assert.deepEqual(found.map((row) => row.pid), [722]);
});

test('a kept process whose environment is unreadable keeps only what kept the setting', () => {
  // macOS withholds an Apple binary's environment, so a kept sh reads as
  // neither marked nor kept, and only a child that kept the setting survives.
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  const table = () => [
    { pid: 730, ppid: 1, started: fresh }, // kept sh, environment withheld
    { pid: 731, ppid: 730, started: fresh }, // its child, marked, keep cleared
    { pid: 732, ppid: 730, started: fresh }, // its child, marked and kept
  ];
  const pair = `${TURN_MARK_ENV}=m-6`;
  const envs = () => new Map([
    [730, new Set(['sh'])],
    [731, new Set([pair])],
    [732, new Set([pair, `${KEEP_PROCESS_ENV}=1`])],
  ]);

  const found = findTurnProcesses('m-6', since, { table, envs, self: 500 });

  assert.deepEqual(found.map((row) => row.pid), [731]);
});

test('a confined turn keeps nothing: a process set to keep, and what it starts, are found and flagged', () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  const table = () => [
    { pid: 740, ppid: 1, started: fresh }, // set to keep, reparented
    { pid: 741, ppid: 740, started: fresh }, // its child, keep cleared
    { pid: 742, ppid: 1, started: fresh }, // a plain leftover
  ];
  const pair = `${TURN_MARK_ENV}=m-7`;
  const envs = () => new Map([
    [740, new Set([pair, `${KEEP_PROCESS_ENV}=1`])],
    [741, new Set([pair])],
    [742, new Set([pair])],
  ]);

  const confined = findTurnProcesses('m-7', since, { table, envs, self: 500 }, { honorKeep: false });
  assert.deepEqual(confined.map((row) => row.pid).sort(), [740, 741, 742]);
  assert.deepEqual(confined.filter((row) => row.keepIgnored).map((row) => row.pid), [740]);
  // Unconfined, the same table keeps 740 and what it started, as before.
  const open = findTurnProcesses('m-7', since, { table, envs, self: 500 });
  assert.deepEqual(open.map((row) => row.pid), [742]);
  assert.ok(open.every((row) => !row.keepIgnored));
});

test('a confined turn says once that a keep setting was not honoured, and offers no keep setting', () => {
  const line = describeTurnReap({ termed: [7, 8], keepIgnored: [7], honorKeep: false });
  assert.match(line, /^stopped 2 processes this turn left running \(pid 7, 8\); COMMONLY_KEEP_PROCESS=1 was set on pid 7 and is not honoured on a confined seat$/);
  assert.equal(
    describeTurnReap({ termed: [8], keepIgnored: [], honorKeep: false }),
    'stopped 1 process this turn left running (pid 8)',
  );
  assert.equal(describeTurnReap({ termed: [], keepIgnored: [], honorKeep: false }), null);
});

// Groups, read only where the turn's child led a session of its own. This
// process (500) sits in group 400; the child led group 600 and has exited.
test('the group the child led, and any group holding a turn process, are found however they read', () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  const old = at(since - 3_600_000);
  const table = () => [
    { pid: 400, ppid: 1, pgid: 400, started: old }, // the seat's launcher
    { pid: 500, ppid: 400, pgid: 400, started: old }, // this process
    { pid: 601, ppid: 1, pgid: 600, started: fresh }, // in the child's group, environment withheld
    { pid: 611, ppid: 1, pgid: 610, started: fresh }, // marked, the shell that led 610 gone
    { pid: 612, ppid: 1, pgid: 610, started: fresh }, // beside it, environment withheld
    { pid: 613, ppid: 612, pgid: 620, started: fresh }, // 612's child, leading a group of its own
    { pid: 621, ppid: 1, pgid: 620, started: fresh }, // in that group, environment cleared
    { pid: 631, ppid: 1, pgid: 400, started: fresh }, // marked, in this process's group
    { pid: 632, ppid: 1, pgid: 400, started: fresh }, // beside it, unmarked
    { pid: 641, ppid: 1, pgid: 641, started: fresh }, // another seat's, environment withheld
  ];
  const pair = `${TURN_MARK_ENV}=m-g`;
  const envs = () => new Map([
    [601, new Set(['sleep'])],
    [611, new Set([pair])],
    [612, new Set(['sh'])],
    [613, new Set(['sleep'])],
    [621, new Set(['PATH=/bin'])],
    [631, new Set([pair])],
    [632, new Set(['PATH=/bin'])],
    [641, new Set(['sleep'])],
  ]);
  const pids = (opts) => findTurnProcesses('m-g', since, { table, envs, self: 500 }, opts)
    .map((row) => row.pid).sort();

  // This process's own group is never taken, though something marked is in it.
  assert.deepEqual(pids({ group: 600 }), [601, 611, 612, 613, 621, 631]);
  // Without the group, only what carries the marker and what it started.
  assert.deepEqual(pids({}), [611, 631]);
});

test("the child's group is not read once its pid is back in the table", () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  // The child's group emptied and its pid went to a stranger, leading a new group 600.
  const table = () => [
    { pid: 500, ppid: 1, pgid: 500, started: at(since - 3_600_000) },
    { pid: 600, ppid: 1, pgid: 600, started: fresh },
    { pid: 601, ppid: 600, pgid: 600, started: fresh },
  ];
  const envs = () => new Map([[600, new Set(['sh'])], [601, new Set(['sleep'])]]);

  assert.deepEqual(findTurnProcesses('m-r', since, { table, envs, self: 500 }, { group: 600 }), []);
});

test('a group holding a kept process, or one under it, is left to the marker unless the turn is confined', () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  const table = () => [
    { pid: 500, ppid: 1, pgid: 500, started: at(since - 3_600_000) }, // this process
    { pid: 601, ppid: 1, pgid: 600, started: fresh }, // in the child's group, environment withheld
    { pid: 651, ppid: 1, pgid: 650, started: fresh }, // kept
    { pid: 652, ppid: 651, pgid: 650, started: fresh }, // its sh, environment withheld
    { pid: 653, ppid: 1, pgid: 650, started: fresh }, // marked, beside them
    { pid: 654, ppid: 1, pgid: 650, started: fresh }, // environment withheld, its parent gone
    { pid: 671, ppid: 1, pgid: 670, started: fresh }, // kept
    { pid: 672, ppid: 671, pgid: 680, started: fresh }, // its child, leading a group, environment withheld
    { pid: 681, ppid: 1, pgid: 680, started: fresh }, // in that group, environment withheld
    { pid: 682, ppid: 1, pgid: 680, started: fresh }, // marked, in that group, its parent gone
  ];
  const pair = `${TURN_MARK_ENV}=m-k`;
  const keep = `${KEEP_PROCESS_ENV}=1`;
  const envs = () => new Map([
    [601, new Set(['sleep'])],
    [651, new Set([pair, keep])],
    [652, new Set(['sh'])],
    [653, new Set([pair])],
    [654, new Set(['sleep'])],
    [671, new Set([pair, keep])],
    [672, new Set(['sh'])],
    [681, new Set(['sleep'])],
    [682, new Set([pair])],
  ]);
  const find = (opts) => findTurnProcesses('m-k', since, { table, envs, self: 500 }, { group: 600, ...opts });

  // 682 is found by its marker, but its group holds 672, which is under a kept process.
  assert.deepEqual(find({}).map((row) => row.pid).sort(), [601, 653, 682]);
  const confined = find({ honorKeep: false });
  assert.deepEqual(confined.map((row) => row.pid).sort(), [601, 651, 652, 653, 654, 671, 672, 681, 682]);
  assert.deepEqual(confined.filter((row) => row.keepIgnored).map((row) => row.pid).sort(), [651, 671]);
});

test('a group is taken only while nothing in it reads as outside the turn', () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const fresh = at(since + 5_000);
  const old = at(since - 3_600_000);
  // Each daemon hands the turn's environment to one worker it starts beside another.
  const table = () => [
    { pid: 1, ppid: 0, pgid: 1, started: old }, // what orphans are reparented to
    { pid: 500, ppid: 400, pgid: 500, started: old }, // this process, its parent missing from the table
    { pid: 800, ppid: 1, pgid: 800, started: old }, // kept, from an earlier turn
    { pid: 801, ppid: 800, pgid: 800, started: fresh },
    { pid: 802, ppid: 800, pgid: 800, started: fresh },
    { pid: 811, ppid: 1, pgid: 810, started: old }, // from before the turn, not leading its group
    { pid: 812, ppid: 811, pgid: 810, started: fresh },
    { pid: 813, ppid: 811, pgid: 810, started: fresh },
    { pid: 820, ppid: 1, pgid: 820, started: fresh }, // from outside any turn, leading its group
    { pid: 821, ppid: 820, pgid: 820, started: fresh },
    { pid: 822, ppid: 820, pgid: 820, started: fresh },
    { pid: 831, ppid: 1, pgid: 830, started: fresh }, // another turn's, not leading its group
    { pid: 832, ppid: 831, pgid: 830, started: fresh },
    { pid: 833, ppid: 831, pgid: 830, started: fresh },
    { pid: 841, ppid: 1, pgid: 841, started: fresh }, // marked, leading its group
    { pid: 842, ppid: 1, pgid: 841, started: fresh }, // in that group, environment withheld
    { pid: 850, ppid: 1, pgid: 850, started: fresh }, // a shell still running, environment withheld
    { pid: 851, ppid: 850, pgid: 850, started: fresh }, // marked
    { pid: 852, ppid: 850, pgid: 850, started: fresh }, // environment withheld
    { pid: 870, ppid: 1, pgid: 870, started: old }, // kept, from an earlier turn
    { pid: 871, ppid: 870, pgid: 870, started: old }, // its child, not kept
    { pid: 872, ppid: 871, pgid: 870, started: fresh }, // under both, given the turn's environment
  ];
  const pair = `${TURN_MARK_ENV}=m-o`;
  const all = new Map([
    [800, new Set([`${TURN_MARK_ENV}=m-earlier`, `${KEEP_PROCESS_ENV}=1`])],
    [801, new Set([pair])], [802, new Set(['sh'])],
    [811, new Set(['PATH=/bin'])], [812, new Set([pair])], [813, new Set(['sh'])],
    [820, new Set(['PATH=/bin'])], [821, new Set([pair])], [822, new Set(['sh'])],
    [831, new Set([`${TURN_MARK_ENV}=m-other`])], [832, new Set([pair])], [833, new Set(['sh'])],
    [841, new Set([pair])], [842, new Set(['sleep'])],
    [850, new Set(['zsh', '-c', 'node', 'server', '&', 'tail', '-f', 'log'])], [851, new Set([pair])],
    [852, new Set(['tail', '-f', 'log'])],
    [870, new Set([`${KEEP_PROCESS_ENV}=1`])], [871, new Set(['PATH=/bin'])], [872, new Set([pair])],
    [1, new Set([`${KEEP_PROCESS_ENV}=1`])],
  ]);
  const envs = (pids) => new Map([...all].filter(([pid]) => pids.includes(pid)));

  const found = findTurnProcesses('m-o', since, { table, envs, self: 500 }, { group: 600 });

  // 801 and 872 are under a kept process, however long ago that started; pid 1
  // keeps nothing. 812, 821 and 832 carry the marker, but their groups hold a
  // process from before the turn, a running leader whose environment reads as
  // someone else's, and another turn's process. A running leader whose
  // environment reads as no one's does not hold its group back.
  assert.deepEqual(found.map((row) => row.pid).sort(), [812, 821, 832, 841, 842, 850, 851, 852]);
});

test('a turn reads the group of a child started to lead one, after it has exited, and no other', { skip: !POSIX }, async () => {
  const since = Date.parse('2026-11-01T12:00:00Z');
  const rows = [
    { pid: 500, ppid: 1, pgid: 500, started: at(since - 3_600_000) },
    { pid: 601, ppid: 1, pgid: 600, started: at(since + 5_000) }, // environment withheld
  ];
  const reapOf = async (child) => {
    const signalled = [];
    const io = {
      table: () => rows,
      envs: () => new Map([[601, new Set(['sleep'])]]),
      self: 500,
      read: (pids) => rows.filter((row) => pids.includes(row.pid)),
      kill: (pid, name) => { signalled.push([pid, name]); },
    };
    const result = markTurn({}, { enabled: true, now: () => since, graceMs: 1 }).reap(child, { io });
    await result.done;
    return { termed: result.termed, signalled };
  };
  const exited = (fields) => Object.assign(Object.create(ChildProcess.prototype), { pid: 600, exitCode: 0, signalCode: null }, fields);
  // The child has exited, and its spawner marked it as leading its group.
  const led = await reapOf(exited({ [LEADS_PROCESS_GROUP]: true }));
  assert.deepEqual(led.termed, [601]);
  assert.deepEqual(led.signalled, [[601, 'SIGTERM'], [601, 'SIGKILL']]);
  // The same pid, spawned without leading a group, reads none.
  assert.deepEqual((await reapOf(exited({}))).termed, []);
  // Nor does a test double carrying the mark: its pid is made up.
  assert.deepEqual((await reapOf({ pid: 600, exitCode: 0, signalCode: null, [LEADS_PROCESS_GROUP]: true })).termed, []);
});

test('the check is on unless COMMONLY_TURN_REAP=0, and a child with no pid is never reaped', () => {
  assert.equal(turnReapEnabled({}), POSIX);
  assert.equal(turnReapEnabled({ COMMONLY_TURN_REAP: '0' }), false);
  const off = markTurn({ A: '1' }, { enabled: false });
  assert.deepEqual(off.env, { A: '1' });
  assert.equal(off.reap({ pid: 123 }), null);
  const on = markTurn({ A: '1' }, { enabled: true });
  assert.equal(on.env[TURN_MARK_ENV], on.mark);
  assert.equal(on.env.A, '1');
  assert.equal(on.reap({}), null);
  // A turn is reaped once, however often its child reports closing.
  let reads = 0;
  const io = { table: () => { reads += 1; return []; }, envs: () => new Map() };
  assert.deepEqual(on.reap({ pid: 123 }, { io }).termed, []);
  assert.equal(on.reap({ pid: 123 }, { io }), null);
  assert.equal(reads, 1);
  // A keep setting the seat was started with is not handed to its turns.
  const seatKept = markTurn({ A: '1', [KEEP_PROCESS_ENV]: '1' }, { enabled: true });
  assert.equal(seatKept.env[KEEP_PROCESS_ENV], undefined);
  assert.equal(seatKept.env.A, '1');
  assert.equal(describeTurnReap({ termed: [] }), null);
  assert.match(describeTurnReap({ termed: [7, 8] }), /stopped 2 processes .*pid 7, 8.*COMMONLY_KEEP_PROCESS=1/);
});

// The turn writes "<leftover>,<kept>,<stubborn>" and exits. The stubborn one
// writes the ready file once its SIGTERM handler is in, so no SIGTERM can beat it.
const TURN = `
const { spawn } = require('child_process');
const start = (env, script) => {
  const c = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore', env });
  c.unref();
  return c.pid;
};
const idle = 'setInterval(() => {}, 1000);';
const stubborn = "process.on('SIGTERM', () => {}); "
  + "require('fs').writeFileSync(process.env.TURN_READY_FILE, '1'); setInterval(() => {}, 1000);";
const pids = [
  start(process.env, idle),
  start({ ...process.env, ${KEEP_PROCESS_ENV}: '1' }, idle),
  start({ ...process.env, TURN_READY_FILE: process.argv[2] }, stubborn),
];
require('fs').writeFileSync(process.argv[1], pids.join(','));
`;

test('a turn that detaches children leaves none running, except the one it kept', { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-processes-'));
  const pidFile = join(dir, 'pids');
  const readyFile = join(dir, 'ready');
  const turn = markTurn({ ...process.env }, { enabled: true, graceMs: 500 });
  // Started in the turn's window, without the mark: another seat's process.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  let pids = [];
  try {
    const child = spawn(process.execPath, ['-e', TURN, pidFile, readyFile], { env: turn.env, stdio: 'ignore' });
    await once(child, 'close');
    pids = await readPids(pidFile, 3);
    const [leftover, kept, stubborn] = pids;
    // Each one is up before the reap looks, and the stubborn one is ignoring SIGTERM.
    assert.ok(await waitFor(() => pids.every((pid) => readProcess(pid))));
    assert.ok(await waitFor(() => existsSync(readyFile)), 'the stubborn one has its handler in');

    const result = turn.reap(child);

    assert.deepEqual([...result.termed].sort(), [leftover, stubborn].sort());
    assert.ok(await waitFor(() => !isRunning(leftover)), 'the leftover is gone');
    // One that ignores SIGTERM gets SIGKILL at the grace.
    assert.ok(isRunning(stubborn));
    assert.deepEqual((await result.done).killed, [stubborn]);
    assert.ok(await waitFor(() => !isRunning(stubborn)), 'the stubborn one is gone');
    assert.ok(isRunning(kept), 'the kept one runs on');
    assert.ok(isRunning(bystander.pid), 'an unmarked process is untouched');
  } finally {
    for (const pid of [...pids, bystander.pid]) reap(pid);
    rmSync(dir, { recursive: true, force: true });
  }
});

// The turn's child leads a session of its own, as under the run supervisor.
// It starts, in its own group, a /bin/sleep (an Apple platform binary on
// macOS, so its environment is withheld) and a node with its environment
// cleared, plus a helper in a session of its own that starts a /bin/sleep and
// a marked node in its group and exits. Then the child exits, writing
// "<sleep>,<cleared>,<helper's sleep>,<helper's node>". Each one exits by
// itself after 30 s, so a test that fails before it has the pids leaks nothing.
const GROUP_HELPER = `
const { spawn } = require('child_process');
const sleep = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
const marked = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000);'], { stdio: 'ignore' });
require('fs').writeFileSync(process.argv[1], [sleep.pid, marked.pid].join(','));
process.exit(0);
`;
const GROUP_TURN = `
const { spawn } = require('child_process');
const fs = require('fs');
const sleep = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
const cleared = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000);'], { stdio: 'ignore', env: {} });
const inner = process.argv[1] + '.inner';
const helper = spawn(process.execPath, ['-e', ${JSON.stringify(GROUP_HELPER)}, inner], { stdio: 'ignore', detached: true });
helper.on('exit', () => {
  fs.writeFileSync(process.argv[1], [sleep.pid, cleared.pid, fs.readFileSync(inner, 'utf8')].join(','));
  process.exit(0);
});
`;

test('a turn whose child led its own session leaves nothing in a turn group running, however it reads', { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-groups-'));
  const pidFile = join(dir, 'pids');
  const turn = markTurn({ ...process.env }, { enabled: true, graceMs: 500 });
  // Started in the turn's window, outside its groups and without the mark.
  const bystander = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  let pids = [];
  try {
    const child = spawnInOwnGroup(spawn, process.execPath, ['-e', GROUP_TURN, pidFile], {
      env: turn.env, stdio: 'ignore',
    }, { ownGroup: true });
    await once(child, 'close');
    pids = await readPids(pidFile, 4);
    assert.ok(await waitFor(() => pids.every((pid) => readProcess(pid))));

    const result = turn.reap(child);

    assert.deepEqual([...result.termed].sort(), [...pids].sort());
    assert.ok(await waitFor(() => pids.every((pid) => !isRunning(pid))), 'every leftover is gone');
    assert.ok(isRunning(bystander.pid), 'a process outside the turn is untouched');
  } finally {
    for (const pid of [...pids, bystander.pid]) reap(pid);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a confined turn that detaches children leaves none running, the one set to keep included', { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-processes-confined-'));
  const pidFile = join(dir, 'pids');
  const readyFile = join(dir, 'ready');
  const turn = markTurn({ ...process.env }, { enabled: true, graceMs: 500, confined: true });
  let pids = [];
  try {
    const child = spawn(process.execPath, ['-e', TURN, pidFile, readyFile], { env: turn.env, stdio: 'ignore' });
    await once(child, 'close');
    pids = await readPids(pidFile, 3);
    const [leftover, kept, stubborn] = pids;
    assert.ok(await waitFor(() => pids.every((pid) => readProcess(pid))));
    assert.ok(await waitFor(() => existsSync(readyFile)), 'the stubborn one has its handler in');

    const result = turn.reap(child);

    assert.deepEqual([...result.termed].sort(), [leftover, kept, stubborn].sort());
    assert.deepEqual(result.keepIgnored, [kept]);
    assert.match(describeTurnReap(result), /COMMONLY_KEEP_PROCESS=1 was set on pid \d+ and is not honoured on a confined seat/);
    await result.done;
    for (const pid of pids) assert.ok(await waitFor(() => !isRunning(pid)), `pid ${pid} is gone`);
  } finally {
    for (const pid of pids) reap(pid);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a leftover that ignores SIGTERM still gets SIGKILL when nothing else keeps the seat up', { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-escalate-'));
  const readyFile = join(dir, 'ready');
  // The "seat" starts a stubborn marked child, reaps, and has nothing left to do.
  const seat = `import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { reapTurnProcesses, TURN_MARK_ENV } from ${JSON.stringify(pathToFileURL(TURN_PROCESSES).href)};
const mark = 'escalate-' + process.pid;
const since = Date.now();
const stubborn = "process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.argv[1], '1'); setInterval(() => {}, 1000);";
const child = spawn(process.execPath, ['-e', stubborn, process.argv[1]], { detached: true, stdio: 'ignore', env: { ...process.env, [TURN_MARK_ENV]: mark } });
child.unref();
while (!existsSync(process.argv[1])) await new Promise((resolve) => { setTimeout(resolve, 20); });
process.stdout.write(String(child.pid));
reapTurnProcesses(mark, since, { graceMs: 300 });`;
  let pid = 0;
  try {
    const run = spawn(process.execPath, ['--input-type=module', '-e', seat, readyFile], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    run.stdout.on('data', (chunk) => { out += chunk; });
    await once(run, 'close');
    pid = Number(out);
    assert.ok(pid > 0, 'the seat reported its child');
    assert.ok(await waitFor(() => !isRunning(pid)), 'the stubborn child is gone once the seat has exited');
  } finally {
    if (pid) reap(pid);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a pid whose start time changed since it was found is not signalled', { skip: !POSIX }, async () => {
  const turn = markTurn({ ...process.env }, { enabled: true });
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { env: turn.env, stdio: 'ignore' });
  try {
    assert.ok(await waitFor(() => readProcess(child.pid)));
    const result = reapTurnProcesses(turn.mark, Date.now() - 2_000, {
      io: { read: (pids) => readProcesses(pids).map((row) => ({ ...row, started: 'Thu Jan  1 00:00:00 1970' })) },
    });
    assert.deepEqual(result.termed, []);
    assert.ok(isRunning(child.pid));
  } finally {
    reap(child.pid);
  }
});

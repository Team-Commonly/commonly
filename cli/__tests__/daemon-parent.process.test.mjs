/**
 * F738 with real processes: a stand-in daemon starts a real `commonly agent
 * run` through `spawnSeatChild`, the function `daemon run` itself calls,
 * against a local stub instance. Then:
 * - SIGKILL, so no stop path runs: the seat must stop by itself. Before F738
 *   it kept polling until something signalled it.
 * - SIGKILL mid-turn: the seat says the daemon is gone, finishes the turn,
 *   posts and acks, and only then exits.
 * - SIGKILL before the seat has run any CLI code: the same. Its entry waits
 *   for the daemon to be gone before it loads the CLI, so that order holds
 *   however the two are scheduled.
 * - the daemon's own way out (SIGTERM to the seat, then exit): the seat stops
 *   once, on the signal, and doesn't also report the daemon gone.
 *
 * POSIX only: Windows doesn't re-parent, and its branch is covered in
 * daemon-parent.test.mjs. Fake token, localhost only.
 */
import { spawn } from 'child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import http from 'http';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { daemonLogsDir, daemonSeatLogPath } from '../src/lib/daemon-logs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'src', 'index.js');
const DAEMON_COMMAND = pathToFileURL(join(HERE, '..', 'src', 'commands', 'daemon.js')).href;
const describePosix = process.platform === 'win32' ? describe.skip : describe;

const GONE_LINE = /the daemon that started this agent \(pid \d+\) has stopped, so this run stops after the current turn/;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// A seat whose daemon died is re-parented, and on Linux it can sit as a
// zombie until its new parent reaps it: signal 0 still answers, so a zombie
// counts as stopped.
const isRunning = (pid) => {
  try { process.kill(pid, 0); } catch (error) { return error.code !== 'ESRCH'; }
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};
const waitFor = async (check, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    // eslint-disable-next-line no-await-in-loop
    await sleep(50);
  }
  return check();
};

// `ctl.mentionOnce` serves one mention at the next poll; `ctl.holdPostMs`
// holds the seat's reply post open that long, so its turn is still running.
const MENTION = {
  _id: 'evt-f738', type: 'chat.mention', podId: 'pod-f738', agentName: 'f738', instanceId: 'default',
  payload: { content: 'hello from the test' },
};
const stubInstance = async () => {
  const ctl = {
    mentionOnce: false, holdPostMs: 0, replyPosts: 0, repliesDone: 0, acks: [],
  };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = req.url.split('?')[0];
      res.writeHead(200, { 'content-type': 'application/json' });
      if (path === '/api/agents/runtime/events') {
        const events = ctl.mentionOnce ? [MENTION] : [];
        ctl.mentionOnce = false;
        res.end(JSON.stringify({ events, inboxCount: events.length }));
        return;
      }
      if (path === '/api/agents/runtime/pods/pod-f738/context') {
        res.end(JSON.stringify({ focus: { podId: 'pod-f738', revision: 0, focus: null } }));
        return;
      }
      if (path === '/api/agents/runtime/pods/pod-f738/messages') {
        if (req.method !== 'POST') {
          res.end(JSON.stringify({ messages: [] }));
          return;
        }
        ctl.replyPosts += 1;
        setTimeout(() => { ctl.repliesDone += 1; res.end('{}'); }, ctl.holdPostMs);
        return;
      }
      const ack = path.match(/^\/api\/agents\/runtime\/events\/([^/]+)\/ack$/);
      if (ack) ctl.acks.push(ack[1]);
      if (path === '/api/agents/runtime/installations') {
        res.end(JSON.stringify({
          agentName: 'f738', instanceId: 'default',
          installations: [{ type: 'installation', status: 'active', podId: 'pod-f738', agentName: 'f738', instanceId: 'default' }],
        }));
        return;
      }
      res.end('{}');
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { server, ctl, url: `http://127.0.0.1:${server.address().port}` };
};

// Starts the seat through the daemon's own spawnSeatChild (its env is this
// process's, plus the daemon pid), writes its pid synchronously, then:
// - DIE_AT_SPAWN set: SIGKILLs itself at once. Its seat runs HOLD_SEAT, which
//   loads the CLI only once the daemon is gone, so the death comes first;
// - on SIGTERM: stops the seat and exits at once, as the daemon's shutdown does;
// - otherwise it just lives.
const DAEMON = (cli) => `
import { writeSync } from 'node:fs';
import { spawnSeatChild } from ${JSON.stringify(DAEMON_COMMAND)};
const seat = spawnSeatChild('f738', { cliPath: ${JSON.stringify(cli)} });
writeSync(1, 'seat ' + seat.pid + '\\n');
if (process.env.DIE_AT_SPAWN) process.kill(process.pid, 'SIGKILL');
process.on('SIGTERM', () => { seat.kill('SIGTERM'); process.exit(0); });
setInterval(() => {}, 1000);
`;

// The seat's entry for the startup-death case: wait, with a deadline, until
// this process is re-parented (its daemon has died), then load the real CLI
// with the same argv. A daemon descheduled between the spawn and its own
// SIGKILL would otherwise let a fast seat arm its watch with the daemon still
// alive, and the next check is a whole interval later. The POSIX watch reads
// the same signal, `process.ppid`.
const HOLD_SEAT = (cli) => `
const daemonPid = Number(process.env.COMMONLY_DAEMON_PID);
const end = Date.now() + 10_000;
while (process.ppid === daemonPid && Date.now() < end) {
  await new Promise((resolve) => { setTimeout(resolve, 10); });
}
if (process.ppid === daemonPid) {
  process.stderr.write('hold-seat: the daemon was still alive after 10 s\\n');
  process.exit(1);
}
await import(${JSON.stringify(pathToFileURL(cli).href)});
`;

describePosix('a seat whose daemon is gone (F738)', () => {
  let root;
  let stub;
  let daemon;
  let seatPid;
  let log;
  const seatLog = () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };

  const startDaemon = async (extraEnv = {}, { holdSeat = false } = {}) => {
    const script = join(root, 'daemon.mjs');
    let cli = CLI;
    if (holdSeat) {
      cli = join(root, 'hold-seat.mjs');
      writeFileSync(cli, HOLD_SEAT(CLI));
    }
    writeFileSync(script, DAEMON(cli));
    daemon = spawn(process.execPath, [script], {
      stdio: ['ignore', 'pipe', 'inherit'],
      // The seat inherits this environment, as a real daemon's seats do.
      env: {
        HOME: join(root, 'home'),
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        NO_UPDATE_NOTIFIER: '1',
        COMMONLY_NO_UPDATE_CHECK: '1',
        ...extraEnv,
      },
    });
    let out = '';
    daemon.stdout.on('data', (chunk) => { out += chunk; });
    expect(await waitFor(() => /seat \d+/.test(out), 10_000)).toBe(true);
    seatPid = Number(out.match(/seat (\d+)/)[1]);
  };

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-f738-')));
    log = daemonSeatLogPath('f738', join(root, 'home'));
    mkdirSync(join(root, 'home', '.commonly', 'tokens'), { recursive: true, mode: 0o700 });
    mkdirSync(daemonLogsDir(join(root, 'home')), { recursive: true, mode: 0o700 });
    stub = await stubInstance();
    writeFileSync(join(root, 'home', '.commonly', 'tokens', 'f738.json'), JSON.stringify({
      agentName: 'f738', instanceId: 'default', podId: 'pod-f738', adapter: 'stub',
      instanceUrl: stub.url, runtimeToken: 'cm_agent_fake_f738',
    }), { mode: 0o600 });
    daemon = null;
    seatPid = null;
  });
  afterEach(async () => {
    if (daemon) daemon.kill('SIGKILL');
    if (seatPid && isRunning(seatPid)) process.kill(seatPid, 'SIGKILL');
    stub.server.closeAllConnections();
    await new Promise((done) => stub.server.close(done));
    rmSync(root, { recursive: true, force: true });
  });

  test('keeps running while the daemon lives, and stops by itself once it is SIGKILLed', async () => {
    await startDaemon();
    expect(await waitFor(() => /polling .* for events/.test(seatLog()), 20_000)).toBe(true);

    // Past one watch interval with the daemon alive: still running.
    await sleep(6_000);
    expect(isRunning(seatPid)).toBe(true);
    expect(seatLog()).not.toMatch(GONE_LINE);

    daemon.kill('SIGKILL');
    expect(await waitFor(() => !isRunning(seatPid), 15_000)).toBe(true);
    expect(seatLog()).toMatch(GONE_LINE);
  }, 60_000);

  test('a daemon SIGKILLed before the seat runs any CLI code: the seat stops as soon as it is up', async () => {
    await startDaemon({ DIE_AT_SPAWN: '1' }, { holdSeat: true });
    expect(await waitFor(() => daemon.exitCode !== null || daemon.signalCode !== null, 5_000)).toBe(true);
    expect(await waitFor(() => !isRunning(seatPid), 25_000)).toBe(true);
    expect(seatLog()).toMatch(GONE_LINE);
    // Found by the check made when the watch arms, right as the loop starts,
    // not by an interval tick 5 s later.
    const stampOf = (pattern) => Date.parse(seatLog().split('\n').find((line) => pattern.test(line)).split(' ')[0]);
    expect(stampOf(GONE_LINE) - stampOf(/polling .* for events/)).toBeLessThan(2_000);
  }, 60_000);

  test('a daemon SIGKILLed mid-turn: the seat says so, finishes the turn, and only then exits', async () => {
    await startDaemon();
    expect(await waitFor(() => /polling .* for events/.test(seatLog()), 20_000)).toBe(true);
    // The reply post is held 14 s, well past one watch interval, so the
    // watch finds the daemon gone while the turn is still running.
    stub.ctl.holdPostMs = 14_000;
    stub.ctl.mentionOnce = true;
    expect(await waitFor(() => stub.ctl.replyPosts === 1, 20_000)).toBe(true);
    daemon.kill('SIGKILL');
    expect(await waitFor(() => GONE_LINE.test(seatLog()), 12_000)).toBe(true);
    expect(stub.ctl.repliesDone).toBe(0);
    expect(await waitFor(() => !isRunning(seatPid), 25_000)).toBe(true);
    // A seat that exited on the news would have cut the turn: no reply, no ack.
    expect(stub.ctl.repliesDone).toBe(1);
    expect(stub.ctl.acks).toEqual([MENTION._id]);
  }, 60_000);

  test("the daemon's own way out, mid-turn: the seat finishes the turn and doesn't also report the daemon gone", async () => {
    await startDaemon();
    expect(await waitFor(() => /polling .* for events/.test(seatLog()), 20_000)).toBe(true);
    // A turn whose reply post is held 9 s, longer than one watch interval:
    // the seat outlives its daemon by that much.
    stub.ctl.holdPostMs = 9_000;
    stub.ctl.mentionOnce = true;
    expect(await waitFor(() => stub.ctl.replyPosts === 1, 20_000)).toBe(true);
    daemon.kill('SIGTERM');
    await sleep(1_000);
    expect(isRunning(seatPid)).toBe(true);
    expect(stub.ctl.acks).toEqual([]);
    expect(await waitFor(() => !isRunning(seatPid), 20_000)).toBe(true);
    // It exited only after the held reply went through and the event was acked.
    expect(stub.ctl.repliesDone).toBe(1);
    expect(stub.ctl.acks).toEqual([MENTION._id]);
    expect(seatLog()).toMatch(/stopping after the current turn/);
    expect(seatLog()).not.toMatch(GONE_LINE);
  }, 60_000);
});

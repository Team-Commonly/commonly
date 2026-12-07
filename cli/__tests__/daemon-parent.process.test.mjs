/**
 * F738 with real processes: a stand-in daemon starts a real `commonly agent
 * run` the way `daemon run` does (the same `seatChildEnv`, output to a log
 * file), against a local stub instance. Then:
 * - SIGKILL, so no stop path runs: the seat must stop by itself. Before F738
 *   it kept polling until something signalled it.
 * - SIGKILL while the seat is still starting: the same.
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

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'src', 'index.js');
const DAEMON_PARENT = pathToFileURL(join(HERE, '..', 'src', 'lib', 'daemon-parent.js')).href;
const describePosix = process.platform === 'win32' ? describe.skip : describe;

const GONE_LINE = /the daemon that started this agent \(pid \d+\) has stopped, so this run stops after the current turn/;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const isRunning = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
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
  const ctl = { mentionOnce: false, holdPostMs: 0, replyPosts: 0 };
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
        setTimeout(() => res.end('{}'), ctl.holdPostMs);
        return;
      }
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

// Spawns the seat as `daemon run` does, prints its pid, then:
// - DIE_AFTER_MS set: SIGKILLs itself that long after the spawn;
// - on SIGTERM: stops the seat and exits at once, as the daemon's shutdown does;
// - otherwise it just lives.
const DAEMON = (cli, log, env) => `
import { openSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { seatChildEnv } from ${JSON.stringify(DAEMON_PARENT)};
const out = openSync(${JSON.stringify(log)}, 'a', 0o600);
const seat = spawn(process.execPath, [${JSON.stringify(cli)}, 'agent', 'run', 'f738'], {
  stdio: ['ignore', out, out],
  env: seatChildEnv(${JSON.stringify(env)}),
});
process.stdout.write('seat ' + seat.pid + '\\n');
if (process.env.DIE_AFTER_MS) {
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), Number(process.env.DIE_AFTER_MS));
}
process.on('SIGTERM', () => { seat.kill('SIGTERM'); process.exit(0); });
setInterval(() => {}, 1000);
`;

describePosix('a seat whose daemon is gone (F738)', () => {
  let root;
  let stub;
  let daemon;
  let seatPid;
  let log;
  const seatLog = () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };

  const startDaemon = async (extraEnv = {}) => {
    const script = join(root, 'daemon.mjs');
    writeFileSync(script, DAEMON(CLI, log, {
      HOME: join(root, 'home'),
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      NO_UPDATE_NOTIFIER: '1',
      COMMONLY_NO_UPDATE_CHECK: '1',
    }));
    daemon = spawn(process.execPath, [script], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH, ...extraEnv },
    });
    let out = '';
    daemon.stdout.on('data', (chunk) => { out += chunk; });
    expect(await waitFor(() => /seat \d+/.test(out), 10_000)).toBe(true);
    seatPid = Number(out.match(/seat (\d+)/)[1]);
  };

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-f738-')));
    log = join(root, 'seat.log');
    mkdirSync(join(root, 'home', '.commonly', 'tokens'), { recursive: true, mode: 0o700 });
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

  test('a daemon SIGKILLed while the seat is still starting: the seat stops as soon as it is up', async () => {
    await startDaemon({ DIE_AFTER_MS: '150' });
    expect(await waitFor(() => !isRunning(seatPid), 25_000)).toBe(true);
    expect(seatLog()).toMatch(GONE_LINE);
    // Found by the check made when the watch arms, right as the loop starts,
    // not by an interval tick 5 s later.
    const stampOf = (pattern) => Date.parse(seatLog().split('\n').find((line) => pattern.test(line)).split(' ')[0]);
    expect(stampOf(GONE_LINE) - stampOf(/polling .* for events/)).toBeLessThan(2_000);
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
    expect(await waitFor(() => !isRunning(seatPid), 20_000)).toBe(true);
    expect(seatLog()).toMatch(/stopping after the current turn/);
    expect(seatLog()).not.toMatch(GONE_LINE);
  }, 60_000);
});

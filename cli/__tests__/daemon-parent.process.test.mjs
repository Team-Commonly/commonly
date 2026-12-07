/**
 * F738 with real processes: a stand-in daemon starts a real `commonly agent
 * run` the way `daemon run` does (COMMONLY_MANAGED_RUNNER=1, its own pid in
 * COMMONLY_DAEMON_PID, output to a log file), against a local stub instance.
 * The daemon is then SIGKILLed, so no stop path runs, and the seat must stop
 * by itself. Before F738 it kept polling until something signalled it.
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

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');
const posixTest = process.platform === 'win32' ? test.skip : test;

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

const stubInstance = async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = req.url.split('?')[0];
      res.writeHead(200, { 'content-type': 'application/json' });
      if (path === '/api/agents/runtime/events') {
        res.end(JSON.stringify({ events: [] }));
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
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};

// Spawns the seat as `daemon run` does, with the same environment builder,
// prints its pid, and then just lives.
const DAEMON_PARENT = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', 'daemon-parent.js')).href;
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
setInterval(() => {}, 1000);
`;

describe('a seat whose daemon is SIGKILLed (F738)', () => {
  let root;
  let stub;
  let daemon;
  let seatPid;
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-f738-')));
    mkdirSync(join(root, 'home', '.commonly', 'tokens'), { recursive: true, mode: 0o700 });
    stub = await stubInstance();
    writeFileSync(join(root, 'home', '.commonly', 'tokens', 'f738.json'), JSON.stringify({
      agentName: 'f738', instanceId: 'default', podId: 'pod-f738', adapter: 'stub',
      instanceUrl: stub.url, runtimeToken: 'cm_agent_fake_f738',
    }), { mode: 0o600 });
    seatPid = null;
  });
  afterEach(async () => {
    if (daemon) daemon.kill('SIGKILL');
    if (seatPid && isRunning(seatPid)) process.kill(seatPid, 'SIGKILL');
    stub.server.closeAllConnections();
    await new Promise((done) => stub.server.close(done));
    rmSync(root, { recursive: true, force: true });
  });

  posixTest('keeps running while the daemon lives, and stops by itself once it is killed', async () => {
    const log = join(root, 'seat.log');
    const script = join(root, 'daemon.mjs');
    writeFileSync(script, DAEMON(CLI, log, {
      HOME: join(root, 'home'),
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      NO_UPDATE_NOTIFIER: '1',
      COMMONLY_NO_UPDATE_CHECK: '1',
    }));
    daemon = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    daemon.stdout.on('data', (chunk) => { out += chunk; });
    expect(await waitFor(() => /seat \d+/.test(out), 10_000)).toBe(true);
    seatPid = Number(out.match(/seat (\d+)/)[1]);
    const seatLog = () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };
    expect(await waitFor(() => /polling .* for events/.test(seatLog()), 20_000)).toBe(true);

    // Past one watch interval with the daemon alive: still running.
    await sleep(6_000);
    expect(isRunning(seatPid)).toBe(true);
    expect(seatLog()).not.toMatch(/has stopped/);

    daemon.kill('SIGKILL');
    expect(await waitFor(() => !isRunning(seatPid), 15_000)).toBe(true);
    expect(seatLog()).toMatch(/the daemon that started this agent \(pid \d+\) has stopped, so this run stops after the current turn/);
  }, 60_000);
});

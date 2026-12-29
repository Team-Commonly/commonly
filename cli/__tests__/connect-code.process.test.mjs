/**
 * F525, the one pasted line end to end: `commonly agent run <name> --adapter
 * claude --api-url <url> --connect <code>` on a first run, against a local
 * stub instance. The run trades the code for the key (with no bearer), then
 * bootstraps with that key exactly as the env path does. A spent code stops
 * the run with one plain line before anything else is asked.
 *
 * POSIX only: the fake harness is a shell script. Fake code and key, localhost only.
 */

import { spawn } from 'child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import http from 'http';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const posixTest = process.platform === 'win32' ? test.skip : test;
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');
const CODE = `cmc_${'Q'.repeat(22)}`;
const KEY = 'cm_agent_fake_f525_key';

const stubInstance = async ({ redeem, installations = 200 }) => {
  const seen = [];
  // F840: the line's own reports, kept apart from what it asks for.
  const reports = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const path = req.url.split('?')[0];
      if (path === '/api/agents/runtime/run-report') {
        reports.push({ auth: req.headers.authorization || null, ...JSON.parse(body) });
        res.writeHead(204);
        res.end();
        return;
      }
      seen.push({ method: req.method, path, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null });
      const status = { '/api/agents/runtime/connect-code': redeem.status, '/api/agents/runtime/installations': installations };
      res.writeHead(status[path] || 200, { 'content-type': 'application/json' });
      if (path === '/api/agents/runtime/connect-code') {
        res.end(JSON.stringify(redeem.body));
        return;
      }
      if (path === '/api/agents/runtime/installations') {
        res.end(JSON.stringify({
          agentName: 'newbie',
          instanceId: 'default',
          installations: [{ type: 'installation', status: 'active', podId: 'pod-f525', agentName: 'newbie', instanceId: 'default' }],
        }));
        return;
      }
      if (path === '/api/agents/runtime/events') {
        res.end(JSON.stringify({ events: [] }));
        return;
      }
      res.end(JSON.stringify({}));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { seen, reports, server, url: `http://127.0.0.1:${server.address().port}` };
};

// Runs until it exits, or until `until(seen)` holds (then it is stopped).
const run = (args, { env, cwd, seen, until = () => false }) => new Promise((done) => {
  const child = spawn(process.execPath, [CLI, ...args], { env, cwd });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const watch = setInterval(() => { if (until(seen)) child.kill('SIGTERM'); }, 100);
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  child.on('close', (code) => { clearInterval(watch); clearTimeout(timer); done({ code, stdout, stderr }); });
});

const reported = ({ reports }) => reports.map(({ stage, reason }) => (reason ? [stage, reason] : [stage]));

describe('the one pasted line with a connect code (F525)', () => {
  let root;
  let stub;
  const envFor = () => ({
    HOME: join(root, 'home'),
    PATH: `${join(root, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
    NO_UPDATE_NOTIFIER: '1',
  });
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-f525-')));
    mkdirSync(join(root, 'home'));
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'work'));
    const claude = join(root, 'bin', 'claude');
    writeFileSync(claude, '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.0 (Claude Code)"; exit 0 ;;\nesac\nexit 0\n');
    chmodSync(claude, 0o755);
  });
  afterEach(async () => {
    await new Promise((done) => stub.server.close(done));
    rmSync(root, { recursive: true, force: true });
  });

  posixTest('trades the code for the key, then bootstraps the agent with that key', async () => {
    stub = await stubInstance({ redeem: { status: 200, body: { token: KEY } } });
    const tokenPath = join(root, 'home', '.commonly', 'tokens', 'newbie.json');
    // Stops once the first run has saved the agent. What follows (sandbox,
    // then the poll) is the env path's, and differs by host: on Linux CI a new
    // seat's sandbox step can end the run first.
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen, until: () => existsSync(tokenPath) },
    );
    const redeem = stub.seen.find((r) => r.path === '/api/agents/runtime/connect-code');
    expect(redeem).toEqual({ method: 'POST', path: '/api/agents/runtime/connect-code', auth: null, body: { code: CODE } });
    expect(stub.reports).toEqual([{
      auth: null, code: CODE, stage: 'started', platform: process.platform, nodeMajor: Number(process.versions.node.split('.')[0]),
    }]);
    const whoIs = stub.seen.find((r) => r.path === '/api/agents/runtime/installations');
    expect(whoIs.auth).toBe(`Bearer ${KEY}`);
    // Anything it asked after the trade, it asked with the redeemed key.
    for (const req of stub.seen.filter((r) => r.path !== '/api/agents/runtime/connect-code')) {
      expect(req.auth).toBe(`Bearer ${KEY}`);
    }
    // Neither the code nor the key is echoed to the terminal.
    expect(result.stdout + result.stderr).not.toContain(CODE);
    expect(result.stdout + result.stderr).not.toContain(KEY);
    // A host that can't confine a new seat (Linux CI without bwrap) refuses
    // before any token file is written (hostSandboxRefusal), and says so; any
    // host that can saves it. Either way the run ends one of those two ways,
    // never some other failure after the trade.
    if (existsSync(tokenPath)) {
      const saved = JSON.parse(readFileSync(tokenPath, 'utf8'));
      expect(saved.runtimeToken).toBe(KEY);
      expect(saved.instanceUrl).toBe(stub.url);
      expect(result.stdout).toContain('from the connect code');
      expect(JSON.stringify(saved)).not.toContain(CODE);
    } else {
      expect(process.platform).not.toBe('darwin');
      expect(result.code).toBe(1);
      // bwrap missing, or present but refused a namespace: both name bubblewrap.
      expect(result.stderr).toMatch(/bubblewrap/i);
    }
  }, 90_000);

  const savedAgent = (instanceUrl) => {
    mkdirSync(join(root, 'home', '.commonly', 'tokens'), { recursive: true });
    writeFileSync(join(root, 'home', '.commonly', 'tokens', 'newbie.json'), JSON.stringify({
      agentName: 'newbie', instanceId: 'default', podId: 'pod-f525', instanceUrl,
      runtimeToken: 'cm_agent_fake_saved_key', adapter: 'claude',
    }), { mode: 0o600 });
  };

  posixTest('the line again from history, its code expired, runs the agent already saved here', async () => {
    stub = await stubInstance({ redeem: { status: 404, body: { code: 'connect_code_unknown' } } });
    savedAgent(stub.url);
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen, until: (seen) => seen.some((r) => r.path === '/api/agents/runtime/events') },
    );
    expect(result.stdout).toContain("this line's connect code has expired or is spent, so this run uses the key already saved on this computer");
    expect(stub.seen.find((r) => r.path === '/api/agents/runtime/events').auth).toBe('Bearer cm_agent_fake_saved_key');
  }, 90_000);

  posixTest('a line for another instance than the saved agent of that name stops before redeeming', async () => {
    stub = await stubInstance({ redeem: { status: 200, body: { token: KEY } } });
    savedAgent('https://elsewhere.example.test');
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('This computer already runs an agent called newbie on https://elsewhere.example.test');
    expect(stub.seen).toEqual([]);
    expect(reported(stub)).toEqual([['started'], ['stopped', 'name-clash']]);
  }, 90_000);

  posixTest('a code redeemed on the env instance, not the saved agent\'s, stops before redeeming too', async () => {
    stub = await stubInstance({ redeem: { status: 200, body: { token: KEY } } });
    savedAgent('https://elsewhere.example.test');
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--connect', CODE],
      { cwd: join(root, 'work'), env: { ...envFor(), COMMONLY_API_URL: stub.url }, seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('This computer already runs an agent called newbie on https://elsewhere.example.test');
    expect(stub.seen).toEqual([]);
    expect(reported(stub)).toEqual([['started'], ['stopped', 'name-clash']]);
  }, 90_000);

  posixTest('an --api-url that is not an http(s) address stops with one line', async () => {
    stub = await stubInstance({ redeem: { status: 200, body: { token: KEY } } });
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', 'api.commonly.me', '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--api-url needs an http(s) address, such as https://api.commonly.me.');
    expect(stub.seen).toEqual([]);
  }, 90_000);

  posixTest('a spent code stops with one plain line and asks nothing else', async () => {
    stub = await stubInstance({ redeem: { status: 410, body: { code: 'connect_code_used' } } });
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('newbie has already connected from a computer, so this line\'s code is spent.');
    expect(stub.seen.map((r) => r.path)).toEqual(['/api/agents/runtime/connect-code']);
    expect(reported(stub)).toEqual([['started'], ['stopped', 'code-refused']]);
    expect(existsSync(join(root, 'home', '.commonly', 'tokens', 'newbie.json'))).toBe(false);
  }, 90_000);

  // F840. The page's line carries no key variable, so its last words can't
  // tell the person to check one.
  posixTest('a first call that fails with the new key says so, and reports it', async () => {
    stub = await stubInstance({ redeem: { status: 200, body: { token: KEY } }, installations: 403 });
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("This agent's first call to Commonly failed.");
    expect(result.stderr).not.toContain('COMMONLY_AGENT_TOKEN');
    expect(reported(stub)).toEqual([['started'], ['stopped', 'first-call-failed']]);
  }, 90_000);

  posixTest('a refused key on the first call is reported once, as the line\'s own stop', async () => {
    stub = await stubInstance({ redeem: { status: 200, body: { token: KEY } }, installations: 401 });
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Commonly didn't accept this agent's key. Get a new line");
    expect(reported(stub)).toEqual([['started'], ['stopped', 'first-call-failed']]);
    expect(stub.seen.map((r) => r.path)).not.toContain('/api/stats/run-stopped');
  }, 90_000);

  posixTest('a server that answers the trade with an error is reported as unreachable', async () => {
    stub = await stubInstance({ redeem: { status: 502, body: {} } });
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: envFor(), seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(reported(stub)).toEqual([['started'], ['stopped', 'server-unreachable']]);
  }, 90_000);

  posixTest('DO_NOT_TRACK keeps the run and drops the report', async () => {
    stub = await stubInstance({ redeem: { status: 410, body: { code: 'connect_code_used' } } });
    const result = await run(
      ['agent', 'run', 'newbie', '--adapter', 'claude', '--api-url', stub.url, '--connect', CODE],
      { cwd: join(root, 'work'), env: { ...envFor(), DO_NOT_TRACK: '1' }, seen: stub.seen },
    );
    expect(result.code).toBe(1);
    expect(stub.reports).toEqual([]);
  }, 90_000);
});

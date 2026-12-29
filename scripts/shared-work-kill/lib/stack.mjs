// Two real backend processes on this machine, started and killed by process id.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { call, sleep } from './api.mjs';

export class Server {
  constructor({ name, port, backendDir, preload, dir, env }) {
    Object.assign(this, { name, port, backendDir, preload, dir, env });
    this.base = `http://127.0.0.1:${port}`;
    this.writeLog = path.join(dir, `writes-${name}.jsonl`);
    this.output = path.join(dir, `server-${name}.log`);
    this.offset = 0;
    this.lines = [];
    this.startMs = [];
  }

  async start() {
    const t0 = Date.now();
    this.ready = false;
    const out = fs.openSync(this.output, 'a');
    this.child = spawn(process.execPath, ['--require', this.preload, 'dist/server.js'], {
      cwd: this.backendDir,
      env: { ...this.env, PORT: String(this.port), KILL_TEST_LOG: this.writeLog },
      stdio: ['ignore', out, out],
    });
    fs.closeSync(out);
    const { child } = this;
    child.exited = new Promise((resolve) => { child.once('exit', (code, signal) => { child.ended = { code, signal }; resolve(); }); });
    for (;;) {
      if (child.ended) throw new Error(`server ${this.name} stopped while starting: ${JSON.stringify(child.ended)}`);
      const ready = await call(this.base, 'GET', '/api/health/ready', { timeoutMs: 3000 });
      if (ready.ok) break;
      if (Date.now() - t0 > 180000) throw new Error(`server ${this.name} wasn't ready after 180 s`);
      await sleep(250);
    }
    this.ready = true;
    this.startMs.push(Date.now() - t0);
  }

  get alive() { return Boolean(this.child) && !this.child.ended; }

  /** Up, and past its start. */
  get serving() { return this.alive && this.ready; }

  /** Waits for a kill the preload was asked for. */
  async died(ms) {
    await Promise.race([this.child.exited, sleep(ms)]);
    return !this.alive;
  }

  async stop() {
    if (!this.alive) return;
    this.child.kill('SIGKILL');
    await this.child.exited;
  }

  /** The write log so far. A request's lines carry its id. */
  log() {
    if (!fs.existsSync(this.writeLog)) return this.lines;
    const text = fs.readFileSync(this.writeLog, 'utf8');
    const end = text.lastIndexOf('\n') + 1;
    for (const line of text.slice(this.offset, end).split('\n')) if (line) this.lines.push(JSON.parse(line));
    this.offset = end;
    return this.lines;
  }

  linesOf(id) { return this.log().filter((line) => line.req === id); }

  /** Waits until a request has stopped writing, also after its answer. */
  async quiet(id, ms = 1200) {
    let count = -1;
    let since = Date.now();
    // A write that never ends must not hold up the whole run.
    const limit = since + 20_000;
    while (Date.now() - since < ms && Date.now() < limit) {
      const lines = this.linesOf(id);
      const open = lines.filter((l) => l.t === 'sent').length > lines.filter((l) => l.t === 'done').length;
      if (lines.length !== count || open) { count = lines.length; since = Date.now(); }
      await sleep(100);
    }
    return this.linesOf(id);
  }

  /** The agents that the setup steps with this id saved a wake for, once per wake. */
  async wakesSaved(id) {
    const lines = await this.quiet(id);
    return lines.filter((l) => l.t === 'done' && l.ok && l.agent && !l.digest && l.key.startsWith('mongo:agentevents:insert:')).map((l) => l.agent);
  }
}

export async function startStack({ backendDir, dir, preload, env, fault }) {
  fs.mkdirSync(dir, { recursive: true });
  const shared = { ...env, ...(fault ? { KILL_TEST_FAULT: fault } : {}) };
  const make = (name, port, extra) => new Server({ name, port, backendDir, preload, dir, env: { ...shared, ...extra } });
  // The scheduled jobs run on one of them only, as in production.
  const jobs = make('jobs', 5001, {});
  const web = make('web', 5002, { RUN_WORKER: '0', REQUIRE_SHARED_REDIS: '1' });
  const stop = () => Promise.all([jobs.stop(), web.stop()]);
  try {
    // One after the other: the first one brings the Postgres schema up to date.
    await jobs.start();
    await web.start();
  } catch (error) {
    // The caller never gets the servers, so nobody else can stop the one that runs.
    await stop();
    throw error;
  }
  return { jobs, web, servers: [jobs, web], stop };
}

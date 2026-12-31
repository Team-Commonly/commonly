#!/usr/bin/env node
// The kill test. See README.md.
//   node run.mjs --mode gaps|outage|faults|random --out <dir> [--repeats 3] [--only <text>] [--shard 1/4] [--kills 300] [--seed 1] [--wait 150]
// --only can't be used with the mode faults.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { checkArgs } from './lib/args.mjs';
import { startStack } from './lib/stack.mjs';
import { actions, WAKES_PER_PAIR } from './lib/actions.mjs';
import { age } from './lib/ageing.mjs';
import { Runner } from './lib/runner.mjs';
import { faults, judgeFault, judgeNoKill, judgeNoLoad, judgeTooEarly } from './lib/faults.mjs';
import { randomReport, summarize } from './lib/judge.mjs';
import { addHeld, addPolls, toMarkdown } from './lib/report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    mode: { type: 'string', default: 'gaps' },
    out: { type: 'string', default: 'kill-test-out' },
    repeats: { type: 'string', default: '3' },
    only: { type: 'string', default: '' },
    shard: { type: 'string', default: '1/1' },
    kills: { type: 'string', default: '300' },
    seed: { type: 'string', default: '1' },
    // Seconds to wait for what is owed, with both servers up.
    wait: { type: 'string', default: '150' },
  },
});
const out = path.resolve(args.out);
fs.mkdirSync(out, { recursive: true });
const [shard, shards] = args.shard.split('/').map(Number);
const say = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);

// The server's own times, shortened by its own settings. A delivery nobody
// closed is due after 60 s (the shortest the server takes) and is looked for
// every 10 s; the open-work reminder is due after 20 s and is sent on the minute.
// Agents' wakes are counted for 60 s, and a held one waits for 30 s, then for room
// in that count, and goes out on the minute.
const TIMES = {
  AGENT_EVENT_REQUEUE_DELIVERED_MINUTES: '1',
  AGENT_EVENT_GC_CRON: '*/10 * * * * *',
  ASSIGNED_TASK_WAKE_DELAY_MS: '20000',
  AGENT_WAKES_PER_PAIR: String(WAKES_PER_PAIR),
  AGENT_WAKE_WINDOW_SECONDS: '60',
  AGENT_WAKE_FIRST_WAIT_SECONDS: '30',
};
const WAIT_MS = Number(args.wait) * 1000;

const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development',
  JWT_SECRET: randomBytes(24).toString('hex'),
  MONGO_URI: process.env.MONGO_URI, PG_HOST: process.env.PG_HOST, PG_PORT: process.env.PG_PORT || '5432',
  PG_USER: process.env.PG_USER, PG_PASSWORD: process.env.PG_PASSWORD, PG_DATABASE: process.env.PG_DATABASE,
  PG_SSL_ENABLED: 'false', REDIS_HOST: process.env.REDIS_HOST || '127.0.0.1', REDIS_PORT: '6379',
  LITELLM_BASE_URL: process.env.LITELLM_BASE_URL || 'http://127.0.0.1:4000', LITELLM_MASTER_KEY: 'stub',
  FRONTEND_URL: 'http://localhost', COMMONLY_API_URL: 'http://127.0.0.1:5001',
  AGENT_PROVISIONER_K8S: '0', AGENT_PROVISIONER_DOCKER: '0', AGENT_COMPUTER_ENABLED: 'false',
  ...TIMES,
};

const named = actions.filter((a) => a.name.includes(args.only));
const mine = (list) => list.filter((_, i) => i % shards === shard - 1);
const report = { mode: args.mode, shard: args.shard, repeats: args.repeats, waitMs: WAIT_MS, faulty: null, polls: { sent: 0, failed: {} }, held: { owed: 0, came: 0 }, serverStartMs: [], skipped: [], rows: [], results: [] };

// Results that failed polls made worthless: this part is at fault then.
const unsure = [];

/** Starts two servers, with a planted fault or none, and stops them whatever happens. */
async function withServers(name, fault, work) {
  const stack = await startStack({
    backendDir: path.resolve(here, '../../backend'), dir: path.join(out, 'servers', name), preload: path.join(here, 'preload/index.cjs'), env, fault,
  });
  say(`both servers are up${fault ? `, with the planted fault "${fault}"` : ''}`);
  const runner = new Runner({ stack, waitMs: WAIT_MS, say });
  try {
    return await work(runner, stack);
  } finally {
    report.polls = addPolls([report.polls, runner.polls]);
    report.held = addHeld([report.held, runner.held]);
    unsure.push(...runner.unsure);
    report.skipped.push(...runner.skipped);
    report.serverStartMs.push(...stack.servers.flatMap((s) => s.startMs));
    await stack.stop();
  }
}

const modes = {
  async gaps({ repeats }) {
    report.results = await withServers('main', null, (runner) => runner.gaps(mine(named), { repeats }));
    report.rows = summarize(report.results, { repeats });
  },
  async outage({ repeats }) {
    const off = () => age({ backendDir: path.resolve(here, '../../backend'), env, say });
    report.results = await withServers('main', null, (runner) => runner.outage(mine(named), { repeats, off }));
    report.rows = summarize(report.results, { repeats });
  },
  async random({ kills }) {
    const wanted = Math.ceil(kills / shards);
    const seed = Number(args.seed) * 1000 + shard;
    const done = await withServers('main', null, (runner) => runner.random(named, { wanted, seed }));
    report.results = done.results;
    Object.assign(report, randomReport(done));
  },
  async faults() {
    const before = await withServers('no fault', null, (runner) => runner.plain(named));
    report.results = before;
    report.faults = [];
    for (const fault of mine(faults)) {
      const cases = named.filter(fault.cases || (() => true)).map((a) => (fault.newAgentsOnly ? { ...a, variants: ['new agents'] } : a));
      // It shows only when the server stops right after the action's own write, so the runs without the fault need that kill too.
      const afterOwn = async (runner) => summarize(await runner.gaps(cases, { repeats: 1, onlyAt: 'own' }), { repeats: 1 });
      const base = fault.afterOwn ? await withServers(`${fault.name.replaceAll(' ', '-')}-without`, null, afterOwn) : before;
      const verdict = await withServers(fault.name.replaceAll(' ', '-'), fault.loadOff || fault.tooEarly ? null : fault.name, async (runner, stack) => {
        const lines = (kind) => stack.servers.reduce((sum, s) => sum + s.log().filter((l) => l.t === kind).length, 0);
        if (fault.loadOff) return judgeNoLoad(fault, randomReport(await runner.random(cases, { wanted: 3, seed: 1, loadOff: true })));
        if (fault.tooEarly) return judgeTooEarly(fault, summarize(await runner.gaps(cases, { repeats: 1, onlyAt: 'before' }), { repeats: 1 }));
        if (fault.kills) return judgeNoKill(fault, summarize(await runner.gaps(cases, { repeats: 1 }), { repeats: 1 }), lines('kill'));
        const now = await (fault.afterOwn ? afterOwn(runner) : runner.plain(cases));
        return judgeFault(fault, base, now, lines('fault'));
      });
      say(`${verdict.caught ? 'caught' : 'MISSED'}: ${fault.what}${verdict.problems.length ? ` (${verdict.problems.join('. ')})` : ''}`);
      report.faults.push(verdict);
    }
    const missed = report.faults.filter((f) => !f.caught);
    if (missed.length) report.faulty = `planted faults not caught as they should be: ${missed.map((f) => f.what).join('; ')}`;
  },
};

try {
  if (!modes[args.mode]) throw new Error(`unknown mode: ${args.mode}`);
  await modes[args.mode](checkArgs(args, actions.map((a) => a.name)));
  if (unsure.length) report.faulty = [report.faulty, `polls failed, so these results can't be told: ${[...new Set(unsure)].join('; ')}`].filter(Boolean).join('. ');
} catch (error) {
  report.faulty = error.stack || String(error);
}
if (report.faulty) say(`the test itself failed: ${report.faulty}`);
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
const markdown = toMarkdown(report);
fs.writeFileSync(path.join(out, 'report.md'), markdown);
console.log(markdown);
// A rule broken in the server is a result, not a failure of this test.
process.exit(report.faulty ? 1 : 0);

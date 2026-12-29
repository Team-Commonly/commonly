#!/usr/bin/env node
// The kill test. See README.md.
//   node run.mjs --mode gaps|faults|random --out <dir> [--repeats 3] [--only <text>] [--shard 1/4]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { startStack } from './lib/stack.mjs';
import { actions, heldActions } from './lib/actions.mjs';
import { Runner } from './lib/runner.mjs';
import { summarize } from './lib/judge.mjs';
import { toMarkdown } from './lib/report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    mode: { type: 'string', default: 'gaps' },
    out: { type: 'string', default: 'kill-test-out' },
    repeats: { type: 'string', default: '3' },
    only: { type: 'string', default: '' },
    shard: { type: 'string', default: '1/1' },
  },
});
const out = path.resolve(args.out);
fs.mkdirSync(out, { recursive: true });
const repeats = Number(args.repeats);
const [shard, shards] = args.shard.split('/').map(Number);
const say = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);

// The server's own times, shortened by its own settings. A delivery nobody
// closed is due after 60 s (the shortest the server takes) and is looked for
// every 10 s; the open-work reminder is due after 20 s and is sent on the minute.
const TIMES = {
  AGENT_EVENT_REQUEUE_DELIVERED_MINUTES: '1',
  AGENT_EVENT_GC_CRON: '*/10 * * * * *',
  ASSIGNED_TASK_WAKE_DELAY_MS: '20000',
};
const WAIT_MS = 110_000;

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

const chosen = actions.filter((a) => a.name.includes(args.only)).filter((_, i) => i % shards === shard - 1);
let stack;
let faulty = null;
const results = [];
try {
  stack = await startStack({
    backendDir: path.resolve(here, '../../backend'), dir: path.join(out, 'servers'), preload: path.join(here, 'preload/index.cjs'), env,
  });
  say(`both servers are up (${stack.servers.map((s) => `${s.name} ${s.startMs[0]} ms`).join(', ')})`);
  const runner = new Runner({ stack, waitMs: WAIT_MS, say });
  if (args.mode === 'gaps') results.push(...await runner.gaps(chosen, { repeats }));
  else throw new Error(`unknown mode: ${args.mode}`);
} catch (error) {
  faulty = error.stack || String(error);
  say(`the test itself failed: ${faulty}`);
} finally {
  await stack?.stop();
}
const rows = summarize(results, { repeats });
if (shard === 1) {
  for (const { name, held } of heldActions) rows.push({ rule: name, part: '', action: name, variant: '', verdict: 'not tested', missing: held, reminders: 0 });
}
const report = {
  mode: args.mode, shard: args.shard, repeats, faulty,
  serverStartMs: stack?.servers.flatMap((s) => s.startMs) || [], rows, results,
};
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1));
const markdown = toMarkdown(report);
fs.writeFileSync(path.join(out, 'report.md'), markdown);
console.log(markdown);
// A rule broken in the server is a result, not a failure of this test.
process.exit(faulty ? 1 : 0);

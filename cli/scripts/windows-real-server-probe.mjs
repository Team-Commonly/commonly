#!/usr/bin/env node
/**
 * D164: the Bring your own page's Windows lines, walked on a real Windows host
 * (the windows-latest job in .github/workflows/byo-windows.yml). For Claude
 * Code the page tells a Windows visitor to paste three lines into PowerShell:
 *
 *   $env:COMMONLY_API_URL="…"
 *   $env:COMMONLY_AGENT_TOKEN="…"
 *   npx.cmd -y @commonlyai/cli@latest agent run <name> --adapter claude --unsandboxed
 *
 * The last line both fetches the CLI (npx) and runs it.
 *
 * This script pastes them into one PowerShell process, as a person does, with
 * a stub Commonly API served from this process and one @mention queued on it.
 * The walk passes when the agent's reply comes back to the pod and the
 * @mention is acknowledged. That is the whole loop the page promises.
 *
 * Claude Code is the real one, installed from npm by the workflow. Only the
 * model is a stub: a Messages API answering from this process. A public seat
 * strips ANTHROPIC_* from Claude Code's environment, so the stub is named in
 * Claude Code's machine-wide managed settings, which every session reads. On
 * a person's machine that is their own sign-in.
 *
 * The lines are read from V2AgentBYO.tsx (connectSnippet), not copied here,
 * so a change to the page's Windows snippet re-runs this job and is what gets
 * walked. Two legs, each in a fresh profile folder:
 *   published  - the page's lines verbatim, so `@latest` from npm
 *   this tree  - the run line names this checkout's packed CLI in place of
 *                `@commonlyai/cli@latest` (COMMONLY_BYO_TREE_TARBALL), so a
 *                PR that breaks it fails
 * Then the fresh-PC legs (F342). The runner is not a person's PC: it ships
 * Node, Claude Code and an Unrestricted script policy. Windows 11 defaults to
 * Restricted, where PowerShell refuses npm's .ps1 shims, so a bare `npx`
 * stops before the token is used. That is why the page names the .cmd shim.
 *   scripts blocked      - this tree's lines under a Restricted policy; gated:
 *                          must reach a reply, as "this tree" must
 *   scripts blocked, bare - the same with bare npx, as the page read before
 *                          F342; reported only, records where it stops
 *   no Claude Code login - the page's lines with Claude Code's sign-in
 *                          removed; reported only
 * Each reported leg logs a step table: page command, token used, @mention
 * delivered, model reached, reply, ack.
 *
 * With COMMONLY_BYO_TARGET=prod it walks the published CLI against the live
 * API with a real model instead, and a person posts the @mention: see
 * windows-byo-prod.mjs.
 *
 * It fills the runner's npx cache, changes the user's script policy and
 * writes Claude Code's managed settings (the workflow installs Claude Code
 * globally).
 * Never run it on a machine you use.
 */
import { spawn, spawnSync } from 'child_process';
import { randomBytes } from 'crypto';
import {
  createWriteStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync,
} from 'fs';
import { createRequire } from 'module';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

import { npmBinFor, runNpm, waitForNpmServed } from './npm-served-wait.mjs';
import { runProdWalk } from './windows-byo-prod.mjs';
import {
  cliHintsFrom, commandExitFrom, pasteScript, publishedOutcome, withCliSpec,
} from './windows-byo-verdict.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT = 'win-byo';

// ── the page's lines ──────────────────────────────────────────────────────
// connectSnippet and the two helpers it uses, lifted out of the component
// and run as plain JS. Each piece must be found in the shape read here, or
// the walk stops and says which piece moved.
// A Windows checkout has CRLF line endings (autocrlf); the shapes read LF.
const pageSource = readFileSync(resolve(HERE, '../../frontend/src/v2/components/V2AgentBYO.tsx'), 'utf8')
  .replace(/\r\n/g, '\n');
const lift = (re, what) => {
  const m = re.exec(pageSource);
  if (!m) {
    console.error(`windows-byo-smoke: ${what} not found in V2AgentBYO.tsx in the shape this script reads`);
    process.exit(1);
  }
  return m[0];
};
const pageConnectSnippet = new Function([
  lift(/const CLI_NPX_COMMAND = '[^'\n]*';/, 'CLI_NPX_COMMAND'),
  lift(/const POWERSHELL_SPECIAL = \/[^\n]*\/g;/, 'POWERSHELL_SPECIAL'),
  lift(/export const powerShellQuote = \(value: string\): string => [^\n]*;/, 'powerShellQuote')
    .replace(/^export /, '').replace('(value: string): string =>', '(value) =>'),
  lift(/export const connectSnippet = \(\{[\s\S]*?\n\};\n/, 'connectSnippet')
    .replace(/^export /, '').replace(/\}: \{[^}]*\}\): string => \{/, '}) => {'),
  'return connectSnippet;',
].join('\n'))();

if (process.platform !== 'win32') {
  console.error('windows-byo-smoke: Windows only.');
  process.exit(2);
}
if (!process.env.CI) {
  console.error('windows-byo-smoke: refuses to run outside CI (it changes the script policy and writes Claude Code managed settings).');
  process.exit(2);
}
if (process.env.COMMONLY_BYO_TARGET === 'prod') {
  process.exit(await runProdWalk({ pageConnectSnippet }));
}

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
let failed = false;
const fail = (line) => { console.log(`::error::${line}`); failed = true; };
const listen = (server) => new Promise((r) => { server.listen(0, '127.0.0.1', () => r(server.address().port)); });
const readBody = (req) => new Promise((r) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => r(raw));
});

// ── the stub model ────────────────────────────────────────────────────────
// Every Messages call gets the same one-line answer, streamed when asked.
const model = { paths: [] };
const read = [];
const ends = new Set();
const zero = Date.now();
const clock = () => { const t = Math.round((Date.now() - zero) / 1000); return `+${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
const note = (line) => console.log(`TIMELINE ${clock()} ${line}`);
const NAMES = /\b(?:old|short|hello)-\d+\b/g;
const asked = (body) => {
  const last = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
  const text = typeof last?.content === 'string' ? last.content : (last?.content || []).map((b) => b.text || '').join(' ');
  return [...new Set(text.match(NAMES) || [])];
};
const sse = (res, modelName, reply) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send('message_start', {
    message: {
      id: 'msg_stub', type: 'message', role: 'assistant', model: modelName, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
};
const modelServer = createServer(async (req, res) => {
  const raw = await readBody(req);
  const { pathname } = new URL(req.url, 'http://stub');
  model.paths.push(`${req.method} ${pathname}`);
  if (pathname.endsWith('/v1/messages/count_tokens')) {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
    return;
  }
  if (!pathname.endsWith('/v1/messages')) {
    res.writeHead(404, { 'content-type': 'application/json' })
      .end('{"type":"error","error":{"type":"not_found_error","message":"stub"}}');
    return;
  }
  let body = {};
  try { body = JSON.parse(raw || '{}'); } catch { /* answered anyway */ }
  const names = asked(body);
  const reply = names.length ? `Answer to ${names.join(' and ')}.` : 'Nothing to answer.';
  // Each long message ends in its own mark, so a cut one shows.
  const whole = [...new Set(raw.match(/\bfin-[a-z]+-\d+\b/g) || [])];
  whole.forEach((mark) => ends.add(mark));
  note(`MODEL REACHED with ${names.join(' ') || 'no message of ours'}; whole: ${whole.join(' ') || 'none'}; ${raw.length} characters; the lost one in sight: ${raw.includes('lost-1')}`);
  if (names.length) read.push(names);
  if (body.stream) {
    sse(res, body.model, reply);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    id: 'msg_stub', type: 'message', role: 'assistant', model: body.model,
    content: [{ type: 'text', text: reply }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  }));
});
const MODEL_URL = `http://127.0.0.1:${await listen(modelServer)}`;
log(`stub model on ${MODEL_URL}`);

// Claude Code reads managed settings machine-wide, whatever --setting-sources
// says. Both locations: the current one, and the one older releases read.
const managed = JSON.stringify({
  env: {
    ANTHROPIC_BASE_URL: MODEL_URL,
    ANTHROPIC_API_KEY: 'sk-ant-windows-byo-smoke',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  },
}, null, 2);
for (const dir of ['C:\\Program Files\\ClaudeCode', 'C:\\ProgramData\\ClaudeCode']) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'managed-settings.json'), managed);
}


// ── the real server: this checkout's build, with its own databases ─────────
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const backendDir = resolve(HERE, '../../backend');
const need = createRequire(join(backendDir, 'package.json'));
const { MongoMemoryReplSet } = need('mongodb-memory-server');
const { MongoClient, ObjectId } = need('mongoose').mongo;
const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, dbName: 'commonly' } });
const mongoUri = mongo.getUri('commonly');
const db = new MongoClient(mongoUri);
await db.connect();
const events = db.db('commonly').collection('agentevents');
const users = db.db('commonly').collection('users');
log('MongoDB is up');

const API = 'http://127.0.0.1:5001';
const serverLog = join(process.env.RUNNER_TEMP || tmpdir(), 'server.log');
const serverOut = createWriteStream(serverLog);
const server = spawn(process.execPath, ['dist/server.js'], {
  cwd: backendDir,
  env: {
    ...process.env,
    NODE_ENV: 'development', PORT: '5001', JWT_SECRET: randomBytes(24).toString('hex'), MONGO_URI: mongoUri,
    PG_HOST: '127.0.0.1', PG_PORT: '5432', PG_USER: 'postgres', PG_PASSWORD: 'root', PG_DATABASE: 'commonly', PG_SSL_ENABLED: 'false',
    LITELLM_BASE_URL: 'http://127.0.0.1:9', LITELLM_MASTER_KEY: 'stub',
    FRONTEND_URL: 'http://localhost', COMMONLY_API_URL: API,
    AGENT_PROVISIONER_K8S: '0', AGENT_PROVISIONER_DOCKER: '0', AGENT_COMPUTER_ENABLED: 'false',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
server.stdout.pipe(serverOut, { end: false });
server.stderr.pipe(serverOut, { end: false });
let serverEnded = null;
server.on('close', (code) => { serverEnded = code; note(`SERVER EXITED ${code}`); });
const killTree = (pid) => spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)]);
const stop = async (code) => {
  if (cli && cli.ended === null) killTree(cli.child.pid);
  killTree(server.pid);
  modelServer.close();
  if (code) {
    console.log(`SERVER LOG (last lines)\n${readFileSync(serverLog, 'utf8').split('\n').slice(-60).map((l) => l.slice(0, 300)).join('\n')}`);
  }
  await db.close().catch(() => {});
  await pg.end().catch(() => {});
  await mongo.stop().catch(() => {});
  process.exit(code);
};
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', 'user-agent': 'commonly-windows-test/1', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text || '{}');
};
let cli = null;
for (let i = 0; ; i += 1) {
  if (serverEnded !== null || i > 240) { fail('the server did not start'); await stop(1); }
  try { await call('GET', '/api/health/ready'); break; } catch { await sleep(1000); }
}
log('the real server is ready');

// ── a person, their pod and their agent, through the normal routes ─────────
const name = `win${randomBytes(4).toString('hex')}`;
const login = { email: `${name}@windows-test.invalid`, password: `Wt-${randomBytes(5).toString('hex')}-9x` };
await call('POST', '/api/auth/register', { body: { username: name, ...login } });
const { token } = await call('POST', '/api/auth/login', { body: login });
const pod = await call('POST', '/api/pods', { token, body: { name: 'windows test', type: 'chat', joinPolicy: 'open' } });
const POD = String(pod._id);
await call('POST', '/api/registry/install', {
  token,
  body: {
    agentName: AGENT, podId: POD, displayName: AGENT, version: '1.0.0', scopes: ['context:read', 'messages:write'],
    config: { runtime: { runtimeType: 'webhook', adapter: 'claude', host: 'byo' } },
  },
});
const minted = JSON.stringify(await call('POST', `/api/registry/pods/${POD}/agents/${AGENT}/runtime-tokens`, { token, body: { label: 'windows test', force: true } }));
const KEY = /cm_agent_[A-Za-z0-9_-]+/.exec(minted)[0];
console.log(`::add-mask::${KEY}`);
const bot = await users.findOne({ isBot: true, 'botMetadata.agentName': AGENT }, { projection: { _id: 1 } });
const lastTurn = async () => (await users.findOne({ _id: bot._id }, { projection: { lastTurn: 1, turnNotStartedAt: 1 } })) || {};

const pg = new (need('pg').Client)({ host: '127.0.0.1', port: 5432, user: 'postgres', password: 'root', database: 'commonly' });
await pg.connect();
const rows = new Map();
const write = async (label, chars, { minutesAgo = 0, attempts = 0 } = {}) => {
  const text = `@${AGENT} ${label}: please answer this message. `;
  const end = ` fin-${label}`;
  const content = `${`${text}${'lorem ipsum dolor '.repeat(Math.ceil(chars / 18))}`.slice(0, Math.max(chars, text.length) - end.length)}${end}`;
  const posted = await call('POST', `/api/messages/${POD}`, { token, body: { content } });
  const id = String(posted._id || posted.id || posted.message?._id || posted.message?.id);
  let row = null;
  for (let i = 0; i < 40 && !row; i += 1) {
    row = await events.findOne({ podId: new ObjectId(POD), agentName: AGENT, 'payload.messageId': { $in: [id, Number(id)] } });
    if (!row) await sleep(250);
  }
  if (!row) throw new Error(`no wake for ${label}`);
  rows.set(label, row._id);
  // Written over some minutes, as they were, so that they don't join into one.
  if (minutesAgo) {
    const at = new Date(Date.now() - minutesAgo * 60_000);
    await events.updateOne({ _id: row._id }, { $set: { createdAt: at, ...(attempts ? { attempts } : {}) } });
    await pg.query('UPDATE messages SET created_at = $1 WHERE id = $2', [at, id]);
  }
  note(`WRITTEN ${label} (${content.length} characters, ${attempts} tries used)`);
};

// ── the page's lines in one PowerShell window ─────────────────────────────
const PROBE_LOG = join(process.env.RUNNER_TEMP || tmpdir(), 'probe-spawns.log');
writeFileSync(PROBE_LOG, '');
const lines = pageConnectSnippet({ os: 'windows', apiUrl: API, token: KEY, agentName: AGENT, adapter: 'claude' }).split('\n');
lines[2] = withCliSpec(lines[2], process.env.COMMONLY_BYO_TREE_TARBALL);
const profile = mkdtempSync(join(tmpdir(), 'byo-profile-'));
const startCli = () => {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', pasteScript(lines).join('\n')], {
    cwd: profile,
    env: {
      ...process.env, USERPROFILE: profile, HOME: profile, PROBE_LOG,
      NODE_OPTIONS: `--require ${resolve(HERE, 'probe-preload.cjs').replaceAll('\\', '/')}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const print = (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (/inbox\.batch|spawn|turn |told pod|refused|circuit|error/i.test(line)) console.log(`CLI ${clock()} ${line.trim().slice(0, 330)}`);
    }
  };
  child.stdout.on('data', print);
  child.stderr.on('data', print);
  const run = { child, ended: null };
  child.on('close', (code) => { run.ended = code; note(`CLI EXITED ${code}`); });
  return run;
};

const FINAL = ['acked', 'failed', 'expired'];
const seen = new Map();
const look = async () => {
  const list = await events.find({ _id: { $in: [...rows.values()] } }, { projection: { status: 1, attempts: 1 } }).toArray();
  for (const [label, id] of rows) {
    const row = list.find((r) => String(r._id) === String(id));
    const now = row ? `${row.status}, try ${row.attempts}` : 'gone';
    if (seen.get(label) !== now) { seen.set(label, now); note(`ROW ${label}: ${now}`); }
  }
  return [...seen.values()].every((v) => FINAL.some((f) => v.startsWith(f)));
};
const waitFor = async (what, minutes, check) => {
  const until = Date.now() + minutes * 60_000;
  while (Date.now() < until) {
    if (await check()) return true;
    if (serverEnded !== null) break;
    await sleep(1000);
  }
  note(`WAITED IN VAIN for ${what}`);
  return false;
};

const scenario = process.env.PROBE_SCENARIO;
const known = scenario === 'known';
const sizes = { '20k': [20_000], ten: Array(10).fill(4000), known: [4694, 4692, 4699, 4708] }[scenario];
// It has worked before, as theirs had.
await write('hello-1', 60);
cli = startCli();
if (!await waitFor('the first answer', 8, look)) { fail('the agent never answered hello-1'); await stop(1); }
killTree(cli.child.pid);
await sleep(3000);
note('THE COMPUTER IS OFF');

// One that was given up before this release: closed, and it stays closed.
let lost = null;
if (known) {
  await write('lost-1', 4289, { minutesAgo: 120, attempts: 3 });
  lost = rows.get('lost-1');
  rows.delete('lost-1');
  await events.updateOne({ _id: lost }, { $set: { status: 'failed' } });
}
for (const [i, chars] of sizes.entries()) await write(`old-${i + 1}`, chars, { minutesAgo: 112 - i * 11, attempts: known ? 2 : 0 });
if (known) {
  // What the server kept of such a turn before this release: only the last report.
  await users.updateOne({ _id: bot._id }, {
    $set: {
      lastTurn: {
        harness: 'claude', version: '0.1.452', outcome: 'failed', reason: null, failure: { platform: 'win32', exitCode: null, status: null, providerCode: null, ms: 36 }, at: new Date(Date.now() - 3 * 60 * 60_000),
      },
    },
    $unset: { turnNotStartedAt: '' },
  });
}
note('THE COMPUTER IS ON');
cli = startCli();
await waitFor('every message to be settled', Number(process.env.PROBE_MINUTES || 12), look);
await sleep(15_000);
await look();

// ── what the person sees ──────────────────────────────────────────────────
const list = await call('GET', `/api/messages/${POD}?limit=100`, { token });
const messages = (Array.isArray(list) ? list : list.messages || []).map((m) => ({
  from: String(m.userId?._id || m.userId || m.user_id || m.user?._id || '') === String(bot._id) ? AGENT : 'other',
  text: String(m.content || ''),
  thread: m.threadRootId || m.thread_root_id || null,
  at: m.createdAt || m.created_at,
  kind: m.messageType || m.message_type,
}));
const { rows: stored } = await pg.query('SELECT id, user_id, content, message_type, thread_root_id, created_at FROM messages WHERE pod_id = $1 ORDER BY id', [POD]);
console.log('CHAT');
for (const m of stored) {
  console.log(`  ${new Date(m.created_at).toISOString().slice(11, 19)} #${m.id}${m.thread_root_id ? ` in the thread of #${m.thread_root_id}` : ''} ${String(m.user_id) === String(bot._id) ? AGENT : 'other'} [${m.message_type}] ${JSON.stringify(m.content.slice(0, 300))}`);
}
console.log(`(the page's own request gave ${messages.length} messages)`);
note(`END ${[...seen].map(([l, v]) => `${l}=${v}`).join(' | ')}`);
console.log(`SPAWNS\n  ${readFileSync(PROBE_LOG, 'utf8').trim().split('\n').filter((l) => /claude/i.test(l)).join('\n  ')}`);

const answers = stored.filter((m) => String(m.user_id) === String(bot._id) && /^Answer to /.test(m.content));
for (const label of rows.keys()) {
  const mine = answers.filter((m) => (m.content.match(NAMES) || []).includes(label));
  if (mine.length !== 1) fail(`${label} was answered ${mine.length} times`);
  if (!String(seen.get(label)).startsWith('acked')) fail(`${label} ended as ${seen.get(label)}`);
}
const having = (re) => stored.filter((m) => re.test(m.content)).length;
if (having(/couldn't start|didn't answer|may be offline|last few tries/)) fail('a line says that something went wrong');
for (const label of [...rows.keys()].filter((l) => l.startsWith('old-'))) {
  if (!ends.has(`fin-${label}`)) fail(`${label} never reached the model whole`);
}
if (lost) {
  const row = await events.findOne({ _id: lost });
  note(`THE ONE GIVEN UP BEFORE: ${row.status}, try ${row.attempts}`);
  if (row.status !== 'failed' || row.attempts !== 3) fail('the message given up before did not stay closed');
}
const report = await lastTurn();
note(`LAST REPORT ${JSON.stringify(report.lastTurn)}, one at a time since ${report.turnNotStartedAt || 'never'}`);
if (report.lastTurn?.outcome !== 'completed') fail('the last turn did not complete');
if (report.turnNotStartedAt) fail('a turn never started');
const left = readdirSync(tmpdir()).filter((entry) => /^commonly-claude-instructions-/.test(entry));
if (left.length) fail(`left behind: ${left.join(', ')}`);
await stop(failed ? 1 : 0);

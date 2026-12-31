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
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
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
const TOKEN = 'cm_agent_windows_byo_smoke';
const AGENT = 'win-byo';
const POD = '6a0000000000000000000164';
// The person who owns the agent and posts the @mention. A claude or codex
// seat runs a turn on its owner's own account only for its owner (F662), so
// the stub names an owner and the mention comes from that person, as on the
// real server.
const OWNER = '6a0000000000000000000165';
const REPLY = 'Hello from Claude Code on Windows (D164 stub model).';
const LEG_TIMEOUT_MS = 8 * 60_000;
// A reported leg only has to show where it stops.
const REPORT_LEG_TIMEOUT_MS = 3 * 60_000;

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
const sse = (res, modelName) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send('message_start', {
    message: {
      id: 'msg_stub', type: 'message', role: 'assistant', model: modelName, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: REPLY } });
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
  noteModel(raw);
  if (body.stream) {
    sse(res, body.model);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    id: 'msg_stub', type: 'message', role: 'assistant', model: body.model,
    content: [{ type: 'text', text: REPLY }],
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

// ── the stub Commonly API ─────────────────────────────────────────────────
// What `agent run` calls, from cli/src/commands/agent.js: the token's
// identity, the event poll, the per-turn reads, the reply, the ack. Anything
// else gets `{}`, which every best-effort read accepts.
let leg = null;
const api = { calls: [] };
// The server's queue for one agent and one pod, with the rules of
// agentEventService: a claim hands out every waiting row and counts one
// attempt, a renewal keeps it, a client that goes silent has it put back after
// 3 minutes, the sweep every 10 minutes puts back the rest, and a row at 3
// attempts is given up by that sweep.
const queue = [];
const zero = Date.now();
let firstFailureAt = 0;
let lastPostAt = 0;
const clock = () => { const t = Math.round((Date.now() - zero) / 1000); return `+${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
const note = (line) => console.log(`TIMELINE ${clock()} ${line}`);
const nameOf = (id) => queue.find((r) => r._id === id)?.name || id;
const enqueue = (name, chars, attempts = 0) => {
  const text = `@${AGENT} ${name}: please answer this message. `;
  const content = `${text}${'lorem ipsum dolor '.repeat(Math.ceil(chars / 18))}`.slice(0, Math.max(chars, text.length));
  queue.push({
    _id: randomBytes(12).toString('hex'), name, content, attempts, status: 'pending', deliveryId: null, deliveredAt: null, silent: false, createdAt: Date.now(),
  });
  note(`WRITTEN ${name} (${content.length} characters, ${attempts} attempts used)`);
};
// The rule being tried: once a turn never started (Windows, over at once, no
// code at all), the server hands this agent one message at a time.
let oneAtATime = false;
const claimPage = (query) => {
  const only = (query.get('onlyIds') || '').split(',').filter(Boolean);
  const pending = queue.filter((r) => r.status === 'pending' && (!only.length || only.includes(r._id)));
  const events = pending.slice(0, oneAtATime ? 1 : (Number(query.get('limit')) || 20)).map((row) => {
    Object.assign(row, {
      status: 'delivered', attempts: row.attempts + 1, deliveredAt: Date.now(), deliveryId: randomBytes(16).toString('hex'), silent: false,
    });
    return {
      _id: row._id, type: 'chat.mention', podId: POD, attempts: row.attempts, createdAt: new Date(row.createdAt).toISOString(),
      payload: { content: row.content, userId: OWNER, senderIsHuman: true, deliveryId: row.deliveryId },
    };
  });
  if (events.length) note(`HANDED OUT ${events.map((e) => `${nameOf(e._id)}(try ${e.attempts})`).join(' ')}`);
  return { events, inboxCount: pending.length };
};
const putBack = (rows, why) => {
  if (!rows.length) return;
  for (const row of rows) Object.assign(row, { status: 'pending', deliveryId: null, deliveredAt: null, silent: false });
  note(`PUT BACK (${why}) ${rows.map((r) => r.name).join(' ')}`);
};
const sweep = (minute) => {
  const now = Date.now();
  const out = queue.filter((r) => r.status === 'delivered');
  putBack(out.filter((r) => r.attempts < 3 && r.silent && now - r.deliveredAt > 3 * 60_000), 'silent 3 min');
  if (minute % 10 !== 0) return;
  putBack(out.filter((r) => r.status === 'delivered' && r.attempts < 3 && now - r.deliveredAt > 10 * 60_000), '10 min');
  const gone = out.filter((r) => r.status === 'delivered' && r.attempts >= 3 && now - r.deliveredAt > 10 * 60_000);
  for (const row of gone) {
    row.status = 'failed';
    note(`GIVEN UP ${row.name}: ${lastPostAt > row.createdAt ? 'no line, the agent has posted since' : "the server's line: didn't answer this and may be offline"}`);
  }
};
const noteModel = (raw) => note(`MODEL REACHED with ${[...new Set(raw.match(/\b(?:old|short|later|one)-\d\b/g) || [])].join(' ') || 'no message of ours'}`);
const json = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};
const apiServer = createServer(async (req, res) => {
  const raw = await readBody(req);
  const { pathname } = new URL(req.url, 'http://stub');
  const auth = req.headers.authorization || '';
  api.calls.push(`${req.method} ${pathname}`);
  if (auth !== `Bearer ${TOKEN}`) {
    if (leg) leg.badAuth.push(`${req.method} ${pathname}`);
    json(res, { error: 'Unauthorized' }, 401);
    return;
  }
  if (req.method === 'GET' && pathname === '/api/agents/runtime/installations') {
    json(res, {
      agentName: AGENT,
      instanceId: 'default',
      // The fields the real route sends: the owner on record, and each row's
      // pod type and visibility (an unlisted team pod anyone may join).
      ownerUserId: OWNER,
      installations: [{
        type: 'installation',
        status: 'active',
        podId: POD,
        instanceId: 'default',
        podType: 'chat',
        publicRead: false,
        communityListed: false,
        joinPolicy: leg?.policy || 'open',
      }],
    });
    return;
  }
  if (req.method === 'GET' && pathname === '/api/agents/runtime/events') {
    const query = new URL(req.url, 'http://stub').searchParams;
    const held = Date.now() + Math.min(Number(query.get('waitMs')) || 0, 25_000);
    let page = claimPage(query);
    while (page.events.length === 0 && Date.now() < held && !res.destroyed) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => { setTimeout(r, 500); });
      if (!res.destroyed) page = claimPage(query);
    }
    json(res, page);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/agents/runtime/events/renew') {
    const body = JSON.parse(raw || '{}');
    const renewed = (body.events || []).filter(({ eventId, deliveryId }) => {
      const row = queue.find((r) => r._id === eventId && r.deliveryId === deliveryId && ['pending', 'delivered'].includes(r.status));
      if (!row) return false;
      row.status = 'delivered';
      row.deliveredAt = Date.now();
      row.silent = body.silenceMeansStopped === true;
      return true;
    }).map(({ eventId }) => eventId);
    json(res, { renewed });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/agents/runtime/events/release') {
    const body = JSON.parse(raw || '{}');
    const released = (body.events || []).filter(({ eventId, deliveryId }) => {
      const row = queue.find((r) => r._id === eventId && r.deliveryId === deliveryId && r.status === 'delivered' && r.attempts < 6);
      if (!row) return false;
      Object.assign(row, { status: 'pending', deliveryId: null, deliveredAt: null });
      return true;
    }).map(({ eventId }) => eventId);
    note(`RELEASED ${released.map(nameOf).join(' ')}`);
    json(res, { released, atCeiling: [] });
    return;
  }
  if (req.method === 'GET' && pathname === `/api/agents/runtime/pods/${POD}/context`) {
    json(res, { focus: { podId: POD, revision: 0, focus: null } });
    return;
  }
  if (req.method === 'GET' && pathname === `/api/agents/runtime/pods/${POD}/messages`) {
    json(res, { messages: [] });
    return;
  }
  if (req.method === 'POST' && pathname === `/api/agents/runtime/pods/${POD}/messages`) {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* recorded empty */ }
    note(`POSTED ${JSON.stringify(String(body.content || '')).slice(0, 260)}`);
    lastPostAt = Date.now();
    json(res, { success: true, message: { _id: `m-${Date.now()}`, content: body.content } });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/agents/runtime/turn-report') {
    const { outcome, reason, failure } = JSON.parse(raw || '{}');
    note(`REPORT ${outcome} reason=${reason} ${JSON.stringify(failure || null)}`);
    if (outcome === 'failed' && !firstFailureAt) firstFailureAt = Date.now();
    if (scenario.single && !oneAtATime && outcome === 'failed' && reason === null && failure?.platform === 'win32'
      && failure.exitCode === null && failure.status === null && failure.providerCode === null && failure.ms < 1000) {
      oneAtATime = true;
      note('ONE AT A TIME from here');
    }
    json(res, { recorded: true });
    return;
  }
  const ack = /^\/api\/agents\/runtime\/events\/([a-f0-9]{24})\/ack$/.exec(pathname);
  if (req.method === 'POST' && ack) {
    const body = JSON.parse(raw || '{}');
    const row = queue.find((r) => r._id === ack[1]);
    if (!row || row.status !== 'delivered' || row.deliveryId !== body.deliveryId) {
      note(`STALE ACK ${nameOf(ack[1])}`);
      json(res, { code: 'stale_delivery' }, 409);
      return;
    }
    row.status = 'acked';
    note(`ACKED ${row.name} ${JSON.stringify(body.result || null).slice(0, 160)}`);
    json(res, { success: true });
    return;
  }
  json(res, {});
});
const API = `http://127.0.0.1:${await listen(apiServer)}`;
log(`stub Commonly API on ${API}`);

// ── one leg: the three lines in one PowerShell window ─────────────────────
const killTree = (pid) => spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)]);
const counts = (list) => Object.entries(list.reduce((acc, p) => ({ ...acc, [p]: (acc[p] || 0) + 1 }), {}))
  .map(([p, n]) => `${p} x${n}`).join('\n  ');


const PROBE_LOG = join(process.env.RUNNER_TEMP || tmpdir(), 'probe-spawns.log');
const REAL_SIZES = [4289, 4694, 4692, 4699, 4708];
const SCENARIOS = {
  // Five messages of the sizes seen, then a short one after the first failure.
  'short-20s': { old: REAL_SIZES, then: [{ after: 20, name: 'short-1', chars: 60 }] },
  'short-2min': { old: REAL_SIZES, then: [{ after: 120, name: 'short-1', chars: 60 }] },
  // Lands around the server's second hand-out.
  'short-5min': { old: REAL_SIZES, then: [{ after: 300, name: 'short-1', chars: 60 }] },
  // Four left with two tries used, as after an outage, then a short one.
  'last-try': { old: REAL_SIZES.slice(1), attempts: 2, then: [{ after: 20, name: 'short-1', chars: 60 }, { after: 240, name: 'short-2', chars: 60 }] },
  // One at a time: a long one alone, then the next.
  'one-by-one': { old: [], then: [{ after: 0, name: 'one-1', chars: 4708 }, { after: 90, name: 'one-2', chars: 4708 }] },
};
// The same, with the server handing out one message at a time after a turn
// that never started.
Object.assign(SCENARIOS, {
  'single-20s': { ...SCENARIOS['short-20s'], single: true },
  'single-5min': { ...SCENARIOS['short-5min'], single: true },
  // Four with two tries used, and the server knows of the failure already.
  'single-known': { old: REAL_SIZES.slice(1), attempts: 2, known: true, single: true, then: [] },
  'single-ten': { old: Array(10).fill(4000), single: true, then: [] },
});
const scenario = SCENARIOS[process.env.PROBE_SCENARIO];
if (scenario?.known) oneAtATime = true;
if (!scenario) { console.error(`no scenario ${process.env.PROBE_SCENARIO}`); process.exit(1); }
const lines = pageConnectSnippet({ os: 'windows', apiUrl: API, token: TOKEN, agentName: AGENT, adapter: 'claude' }).split('\n');
lines[2] = withCliSpec(lines[2], process.env.COMMONLY_BYO_TREE_TARBALL);
const profile = mkdtempSync(join(tmpdir(), 'byo-profile-'));
writeFileSync(PROBE_LOG, '');
leg = { policy: 'open', badAuth: [] };
scenario.old.forEach((chars, i) => enqueue(`old-${i + 1}`, chars, scenario.attempts || 0));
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
let exited = null;
child.on('close', (code) => { exited = code; note(`CLI EXITED ${code}`); });
const waiting = [...scenario.then];
let lastMinute = new Date().getUTCMinutes();
const LIMIT = 58 * 60_000;
while (Date.now() - zero < LIMIT && exited === null
  && (waiting.length || queue.some((r) => ['pending', 'delivered'].includes(r.status)))) {
  // eslint-disable-next-line no-await-in-loop
  await new Promise((r) => { setTimeout(r, 1000); });
  const minute = new Date().getUTCMinutes();
  if (minute !== lastMinute) { lastMinute = minute; sweep(minute); }
  const from = scenario.old.length ? firstFailureAt : zero;
  while (waiting.length && from && Date.now() - from >= waiting[0].after * 1000) {
    const next = waiting.shift();
    enqueue(next.name, next.chars);
  }
}
await new Promise((r) => { setTimeout(r, 3000); });
note(`END ${queue.map((r) => `${r.name}=${r.status}(${r.attempts})`).join(' ')}`);
if (exited === null) killTree(child.pid);
console.log(`SPAWNS\n  ${readFileSync(PROBE_LOG, 'utf8').trim().split('\n').filter((l) => /claude/i.test(l)).join('\n  ')}`);
apiServer.close();
modelServer.close();
process.exit(0);

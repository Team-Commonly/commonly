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
    if (leg && leg.next < leg.mentions.length && (leg.next === 0 || leg.acks.has(`${leg.eventId}-${leg.next - 1}`))) {
      const mention = leg.mentions[leg.next];
      leg.policy = mention.policy;
      const id = `${leg.eventId}-${leg.next}`;
      leg.next += 1;
      leg.delivered = true;
      json(res, {
        events: [{
          _id: id,
          type: 'chat.mention',
          podId: POD,
          payload: { content: `@${AGENT} say hello from Windows${mention.pad ? `\n${'lorem ipsum '.repeat(Math.ceil(mention.pad / 12)).slice(0, mention.pad)}` : ''}`, userId: OWNER, senderIsHuman: true },
        }],
      });
      return;
    }
    json(res, { events: [] });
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
    if (leg) leg.posts.push(body);
    json(res, { success: true, message: { _id: `m-${Date.now()}`, content: body.content } });
    return;
  }
  if (req.method === 'GET' && leg?.skills && pathname === `/api/agents/runtime/pods/${POD}/skills`) {
    json(res, { items: [{ name: 'big', content: 'word '.repeat(Math.ceil(leg.skills / 5)).slice(0, leg.skills) }] });
    return;
  }
  if (req.method === 'POST' && leg && pathname === '/api/agents/runtime/turn-report') {
    leg.reports.push(raw);
    json(res, { success: true });
    return;
  }
  if (req.method === 'POST' && leg && pathname.startsWith(`/api/agents/runtime/events/${leg.eventId}-`) && pathname.endsWith('/ack')) {
    leg.acks.set(pathname.split('/').at(-2), raw);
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
const probeLeg = async (label, { mentions, skills = 0 }) => {
  const lines = pageConnectSnippet({ os: 'windows', apiUrl: API, token: TOKEN, agentName: AGENT, adapter: 'claude' }).split('\n');
  lines[2] = withCliSpec(lines[2], process.env.COMMONLY_BYO_TREE_TARBALL);
  const profile = mkdtempSync(join(tmpdir(), 'byo-profile-'));
  writeFileSync(PROBE_LOG, '');
  leg = {
    eventId: `evt-${label.replace(/\W+/g, '-')}`, mentions, skills, next: 0, policy: mentions[0].policy,
    delivered: false, posts: [], badAuth: [], acks: new Map(), reports: [],
  };
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', pasteScript(lines).join('\n')], {
    cwd: profile,
    env: {
      ...process.env, USERPROFILE: profile, HOME: profile, PROBE_LOG,
      NODE_OPTIONS: `--require ${resolve(HERE, 'probe-preload.cjs').replaceAll('\\', '/')}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c.toString('utf8'); });
  child.stderr.on('data', (c) => { out += c.toString('utf8'); });
  let exited = null;
  child.on('close', (code) => { exited = code; });
  const start = Date.now();
  const replies = () => leg.posts.filter((p) => String(p.content || '').includes(REPLY)).length;
  const failedReport = () => leg.reports.some((r) => /"failed"/.test(r));
  while (Date.now() - start < 3 * 60_000 && exited === null && !failedReport()
    && !(replies() >= mentions.length && leg.acks.size >= mentions.length)) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 500); });
  }
  await new Promise((r) => { setTimeout(r, 2000); });
  if (exited === null) killTree(child.pid);
  const spawns = readFileSync(PROBE_LOG, 'utf8').trim().split('\n').filter(Boolean);
  log(`PROBE ${label}: replies ${replies()}/${mentions.length}, acks ${JSON.stringify([...leg.acks])}, exited ${exited}, ${Math.round((Date.now() - start) / 1000)} s`);
  log(`PROBE ${label}: reports ${JSON.stringify(leg.reports)}`);
  log(`PROBE ${label}: posts ${JSON.stringify(leg.posts).slice(0, 1200)}`);
  log(`PROBE ${label}: spawns\n  ${spawns.join('\n  ')}`);
  log(`PROBE ${label}: output\n${out.slice(-3500)}`);
};
const run = async (label, options) => {
  try { await probeLeg(label, options); } catch (error) { log(`PROBE ${label}: threw ${error.stack}`); }
};
await run('open short', { mentions: [{ policy: 'open' }] });
await run('private then open', { mentions: [{ policy: 'invite-only' }, { policy: 'open' }] });
for (const pad of [12000, 20000, 24000, 28000, 32000, 48000]) {
  // eslint-disable-next-line no-await-in-loop
  await run(`open pad ${pad}`, { mentions: [{ policy: 'open', pad }] });
}
await run('private pad 32000', { mentions: [{ policy: 'invite-only', pad: 32000 }] });
await run('open skills 40000', { mentions: [{ policy: 'open' }], skills: 40000 });
apiServer.close();
modelServer.close();
process.exit(0);

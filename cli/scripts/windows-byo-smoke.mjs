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
 *   ten long messages    - ten @mentions of about 4,000 characters waiting,
 *                          together more than one Windows command can hold
 *                          (F873); gated: one turn holds all ten complete,
 *                          one reply, all ten acknowledged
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
  cliHintsFrom, commandExitFrom, pasteScript, publishedOutcome, readTogether, withCliSpec,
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
const model = { paths: [], requests: [] };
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
  model.requests.push(body);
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
        joinPolicy: 'open',
      }],
    });
    return;
  }
  if (req.method === 'GET' && pathname === '/api/agents/runtime/events') {
    if (leg && !leg.delivered) {
      leg.delivered = true;
      json(res, {
        events: [...leg.waiting].map(([eventId, content]) => ({
          _id: eventId,
          type: 'chat.mention',
          podId: POD,
          payload: { content, userId: OWNER, senderIsHuman: true },
        })),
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
  const acked = /^\/api\/agents\/runtime\/events\/([^/]+)\/ack$/.exec(pathname)?.[1];
  if (req.method === 'POST' && leg?.waiting.has(acked)) {
    leg.ackedIds.add(acked);
    leg.acked = leg.ackedIds.size === leg.waiting.size;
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

const HELLO = [`@${AGENT} say hello from Windows`];
const walk = async (label, cliSpec, {
  bare = false, timeoutMs = LEG_TIMEOUT_MS, freshShell = false, says = HELLO,
} = {}) => {
  const lines = pageConnectSnippet({ os: 'windows', apiUrl: API, token: TOKEN, agentName: AGENT, adapter: 'claude' })
    .split('\n');
  if (lines.length !== 3 || !/^npx\.cmd -y \S+ agent run /.test(lines[2])) {
    console.error(`windows-byo-smoke: the page's Windows lines changed shape: ${JSON.stringify(lines)}`);
    process.exit(1);
  }
  // This checkout's packed CLI in place of the page's `@commonlyai/cli@latest`.
  if (cliSpec) lines[2] = withCliSpec(lines[2], cliSpec);
  // The line as the page read before F342: bare npx, which resolves to the .ps1 shim.
  if (bare) lines[2] = lines[2].replace(/^npx\.cmd /, 'npx ');
  const profile = mkdtempSync(join(tmpdir(), 'byo-profile-'));
  leg = {
    waiting: new Map(says.map((content, i) => [`evt-${label.replace(/\W+/g, '-')}-${i + 1}`, content])),
    ackedIds: new Set(),
    delivered: false,
    acked: false,
    posts: [],
    badAuth: [],
  };
  const modelBefore = model.paths.length;
  const requestsBefore = model.requests.length;
  const apiBefore = api.calls.length;
  // The run line is followed by a guard that names its exit when it ends early.
  const script = pasteScript(lines);
  log(`${label}: pasting into PowerShell, profile ${profile}:\n  ${script.join('\n  ')}`);

  // A fresh profile is a machine that has never run Commonly or Claude Code:
  // no token record, no prepared tools, no Claude Code state.
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script.join('\n')], {
    cwd: profile,
    env: { ...(freshShell ? windowsPowerShellEnv() : process.env), USERPROFILE: profile, HOME: profile },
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
  const replied = () => replies() > 0;
  // After three refused turns the CLI opens its circuit and hands the event
  // back for a requeue 10 to 20 minutes out; nothing more happens in a leg.
  const gaveUp = () => /circuit open; releasing/.test(out);
  while (Date.now() - start < timeoutMs && exited === null && !gaveUp() && !(replied() && leg.acked)) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 1000); });
  }
  const seconds = Math.round((Date.now() - start) / 1000);
  if (exited === null) killTree(child.pid);

  const problems = [];
  if (!leg.delivered) problems.push('the agent never polled for its @mention');
  else if (model.paths.length === modelBefore) problems.push('Claude Code never reached the model');
  if (!replied()) problems.push(`no reply came back to the pod within ${seconds} s`);
  if (!leg.acked) problems.push(`${leg.waiting.size - leg.ackedIds.size} of ${leg.waiting.size} @mentions never acknowledged`);
  if (leg.badAuth.length) problems.push(`calls without the page's token: ${leg.badAuth.join(', ')}`);
  if (says.length > 1) {
    const read = readTogether({ says, requests: model.requests.slice(requestsBefore), replies: replies() });
    problems.push(...read.problems);
    if (!read.problems.length) log(`${label}: one turn of ${read.characters} characters held all ${says.length} messages complete, one reply`);
  }
  if (exited !== null && problems.length) problems.push(`PowerShell exited ${exited} before the walk finished`);

  const commandExit = commandExitFrom(out);
  if (problems.length || commandExit !== null) {
    // One stream, so the runner's log keeps this in order.
    log(`${label}: the stub Commonly API saw:\n  ${counts(api.calls.slice(apiBefore)) || '(nothing)'}`);
    log(`${label}: the stub model saw:\n  ${counts(model.paths.slice(modelBefore)) || '(nothing)'}`);
    log(`${label}: posts to the pod: ${JSON.stringify(leg.posts).slice(0, 2000)}`);
    log(`${label}: PowerShell output (last 6000 chars):\n${out.slice(-6000)}`);
  } else {
    log(`${label}: reply posted and @mention acknowledged after ${seconds} s`);
  }
  // The step table a reported leg logs: how far the page's lines got.
  const scriptsRefused = /running scripts is disabled|UnauthorizedAccess|PSSecurityException/i.test(out);
  const steps = [
    ['page command', commandExit === null && !scriptsRefused
      ? 'pass' : `fail${scriptsRefused ? ' (script policy)' : ` (exited ${commandExit})`}`],
    ['token used', api.calls.length > apiBefore ? 'pass' : 'fail'],
    ['@mention delivered', leg.delivered ? 'pass' : 'fail'],
    ['model reached', model.paths.length > modelBefore ? 'pass' : 'fail'],
    // "agent reply" is the model's answer; a turn that fails can still tell the
    // pod why, so the two are separate rows (run 43069712462 read as silent).
    ['agent reply', replied() ? 'pass' : 'fail'],
    ['pod told', leg.posts.length ? `yes: ${JSON.stringify(String(leg.posts[0]?.content || '').slice(0, 160))}` : 'no'],
    ['ack', leg.acked ? 'pass' : 'fail'],
  ];
  const firstError = out.split(/\r?\n/).map((l) => l.trim())
    .find((l) => /running scripts is disabled|is not recognized|error|denied|not logged in|log ?in|api key/i.test(l)) || '';
  return { problems, commandExit, delivered: leg.delivered, steps, firstError, out };
};

// The workflow step runs under pwsh 7, whose PSModulePath leaks into a child
// Windows PowerShell 5.1, which then can't load its own Security module:
// Get-/Set-ExecutionPolicy fail, and the policy is never set (run 43070735149).
// A person's fresh PowerShell window has no such entry, so the policy helpers
// and the fresh-PC legs drop it and let 5.1 rebuild its default.
const windowsPowerShellEnv = () => {
  const env = { ...process.env };
  Object.keys(env).filter((key) => key.toLowerCase() === 'psmodulepath').forEach((key) => { delete env[key]; });
  return env;
};

// Fresh-PC legs (F342) change the runner user's script policy for their run.
// CurrentUser outranks the image's LocalMachine setting; a Group Policy would
// outrank both, so the effective policy is logged and checked before trusting a leg.
// stdin ignored, as the legs do: run 43069712462 read an empty policy with a stdin pipe.
const powershell = (command) => {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60_000, env: windowsPowerShellEnv(),
  });
  if (!String(result.stdout || '').trim() && /Get-/.test(command)) {
    log(`powershell ${JSON.stringify(command)}: exit ${result.status}, signal ${result.signal}, error ${result.error?.message || 'none'}, stderr ${String(result.stderr || '').slice(0, 500)}`);
  }
  return result;
};
const setUserPolicy = (policy) => powershell(`Set-ExecutionPolicy -Scope CurrentUser ${policy} -Force`);
const effectivePolicy = () => String(powershell('Get-ExecutionPolicy').stdout || '').trim();
const stepTable = (label, result) => {
  log(`${label}: step table\n  ${result.steps.map(([step, verdict]) => `${step.padEnd(20)} ${verdict}`).join('\n  ')}`);
  if (result.firstError) log(`${label}: first error line: ${result.firstError.slice(0, 400)}`);
};
const withRestrictedPolicy = async (fn) => {
  setUserPolicy('Restricted');
  try {
    const policy = effectivePolicy();
    log(`script policy for this leg: ${policy}\n${String(powershell('Get-ExecutionPolicy -List | Out-String').stdout || '').trim()}`);
    if (policy !== 'Restricted') return { skipped: `the effective policy is ${policy}, not Restricted` };
    return await fn();
  } finally {
    setUserPolicy('Undefined');
  }
};

// First wait until npm serves the tarball @latest names: for minutes after a
// cli publish @latest already points at a version whose tarball 404s, and that
// is not what this walk tests (F674). The result never gates the walk: the
// page's own line runs next either way, so a real outage still fails. It waits
// on a pull request in report-only mode too, since the npx fetch failing is
// what fails those PRs. The wait is bounded by COMMONLY_BYO_NPM_WAIT_TOTAL_SECONDS.
try {
  await waitForNpmServed({
    pkg: '@commonlyai/cli', run: runNpm, npmBin: npmBinFor(),
    sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }), log,
  });
} catch (error) {
  // A bad setting is a mistake in the workflow, not an outage: stop now rather than walk for minutes.
  fail(`published: ${error.message}`);
  process.exit(1);
}

// The published leg is what a person gets today. On a pull request, what the
// published CLI does once it holds the @mention is reported, not failed: a fix
// to the CLI reaches npm only after it merges, so the published leg cannot
// pass on the PR that fixes it, and this tree's leg is the PR's proof. The
// page's command getting the published CLI as far as its @mention fails a PR
// too: this tree's leg swaps the package spec, so nothing else proves npx
// fetches and starts what the page names. Dispatched, both legs must pass.
// windows-byo-verdict.mjs holds the rule.
const publishedReportsOnly = process.env.COMMONLY_BYO_PUBLISHED_REPORT_ONLY === '1';
const published = publishedOutcome(await walk('published'), { reportOnly: publishedReportsOnly });
published.warn.forEach((problem) => console.log(`::warning::published CLI on Windows: ${problem}`));
published.fail.forEach((problem) => fail(`published: ${problem}`));
const tarball = process.env.COMMONLY_BYO_TREE_TARBALL;
if (tarball) publishedOutcome(await walk('this tree', tarball)).fail.forEach((problem) => fail(`this tree: ${problem}`));
else fail('this tree: COMMONLY_BYO_TREE_TARBALL is not set, so this checkout was not walked');

if (tarball) {
  // Gated: the page's npx.cmd line must reach a reply on a Restricted policy.
  const blocked = await withRestrictedPolicy(() => walk('scripts blocked', tarball, { freshShell: true }));
  if (blocked.skipped) fail(`scripts blocked: ${blocked.skipped}, so the leg proves nothing`);
  else {
    stepTable('scripts blocked', blocked);
    publishedOutcome(blocked).fail.forEach((problem) => fail(`scripts blocked: ${problem}`));
    // Gated (F435): the commands the CLI itself prints on this policy are ones that run here.
    const hints = cliHintsFrom(blocked.out);
    log(`scripts blocked: the CLI's printed commands:\n  ${hints.shim.map((line) => line.trim()).join('\n  ') || '(none)'}`);
    hints.problems.forEach((problem) => fail(`scripts blocked: ${problem}`));
  }
  // Gated: more waiting text than one Windows command can hold (F873). Ten is what
  // the CLI takes in one turn unless told otherwise (`inboxBatchLimit`, agent.js).
  const says = Array.from({ length: 10 }, (_, i) => `@${AGENT} message ${i + 1}: ${'please read all of this 你好 '.repeat(160)}`);
  publishedOutcome(await walk('ten long messages', tarball, { says })).fail
    .forEach((problem) => fail(`ten long messages: ${problem}`));
  // Reported: the bare lines on the same policy, to show where they stop.
  const bare = await withRestrictedPolicy(() => walk('scripts blocked, bare', tarball, { bare: true, timeoutMs: REPORT_LEG_TIMEOUT_MS, freshShell: true }));
  if (bare.skipped) console.log(`::warning::scripts blocked, bare: ${bare.skipped}`);
  else stepTable('scripts blocked, bare', bare);
}

// Reported: Claude Code installed but never signed in. The managed settings
// are its sign-in here, so they step aside for this leg.
const MANAGED_DIRS = ['C:\\Program Files\\ClaudeCode', 'C:\\ProgramData\\ClaudeCode'];
// The two env keys that keep Claude Code from updating itself mid-leg stay.
const noLoginSettings = JSON.stringify({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' } });
MANAGED_DIRS.forEach((dir) => writeFileSync(join(dir, 'managed-settings.json'), noLoginSettings));
let noLogin;
try {
  noLogin = await walk('no Claude Code login', tarball || undefined, { timeoutMs: REPORT_LEG_TIMEOUT_MS });
} finally {
  MANAGED_DIRS.forEach((dir) => writeFileSync(join(dir, 'managed-settings.json'), managed));
}
stepTable('no Claude Code login', noLogin);

apiServer.close();
modelServer.close();
if (failed) process.exit(1);
log(publishedReportsOnly
  ? 'this tree\'s CLI answered an @mention from the page\'s Windows lines'
  : 'the page\'s Windows lines answered an @mention, published and from this tree');

#!/usr/bin/env node
/**
 * F873: what the real Claude Code and Codex receive on native Windows when an
 * agent has a lot to read. Windows allows 32,767 characters for a command
 * line, so the CLI hands the prompt over on standard input, and Claude Code's
 * instructions in a file. A unit test can hold what the CLI passes, not that
 * the tools read it, whole and in the right letters. This runs the CLI's own
 * adapters with both tools and a stand-in for the model, and compares what
 * reached the model with what the CLI was given.
 *
 * Run by .github/workflows/byo-windows.yml. It writes Claude Code's managed
 * settings, so it refuses to run outside CI.
 */
import { spawnSync } from 'child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync,
} from 'fs';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';

import claude from '../src/lib/adapters/claude.js';
import codex from '../src/lib/adapters/codex.js';
import { strangersOn } from './windows-byo-verdict.mjs';

if (process.platform !== 'win32' || !process.env.CI) {
  console.error('windows-long-prompt-check: runs on Windows, in CI only (it writes Claude Code managed settings).');
  process.exit(2);
}

const REPLY = 'read it all';
const INSTRUCTIONS = /^commonly-claude-instructions-/;
let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : '::error::FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) failed = true;
};
const folders = () => readdirSync(tmpdir()).filter((name) => INSTRUCTIONS.test(name));
// Plain .NET calls: under the workflow's pwsh 7, Windows PowerShell can't load the
// module Get-Acl lives in (windows-byo-smoke.mjs, windowsPowerShellEnv).
const RIGHTS = '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; '
  + '[IO.File]::GetAccessControl($env:READ_RIGHTS_OF).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) '
  + '| ForEach-Object { "$($_.AccessControlType) $($_.IdentityReference.Value)" }';
const rightsOf = (file) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RIGHTS], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, timeout: 60_000, env: { ...process.env, READ_RIGHTS_OF: file },
}).stdout;

// ── the stand-in model: Messages for Claude Code, Responses for Codex ──────
let received = [];
let rights = '';
const events = (res, list) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of list) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
};
const messagesAnswer = (model) => [
  {
    type: 'message_start',
    message: {
      id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
];
const usage = {
  input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2,
};
const responsesAnswer = () => [
  { type: 'response.created', response: { id: 'resp_1' } },
  {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'message', id: 'item_1', role: 'assistant', content: [{ type: 'output_text', text: REPLY }],
    },
  },
  { type: 'response.completed', response: { id: 'resp_1', usage } },
];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { pathname } = new URL(req.url, 'http://stub');
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* not a model call */ }
  if (pathname.endsWith('/messages/count_tokens')) {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
    return;
  }
  if (pathname.endsWith('/messages') || pathname.endsWith('/responses')) {
    received.push(body);
    // The turn is running, so its instructions file is there to be looked at.
    const folder = folders().find((name) => name.includes(`-${process.pid}-`));
    if (folder && !rights) rights = rightsOf(join(tmpdir(), folder, 'instructions.md'));
    events(res, pathname.endsWith('/responses') ? responsesAnswer() : messagesAnswer(body.model));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not here"}}');
});
await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
const MODEL_URL = `http://127.0.0.1:${server.address().port}`;

// A confined agent drops ANTHROPIC_* from Claude Code's environment, so the
// stand-in is named in its machine-wide settings, as in windows-byo-smoke.mjs.
for (const dir of ['C:\\Program Files\\ClaudeCode', 'C:\\ProgramData\\ClaudeCode']) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'managed-settings.json'), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: MODEL_URL,
      ANTHROPIC_API_KEY: 'sk-ant-windows-long-prompt',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    },
  }));
}
const codexHome = mkdtempSync(join(tmpdir(), 'long-prompt-codex-'));
writeFileSync(join(codexHome, 'config.toml'), [
  'model_provider = "stub"',
  '[model_providers.stub]',
  'name = "stub"',
  `base_url = "${MODEL_URL}/v1"`,
  'wire_api = "responses"',
  '',
].join('\n'));

// ── what the agent has to read ────────────────────────────────────────────
const fill = (label, chars) => {
  const line = `${label}: "quoted" & | > %PATH% ^ ! 'it' \\ 你好，请读完 😀 — naïve\n`;
  const body = line.repeat(Math.ceil(chars / line.length)).slice(0, chars - 40);
  // Never a cut emoji: half of one has no UTF-8 form.
  return `BEGIN ${label}\n${Buffer.from(body, 'utf8').toString('utf8').replace(/\uFFFD/g, '')}\nEND ${label}`;
};
const texts = (value, found = []) => {
  if (typeof value === 'string') found.push(value);
  else if (value && typeof value === 'object') Object.values(value).forEach((child) => texts(child, found));
  return found;
};
const plain = (text) => text.replace(/\r\n/g, '\n');

const cwd = mkdtempSync(join(tmpdir(), 'long-prompt-ws-'));
const turn = async (adapter, label, prompt, ctx) => {
  received = [];
  let result = null;
  let error = null;
  try {
    result = await adapter.spawn(prompt, {
      cwd, sessionId: null, timeoutMs: 180_000, agentName: 'windows-long-prompt', ...ctx,
    });
  } catch (err) { error = err; }
  const whole = received.some((body) => texts(body).some((text) => plain(text).includes(prompt)));
  check(`${label} (${prompt.length} characters)`, !error && whole && String(result?.text).includes(REPLY), error
    ? `${error.code || ''} ${String(error.message).slice(0, 600)}`
    : `${whole ? 'the model got every character' : `the model got ${received.length} requests, none with the whole text`}`);
  return result;
};

const SIZES = [['a long message', 20_000], ['ten messages of about 4,000', 41_000], ['far past the limit', 120_000]];
// A run that was cut off, as a computer switched off in mid-turn leaves it.
const left = join(tmpdir(), 'commonly-claude-instructions-4194300-left');
mkdirSync(left, { recursive: true });
writeFileSync(join(left, 'instructions.md'), 'left behind');

const seats = [
  ['Claude Code, in a pod others can read', claude, {
    hostUnconfined: true, environment: { model: 'sonnet', sandbox: { trust: 'public' } },
  }],
  ['Claude Code, private', claude, { environment: { model: 'sonnet' } }],
  ['Codex, private', codex, {
    hostUnconfined: true, environment: { model: 'gpt-5.1-codex' }, env: { ...process.env, CODEX_HOME: codexHome },
  }],
];
for (const [name, adapter, ctx] of seats) {
  let sessionId = null;
  for (const [what, chars] of SIZES) {
    // eslint-disable-next-line no-await-in-loop
    const result = await turn(adapter, `${name}, ${what}`, fill(what, chars), ctx);
    sessionId = result?.newSessionId || sessionId;
  }
  if (sessionId) {
    // eslint-disable-next-line no-await-in-loop
    await turn(adapter, `${name}, the same conversation again`, fill('again', 20_000), { ...ctx, sessionId });
  } else check(`${name}, the same conversation again`, false, 'no turn left a conversation to go on with');
}

console.log(`the person, then the rights on the instructions file while a turn ran:\n${rights}`);
// It throws when the rights couldn't be read: that fails this check, and the ones after it still run.
let strangers;
try { strangers = strangersOn(rights); } catch (err) { strangers = [err.message]; }
check('only the person, Administrators and SYSTEM may open the instructions file', !strangers.length, strangers.join(', '));
check('no instructions file is left', folders().length === 0 && !existsSync(left), folders().join(', '));

server.close();
server.closeAllConnections?.();
process.exit(failed ? 1 : 0);

#!/usr/bin/env node
/**
 * The connect page, walked from the pasted line to the first answer, on a CI
 * computer: the built page in a real browser, the real server, the published
 * CLI through the page's own line, the real background service and the real
 * Claude Code or Codex. Only the model is a stand-in, served from this process.
 *
 * Never run it on a computer you use: it installs a login service and writes
 * ~/.commonly, ~/.codex and a key file.
 *
 *   WALK_CASE       codex-key | codex-chatgpt | codex-none | codex-no-sandbox | claude-key
 *   WALK_API        the server (http://localhost:5055)
 *   WALK_PAGE_DIR   the built page
 *   WALK_OUT        where the pictures and the record go
 */
import { spawn, spawnSync } from 'child_process';
import http from 'http';
import https from 'https';
import zlib from 'zlib';
import {
  appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { dirname, extname, join, normalize } from 'path';
import { createRequire } from 'module';

if (!process.env.CI) { console.error('connect-page-walk: CI only'); process.exit(2); }
const MAC = process.platform === 'darwin';
const CASE = process.env.WALK_CASE;
const API = process.env.WALK_API;
const PAGE = 'http://localhost:5173';
const OUT = process.env.WALK_OUT;
const HOME = homedir();
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const began = Date.now();
const hide = (s) => String(s).replace(/(cm_|sk-|eyJ|AIza)[A-Za-z0-9._-]{6,}/g, '$1…').replace(/(--code )\S+/g, '$1…');
const log = (s) => {
  const line = `[${String(Math.round((Date.now() - began) / 1000)).padStart(4)}s] ${hide(s)}`;
  console.log(line); appendFileSync(join(OUT, 'record.txt'), `${line}\n`);
};
const block = (title, text) => log(`${title}\n${String(text).trimEnd().split('\n').map((l) => `        | ${l}`).join('\n')}`);

// ── the stand-in model ──────────────────────────────────────────────────────
const project = join(HOME, 'walk-project');
const TASKS = {
  'walk-hello': null,
  'walk-clone': [
    'pwd; ls -la | head -20',
    'git clone https://github.com/octocat/Hello-World.git hello; echo "exit $?"',
    'mkdir demo && cd demo && git init -q . && echo hi > a.txt && git add a.txt && git commit -qm first; echo "exit $?"',
    'cd demo && git -c user.name=walk -c user.email=walk@example.invalid commit -qm first; echo "exit $?"; git log --oneline | cat',
    'curl -sS -m 10 -o /dev/null -w "%{http_code}" https://example.com; echo " exit $?"',
  ],
  'walk-project': [
    `cat "${project}/README.md"; echo "exit $?"`,
    `echo changed >> "${project}/README.md"; echo "exit $?"`,
    `cd "${project}" && node --test 2>&1 | tail -5; echo "exit $?"`,
    `cd "${project}" && git log --oneline | cat; echo "exit $?"`,
  ],
};
const modelSeen = [];
const taskOf = (text) => Object.keys(TASKS).map((k) => [k, text.lastIndexOf(k)]).filter(([, at]) => at >= 0)
  .sort((a, b) => b[1] - a[1])[0]?.[0] || null;
const textOf = (content) => (typeof content === 'string' ? content : (content || []).map((p) => p.text || '').join('\n'));
const report = (task, commands, outputs) => (commands
  ? [`${task}: this is what happened.`, ...commands.map((c, i) => `$ ${c}\n${String(outputs[i] ?? '(nothing came back)').slice(0, 900)}`)].join('\n\n')
  : `${task || 'no task'}: hello, I can read you, this is answer number ${n}.`);
const readBody = (req) => new Promise((done) => {
  const parts = [];
  req.on('data', (c) => parts.push(c));
  req.on('end', () => {
    let raw = Buffer.concat(parts);
    const enc = req.headers['content-encoding'];
    try {
      if (enc === 'zstd') raw = zlib.zstdDecompressSync(raw);
      else if (enc === 'gzip') raw = zlib.gunzipSync(raw);
      done(JSON.parse(raw.toString('utf8') || '{}'));
    } catch { done({}); }
  });
});
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};
let n = 0;
const model = async (req, res) => {
  const path = req.url.split('?')[0];
  const auth = req.headers['x-api-key'] ? 'x-api-key' : String(req.headers.authorization || 'none').split(' ')[0];
  const note = `${req.headers.host} ${req.method} ${path} auth=${auth}`;
  if (!modelSeen.includes(note)) { modelSeen.push(note); log(`model: ${note}`); }
  const body = req.method === 'POST' ? await readBody(req) : {};
  if (req.method === 'POST' && /\/responses$/.test(path)) {
    const input = Array.isArray(body.input) ? body.input : [];
    const lastUser = input.map((i) => i.type === 'message' && i.role === 'user').lastIndexOf(true);
    const task = taskOf(textOf(input[lastUser]?.content));
    const outputs = input.slice(lastUser + 1).filter((i) => /_output$/.test(i.type))
      .map((i) => (typeof i.output === 'string' ? i.output : JSON.stringify(i.output)));
    const commands = task ? TASKS[task] : null;
    // A resumed turn and a gpt-6 model carry their tools inside the input.
    const offered = [...(body.tools || []), ...input.filter((i) => i.type === 'additional_tools').flatMap((i) => i.tools || [])];
    const flat = offered.flatMap((t) => (t.type === 'namespace' ? (t.tools || []).map((i) => ({ name: i.name, namespace: t.name })) : [{ name: t.name || t.type }]));
    const names = [...new Set(flat.map((t) => (t.namespace ? `${t.namespace}.${t.name}` : t.name)))];
    const shell = flat.find((t) => ['exec_command', 'shell_command'].includes(t.name)) || flat.find((t) => t.name === 'exec');
    n += 1;
    const say = commands && !shell ? `${task}: I have no shell here. My tools: ${names.join(', ')}` : report(task, commands, outputs);
    const command = commands?.[outputs.length];
    const call = (tool) => (tool.name === 'exec'
      ? { type: 'custom_tool_call', namespace: tool.namespace || 'functions', name: 'exec', call_id: `c${n}`, input: `const r = await tools.exec_command(${JSON.stringify({ cmd: command, yield_time_ms: 30000 })}); text(typeof r === 'string' ? r : JSON.stringify(r));` }
      : { type: 'function_call', ...(tool.namespace ? { namespace: tool.namespace } : {}), name: tool.name, call_id: `c${n}`, arguments: JSON.stringify(tool.name === 'exec_command' ? { cmd: command, yield_time_ms: 30000 } : { command, timeout_ms: 60000 }) });
    const item = command && shell
      ? call(shell)
      : { type: 'message', role: 'assistant', id: `m${n}`, content: [{ type: 'output_text', text: say }] };
    sse(res, [{ type: 'response.created', response: { id: `r${n}` } }, { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]);
    return;
  }
  if (req.method === 'POST' && /\/v1\/messages$/.test(path)) {
    const messages = body.messages || [];
    const plain = (m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : String(m.content || ''));
    const lastUser = messages.map((m) => m.role === 'user' && Boolean(plain(m))).lastIndexOf(true);
    const task = taskOf(lastUser >= 0 ? plain(messages[lastUser]) : '');
    const outputs = messages.slice(lastUser + 1).flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((c) => c.type === 'tool_result').map((c) => textOf(c.content));
    const names = (body.tools || []).map((t) => t.name);
    const commands = task ? TASKS[task] : null;
    const useTool = commands && names.includes('Bash') && outputs.length < commands.length;
    const say = commands && !names.includes('Bash') ? `${task}: I have no shell here. My tools: ${names.join(', ')}` : report(task, commands, outputs);
    n += 1;
    sse(res, [
      { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      ...(useTool
        ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: commands[outputs.length], description: 'walk' }) } }]
        : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: say } }]),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' }]);
    return;
  }
  // What Codex asks ChatGPT before the first turn: which address this workspace uses.
  if (CASE === 'codex-chatgpt' && /\/wham\/accounts\/check$/.test(path)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      accounts: [{ id: 'walk-only', plan_type: 'plus', workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT' }],
      account_ordering: ['walk-only'],
      default_account_id: 'walk-only',
    }));
    return;
  }
  // 426: what Codex reads as "no socket here, use plain requests".
  res.writeHead(req.headers.upgrade ? 426 : 404, { 'content-type': 'application/json' }); res.end('{}');
};
const servers = [http.createServer(model)];
await new Promise((r) => { servers[0].listen(4010, '127.0.0.1', r); });
if (CASE === 'codex-chatgpt') {
  const tls = https.createServer({ key: readFileSync(process.env.WALK_TLS_KEY), cert: readFileSync(process.env.WALK_TLS_CERT) }, model);
  await new Promise((r) => { tls.listen(443, '127.0.0.1', r); });
  servers.push(tls);
}

// ── the built page ──────────────────────────────────────────────────────────
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const page = http.createServer((req, res) => {
  const asked = join(process.env.WALK_PAGE_DIR, normalize(decodeURIComponent(req.url.split('?')[0])));
  const file = existsSync(asked) && statSync(asked).isFile() ? asked : join(process.env.WALK_PAGE_DIR, 'index.html');
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise((r) => { page.listen(5173, '127.0.0.1', r); });
servers.push(page);

// ── a person's terminal ─────────────────────────────────────────────────────
const shellName = MAC ? 'zsh' : 'bash';
const paste = (line, onText = () => {}) => new Promise((done) => {
  log(`$ ${line}`);
  const child = spawn(shellName, ['-c', line], { cwd: HOME, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const take = (c) => { out += c; onText(out); };
  child.stdout.on('data', take); child.stderr.on('data', take);
  const timer = setTimeout(() => child.kill('SIGKILL'), 600_000);
  child.on('close', (code) => { clearTimeout(timer); block(`exit ${code}`, out); done({ code, out }); });
});
const quiet = (cmd, args, more = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...more });

// ── the walk ────────────────────────────────────────────────────────────────
const require = createRequire(join(process.cwd(), 'package.json'));
const { chromium } = require('@playwright/test');
const json = async (path, options = {}) => {
  const r = await fetch(`${API}${path}`, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const person = { username: 'walker', email: 'walker@example.com', password: 'Walk-the-page-123!' };
let browser; let failed = null; let shot = 0;
const snap = async (p, name) => { shot += 1; await p.screenshot({ path: join(OUT, `${String(shot).padStart(2, '0')}-${name}.png`), fullPage: true }).catch(() => {}); };
try {
  log(`case ${CASE} on ${process.platform} ${process.arch}, node ${process.version}`);
  for (const t of ['claude', 'codex', 'bwrap', 'git']) {
    const at = quiet('which', [t]).stdout.trim();
    log(`${t}: ${at ? `${at} ${quiet(t, ['--version']).stdout.trim().split('\n')[0]}` : 'not on the PATH'}`);
  }
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'README.md'), '# A project of the person\n');
  writeFileSync(join(project, 'a.test.mjs'), "import test from 'node:test';\ntest('works', () => {});\n");
  for (const a of [['init', '-q'], ['add', '.'], ['-c', 'user.name=walk', '-c', 'user.email=walk@example.invalid', 'commit', '-qm', 'first']]) quiet('git', ['-C', project, ...a]);

  const reg = await json('/api/auth/register', { method: 'POST', body: JSON.stringify({ ...person, invitationCode: '' }) });
  log(`account: ${reg.status}`);
  const signedIn = await json('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: person.email, password: person.password }) });
  const token = signedIn.body.token;
  if (!token) throw new Error(`no sign-in: ${signedIn.status} ${JSON.stringify(signedIn.body).slice(0, 200)}`);
  const asPerson = { headers: { authorization: `Bearer ${token}` } };

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1100 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const p = await context.newPage();
  p.on('pageerror', (e) => log(`page error: ${e.message}`));
  await p.goto(`${PAGE}/v2/login`);
  await p.getByLabel('Email').fill(person.email);
  await p.getByLabel('Password').fill(person.password);
  await p.getByRole('button', { name: 'Sign in' }).click();
  await p.waitForURL((u) => u.pathname.startsWith('/v2') && !u.pathname.startsWith('/v2/login'), { timeout: 20_000 });
  await p.goto(`${PAGE}/v2/agents/byo`);
  const add = p.getByTestId('byo-add-computer');
  await add.waitFor({ timeout: 30_000 });
  await p.waitForFunction(() => /--code /.test(document.querySelector('.v2-byo__add-computer-row code')?.textContent || ''), null, { timeout: 20_000 }).catch(() => log('the line carries no setup code'));
  block('the page, with no computer', await p.locator('.v2-byo__form, form').first().innerText().catch(() => add.innerText()));
  await snap(p, 'no-computer');
  const agentsBefore = (await json('/api/pods', asPerson)).body;
  log(`pods: ${(Array.isArray(agentsBefore) ? agentsBefore : agentsBefore.pods || []).map((x) => `${x.name} (${x.joinPolicy || '?'})`).join(', ')}`);
  const line = await p.locator('.v2-byo__add-computer-row code').innerText();
  await p.locator('.v2-byo__add-computer-row .v2-byo__copy').click();
  const copied = await p.evaluate(() => navigator.clipboard.readText()).catch(() => '');
  log(`copied what it shows: ${copied === line}`);
  const removeLine = await p.getByTestId('byo-add-computer-remove').locator('code').innerText();

  let approving = null;
  const approve = async (code) => {
    const q = await context.newPage();
    await q.goto(`${PAGE}/cli/authorize?code=${code}`);
    await q.getByRole('button', { name: 'Continue', exact: true }).click();
    await q.getByRole('button', { name: 'Authorize', exact: true }).click();
    await q.getByText('Device authorized').waitFor({ timeout: 20_000 });
    log('approved in the browser');
    await q.close();
  };
  const pastedAt = Date.now();
  const setup = await paste(line, (out) => {
    const code = /Code\s+([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(out)?.[1];
    if (code && !approving) approving = approve(code).catch((e) => log(`approval failed: ${e.message}`));
  });
  await approving;
  if (setup.code !== 0) throw new Error(`the page's line exited ${setup.code}`);

  // The page is not touched here: it has to move on by itself.
  await p.getByTestId('byo-computer-arrived').waitFor({ timeout: 180_000 });
  log(`the page moved on by itself, ${Math.round((Date.now() - pastedAt) / 1000)} s after the paste`);
  await sleep(2000);
  const form = async () => p.locator('.v2-byo__form, form').first().innerText();
  block('the page, with the computer', await form());
  log(`runs on: ${await p.getByTestId('byo-adapter-select').inputValue()}`);
  await snap(p, 'computer-connected');
  const machine = ((await json('/api/machines', asPerson)).body.machines || [])[0] || {};
  log(`the computer reports: ${JSON.stringify({ platform: machine.platform, tools: (machine.runtimeInventory || []).map((r) => ({ harness: r.harness, installed: r.installed, version: r.version, signedIn: r.signedIn })) })}`);
  const stop = p.getByTestId('byo-tool-stop');
  const stopped = await stop.count() > 0;

  if (CASE === 'codex-none') {
    log(stopped ? 'the page stops here and says why' : 'PROBLEM: the page offers an agent with no tool');
  } else {
    if (stopped) await stop.getByRole('button', { name: 'Add it anyway' }).click();
    else await p.locator('form button[type=submit], .v2-byo__submit').first().click();
    await p.getByTestId('byo-machine-result').waitFor({ timeout: 30_000 });
    const name = (await p.getByTestId('byo-machine-result').locator('h2 code').innerText()).trim();
    log(`agent added: ${name}`);
    if (CASE === 'codex-no-sandbox') {
      const why = p.getByTestId('byo-machine-stopped');
      await why.waitFor({ timeout: 180_000 });
      block('the page, when the agent stopped', await why.innerText());
      await snap(p, 'agent-stopped');
      const shown = await paste(await why.locator('code').innerText());
      if (shown.code !== 0) failed = failed || 'the command the page names failed';
      log('the lines that log ends with, run as printed');
      const fixed = await paste(process.env.WALK_FIX);
      if (fixed.code !== 0) failed = failed || 'the printed fix failed';
    }
    await p.getByTestId('byo-machine-running').or(p.getByTestId('byo-machine-signed-out')).or(p.getByTestId('byo-machine-needs-key')).first().waitFor({ timeout: 180_000 }).catch(() => log('PROBLEM: not running after three minutes'));
    block('the page, with the agent', await p.getByTestId('byo-machine-result').innerText());
    await snap(p, 'agent-running');
    await p.getByRole('button', { name: 'Open the pod' }).click();
    await p.waitForURL(/\/v2\/pods\//, { timeout: 20_000 });
    const podId = /pods\/([a-f0-9]{24})/.exec(p.url())?.[1];

    const messages = async () => {
      const r = await json(`/api/messages/${podId}?limit=50`, asPerson);
      const list = Array.isArray(r.body) ? r.body : r.body.messages || [];
      return list.map((m) => ({ id: String(m.id || m._id), who: m.user?.username || m.userId?.username || m.username || m.messageType || '?', type: m.messageType || m.message_type, text: m.content || m.text || '' }));
    };
    const ask = async (text, { wait = 240_000, done = () => false } = {}) => {
      const before = new Set((await messages()).map((m) => m.id));
      const box = p.locator('.v2-composer textarea').first();
      await box.fill(`@${name} ${text}`);
      await p.locator('.v2-composer__send').first().click();
      const at = Date.now();
      const printed = new Set();
      while (Date.now() - at < wait) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(3000);
        // eslint-disable-next-line no-await-in-loop
        const fresh = (await messages()).filter((m) => !before.has(m.id));
        for (const m of fresh) if (!printed.has(m.id)) { printed.add(m.id); block(`chat, ${Math.round((Date.now() - at) / 1000)} s: ${m.who} (${m.type})`, m.text); }
        const answer = fresh.find((m) => m.who !== person.username && done(m.text));
        if (answer) return answer.text;
        if (fresh.some((m) => m.who !== person.username && /can.t answer right now/.test(m.text))) { log('it says it can\'t answer, so no more waiting'); return null; }
      }
      return null;
    };
    const mustAnswer = async (word, text, label) => {
      const got = await ask(text, { done: (s) => s.includes(`${word}:`) });
      if (!got) failed = failed || `no answer to ${word}`;
      // Claude Code gives a public agent no shell. Codex does, so there it's a fault.
      if (CASE !== 'claude-key' && /I have no shell here/.test(got || '')) failed = failed || `no shell for ${word}`;
      await snap(p, label);
      return got;
    };

    if (CASE === 'claude-key') {
      await ask('please say hello. walk-hello', { wait: 75_000, done: () => false });
      await snap(p, 'before-the-key');
      const keyFile = join(HOME, '.config', 'commonly', `${name}.key`);
      mkdirSync(dirname(keyFile), { recursive: true });
      writeFileSync(keyFile, 'walk-only-made-up-key\n', { mode: 0o600 });
      log('the guide\'s two commands, typed as it writes them');
      const config = await paste(`npx -y @commonlyai/cli@latest agent config ${name} --key-file ~/.config/commonly/${name}.key`);
      const restart = await paste('npx -y @commonlyai/cli@latest daemon restart');
      if (config.code !== 0 || restart.code !== 0) failed = failed || 'a guide command failed';
      await sleep(10_000);
    }
    await mustAnswer('walk-hello', 'please say hello again. walk-hello', 'first-answer');
    const rounds = Number(process.env.WALK_RESTARTS || 0);
    const agents = (when) => block(`the agent's processes, ${when}`, quiet('ps', ['-axo', 'pid,ppid,etime,command']).stdout.split('\n')
      .filter((l) => / (agent|daemon) run/.test(l)).map((l) => l.slice(0, 200)).join('\n'));
    for (let round = 1; round <= rounds; round += 1) {
      agents('before the restart');
      // eslint-disable-next-line no-await-in-loop
      await paste('npx -y @commonlyai/cli@latest daemon restart');
      // eslint-disable-next-line no-await-in-loop
      await sleep(round % 2 ? 4000 : 10_000);
      agents('after the restart');
      // eslint-disable-next-line no-await-in-loop
      const got = await ask(`hello, this is round ${round}. walk-hello`, { wait: 45_000, done: (s) => s.includes('walk-hello:') });
      log(`ROUND ${round}: ${got ? 'answered' : 'NO ANSWER'} (${new Date().toISOString()})`);
      if (!got) failed = failed || `no answer in round ${round}`;
    }
    await mustAnswer('walk-clone', 'clone github.com/octocat/Hello-World and commit to it. walk-clone', 'clone');
    await mustAnswer('walk-project', `look at my project in ${project}. walk-project`, 'project');
  }

  block('what the server holds for the agent', quiet('node', ['-e', `
    const m = require('mongoose');
    m.connect(process.env.MONGO_URI).then(async () => {
      const rows = await m.connection.db.collection('agentevents').find({}).sort({ createdAt: 1 }).toArray();
      for (const r of rows) console.log([r._id, r.type, r.status, r.deliveryMode || 'wake', 'tries ' + r.attempts, 'made ' + r.createdAt?.toISOString(), 'given ' + (r.deliveredAt?.toISOString?.() || '-'), JSON.stringify(r.delivery || null).slice(0, 120), String(r.payload?.rawContent || '').slice(0, 60)].join(' | '));
      process.exit(0);
    });`], { cwd: join(process.cwd(), 'backend') }).stdout);
  const removed = await paste(removeLine);
  if (removed.code !== 0) failed = failed || `the remove line exited ${removed.code}`;
  const left = MAC ? quiet('launchctl', ['print', `gui/${process.getuid()}/me.commonly.daemon`]) : quiet('systemctl', ['--user', 'is-active', 'commonly-daemon']);
  block('the service after the remove line', `${left.status} ${left.stdout.slice(0, 300)}${left.stderr.slice(0, 300)}`);
} catch (error) {
  failed = error.message;
  const open = browser?.contexts()[0]?.pages() || [];
  for (const q of open) { await snap(q, 'at-the-failure'); block('page text at the failure', (await q.locator('body').innerText().catch(() => '')).slice(0, 3000)); }
} finally {
  const logs = join(HOME, '.commonly', 'logs');
  const walk = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])) : []);
  for (const f of walk(logs)) block(`log ${f.slice(HOME.length)}`, readFileSync(f, 'utf8').split('\n').slice(-60).join('\n'));
  await browser?.close();
  for (const s of servers) s.close();
  log(failed ? `RESULT: FAILED (${failed})` : 'RESULT: PASSED');
  process.exit(failed ? 1 : 0);
}

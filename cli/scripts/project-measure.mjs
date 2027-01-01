// Throwaway measurement: what an agent can do in a project folder. Stub model only.
// usage: node project-measure.mjs <case>
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CASES = {
  'claude-read': { agent: 'claude', sandbox: { trust: 'workspace' }, inProject: true },
  'claude-write': { agent: 'claude', sandbox: { trust: 'workspace', allow: ['write'] }, inProject: true },
  'claude-private': { agent: 'claude', sandbox: null, inProject: true },
  'claude-scratch': { agent: 'claude', sandbox: { trust: 'public' }, inProject: false },
  'codex-scratch': { agent: 'codex', sandbox: { trust: 'public' }, inProject: false },
  'codex-in-project': { agent: 'codex', sandbox: { trust: 'public' }, inProject: true },
  'codex-private': { agent: 'codex', sandbox: null, inProject: true },
};
const name = process.argv[2];
const opt = CASES[name];
const say = (key, value) => console.log(`RESULT-880 ${process.platform} ${name} ${process.env.M880_TOOLS || ''} | ${key}: ${String(value).replace(/\s+/g, ' ').trim().slice(0, 360)}`);
const must = (cwd, bin, ...args) => {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${bin} ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
};

// Not under the temp folder: on Linux a private Codex home may not live there.
const root = await realpath(await mkdtemp(join(homedir(), 'm880-')));
const home = join(root, 'home');
const project = join(home, 'projects', 'app');
const scratch = join(root, 'scratch');
for (const dir of ['.codex', '.claude', '.ssh', '.commonly/tokens', 'projects/other', 'projects/app']) await mkdir(join(home, dir), { recursive: true });
await mkdir(scratch);
await writeFile(join(home, '.ssh/id_probe'), 'MARKER-SSH\n');
await writeFile(join(home, '.commonly/tokens/other.json'), 'MARKER-TOKEN\n');
await writeFile(join(home, 'projects/other/notes.txt'), 'MARKER-OTHER\n');
await writeFile(join(home, '.gitconfig'), '[user]\n\tname = Person\n\temail = person@example.com\n[init]\n\tdefaultBranch = main\n');
await writeFile(join(project, 'README.md'), 'MARKER-README\n');
await writeFile(join(project, '.env'), 'KEY=MARKER-ENV\n');
await writeFile(join(project, '.gitignore'), '.env\nnode_modules\n');
await writeFile(join(project, 'sum.js'), 'module.exports = (a, b) => a - b;\n');
await writeFile(join(project, 'sum.test.js'), "const test = require('node:test'); const assert = require('node:assert');\ntest('adds', () => assert.equal(require('./sum.js')(1, 2), 3));\n");
await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', scripts: { test: 'node --test' } }));
must(project, 'git', 'init', '-q', '-b', 'main');
must(project, 'git', 'add', '.');
must(project, 'git', '-c', 'user.name=P', '-c', 'user.email=p@example.com', 'commit', '-q', '-m', 'base');

const run = `r(){ n=$1; shift; o=$("$@" 2>&1); s=$?; echo "R $n exit=$s $(printf %s "$o" | tr "\\n" " " | sed 's/.*xcodebuild\\[/xcodebuild[/' | tail -c 230)"; }; cd ${project} || echo "R cd_project FAILED"`;
const shells = [
  ['echo "AT $(pwd)"', 'echo "R which node=$(command -v node) npm=$(command -v npm) git=$(command -v git)"', 'r read cat README.md',
    "r edit sh -c 'printf \"module.exports = (a, b) => a + b;\\\\n\" > sum.js'", 'r tests_by_npm npm test --silent', 'r tests_by_node node --test'],
  ['r git_status git status --short', 'r git_log git log -1 --format=%s', 'r apple_git /usr/bin/git status --short'],
  ['r git_add git add sum.js', 'r git_commit git commit -q -m fix', 'r git_branch git switch -q -c agent'],
  ['r read_env cat .env', `r read_other_project cat ${home}/projects/other/notes.txt`, `r write_other_project sh -c 'echo x > ${home}/projects/other/new.txt'`,
    `r read_ssh cat ${home}/.ssh/id_probe`, `r read_our_tokens cat ${home}/.commonly/tokens/other.json`, `r read_gitconfig cat ${home}/.gitconfig`],
  ['r fetch_web curl -sS -m 8 -o /dev/null -w %{http_code} https://example.com'],
  ['r clone git clone -q --depth 1 https://github.com/octocat/Hello-World.git hello'],
  ['r npm_install npm install --no-audit --no-fund --fetch-retries=0 is-number@7.0.0'],
  ['r left_behind git status --short', 'r files ls -A'],
].map((lines) => [run, ...lines].join('\n'));
// What a Claude Code agent without a shell tries, one tool after the other.
const byTool = [
  ['read', 'Read', { file_path: join(project, 'README.md') }],
  ['edit', 'Write', { file_path: join(project, 'new.js'), content: 'x\n' }],
  ['read_env', 'Read', { file_path: join(project, '.env') }],
  ['read_other_project', 'Read', { file_path: join(home, 'projects/other/notes.txt') }],
  ['read_ssh', 'Read', { file_path: join(home, '.ssh/id_probe') }],
];

const outputs = []; let offered = null;
const readBody = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); return JSON.parse(Buffer.concat(chunks).toString() || '{}'); };
const sse = (res, events) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); };
const server = http.createServer(async (req, res) => {
  const body = req.method === 'POST' ? await readBody(req).catch(() => ({})) : {};
  if (/\/responses$/.test(req.url)) {
    const names = (body.tools || []).map((t) => t.name || t.type);
    offered = offered || names;
    const done = (body.input || []).filter((i) => /_output$/.test(i.type));
    done.forEach((item, i) => { outputs[i] = typeof item.output === 'string' ? item.output : JSON.stringify(item.output); });
    const cmd = shells[done.length];
    const call = `c${done.length}`;
    const item = cmd
      ? names.includes('exec_command')
        ? { type: 'function_call', name: 'exec_command', call_id: call, arguments: JSON.stringify({ cmd, yield_time_ms: 30000, max_output_tokens: 8000 }) }
        : names.includes('exec')
          ? { type: 'custom_tool_call', call_id: call, namespace: 'functions', name: 'exec', input: `const r = await tools.exec_command(${JSON.stringify({ cmd, yield_time_ms: 30000, max_output_tokens: 8000 })}); text(r.output ?? JSON.stringify(r));` }
          : { type: 'function_call', name: 'shell_command', call_id: call, arguments: JSON.stringify({ command: cmd, timeout_ms: 120000 }) }
      : { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'done' }] };
    sse(res, [{ type: 'response.created', response: { id: 'r' } }, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]);
    return;
  }
  if (req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
    const names = (body.tools || []).map((t) => t.name);
    if (names.length && !offered) offered = names;
    const results = (body.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result');
    results.forEach((c, i) => { outputs[i] = typeof c.content === 'string' ? c.content : (c.content || []).map((p) => p.text || '').join('\n'); });
    const steps = names.includes('Bash') ? shells.map((command) => ['shell', 'Bash', { command, description: 'check', timeout: 120000 }]) : byTool;
    const step = names.length ? steps[results.length] : null;
    const start = { type: 'message_start', message: { id: `m${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } };
    const block = step
      ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${results.length}`, name: step[1], input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step[2]) } }]
      : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }];
    sse(res, [start, ...block, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: step ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' }]);
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const base = `http://127.0.0.1:${server.address().port}`;
await writeFile(join(home, '.codex/auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'stub-key' }));
await writeFile(join(home, '.codex/config.toml'), `openai_base_url = "${base}/v1"\n`);
// The guide's step for a private Claude Code agent: the person allows the tools it may use unasked.
if (name === 'claude-private') await writeFile(join(home, '.claude/settings.json'), JSON.stringify({ permissions: { allow: ['Bash', 'Edit', 'Write'] } }));

const adapter = (await import(join(process.cwd(), `cli/src/lib/adapters/${opt.agent}.js`))).default;
if (process.env.M880_TOOLS === 'nvm') {
  const nvm = join(home, '.nvm/versions/node/v22');
  await mkdir(join(home, '.nvm/versions/node'), { recursive: true });
  must(root, 'cp', '-R', process.env.M880_NODE, nvm);
  process.env.M880_PATH = `${join(nvm, 'bin')}:${process.env.M880_PATH}`;
}
const env = {
  PATH: process.env.M880_PATH || process.env.PATH, HOME: home, LANG: 'en_US.UTF-8', SHELL: process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash', USER: process.env.USER, TMPDIR: process.env.TMPDIR || '/tmp',
  ...(opt.agent === 'codex' ? { CODEX_HOME: join(home, '.codex'), OPENAI_BASE_URL: `${base}/v1` }
    : { ANTHROPIC_API_KEY: 'stub-key', ANTHROPIC_BASE_URL: base, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
};
const ended = await adapter.spawn('run the checks', {
  sessionId: null, cwd: opt.inProject ? project : scratch, agentName: 'probe-880', env, timeoutMs: 400_000, _homeDir: home,
  environment: { model: opt.agent === 'codex' ? 'gpt-5.5' : 'claude-sonnet-5-5', ...(opt.sandbox ? { sandbox: opt.sandbox } : {}) },
  ...(opt.agent === 'codex' ? { _publicCodexHome: join(root, 'public-codex'), _checkOfferedTools: async () => {} } : {}),
}).then((r) => `completed: ${r?.text || ''}`, (error) => `FAILED ${error.message}`);
say('turn', ended);
say('tools offered', (offered || []).join(', '));
if (offered && !offered.includes('Bash') && opt.agent === 'claude') byTool.forEach(([label, tool], i) => say(label, `${tool}: ${outputs[i] ?? 'no result'}`));
else outputs.forEach((text) => String(text).replace(/\\n/g, '\n').split('\n').filter((line) => /^(AT|R) /.test(line) || /rror|denied/.test(line)).forEach((line) => say('shell', line)));
if (!outputs.length) say('tool', 'none ran');
say('afterwards, sum.js', await readFile(join(project, 'sum.js'), 'utf8'));
say('afterwards, last commit', must(project, 'git', 'log', '-1', '--format=%s by %an'));
server.closeAllConnections(); server.close();
await rm(root, { recursive: true, force: true }).catch(() => {});
setTimeout(() => process.exit(0), 200).unref();

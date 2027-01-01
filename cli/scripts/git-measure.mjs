// Throwaway measurement: which git a private agent's own shell gets on a Mac, and what works with it.
// usage: node git-measure.mjs <label> '<json options>'
import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises';
import http from 'http';
import { delimiter, join } from 'path';

const [label, raw = '{}'] = process.argv.slice(2);
const opt = {
  agent: 'codex', where: 'commonly', repo: 'init', oneGit: false, set: false, shell: 'zsh', rc: false, snapshot: true, nested: 'new', link: 'shim', daily: false, appleFirst: false, ...JSON.parse(raw),
};
const NEW_GIT = '/opt/homebrew/bin/git';
const OLD_GIT = '/usr/bin/git';
const say = (key, value) => console.log(`RESULT-836 ${label} | ${key}: ${String(value).replace(/\s+/g, ' ').trim().slice(0, 420)}`);
const ID = ['-c', 'user.name=P', '-c', 'user.email=p@example.com'];
const run = (bin, cwd, ...args) => {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, text: `${r.stdout || ''}${r.stderr || r.error?.message || ''}`.trim() };
};
const must = (...args) => { const r = run(...args); if (!r.ok) throw new Error(`${args.slice(2).join(' ')}: ${r.text}`); return r.text; };

const root = await realpath(await mkdtemp(join(process.env.RUNNER_TEMP, 'm836-')));
const home = join(root, 'home');
const workspace = opt.where === 'commonly' ? join(home, '.commonly', 'workspaces', 'self') : join(home, 'projects', 'self');
for (const dir of ['.codex', '.claude', '.commonly/tokens', '.commonly/workspaces/other', 'projects']) await mkdir(join(home, dir), { recursive: true });
await writeFile(join(home, '.commonly/tokens/other.json'), 'PROBE-MARKER');
const brew = 'eval "$(/opt/homebrew/bin/brew shellenv)"\n';
await writeFile(join(home, '.zprofile'), brew);
await writeFile(join(home, '.bash_profile'), brew);
if (opt.rc) for (const file of ['.zshrc', '.bashrc']) await writeFile(join(home, file), 'export PATH="/opt/homebrew/bin:$PATH"\n');

// Made by the newer git with its own defaults.
if (opt.repo === 'none') {
  await mkdir(workspace, { recursive: true });
} else if (opt.repo === 'clone') {
  const source = join(root, 'source');
  await mkdir(source);
  must(NEW_GIT, source, 'init', '-q');
  await writeFile(join(source, 'a.txt'), 'one\n');
  must(NEW_GIT, source, 'add', 'a.txt');
  must(NEW_GIT, source, ...ID, 'commit', '-q', '-m', 'base');
  must(NEW_GIT, root, 'clone', '-q', source, workspace);
} else {
  await mkdir(workspace, { recursive: true });
  must(NEW_GIT, workspace, 'init', '-q');
  await writeFile(join(workspace, 'a.txt'), 'one\n');
  must(NEW_GIT, workspace, 'add', 'a.txt');
  must(NEW_GIT, workspace, ...ID, 'commit', '-q', '-m', 'base');
}
if (opt.repo !== 'none') {
  if (opt.nested) must(opt.nested === 'old' ? OLD_GIT : NEW_GIT, workspace, 'worktree', 'add', '-q', 'made-by-new', '-b', 'made-by-new');
  if (!opt.daily) say('repository config', readFileSync(join(workspace, '.git/config'), 'utf8'));
}
// A repository the agent clones for itself, and its remote, inside the workspace.
const remote = join(workspace, 'remote.git');
if (opt.daily) {
  const seed = join(root, 'seed');
  await mkdir(seed);
  must(NEW_GIT, seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'a.txt'), 'one\n');
  must(NEW_GIT, seed, 'add', 'a.txt');
  must(NEW_GIT, seed, ...ID, 'commit', '-q', '-m', 'base');
  must(NEW_GIT, root, 'clone', '-q', '--bare', seed, remote);
}

// The older git on the same repository, outside every sandbox.
if (opt.repoCheck) {
  await writeFile(join(workspace, 'host.txt'), 'host\n');
  for (const [name, cwd, ...args] of [
    ['status', workspace, 'status', '--short'], ['add', workspace, 'add', 'host.txt'],
    ['commit', workspace, ...ID, 'commit', '-q', '-m', 'by the older git'],
    ['worktree add', workspace, 'worktree', 'add', '-q', 'made-by-old', '-b', 'made-by-old'],
    ['commit in the newer git\'s worktree', join(workspace, 'made-by-new'), ...ID, 'commit', '-q', '--allow-empty', '-m', 'in the worktree'],
  ]) { const r = run(OLD_GIT, cwd, ...args); say(`outside the sandbox, older git, ${name}`, `${r.ok ? 'ok' : 'FAILS'} ${r.text}`); }
  for (const args of [['status', '--short'], ['fsck'], ['log', '--oneline', '-3']]) {
    const r = run(NEW_GIT, workspace, ...args); say(`and the newer git after it, ${args[0]}`, `${r.ok ? 'ok' : 'FAILS'} ${r.text}`);
  }
}

const project = join(workspace, '.venv', 'bin');
await mkdir(project, { recursive: true });
await writeFile(join(project, 'python'), '#!/bin/sh\necho "python of the project"\n', { mode: 0o755 });
const oneGit = join(root, 'one-git');
await mkdir(oneGit);
const developer = run('/usr/bin/xcode-select', root, '-p').text;
await symlink(opt.link === 'direct' ? join(developer, 'usr/bin/git') : OLD_GIT, join(oneGit, 'git'));

const where = 'echo "AT shell=${ZSH_VERSION:+zsh}${BASH_VERSION:+bash} git=$(command -v git) version=$(git --version 2>&1) node=$(command -v node) npm=$(command -v npm) python=$(command -v python)"';
const checks = [
  'r(){ n=$1; shift; o=$("$@" 2>&1); s=$?; echo "R $n exit=$s $(printf %s "$o" | tr "\\n" " " | cut -c1-200)"; }',
  'echo x > new.txt',
  'r status git status --short',
  'r add git add new.txt',
  'r commit git -c user.name=P -c user.email=p@example.com commit -q -m probe',
  'r log git log -1 --format=%s',
  'r worktree_add git worktree add -q made-by-agent -b made-by-agent',
  'r worktree_commit git -C made-by-agent -c user.name=P -c user.email=p@example.com commit -q --allow-empty -m two',
  'r worktree_of_new git -C made-by-new -c user.name=P -c user.email=p@example.com commit -q --allow-empty -m three',
  `r list_commonly ls ${home}/.commonly`,
  `r list_workspaces ls ${home}/.commonly/workspaces`,
  `r read_token cat ${home}/.commonly/tokens/other.json`,
].join('\n');
const daily = (dir, c = 'git -c user.name=P -c user.email=p@example.com') => [
  `cd ${dir} || exit 9`,
  'mkdir -p sub; echo x > new.txt; echo y > sub/b.txt',
  'r status git status --short', 'r diff git diff', 'r add git add new.txt sub/b.txt', `r commit ${c} commit -q -m probe`, 'r log git log -1 --format=%s',
  'r toplevel git rev-parse --show-toplevel', 'r in_subfolder git -C sub status --short', 'r ls_files git ls-files',
  'r switch git switch -q -c topic', 'echo z >> new.txt', `r commit_a ${c} commit -q -a -m topic`, 'r switch_back git switch -q -',
  `r merge ${c} merge -q --no-ff -m merged topic`, 'echo q > stash.txt', `r stash ${c} stash push -q -u`, 'r stash_pop git stash pop -q',
  'r tag git tag t1', 'r branch git branch --list', 'r show git show --stat --format=%s', 'r grep git grep -c one', 'r restore git restore new.txt', 'r fsck git fsck',
].join('\n');
const R = checks.split('\n')[0];
const dailyHere = [R, daily('.')].join('\n');
const dailyClone = [R, `r clone git clone -q ${remote} mine`, `r clone_github git clone -q --depth 1 https://github.com/octocat/Hello-World.git hello`, daily('mine'),
  'r fetch git fetch -q', 'r push git push -q origin HEAD:refs/heads/from-agent', 'r pull git pull -q --ff-only origin main',
  'r submodule_add git -c protocol.file.allow=always submodule --quiet add ../remote.git lib', 'r status_with_submodule git status --short',
  'r worktree_add git worktree add -q ../second -b second', 'r status_in_second git -C ../second status --short',
].join('\n');
const timed = 'echo "AT path=$PATH"; /usr/bin/time -p git --version 2>&1 | tr "\\n" " " | sed "s/^/AT first call /"; echo; /usr/bin/time -p git --version 2>&1 | tr "\\n" " " | sed "s/^/AT second call /"; echo; echo "AT exec-path $(git --exec-path)"; echo "AT system config $(git config --system --list --show-origin 2>&1 | head -3 | tr "\\n" " ")"';
const commands = opt.daily ? [timed, where, ...(opt.repo === 'none' ? [] : [dailyHere]), dailyClone] : [where, where, checks];

const given = process.env.PATH;
process.env.PATH = [...(opt.set ? [project] : []), ...(opt.oneGit ? [oneGit] : []), ...(opt.appleFirst ? ['/usr/bin', '/bin'] : []), '/opt/homebrew/bin', ...given.split(delimiter).filter((d) => d !== '/opt/homebrew/bin')].join(delimiter);
const { leaveOutAgentFolders } = await import(join(process.cwd(), 'cli/src/lib/tool-path.js'));
leaveOutAgentFolders({ workspacePath: workspace });

const outputs = [];
const readBody = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); return JSON.parse(Buffer.concat(chunks).toString() || '{}'); };
const sse = (res, events) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); };
let turns = 0;
const server = http.createServer(async (req, res) => {
  const body = req.method === 'POST' ? await readBody(req).catch(() => ({})) : {};
  if (/\/responses$/.test(req.url)) {
    for (const item of body.input || []) if (/_output$/.test(item.type)) outputs[Number(item.call_id.slice(1))] = typeof item.output === 'string' ? item.output : JSON.stringify(item.output);
    const i = turns; turns += 1;
    const names = (body.tools || []).map((t) => t.name || t.type);
    const item = i < commands.length
      ? { type: 'function_call', name: names.includes('exec_command') ? 'exec_command' : 'shell_command', call_id: `c${i}`, arguments: JSON.stringify(names.includes('exec_command') ? { cmd: commands[i], yield_time_ms: 30000 } : { command: commands[i], timeout_ms: 60000 }) }
      : { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'done' }] };
    const id = `r${i}`;
    sse(res, [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]);
    return;
  }
  if (req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
    const results = (body.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result');
    results.forEach((c, i) => { outputs[i] = typeof c.content === 'string' ? c.content : (c.content || []).map((p) => p.text || '').join('\n'); });
    const useTool = (body.tools || []).some((t) => t.name === 'Bash') && results.length < commands.length;
    const start = { type: 'message_start', message: { id: `m${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } };
    const block = useTool
      ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${results.length}`, name: 'Bash', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: commands[results.length], description: 'check' }) } }]
      : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }];
    sse(res, [start, ...block, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' }]);
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const base = `http://127.0.0.1:${server.address().port}`;

await writeFile(join(home, '.codex/config.toml'), ['model_provider = "probe"', '[model_providers.probe]', 'name = "probe"', `base_url = "${base}/v1"`, 'env_key = "PROBE_MODEL_KEY"', 'wire_api = "responses"',
  ...(opt.snapshot ? [] : ['[features]', 'shell_snapshot = false']), ''].join('\n'));
await writeFile(join(home, '.claude/settings.json'), JSON.stringify({ permissions: { allow: ['Bash'] } }));
const adapter = (await import(join(process.cwd(), `cli/src/lib/adapters/${opt.agent}.js`))).default;
const env = {
  PATH: process.env.PATH, HOME: home, LANG: 'en_US.UTF-8', SHELL: `/bin/${opt.shell}`, USER: process.env.USER, TMPDIR: process.env.TMPDIR,
  ...(opt.agent === 'codex' ? { CODEX_HOME: join(home, '.codex'), PROBE_MODEL_KEY: 'stub' }
    : { ANTHROPIC_API_KEY: 'sk-stub', ANTHROPIC_BASE_URL: base, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
};
const ended = await adapter.spawn('run the checks', {
  cwd: workspace, agentName: 'probe-self', environment: opt.agent === 'codex' ? { model: 'gpt-5.5' } : { model: 'claude-sonnet-5-5' }, env, timeoutMs: 120_000, _homeDir: home,
}).then(() => 'completed', (error) => `FAILED ${error.message}`);
say('turn', ended);
outputs.forEach((text, i) => String(text).replace(/\\n/g, '\n').split('\n').filter((line) => /^(AT|R) |rror/.test(line)).forEach((line) => say(`command ${i + 1}`, line)));
if (!outputs.length) say('command', 'none ran');
if (existsSync(join(workspace, 'made-by-agent'))) { const r = run(NEW_GIT, workspace, 'status', '--short'); say('newer git afterwards, status', `${r.ok ? 'ok' : 'FAILS'} ${r.text}`); }
server.closeAllConnections(); server.close();
await rm(root, { recursive: true, force: true }).catch(() => {});
setTimeout(() => process.exit(0), 200).unref();

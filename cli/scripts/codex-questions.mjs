// Throwaway: does a turn wait when the model asks a question and nobody is at the computer? Stub model only.
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import codex from '../src/lib/adapters/codex.js';
import { offeredToolNames } from '../src/lib/adapters/codex-tool-probe.js';
const version = spawnSync('codex', ['--version'], { encoding: 'utf8' }).stdout.trim();
const say = (...rest) => console.log('RESULT-881', version, process.platform, '|', ...rest);
const message = (text) => ({ type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text }] });
const all = (body) => [...(body.tools || []), ...(body.input || []).filter((i) => i.type === 'additional_tools').flatMap((i) => i.tools)];
const args = (name) => (/send_message/.test(name) ? { message: 'Which one?' }
  : /_async$/.test(name) ? { questions: [{ title: 'Which one?', options: ['x', 'y'] }] }
    : question);
const question = { questions: [{ id: 'a', header: 'a', question: 'Which one?', options: [{ label: 'x', description: 'x' }, { label: 'y', description: 'y' }] }] };
const call = (body, name) => {
  const namespace = all(body).find((t) => t.type === 'namespace' && t.tools.some((i) => i.name === name))?.name;
  return { type: 'function_call', ...(namespace ? { namespace } : {}), name, call_id: 't', arguments: JSON.stringify(args(name)) };
};
const exec = (input) => ({ type: 'custom_tool_call', call_id: 't', namespace: 'functions', name: 'exec', input });
const seat = async (trust, modelName, reply) => {
  const requests = []; const other = new Set();
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method !== 'POST' || !/\/responses$/.test(req.url)) { other.add(`${req.method} ${req.url}`); res.writeHead(404); res.end(); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      const id = `r${requests.length}`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of [{ type: 'response.created', response: { id } }, ...reply(requests.length - 1, body).map((item) => ({ type: 'response.output_item.done', item })),
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  server.on('connect', (req, socket) => { other.add(`CONNECT ${req.url}`); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const root = await mkdtemp(join(process.platform === 'darwin' ? tmpdir() : homedir(), 'q881-'));
  const home = join(root, 'home');
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(root, 'workspace'));
  await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'stub-key' }));
  const proxy = `http://127.0.0.1:${server.address().port}`;
  // A private agent reads its owner's config.toml, a public one doesn't.
  await writeFile(join(home, '.codex', 'config.toml'), `openai_base_url = "${proxy}/v1"\n`);
  const started = Date.now(); let result; let error;
  try {
    result = await codex.spawn('hi', {
      sessionId: null, cwd: join(root, 'workspace'), agentName: 'q881', timeoutMs: 120000,
      environment: { ...(modelName ? { model: modelName } : {}), ...(trust === 'public' ? { sandbox: { trust: 'public', mode: 'workspace' } } : {}) },
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), CODEX_HOME: join(home, '.codex'), OPENAI_BASE_URL: `${proxy}/v1`, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost' },
      _homeDir: home, _publicCodexHome: join(root, 'public'), _checkOfferedTools: async () => {}, _workspaceGitServer: () => null,
    });
  } catch (e) { error = e; }
  server.closeAllConnections(); server.close();
  await rm(root, { recursive: true, force: true });
  return { ms: Date.now() - started, answer: result?.text, error: error?.message?.slice(0, 400), requests, other: [...other] };
};
const show = (label, r) => say(label, '|', JSON.stringify({
  ms: r.ms, answer: r.answer, error: r.error, requests: r.requests.length, ...(r.requests.length ? {} : { other: r.other }),
  tool: JSON.stringify(r.requests.at(-1)?.input?.find((i) => i.call_id === 't' && /output/.test(i.type))?.output ?? null).slice(0, 900),
}));
for (const [trust, models] of [['private', [undefined, 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-5.5']], ['public', [undefined, 'gpt-6-astra']]]) {
  for (const m of models) {
    const label = `${trust} ${m || 'default'}`;
    const plain = await seat(trust, m, () => [message('the answer')]);
    if (!plain.requests.length) { show(`${label} plain`, plain); continue; }
    const top = offeredToolNames(plain.requests[0]).filter((n) => /user/.test(n));
    show(`${label} (${plain.requests[0].model}) plain, asks the person with ${JSON.stringify(top)}`, plain);
    for (const n of top) show(`${label} calls ${n}`, await seat(trust, m, (i, b) => (i === 0 ? [call(b, n.split('.').at(-1))] : [message('the answer')])));
    if (offeredToolNames(plain.requests[0]).includes('exec')) {
      show(`${label} tries every user tool under exec`, await seat(trust, m, (i) => (i === 0
        ? [exec(`const names = Object.keys(tools).filter((k) => /user/.test(k)); text("names " + names.join()); for (const n of names) { try { text(n + " " + JSON.stringify(await tools[n](/send_message/.test(n) ? ${JSON.stringify(args('send_message'))} : /_async$/.test(n) ? ${JSON.stringify(args('x_async'))} : ${JSON.stringify(question)}))) } catch (e) { text(n + " threw " + e) } }`)]
        : [message('the answer')])));
    }
  }
}

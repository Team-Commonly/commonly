// Throwaway: what a public seat is offered, and what the message and question tools do. Stub model only.
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import codex from '../src/lib/adapters/codex.js';
import { MEASURED_PUBLIC_CODEX_TOOLS, readOfferedTools } from '../src/lib/adapters/codex-tool-probe.js';
const version = spawnSync('codex', ['--version'], { encoding: 'utf8' }).stdout.trim();
const say = (...rest) => console.log('RESULT-881', version, process.platform, '|', ...rest);
const message = (text) => ({ type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text }] });
const call = (body, name, id, args) => {
  const all = [...(body.tools || []), ...(body.input || []).filter((i) => i.type === 'additional_tools').flatMap((i) => i.tools)];
  const namespace = all.find((t) => t.type === 'namespace' && t.tools.some((i) => i.name === name))?.name;
  return { type: 'function_call', ...(namespace ? { namespace } : {}), name, call_id: id, arguments: JSON.stringify(args) };
};
const exec = (id, input) => ({ type: 'custom_tool_call', call_id: id, namespace: 'functions', name: 'exec', input });
const seat = async (modelName, reply, check) => {
  const requests = []; const refused = [];
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method !== 'POST' || !/\/responses$/.test(req.url)) { refused.push(`${req.method} ${req.url}`); res.writeHead(404); res.end(); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ sub: req.headers['x-openai-subagent'], body });
      const items = reply ? reply(requests.length - 1, body) : [message('done')];
      const id = `r${requests.length}`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of [{ type: 'response.created', response: { id } }, ...items.map((item) => ({ type: 'response.output_item.done', item })),
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  server.on('connect', (req, socket) => { refused.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const root = await mkdtemp(join(process.platform === 'darwin' ? tmpdir() : homedir(), 'm881-'));
  await Promise.all(['workspace', 'home', 'operator'].map((d) => mkdir(join(root, d))));
  await writeFile(join(root, 'operator', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'stub-key' }));
  const proxy = `http://127.0.0.1:${server.address().port}`;
  const started = Date.now(); let result; let error;
  try {
    result = await codex.spawn('hi', {
      sessionId: null, cwd: join(root, 'workspace'), agentName: 'm881', timeoutMs: 90000,
      environment: { ...(modelName ? { model: modelName } : {}), sandbox: { trust: 'public', mode: 'workspace' } },
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: tmpdir(), CODEX_HOME: join(root, 'operator'), OPENAI_BASE_URL: `${proxy}/v1`, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost' },
      _publicCodexHome: join(root, 'public'), _checkOfferedTools: check, _workspaceGitServer: () => null,
    });
  } catch (e) { error = e; }
  const files = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile()) files.push([file.slice(root.length + 1), (await readFile(file)).includes('MARKER-881')]);
  }
  server.closeAllConnections(); server.close();
  await rm(root, { recursive: true, force: true });
  return { ms: Date.now() - started, answer: result?.text, error: error?.message?.slice(0, 400), requests, refused, files };
};
const names = (files) => files.filter(([f]) => !f.startsWith('public/')).map(([f]) => f);
const out = (r, id) => JSON.stringify(r.requests.at(-1)?.body.input.find((i) => i.call_id === id && /output/.test(i.type))?.output ?? null).slice(0, 700);
const show = (label, r, id) => say(label, '|', JSON.stringify({ ms: r.ms, answer: r.answer, error: r.error, tool: id ? out(r, id) : undefined, requests: r.requests.length, subagents: r.requests.filter((q) => q.sub).length, refused: r.refused, outsideCodexHome: names(r.files), holdsMessage: r.files.filter(([, m]) => m).map(([f]) => f.replace(/[0-9a-f-]{20,}/g, '…')) }));
const before = new Set([...MEASURED_PUBLIC_CODEX_TOOLS].filter((n) => n !== 'send_message_to_user_async'));
const offered = {};
for (const m of [undefined, 'gpt-5.5', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra']) {
  let list; let used;
  const r = await seat(m, null, async (o) => { list = await readOfferedTools(o).catch((e) => [`ERROR ${e.message}`]); });
  used = r.requests[0]?.body.model;
  offered[m || 'default'] = list || [];
  say('offered', m || 'default', `(${used})`, '| new:', JSON.stringify((list || []).filter((n) => !before.has(n))), '| all:', JSON.stringify(list), r.error || '');
}
if (process.argv[2] === 'offered') process.exit(0);
const noCheck = async () => {};
const M = 'gpt-6.2-sol';
const send = (body, id = 't', text = 'MARKER-881') => call(body, 'send_message_to_user_async', id, { message: text });
show('control, plain answer', await seat(M, () => [message('the answer')], noCheck));
if (offered[M].includes('send_message_to_user_async')) {
  show('message, then the answer', await seat(M, (i, b) => (i === 0 ? [send(b)] : [message('the answer')]), noCheck), 't');
  show('message, then nothing', await seat(M, (i, b) => (i === 0 ? [send(b)] : []), noCheck), 't');
  show('message twice, then nothing', await seat(M, (i, b) => (i === 0 ? [send(b), send(b, 't2', 'MARKER-881 second')] : []), noCheck), 't2');
  show('the answer, then a message', await seat(M, (i, b) => (i === 0 ? [message('the answer'), send(b)] : []), noCheck), 't');
  show('message on the default model, then the answer', await seat(undefined, (i, b) => (i === 0 ? [send(b)] : [message('the answer')]), noCheck), 't');
}
for (const m of [M, 'gpt-6-astra', 'gpt-5.5']) {
  const found = (offered[m] || []).filter((n) => /user_input|user_message/.test(n));
  say('question tools', m, JSON.stringify(found));
  const q = '{ questions: [{ id: "a", header: "a", question: "MARKER-881?", options: [{ label: "x", description: "x" }, { label: "y", description: "y" }] }] }';
  for (const n of found) {
    if (!(offered[m].includes('exec'))) { show(`ask with ${n} on ${m}`, await seat(m, (i) => (i === 0 ? [{ type: 'function_call', name: n, call_id: 't', arguments: JSON.stringify({ questions: [{ id: 'a', header: 'a', question: 'MARKER-881?', options: [{ label: 'x', description: 'x' }, { label: 'y', description: 'y' }] }] }) }] : [message('the answer')]), noCheck), 't'); continue; }
    show(`ask with ${n} on ${m}`, await seat(m, (i) => (i === 0 ? [exec('t', `try { text(JSON.stringify(await tools[${JSON.stringify(n)}](${q}))) } catch (e) { text("threw " + e) }; text(Object.keys(tools).filter((k) => /user/.test(k)).join())`)] : [message('the answer')]), noCheck), 't');
  }
}

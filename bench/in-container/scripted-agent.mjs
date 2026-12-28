#!/usr/bin/env node
// Plays an agent without a model. It follows a script from stdin: call the
// arm's real MCP tools, ask the owner, apply a patch, commit, and then finish
// through the same landing hook a real agent has. That exercises every part of
// a run except the thinking.
//
// Script: {patch (null when restarted), question, servers: {name: {command, args, env}},
//          before: [{server, tool, args, tries}], after: [...], commands: [[cmd, ...args]]}
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO = process.env.BENCH_REPO || '/app';
const RETRY_MS = Number(process.env.BENCH_RETRY_MS || 3000);
const HOOK = fileURLToPath(new URL('./land.mjs', import.meta.url));
const script = JSON.parse(readFileSync(0, 'utf8'));
const say = (what) => process.stdout.write(`${JSON.stringify(what)}\n`);

function run(cmd, args, input) {
  const r = spawnSync(cmd, args, { cwd: REPO, input, encoding: 'utf8', maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ').slice(0, 80)}: ${(r.stderr || r.error?.message || '').trim().slice(-600)}`);
  return r.stdout;
}

// Just enough of an MCP client to call tools over stdio.
async function openServer({ command, args, env }) {
  const child = spawn(command, args, { cwd: REPO, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  const drop = (error) => { for (const { reject } of waiting.values()) reject(error); waiting.clear(); };
  child.on('error', drop);
  child.on('exit', (code) => drop(new Error(`the MCP server exited with ${code}`)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (!waiting.has(message.id)) return;
    const { resolve, reject } = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  let id = 0;
  const send = (body) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...body })}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    id += 1;
    waiting.set(id, { resolve, reject });
    send({ id, method, params });
  });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench-scripted-agent', version: '1' } });
  send({ method: 'notifications/initialized' });
  return { request, close: () => child.kill() };
}

const servers = {};
async function callTools(calls = []) {
  for (const { server, tool, args, tries = 1 } of calls) {
    servers[server] ??= await openServer(script.servers[server]);
    let result = await servers[server].request('tools/call', { name: tool, arguments: args });
    for (let left = tries - 1; result.isError && left > 0; left -= 1) {
      await new Promise((done) => { setTimeout(done, RETRY_MS); });
      result = await servers[server].request('tools/call', { name: tool, arguments: args });
    }
    const text = (result.content || []).map((c) => c.text || '').join('\n');
    if (result.isError) throw new Error(`${server}/${tool} failed: ${text.slice(0, 600)}`);
    say({ called: `${server}/${tool}`, answer: text.slice(0, 300) });
  }
}

// Half of a change rarely passes the tests alone, so each agent puts its half on
// main at once, as the prompt asks, and the hook then waits for the whole.
function shareEarly() {
  for (let left = 5; ; left -= 1) {
    run('git', ['pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main']);
    if (spawnSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: REPO }).status === 0) return;
    if (left === 0) throw new Error('main kept moving');
  }
}

// What a real agent does when the hook sends it back: take in what the other
// one pushed, or wait a moment and try again.
async function finish() {
  for (;;) {
    const hook = spawnSync(process.execPath, [HOOK], { input: '{}', encoding: 'utf8', maxBuffer: 256 << 20 });
    if (hook.status !== 0) throw new Error(`the landing hook broke: ${hook.stderr.slice(-600)}`);
    if (!hook.stdout) return;
    say({ held_back: JSON.parse(hook.stdout).reason.split('\n')[0] });
    if (run('git', ['rev-list', 'HEAD..origin/main']).trim()) run('git', ['merge', '-q', '--no-edit', 'origin/main']);
    else await new Promise((done) => { setTimeout(done, RETRY_MS); });
  }
}

try {
  await callTools(script.before);
  for (const [cmd, ...args] of script.commands || []) say({ ran: cmd, answer: run(cmd, args).trim().slice(0, 300) });
  if (script.question) say({ asked: script.question, answer: run('ask-owner', [script.question]).trim() });
  if (script.patch) {
    run('git', ['apply', '--index', '--whitespace=nowarn', '-'], script.patch);
    run('git', ['commit', '-q', '-m', 'Scripted change']);
    shareEarly();
  }
  await callTools(script.after);
  await finish();
  say({ finished: true });
} catch (error) {
  say({ finished: false, error: error.message });
  process.exitCode = 1;
} finally {
  for (const server of Object.values(servers)) server.close();
}

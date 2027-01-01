/**
 * F882: which built-in tools the newest Codex or Claude Code offers a public
 * agent that this repo has never checked. Run daily on the version npm serves
 * as latest (.github/workflows/newest-agent-tools.yml).
 *
 *   node cli/scripts/newest-agent-tools.mjs <codex|claude> <version> <out.json>
 *
 * It writes { product, version, os, unknown: [names] } and exits 0 only when
 * every list was read on exactly <version>. Anything else exits 1, so a run that
 * broke never looks like one that found nothing. No sign-in and no model: Codex
 * is read by the adapter's own start check, against its stub, and Claude Code's
 * first request goes to a server here that never answers it.
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  mkdir, mkdtemp, realpath, rm, writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPublicClaudePolicyArgs } from '../src/lib/adapters/claude.js';
import { readOfferedTools, unmeasuredTools } from '../src/lib/adapters/codex-tool-probe.js';
import codex from '../src/lib/adapters/codex.js';

const READ_LIMIT_MS = 90000;

const installedVersion = (command) => {
  const { status, stdout } = spawnSync(command, ['--version'], { encoding: 'utf8' });
  const found = status === 0 ? /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] : null;
  if (!found) throw new Error(`${command} --version gave no version`);
  return found;
};

const bundledModels = () => {
  const { status, stdout } = spawnSync('codex', ['debug', 'models', '--bundled'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const models = status === 0 ? JSON.parse(stdout).models : null;
  const shown = (models || []).filter((model) => model.visibility === 'list').map((model) => model.slug);
  if (shown.length === 0) throw new Error('codex debug models --bundled listed no model');
  return shown;
};

const readCodex = async (root) => {
  const unknown = new Set();
  // First with no model named, which is what most people start on.
  for (const model of [null, ...bundledModels()]) {
    const stopped = new Error('read, so the turn stops here');
    let names = null;
    // eslint-disable-next-line no-await-in-loop
    await codex.spawn('hi', {
      sessionId: null,
      cwd: join(root, 'workspace'),
      agentName: 'newest-agent-tools',
      environment: { ...(model ? { model } : {}), sandbox: { trust: 'public', mode: 'workspace' } },
      env: {
        PATH: process.env.PATH,
        HOME: join(root, 'home'),
        TMPDIR: tmpdir(),
        CODEX_HOME: join(root, 'operator'),
      },
      _publicCodexHome: join(root, 'public'),
      _workspaceGitServer: () => null,
      _checkOfferedTools: async (options) => {
        names = await readOfferedTools(options);
        throw stopped;
      },
    }).catch((error) => { if (error !== stopped) throw error; });
    // Every public agent has a shell, so a list without one wasn't read right.
    if (!names?.includes('exec_command')) throw new Error(`${model || 'the default model'}: no shell among ${JSON.stringify(names)}`);
    console.log(`${model || 'default'}: ${names.join(', ')}`);
    unmeasuredTools(names).forEach((name) => unknown.add(name));
  }
  return [...unknown];
};

const CLAUDE_TOOLS = ['Glob', 'Grep', 'Read'];

const readClaude = async (root) => {
  let offer;
  const offered = new Promise((resolve) => { offer = resolve; });
  const server = http.createServer((req) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const { tools } = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (tools?.length) offer(tools);
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const child = spawn('claude', [
    '-p', 'hi', '--output-format', 'stream-json', '--verbose', '--max-turns', '1',
    ...buildPublicClaudePolicyArgs([], { home: join(root, 'home') }),
  ], {
    cwd: join(root, 'workspace'),
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      PATH: process.env.PATH,
      HOME: join(root, 'home'),
      CLAUDE_CONFIG_DIR: join(root, 'operator'),
      ANTHROPIC_API_KEY: 'placeholder',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  });
  let started = '';
  child.stdout.on('data', (chunk) => { started += chunk; });
  let timer;
  try {
    const sent = await Promise.race([
      offered,
      new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (code) => reject(new Error(`claude ended (${code}) before it offered a tool`)));
        timer = setTimeout(() => reject(new Error('claude offered no tool in time')), READ_LIMIT_MS);
      }),
    ]);
    const init = started.split('\n').filter((line) => line.includes('"subtype":"init"')).map((line) => JSON.parse(line))[0];
    if (!init) throw new Error('claude did not say which tools it starts with');
    const names = new Set([
      ...init.tools,
      // Claude Code's own stand-in: deferred, and never to be called.
      ...sent.filter((tool) => !(tool.name === 'DeferredToolPlaceholder' && tool.defer_loading === true)).map((tool) => tool.name),
    ]);
    console.log(`offered: ${[...names].join(', ')}`);
    if (!CLAUDE_TOOLS.every((name) => names.has(name))) throw new Error('the list lacks a tool every public agent has');
    return [...names].filter((name) => !CLAUDE_TOOLS.includes(name));
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
};

const PRODUCTS = {
  codex: { name: 'Codex', read: readCodex },
  claude: { name: 'Claude Code', read: readClaude },
};

const [command, version, out] = process.argv.slice(2);
const product = PRODUCTS[command];
if (!product || !version || !out) throw new Error('usage: newest-agent-tools.mjs <codex|claude> <version> <out.json>');
const installed = installedVersion(command);
if (installed !== version) throw new Error(`${product.name} ${installed} is installed, not ${version}`);

// Codex refuses to put its sandbox helper under Linux's temp folder.
const root = await realpath(await mkdtemp(join(process.platform === 'linux' ? homedir() : tmpdir(), 'newest-agent-tools-')));
try {
  await Promise.all(['workspace', 'home', 'operator'].map((dir) => mkdir(join(root, dir))));
  if (command === 'codex') {
    await writeFile(join(root, 'operator', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'placeholder' }));
  }
  const unknown = (await product.read(root)).sort();
  console.log(`${product.name} ${version} on ${process.platform}: ${unknown.length ? `not checked yet: ${unknown.join(', ')}` : 'nothing new'}`);
  await writeFile(out, JSON.stringify({
    product: product.name, version, os: process.platform, unknown,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}

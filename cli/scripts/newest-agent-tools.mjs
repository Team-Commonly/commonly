/**
 * F882: which built-in tools the newest Codex or Claude Code offers a public
 * agent that this repo has never checked. Run daily on the version npm serves
 * as latest, or that OpenAI's installer picks (.github/workflows/newest-agent-tools.yml).
 *
 *   node cli/scripts/newest-agent-tools.mjs <codex|claude> <out.json> <version>
 *   node cli/scripts/newest-agent-tools.mjs codex-installer <out.json>
 *
 * It writes { product, version, os, unknown: [names] } and exits 0 only when
 * every list was read on the copy it was asked about: exactly <version>, or the
 * one OpenAI's installer left. Anything else exits 1, so a run that broke never
 * looks like one that found nothing. No sign-in and no model: Codex is read by
 * the adapter's own start check, against its stub, and Claude Code's first
 * request goes to a server here that never answers it. Both get a stub MCP
 * server, since a product can add tools of its own for an agent that has one,
 * and every agent has Commonly's.
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  mkdir, mkdtemp, realpath, rm, writeFile,
} from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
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

// The models Codex lists for people to pick.
const listedModels = () => {
  const { status, stdout } = spawnSync('codex', ['debug', 'models', '--bundled'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const models = status === 0 ? JSON.parse(stdout).models : null;
  const shown = (models || []).filter((model) => model.visibility === 'list').map((model) => model.slug);
  if (shown.length === 0) throw new Error('codex debug models --bundled listed no model');
  return shown;
};

const readCodex = async (root) => {
  const unknown = new Set();
  // First with no model named, which is what most people start on.
  for (const model of [null, ...listedModels()]) {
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
const STUB_TOOL = 'mcp__commonly__probe';
const STUB_MCP = `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1.0.0' } }
    : { tools: [{ name: 'probe', description: 'Unused.', inputSchema: { type: 'object', properties: {} } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`;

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
    '--mcp-config', JSON.stringify({ mcpServers: { commonly: { type: 'stdio', command: process.execPath, args: ['-e', STUB_MCP] } } }),
    ...buildPublicClaudePolicyArgs(['mcp__commonly__*'], { home: join(root, 'home') }),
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
  const started = new Promise((resolve) => {
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line.includes('"subtype":"init"')) resolve(JSON.parse(line).tools);
    });
  });
  let timer;
  try {
    const [atStart, sent] = await Promise.race([
      Promise.all([started, offered]),
      new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (code) => reject(new Error(`claude ended (${code}) before its tools were read`)));
        timer = setTimeout(() => reject(new Error('claude did not say which tools it offers in time')), READ_LIMIT_MS);
      }),
    ]);
    const names = new Set([
      ...atStart,
      // Claude Code's own stand-in: deferred, and never to be called.
      ...sent.filter((tool) => !(tool.name === 'DeferredToolPlaceholder' && tool.defer_loading === true)).map((tool) => tool.name),
    ]);
    console.log(`offered: ${[...names].join(', ')}`);
    const known = [...CLAUDE_TOOLS, STUB_TOOL];
    if (!known.every((name) => names.has(name))) throw new Error('the list lacks a tool every public agent has');
    return [...names].filter((name) => !known.includes(name));
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
};

const PRODUCTS = {
  codex: { name: 'Codex', command: 'codex', read: readCodex },
  'codex-installer': { name: 'Codex (OpenAI\'s installer)', command: 'codex', read: readCodex },
  claude: { name: 'Claude Code', command: 'claude', read: readClaude },
};

const [key, out, asked] = process.argv.slice(2);
const product = PRODUCTS[key];
if (!product || !out) throw new Error('usage: newest-agent-tools.mjs <codex|codex-installer|claude> <out.json> [version]');
const { command } = product;
const version = installedVersion(command);
if (key === 'codex-installer') {
  // It picks its version itself, so what has to be right here is the copy.
  const copy = realpathSync(spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim());
  if (!copy.includes('/packages/standalone/')) throw new Error(`codex is ${copy}, not the one OpenAI's installer leaves`);
} else if (version !== asked) {
  throw new Error(`${product.name} ${version} is installed, not ${asked || 'a version this was asked for'}`);
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'newest-agent-tools-')));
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

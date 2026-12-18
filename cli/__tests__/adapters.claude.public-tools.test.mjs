/**
 * F766: what a confined Claude seat is offered, read from the real `claude`
 * binary. Argv alone can't show this: the built-in tool set changes with each
 * Claude Code release, and a deny list only names the tools that existed when
 * it was written. Claude Code 2.1.339 offered a public seat SendMessage,
 * CronCreate, Workflow, ScheduleWakeup and EnterWorktree under the deny list
 * alone. The seat's policy is now an allowlist (`--tools`), and this checks the
 * list the binary reports at start against it exactly.
 *
 * The model is a stub on loopback and the key is a placeholder, so nothing
 * leaves the machine. The Commonly MCP server is a stub with four tools, two of
 * which a public seat is never offered. Claude runs here without its jail: the
 * jail bounds files and processes, not the tool list, which comes from argv.
 *
 * Runs only where `claude` is on PATH; adapters.claude.environment.test.mjs
 * covers the argv everywhere.
 */

import { jest } from '@jest/globals';
import { spawn, spawnSync } from 'child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'fs/promises';
import http from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildPublicClaudePolicyArgs } from '../src/lib/adapters/claude.js';

jest.setTimeout(60000);

const hasClaude = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
if (!hasClaude) console.warn('adapters.claude.public-tools: no claude on PATH, real-binary checks skipped');
const describeWithClaude = hasClaude ? describe : describe.skip;

const OFFERED = ['commonly_get_messages', 'commonly_post_message'];
const WITHHELD = ['commonly_write_agent_memory', 'commonly_attach_file'];

const STUB_MCP = `import { createInterface } from 'node:readline';
const tools = ${JSON.stringify([...OFFERED, ...WITHHELD])}.map((name) => ({
  name, description: 'stub', inputSchema: { type: 'object', properties: {} },
}));
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: msg.params?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '0.0.1' },
    } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
  }
});
`;

// An Anthropic Messages stub: one short text reply, streamed.
const startModel = async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* recorded as empty */ }
      requests.push(body);
      const events = [
        ['message_start', {
          type: 'message_start',
          message: {
            id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model || 'stub', content: [],
            stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
          },
        }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
        ['message_stop', { type: 'message_stop' }],
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    requests,
    port: server.address().port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
};

const runClaude = (args, { cwd, env }) => new Promise((resolve) => {
  const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ code, stdout, stderr });
  });
});

const initTools = (stdout) => {
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'system' && event.subtype === 'init') return event.tools;
    } catch { /* not an event */ }
  }
  return null;
};

const split = (tools) => ({
  builtins: tools.filter((name) => !name.startsWith('mcp__')).sort(),
  mcp: tools.filter((name) => name.startsWith('mcp__')).sort(),
});

describeWithClaude('a confined Claude seat, on the real binary (F766)', () => {
  let root;
  let model;
  let mcpConfig;
  let seatHome;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cli-claude-public-tools-'));
    seatHome = join(root, 'home');
    await mkdir(seatHome);
    await mkdir(join(root, 'config'));
    await mkdir(join(root, 'workspace'));
    await writeFile(join(root, 'stub-mcp.mjs'), STUB_MCP);
    mcpConfig = join(root, 'mcp.json');
    await writeFile(mcpConfig, JSON.stringify({
      mcpServers: { commonly: { type: 'stdio', command: process.execPath, args: [join(root, 'stub-mcp.mjs')] } },
    }));
    model = await startModel();
  });

  afterEach(async () => {
    await model?.close();
    model = null;
    await rm(root, { recursive: true, force: true });
  });

  const turn = (policy) => runClaude([
    '-p', 'hi', '--output-format', 'stream-json', '--verbose', '--max-turns', '1',
    '--model', 'claude-sonnet-5-5', '--mcp-config', mcpConfig, ...policy,
  ], {
    cwd: join(root, 'workspace'),
    env: {
      PATH: process.env.PATH,
      HOME: seatHome,
      CLAUDE_CONFIG_DIR: join(root, 'config'),
      ANTHROPIC_API_KEY: 'sk-ant-test-placeholder',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  });

  const policyFor = (options) => buildPublicClaudePolicyArgs(['mcp__commonly__*'], { home: seatHome, ...options });

  test('a public seat starts with the read tools and its offered Commonly tools, and nothing else', async () => {
    const { stdout, stderr } = await turn(policyFor({}));
    const tools = initTools(stdout);
    expect({ tools, stderr: tools ? '' : stderr }).toEqual({ tools: expect.any(Array), stderr: '' });
    expect(split(tools)).toEqual({
      builtins: ['Glob', 'Grep', 'Read'],
      mcp: OFFERED.map((name) => `mcp__commonly__${name}`).sort(),
    });
    // The request the model got carries the same tools. Claude Code 2.1.339
    // also sends one reserved entry, DeferredToolPlaceholder ("never call this
    // tool"), deferred with an empty schema, which keeps deferred loading on.
    // It's allowed in exactly that shape and nothing else is.
    const sent = model.requests.find((body) => Array.isArray(body.tools) && body.tools.length);
    const placeholder = (tool) => tool.name === 'DeferredToolPlaceholder' && tool.defer_loading === true
      && Object.keys(tool.input_schema?.properties || {}).length === 0;
    expect(split(sent.tools.filter((tool) => !placeholder(tool)).map((tool) => tool.name))).toEqual(split(tools));
  });

  test('a workspace seat granted write starts with exactly the granted built-ins', async () => {
    const { stdout } = await turn(policyFor({ trust: 'workspace', allow: ['write'] }));
    expect(split(initTools(stdout)).builtins).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write']);
  });

  // The control: the same policy with only the allowlist taken out offers
  // built-ins beyond Read, Grep and Glob, and the allowlist takes every one of
  // them away, so the checks above are not passing vacuously. Which built-ins
  // those are depends on the Claude Code version (2.1.339 offered SendMessage,
  // CronCreate, Workflow and ScheduleWakeup; older ones lack some), so the
  // test compares the two runs rather than naming them.
  test('without the allowlist, the rest of the policy offers more built-ins, and the allowlist removes them', async () => {
    const policy = policyFor({});
    const at = policy.indexOf('--tools');
    const without = split(initTools((await turn([...policy.slice(0, at), ...policy.slice(at + 2)])).stdout)).builtins;
    const withList = split(initTools((await turn(policy)).stdout)).builtins;
    const extra = without.filter((name) => !['Glob', 'Grep', 'Read'].includes(name));
    expect(extra.length).toBeGreaterThan(0);
    expect(withList.filter((name) => extra.includes(name))).toEqual([]);
    // Two real turns, each under its own 45 s kill timer: more than the file's 60 s.
  }, 100000);

  // A private seat gets this argv shape and keeps its tools.
  test('a private seat keeps Claude Code\'s own tools', async () => {
    const { stdout } = await turn(['--allowedTools', 'mcp__commonly__*']);
    const { builtins, mcp } = split(initTools(stdout));
    expect(builtins).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Read', 'Write']));
    expect(builtins.length).toBeGreaterThan(4);
    expect(mcp).toHaveLength(OFFERED.length + WITHHELD.length);
  });
});

/**
 * What a public Codex seat is offered, read from the request the real `codex`
 * binary sends. Argv alone can't show this: the tool list depends on the Codex
 * version and on the model's catalog entry, and gpt-6 and gpt-5.6 models get a
 * different shape from gpt-5.5 (`exec` with nested tools, and `collaboration.*`).
 *
 * The model is a stub on loopback and the fixture's auth.json is an API key, so
 * the route is forwarded to it. Proxy variables point at the same stub, which
 * records any other host Codex tries and refuses it.
 *
 * Runs only where `codex` is on PATH, on macOS, or on Linux where bwrap can start
 * a sandbox. adapters.codex.test.mjs covers the argv everywhere.
 */

import { jest } from '@jest/globals';
import { spawnSync } from 'child_process';
import {
  mkdtemp, mkdir, readFile, readdir, rm, writeFile,
} from 'fs/promises';
import http from 'http';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import codex from '../src/lib/adapters/codex.js';
import {
  MEASURED_PUBLIC_CODEX_TOOLS, PUBLIC_CODEX_TOOLS_CODE, checkOfferedTools, readOfferedTools, unmeasuredTools,
} from '../src/lib/adapters/codex-tool-probe.js';
import { meetsMinimumVersion } from '../src/lib/adapters/tested-version.js';

// Each test starts Codex at least once.
jest.setTimeout(60000);

const mac = process.platform === 'darwin';
const canSandbox = mac || (process.platform === 'linux'
  && spawnSync('bwrap', ['--unshare-user', '--unshare-net', '--ro-bind', '/', '/', 'true']).status === 0);
const installed = canSandbox ? spawnSync('codex', ['--version'], { encoding: 'utf8' }) : null;
const hasCodex = installed?.status === 0;
if (!hasCodex) console.warn('adapters.codex.public-tools: no codex here, or no sandbox for it, real-binary checks skipped');
const describeWithCodex = hasCodex ? describe : describe.skip;
// A Codex whose own catalog has gpt-6.2. 0.162.1's hasn't, and 0.172.0 is the
// oldest later one tried.
const testWithNewModels = hasCodex && meetsMinimumVersion(installed.stdout.trim().split(' ').at(-1), '0.172.0')
  ? test : test.skip;
// Codex refuses to put its sandbox helper under Linux's temp folder.
const ROOT_PARENT = mac ? tmpdir() : homedir();
// How a read the sandbox refuses ends: Seatbelt says no, bwrap has no such file.
const REFUSED = mac ? /operation not permitted/i : /no such file|permission denied|not permitted/i;

const message = (text) => ({
  type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text }],
});

const startModel = async (reply) => {
  const requests = [];
  const refused = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !/\/responses$/.test(req.url)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ host: req.headers.host, subagent: req.headers['x-openai-subagent'], body });
      const items = reply(requests.length - 1, body) || [message('done')];
      const id = `r${requests.length}`;
      const events = [
        { type: 'response.created', response: { id } },
        ...items.map((item) => ({ type: 'response.output_item.done', item })),
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  server.on('connect', (req, socket) => {
    refused.push(req.url);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    requests,
    refused,
    port: server.address().port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
};

const toolNames = (body) => {
  const name = (tool) => (tool.type === 'namespace'
    ? (tool.tools || []).map((inner) => (tool.name === 'functions' ? name(inner) : `${tool.name}.${name(inner)}`)).flat()
    : tool.name || tool.type);
  const additional = (body.input || []).filter((item) => item.type === 'additional_tools').flatMap((item) => item.tools);
  return [...(body.tools || []), ...additional].flatMap(name);
};

const outputOf = (body, callId) => JSON.stringify(
  (body.input || []).find((item) => item.call_id === callId && /output/.test(item.type))?.output ?? null,
);

// A model names a tool's namespace when it calls it. `body` is the request that
// offered the tool.
const callOffered = (body, name, callId, args) => {
  const offered = [...(body.tools || []), ...(body.input || [])
    .filter((item) => item.type === 'additional_tools').flatMap((item) => item.tools)];
  const namespace = offered.find((tool) => tool.type === 'namespace' && tool.tools.some((inner) => inner.name === name))?.name;
  return { type: 'function_call', ...(namespace ? { namespace } : {}), name, call_id: callId, arguments: JSON.stringify(args) };
};

const runExec = (callId, source) => ({
  type: 'custom_tool_call', call_id: callId, namespace: 'functions', name: 'exec', input: source,
});

describeWithCodex('a public codex seat, on the real binary', () => {
  let root;
  let model;

  const runTurn = async ({
    modelName, reply, mcp, sessionId = null, path = process.env.PATH, ownerWoken, check,
  }) => {
    if (!model) model = await startModel(reply);
    const proxy = `http://127.0.0.1:${model.port}`;
    const result = await codex.spawn('hi', {
      sessionId,
      ownerWoken,
      cwd: join(root, 'workspace'),
      agentName: 'public-tools-test',
      timeoutMs: 60000,
      environment: { model: modelName, sandbox: { trust: 'public', mode: 'workspace' }, ...(mcp ? { mcp } : {}) },
      env: {
        PATH: path,
        HOME: join(root, 'home'),
        TMPDIR: tmpdir(),
        CODEX_HOME: join(root, 'operator'),
        OPENAI_BASE_URL: `${proxy}/v1`,
        HTTPS_PROXY: proxy,
        HTTP_PROXY: proxy,
        ALL_PROXY: proxy,
        NO_PROXY: '127.0.0.1,localhost',
      },
      _publicCodexHome: join(root, 'public'),
      // Unset, the real start check runs (F769), with its own stub model.
      _checkOfferedTools: check,
      // These tests read Codex's own tool list. A seat's MCP servers add Codex's
      // MCP tools to it, so the git tool is left out here, and the tests that
      // want MCP pass their own (adapters.codex.workspace-git.test.mjs has git).
      _workspaceGitServer: () => null,
    });
    const hosts = new Set(model.requests.map((request) => request.host));
    expect([...hosts]).toEqual([`127.0.0.1:${model.port}`]);
    expect(model.refused).not.toContain('api.openai.com:443');
    model.sessionId = result.newSessionId;
    model.answer = result.text;
    return model.requests;
  };

  beforeEach(async () => {
    root = await mkdtemp(join(ROOT_PARENT, 'commonly-codex-tools-'));
    await Promise.all(['workspace', 'home', 'operator'].map((dir) => mkdir(join(root, dir))));
    await writeFile(
      join(root, 'operator', 'auth.json'),
      JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'stub-key' }),
    );
  });

  afterEach(async () => {
    await model?.close();
    model = null;
    await rm(root, { recursive: true, force: true });
  });

  test('gpt-5.5 is offered the shell, file edits and view_image, and no other Codex built-in', async () => {
    const [first] = await runTurn({ modelName: 'gpt-5.5', reply: () => null });
    expect(toolNames(first.body).sort()).toEqual(
      ['apply_patch', 'exec_command', 'view_image', 'write_stdin'],
    );
  });

  test('an API-key turn talks only to the model route', async () => {
    await runTurn({ modelName: 'gpt-5.5', reply: () => null });
    expect(model.refused).toEqual([]);
  });

  test('a gpt-6 model nests the same tools under exec', async () => {
    const requests = await runTurn({
      modelName: 'gpt-6-astra',
      reply: (index) => (index === 0 ? [runExec('list', 'text(JSON.stringify(Object.keys(tools)))')] : null),
    });
    const names = toolNames(requests[0].body);
    const nested = outputOf(requests.at(-1).body, 'list');
    for (const tool of ['exec_command', 'apply_patch', 'view_image']) expect(nested).toContain(tool);
    for (const tool of ['web__run', 'create_goal', 'get_goal', 'update_goal', 'list_agent_models']) {
      expect(nested).not.toContain(tool);
      expect(names).not.toContain(tool);
    }
  });

  test('view_image reads through the permission profile', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const inside = join(root, 'workspace', 'in.png');
    const outside = join(root, 'home', 'out.png');
    await Promise.all([writeFile(inside, png), writeFile(outside, png)]);
    const call = (callId, path) => ({
      type: 'function_call', name: 'view_image', call_id: callId, arguments: JSON.stringify({ path }),
    });
    const requests = await runTurn({
      modelName: 'gpt-5.5',
      reply: (index) => [[call('inside', inside)], [call('outside', outside)]][index] || null,
    });
    const last = requests.at(-1).body;
    expect(outputOf(last, 'inside')).toContain('data:image/png;base64,');
    expect(outputOf(last, 'outside')).toMatch(REFUSED);
    expect(outputOf(last, 'outside')).not.toContain('data:image');
  });

  test('a denied folder stays closed to the shell and view_image', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const denied = await mkdtemp(`${mac ? '/private' : ''}/tmp/commonly-codex-denied-`);
    try {
      const file = join(denied, 'a.png');
      await writeFile(file, png);
      const requests = await runTurn({
        modelName: 'gpt-5.5',
        reply: (index) => [
          [{ type: 'function_call', name: 'view_image', call_id: 'view', arguments: JSON.stringify({ path: file }) }],
          [{
            type: 'function_call',
            name: 'exec_command',
            call_id: 'shell',
            arguments: JSON.stringify({ cmd: `wc -c < ${file}`, yield_time_ms: 3000 }),
          }],
        ][index] || null,
      });
      const last = requests.at(-1).body;
      expect(outputOf(last, 'view')).toMatch(REFUSED);
      expect(outputOf(last, 'view')).not.toContain('data:image');
      expect(outputOf(last, 'shell')).toMatch(REFUSED);
    } finally {
      await rm(denied, { recursive: true, force: true });
    }
  });

  test('a gpt-6 model lists its agent tools but cannot start an agent', async () => {
    const requests = await runTurn({
      modelName: 'gpt-6-astra',
      reply: (index) => (index === 0
        ? [{
          type: 'function_call',
          namespace: 'collaboration',
          name: 'spawn_agent',
          call_id: 'spawn',
          arguments: JSON.stringify({ task_name: 'task', message: 'hello' }),
        }]
        : null),
    });
    expect(toolNames(requests[0].body)).toContain('collaboration.spawn_agent');
    expect(outputOf(requests.at(-1).body, 'spawn')).toContain('agent thread limit reached');
    expect(requests.filter((request) => request.subagent)).toEqual([]);
  });

  test('a thread started with the agent tools loses them when resumed', async () => {
    // Stands in for a seat that was already running: the first turn drops these
    // settings from argv before it reaches the real binary.
    const wrapper = join(root, 'older-seat');
    await mkdir(wrapper);
    await writeFile(join(wrapper, 'codex'), [
      '#!/bin/bash',
      'out=()',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = -c ] && [[ "$2" =~ ^(web_search=|features\\.|agents\\.|tools\\.) ]]; then shift 2; continue; fi',
      '  out+=("$1"); shift',
      'done',
      `exec ${JSON.stringify(spawnSync('which', ['codex'], { encoding: 'utf8' }).stdout.trim())} "${"${out[@]}"}"`,
    ].join('\n'), { mode: 0o755 });

    const [older] = await runTurn({
      modelName: 'gpt-5.5',
      reply: () => null,
      path: `${wrapper}:${process.env.PATH}`,
    });
    expect(toolNames(older.body)).toContain('tool_search');

    const requests = await runTurn({ modelName: 'gpt-5.5', sessionId: model.sessionId });
    expect(toolNames(requests.at(-1).body).sort()).toEqual(
      ['apply_patch', 'exec_command', 'view_image', 'write_stdin'],
    );
  });

  const writeMcpServer = (server, names) => writeFile(server, `
      let buffer = '';
      process.stdin.on('data', (data) => {
        buffer += data;
        for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          if (!line.trim()) continue;
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) continue;
          const result = method === 'initialize'
            ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'commonly', version: '0' } }
            : method === 'tools/list'
              ? { tools: ${JSON.stringify(names)}.map((name) => ({ name, description: name, inputSchema: { type: 'object' } })) }
              : {};
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        }
      });
    `);

  // F145. The flag is argv on each spawn, which adapters.codex.test.mjs shows.
  // This shows Codex honours it on `exec resume` of a thread that was offered
  // the tool a turn earlier, which is the part argv can't show.
  test('a resumed thread gets the memory tools only on the turn its owner woke', async () => {
    const server = join(root, 'mcp.mjs');
    await writeMcpServer(server, ['commonly_post_message', 'commonly_save_my_memory', 'commonly_delete_message']);
    const mcp = [{ name: 'commonly', transport: 'stdio', command: [process.execPath, server] }];
    const search = (callId) => [{
      type: 'tool_search_call',
      call_id: callId,
      status: 'completed',
      execution: 'client',
      arguments: { query: 'commonly save my memory delete message post', limit: 10 },
    }];
    const reply = (index) => (index % 2 === 0 ? search(`search-${index}`) : null);
    const foundTools = (request) => JSON.stringify(
      request.body.input.filter((item) => item.type === 'tool_search_output').at(-1).tools,
    );

    await runTurn({ modelName: 'gpt-5.5', mcp, reply, ownerWoken: true });
    const afterOwner = foundTools(model.requests.at(-1));
    expect(afterOwner).toContain('commonly_save_my_memory');
    expect(afterOwner).not.toContain('commonly_delete_message');

    await runTurn({ modelName: 'gpt-5.5', mcp, reply, sessionId: model.sessionId });
    const afterStranger = foundTools(model.requests.at(-1));
    expect(afterStranger).toContain('commonly_post_message');
    expect(afterStranger).not.toContain('commonly_save_my_memory');
  });

  test('Commonly\'s MCP tools stay reachable through tool_search', async () => {
    const server = join(root, 'mcp.mjs');
    await writeMcpServer(server, ['commonly_post_message']);
    const requests = await runTurn({
      modelName: 'gpt-5.5',
      mcp: [{ name: 'commonly', transport: 'stdio', command: [process.execPath, server] }],
      reply: (index) => (index === 0
        ? [{
          type: 'tool_search_call',
          call_id: 'search',
          status: 'completed',
          execution: 'client',
          arguments: { query: 'commonly post message', limit: 10 },
        }]
        : null),
    });
    expect(toolNames(requests[0].body)).toContain('tool_search');
    const found = requests.at(-1).body.input.find((item) => item.type === 'tool_search_output');
    expect(JSON.stringify(found.tools)).toContain('commonly_post_message');
    expect(JSON.stringify(found.tools)).not.toContain('spawn_agent');
  });

  const filesHolding = async (text) => {
    const found = [];
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      if (entry.isFile() && (await readFile(file)).includes(text)) found.push(file.slice(root.length + 1));
    }
    return found;
  };

  // F881: gpt-6.2 and later can send a message in the middle of a turn. Nobody
  // is at the computer to read it, and it must go nowhere else either.
  testWithNewModels('a message a gpt-6.2 model sends mid-turn reaches nothing, and the turn\'s own answer is posted', async () => {
    const requests = await runTurn({
      modelName: 'gpt-6.2-sol',
      reply: (index, body) => (index === 0
        ? [callOffered(body, 'send_message_to_user_async', 'send', { message: 'MID-TURN-TEXT' })]
        : [message('the answer')]),
    });
    expect(toolNames(requests[0].body)).toContain('send_message_to_user_async');
    expect(outputOf(requests.at(-1).body, 'send')).toContain('accepted');
    expect(requests).toHaveLength(2);
    expect(requests.filter((request) => request.subagent)).toEqual([]);
    expect(model.refused).toEqual([]);
    expect(model.answer).toBe('the answer');
    // Codex's own record of the turn, in the seat's Codex home, and no other file.
    const files = await filesHolding('MID-TURN-TEXT');
    expect(files).not.toEqual([]);
    expect(files.filter((file) => !file.startsWith('public/'))).toEqual([]);
  });

  testWithNewModels('with nothing said after it, that message is the turn\'s answer', async () => {
    await runTurn({
      modelName: 'gpt-6.2-sol',
      reply: (index, body) => (index === 0
        ? [message('before it'), callOffered(body, 'send_message_to_user_async', 'send', { message: 'MID-TURN-TEXT' })]
        : []),
    });
    expect(model.answer).toBe('MID-TURN-TEXT');
  });

  // With no model named, the one this Codex starts on: the newest people get.
  test('no model is offered a way to ask the person at the computer that waits for them', async () => {
    for (const modelName of [undefined, 'gpt-5.5']) {
      let offered;
      // eslint-disable-next-line no-await-in-loop
      await runTurn({ modelName, reply: () => null, check: async (opts) => { offered = await readOfferedTools(opts); } });
      expect(offered.filter((name) => /request_user_input$/.test(name))).toEqual([]);
    }
  });

  // F769: before a public seat's turn, the adapter reads what this Codex offers
  // it, through a dry turn of its own against a stub, with a stub MCP server.
  test.each([
    undefined, 'gpt-5.5', 'gpt-5.6', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-astra',
  ])('the start check reads %s\'s tools, all of them measured', async (modelName) => {
    let offered;
    await runTurn({
      modelName,
      reply: () => null,
      check: async (opts) => { offered = await readOfferedTools(opts); },
    });
    expect(unmeasuredTools(offered)).toEqual([]);
    // The stub MCP server's own tool is never counted as a built-in, but its
    // presence brings in the MCP resource tools a real seat gets.
    expect(offered.filter((name) => name.includes('commonly_tool_probe'))).toEqual([]);
    expect(offered).toEqual(expect.arrayContaining(['exec_command', 'read_mcp_resource']));
    if (modelName === 'gpt-5.5') expect(offered).toContain('tool_search');
    if (modelName === 'gpt-6-astra') expect(offered).toEqual(expect.arrayContaining(['exec', 'apply_patch']));
  });

  // F791: a seat signed in with ChatGPT runs on the catalog its Codex fetched,
  // which can give a model another tool shape. The dry turn reads it through
  // `model_catalog_json`. This entry is made up: it turns gpt-5.5 to code mode.
  const CODE_MODE_GPT55 = [{
    slug: 'gpt-5.5',
    display_name: 'gpt-5.5',
    description: 'A test entry.',
    tool_mode: 'code_mode_only',
    shell_type: 'unified_exec',
    apply_patch_tool_type: 'freeform',
    experimental_supported_tools: ['clock'],
    multi_agent_version: 'v2',
    supports_search_tool: true,
    supported_in_api: true,
    visibility: 'list',
    priority: 1,
    context_window: 128000,
    input_modalities: ['text'],
    supported_reasoning_levels: [{ effort: 'low', description: 'low' }],
    default_reasoning_level: 'low',
    truncation_policy: { mode: 'tokens', limit: 10000 },
    support_verbosity: true,
    base_instructions: 'You are a test model.',
  }];

  test('the start check reads the tools a seat\'s own model catalog gives, not Codex\'s own', async () => {
    let own;
    await runTurn({
      modelName: 'gpt-5.5',
      reply: () => null,
      check: async (opts) => { own = await readOfferedTools(opts); },
    });
    expect(own).not.toContain('exec');
    let offered;
    await runTurn({
      modelName: 'gpt-5.5',
      reply: () => null,
      check: async (opts) => { offered = await readOfferedTools({ ...opts, catalog: CODE_MODE_GPT55 }); },
    });
    expect(offered).toEqual(expect.arrayContaining(['exec', 'clock.sleep', 'collaboration.spawn_agent']));
    // The seat's own turn keeps the catalog its Codex fetches, here Codex's own.
    const [turn] = model.requests.slice(-1);
    expect(turn.body.model).toBe('gpt-5.5');
    expect(toolNames(turn.body)).not.toContain('exec');
  });

  // What the start check relies on for a seat on a ChatGPT sign-in (CodeRabbit
  // on #4558): Codex runs a dated name on the entry whose name it starts
  // with, hidden or not, and an API-key Codex runs a model only a ChatGPT
  // sign-in can use when it is named.
  test.each([
    ['a dated name on a hidden entry', 'gpt-5.5-2026-12-01', { visibility: 'hide' }],
    ['a ChatGPT-only model named to it', 'gpt-5.5', { supported_in_api: false }],
  ])('the dry turn reads %s', async (_label, modelName, fields) => {
    let offered;
    await runTurn({
      modelName,
      reply: () => null,
      check: async (opts) => {
        offered = await readOfferedTools({ ...opts, catalog: [{ ...CODE_MODE_GPT55[0], ...fields }] });
      },
    });
    expect(offered).toEqual(expect.arrayContaining(['exec', 'clock.sleep']));
  });

  test('a Codex offering a tool nobody measured is refused before the model is asked, naming it', async () => {
    const measured = MEASURED_PUBLIC_CODEX_TOOLS.filter((name) => name !== 'view_image');
    const error = await runTurn({
      modelName: 'gpt-5.5',
      reply: () => null,
      check: (opts) => checkOfferedTools({ ...opts, measured }),
    }).catch((e) => e);
    expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
    expect(error.unmeasuredTools).toEqual(['view_image']);
    expect(error.message).toMatch(/Codex \d+\.\d+\.\d+ offers gpt-5\.5 a tool this seat has not been checked with: view_image\./);
    expect(model.requests).toEqual([]);
  });
});

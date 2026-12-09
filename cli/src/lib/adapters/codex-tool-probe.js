// Which built-in tools a public Codex seat is offered, read from the real binary
// before the seat answers anyone (F769).
//
// PUBLIC_BUILTIN_TOOL_FLAGS in codex.js turns tools off by name, so a tool a
// later Codex release adds is offered to strangers until someone measures it.
// There is no allowlist flag to close that gap. So, once per Codex version and
// model, the adapter runs one dry turn through its own public spawn against a
// model stub on loopback, and reads the tool list Codex sends. A name outside
// the measured set refuses the seat's turns until it is measured, and the
// refusal names the tool and the version. A release at or above the public
// floor (PUBLIC_CODEX_MIN_VERSION) that offers the same tools runs with no
// change here, whatever its version number.
//
// The dry turn uses an API key that only the stub accepts, so it measures the
// API-key route. Proxy variables point at the stub too: it refuses CONNECT, the
// tunnel to any other host, and answers only a POST ending in /responses.
// Nothing leaves this computer. It has one MCP server, a stub
// with one tool, because every real seat has Commonly's and Codex adds built-ins
// when a seat has any (tool_search, the MCP resource tools).

import http from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every built-in tool a public seat was offered, measured on codex-cli 0.162.1
// through this adapter's public flags, with an MCP server, for gpt-5.5, gpt-5.6
// and gpt-6 models (adapters.codex.public-tools.test.mjs). gpt-6 models nest
// some tools under `exec`; those are read by running `exec` once in the dry
// turn. The `collaboration.*` tools are listed, but the thread cap stops them
// starting an agent (see PUBLIC_BUILTIN_TOOL_FLAGS). tool_search finds the
// seat's MCP tools; the MCP resource tools read what its MCP servers publish.
export const MEASURED_PUBLIC_CODEX_TOOLS = Object.freeze([
  // gpt-5.5 and gpt-5.6
  'apply_patch', 'exec_command', 'request_user_input', 'view_image', 'write_stdin',
  // with an MCP server: every model, nested under exec on gpt-6; tool_search on gpt-5.5
  'list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource', 'tool_search',
  // gpt-6, top level
  'clock.sleep', 'collaboration.followup_task', 'collaboration.interrupt_agent',
  'collaboration.list_agents', 'collaboration.send_message', 'collaboration.spawn_agent',
  'collaboration.wait_agent', 'exec', 'request_user_input_async', 'wait',
  // gpt-6, nested under exec
  'clock__curr_time',
]);

export const PUBLIC_CODEX_TOOLS_CODE = 'public_codex_tools';

// A probe run is a few seconds of Codex start-up; one is enough per version.
const PROBE_TIMEOUT_MS = 60000;

// The script the dry turn runs through `exec`, when a model has it: it prints
// the names of the tools nested inside.
const LIST_NESTED = 'text(JSON.stringify(Object.keys(tools)))';
const LIST_CALL_ID = 'commonly-tool-probe';

// The stub MCP server's one tool. Codex offers it under a name of its own
// making (`mcp__commonly.commonly_tool_probe`, `mcp__commonly__commonly_tool_probe`),
// so any offered name holding it is the stub's, not a built-in.
const PROBE_MCP_TOOL = 'commonly_tool_probe';
const PROBE_MCP_SERVER = `let buffer = '';
process.stdin.on('data', (data) => {
  buffer += data;
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const { id, method, params } = message;
    if (id === undefined) continue;
    const result = method === 'initialize'
      ? { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'commonly', version: '0' } }
      : method === 'tools/list'
        ? { tools: [{ name: '${PROBE_MCP_TOOL}', description: 'Unused.', inputSchema: { type: 'object' } }] }
        : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  }
});
`;

const builtIn = (names) => names.filter((name) => !name.includes(PROBE_MCP_TOOL));

/** Every tool name a Responses request offers, with namespaces as `ns.name`. */
export const offeredToolNames = (body) => {
  const name = (tool) => (tool?.type === 'namespace'
    ? (tool.tools || []).flatMap((inner) => (tool.name === 'functions'
      ? name(inner)
      : name(inner).map((innerName) => `${tool.name}.${innerName}`)))
    : [tool?.name || tool?.type].filter(Boolean));
  const additional = (body?.input || [])
    .filter((item) => item?.type === 'additional_tools')
    .flatMap((item) => item.tools || []);
  return [...(body?.tools || []), ...additional].flatMap(name);
};

// The names the `exec` listing printed, or null when the output isn't one: a
// JSON array of strings, the last one in the output text.
export const nestedToolNames = (output) => {
  const texts = (Array.isArray(output) ? output : [output])
    .map((part) => (typeof part === 'string' ? part : part?.text))
    .filter((text) => typeof text === 'string');
  for (const text of texts.reverse()) {
    const arrays = text.match(/\[[^[\]]*\]/g) || [];
    for (const candidate of arrays.reverse()) {
      try {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed;
      } catch { /* not this one */ }
    }
  }
  return null;
};

const sse = (res, id, items) => {
  const events = [
    { type: 'response.created', response: { id } },
    ...items.map((item) => ({ type: 'response.output_item.done', item })),
    { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
};

const done = { type: 'message', role: 'assistant', id: 'done', content: [{ type: 'output_text', text: 'done' }] };

// The model stub: it records what Codex sends, asks `exec` for its nested tools
// when the first request offers it, and otherwise ends the turn.
const startStub = async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !/\/responses$/.test(req.url || '')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* recorded as null */ }
      requests.push(body);
      const askNested = requests.length === 1 && offeredToolNames(body).includes('exec');
      sse(res, `probe-${requests.length}`, askNested
        ? [{ type: 'custom_tool_call', call_id: LIST_CALL_ID, namespace: 'functions', name: 'exec', input: LIST_NESTED }]
        : [done]);
    });
  });
  // A tunnel Codex opens through the proxy variables is refused.
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
};

const probeFailure = (version, model, why) => {
  const error = new Error(`public seat refused this turn: could not read which tools Codex ${version || '(unknown)'} `
    + `offers${model ? ` ${model}` : ''} (${why}). It is checked before a public seat answers anyone.`);
  error.code = PUBLIC_CODEX_TOOLS_CODE;
  error.unmeasuredTools = [];
  return error;
};

// A setup step that failed is a check that couldn't run, retried like any
// other failed read. A raw ENOENT would be read as a missing binary and wait
// behind the 15-minute circuit (CodeRabbit on #4543). Only the error's code is
// named: its message holds the scratch path.
const setupFailure = (version, model, step, error) => Object.assign(
  probeFailure(version, model, `${step}: ${error?.code || 'an unknown error'}`),
  { cause: error },
);

/**
 * Runs the dry turn and returns the built-in tool names Codex offered, top
 * level and nested. `runTurn({ env, root, timeoutMs, mcp })` is the adapter's
 * own public spawn: `env` routes the model to the stub, `root` is a scratch
 * folder holding `workspace`, and `mcp` is the stub MCP server to declare.
 * `scratchParent` is where that folder is made, and `startModelStub` starts
 * the model stub (tests replace it).
 */
export const readOfferedTools = async ({
  runTurn, version, model, timeoutMs = PROBE_TIMEOUT_MS, path, node = process.execPath, scratchParent = tmpdir(),
  startModelStub = startStub,
}) => {
  // The folder first, so a failure making it leaves no stub listening.
  const root = await mkdtemp(join(scratchParent, 'commonly-codex-tool-probe-')).catch((error) => {
    throw setupFailure(version, model, 'its scratch folder could not be made', error);
  });
  let stub = null;
  try {
    try {
      stub = await startModelStub();
      await Promise.all(['workspace', 'home', 'operator'].map((dir) => mkdir(join(root, dir))));
      await writeFile(
        join(root, 'operator', 'auth.json'),
        JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'commonly-tool-probe' }),
      );
      await writeFile(join(root, 'mcp.mjs'), PROBE_MCP_SERVER);
    } catch (error) {
      throw setupFailure(version, model, 'the dry turn could not be set up', error);
    }
    const mcp = [{ name: 'commonly', transport: 'stdio', command: [node, join(root, 'mcp.mjs')] }];
    const env = {
      PATH: path ?? process.env.PATH,
      HOME: join(root, 'home'),
      TMPDIR: tmpdir(),
      CODEX_HOME: join(root, 'operator'),
      OPENAI_BASE_URL: `${stub.url}/v1`,
      HTTPS_PROXY: stub.url,
      HTTP_PROXY: stub.url,
      ALL_PROXY: stub.url,
      NO_PROXY: '127.0.0.1,localhost',
    };
    try {
      await runTurn({
        env, root, timeoutMs, mcp,
      });
    } catch (error) {
      // A turn that sent its requests and then failed still showed its tools.
      if (stub.requests.length === 0) throw probeFailure(version, model, error?.message || 'the dry turn failed');
    }
    const [first] = stub.requests;
    if (!first) throw probeFailure(version, model, 'Codex sent no request');
    const top = offeredToolNames(first);
    if (!top.includes('exec')) return builtIn(top);
    const listed = stub.requests.slice(1)
      .flatMap((body) => body?.input || [])
      .find((item) => item?.call_id === LIST_CALL_ID && /output/.test(String(item?.type)));
    const nested = listed ? nestedToolNames(listed.output) : null;
    if (!nested) throw probeFailure(version, model, 'the tools nested under exec could not be listed');
    return builtIn([...top, ...nested]);
  } finally {
    await stub?.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
};

/** The offered names that were never measured, in order, once each. */
export const unmeasuredTools = (names, measured = MEASURED_PUBLIC_CODEX_TOOLS) => {
  const known = new Set(measured);
  return [...new Set(names)].filter((name) => !known.has(name));
};

export const publicCodexToolsError = ({ version, model, tools }) => {
  const error = new Error(`public seat refused this turn: Codex ${version} offers ${model ? `${model} ` : ''}`
    + `${tools.length === 1 ? 'a tool' : 'tools'} this seat has not been checked with: ${tools.join(', ')}. `
    + 'A public seat answers strangers, so it runs only with tools that were measured. Install a Codex version '
    + 'that a released Commonly CLI was checked with, or update the Commonly CLI, then start the agent again.');
  error.code = PUBLIC_CODEX_TOOLS_CODE;
  error.unmeasuredTools = tools;
  return error;
};

// Per process: the tools read for each Codex version and model, and the read
// in flight, so seats starting together share one dry turn. Kept in memory
// only, never on disk, where a seat's own shell might reach it. A read that
// failed is forgotten, so the next turn asks again.
const offered = new Map();

/**
 * Throws a PUBLIC_CODEX_TOOLS_CODE error when this Codex offers a public seat a
 * tool outside the measured set, or when the tools can't be read.
 */
export const checkOfferedTools = async ({
  version, model, runTurn, path, read = readOfferedTools, measured = MEASURED_PUBLIC_CODEX_TOOLS,
}) => {
  const key = `${version}\u0000${model || ''}`;
  let names = offered.get(key);
  if (!names) {
    names = read({
      runTurn, version, model, path,
    });
    offered.set(key, names);
    names.catch(() => { if (offered.get(key) === names) offered.delete(key); });
  }
  const tools = unmeasuredTools(await names, measured);
  if (tools.length > 0) throw publicCodexToolsError({ version, model, tools });
};

/** For tests: forget every read. */
export const forgetOfferedTools = () => offered.clear();

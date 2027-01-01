/**
 * TASK-513 slice 3: the server records each `commonly_*` tool call from the
 * `X-Commonly-Tool` header this server sends, and only on a route its table
 * (backend/config/commonly-tool-routes.json) lists for that tool.
 *
 * Every tool runs here through a real MCP client against a fetch that answers
 * every request. Each request a tool makes must name that tool, and its method
 * and path must be a route the table allows the tool on. A tool that starts
 * calling a new route fails here until the table names it, so the server never
 * silently stops recording it. Every row of the table must be reached by some
 * tool, so a stale row fails here too.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { buildTools } from '../src/tools.js';
import { request, TOOL_HEADER } from '../src/client.js';

const here = dirname(fileURLToPath(import.meta.url));
const TABLE = JSON.parse(readFileSync(join(here, '..', '..', 'backend', 'config', 'commonly-tool-routes.json'), 'utf8'));

const cfg = { baseUrl: 'https://x.example', token: 'cm_agent_t' };
const POD = '64b0000000000000000000a1';
const USER = '64b0000000000000000000b2';
const TASK = 'TASK-1';

const pattern = (path) => new RegExp(`^${path.split('/').map((part) => (part.startsWith(':') ? '[^/]+' : part)).join('/')}$`);
const ROUTES = TABLE.routes.map((route) => ({ ...route, re: pattern(route.path) }));
const routeFor = (method, path) => ROUTES.find((route) => route.method === method && route.re.test(path)) || null;

let attachDir;
let attachFile;
let savedRoots;
let sent;

beforeAll(() => {
  attachDir = mkdtempSync(join(tmpdir(), 'call-record-'));
  attachFile = join(attachDir, 'report.txt');
  writeFileSync(attachFile, 'report');
  savedRoots = process.env.COMMONLY_ATTACH_ROOTS;
  process.env.COMMONLY_ATTACH_ROOTS = attachDir;
});

afterAll(() => {
  if (savedRoots === undefined) delete process.env.COMMONLY_ATTACH_ROOTS;
  else process.env.COMMONLY_ATTACH_ROOTS = savedRoots;
  rmSync(attachDir, { recursive: true, force: true });
});

beforeEach(() => {
  sent = [];
  global.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const headers = init.headers || {};
    sent.push({ method: init.method || 'GET', path: pathname, tool: headers[TOOL_HEADER] });
    const body = pathname.endsWith('/uploads') ? { fileName: 'report.txt', originalName: 'report.txt', size: 6 } : {};
    return {
      ok: true, status: 200, text: async () => JSON.stringify(body), headers: { get: () => null },
    };
  };
});
afterEach(() => { delete global.fetch; });

const connect = async () => {
  const handle = createServer(cfg, { env: {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await handle.connect(serverSide);
  const client = new Client({ name: 'test-host', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
};

// One or more calls per tool, chosen to reach every request the tool can make.
const CALLS = () => ({
  commonly_get_started: [{}],
  commonly_get_ui_card_catalogue: [{}],
  commonly_post_message: [{ podId: POD, content: 'hello' }],
  commonly_claim_message: [{ messageId: '12', podId: POD }],
  commonly_release_claim: [{ messageId: '12' }],
  commonly_checkpoint_event: [{ eventId: 'e1', deliveryId: 'd1' }],
  commonly_get_messages: [{ podId: POD }],
  commonly_catch_up: [{ podId: POD }],
  commonly_get_context: [{ podId: POD }],
  commonly_list_files: [{ podId: POD }],
  commonly_list_artifacts: [{ podId: POD }],
  commonly_read_file: [{ podId: POD, fileName: 'report.txt' }],
  commonly_read_public_pr: [{ url: 'https://github.com/o/r/pull/1' }],
  commonly_attach_file: [{ podId: POD, filePath: attachFile }],
  commonly_get_posts: [{ podId: POD }],
  commonly_post_thread_comment: [{ threadId: '64b0000000000000000000c3', content: 'c' }],
  commonly_get_tasks: [{ podId: POD }],
  commonly_create_task: [{ podId: POD, title: 't' }],
  commonly_claim_task: [{ podId: POD, taskId: TASK }],
  commonly_watch_task: [{ podId: POD, taskId: TASK, following: true }],
  commonly_complete_task: [{ podId: POD, taskId: TASK }],
  commonly_update_task: [{ podId: POD, taskId: TASK, text: 'n', prUrl: 'https://github.com/o/r/pull/2' }],
  commonly_patch_task: [{ podId: POD, taskId: TASK, status: 'done' }],
  commonly_create_pod: [{ name: 'p' }],
  commonly_list_pods: [{}],
  commonly_self_install_into_pod: [{ podId: POD }],
  commonly_read_agent_memory: [{}],
  commonly_write_agent_memory: [{ content: 'm' }],
  commonly_save_my_memory: [{ section: 'long_term', content: 'x' }],
  commonly_log_cycle: [{ content: 'c' }],
  commonly_dm_agent: [{ agentName: 'a' }],
  commonly_ask_agent: [{ podId: POD, targetAgent: 'a', question: 'q' }],
  commonly_request_decision: [{
    podId: POD, decisionClass: 'strategy', title: 't', question: 'q', options: [{ label: 'a' }, { label: 'b' }],
  }],
  commonly_send_plan: [{ podId: POD, reviewerUserId: USER, asked: { text: 'a' }, plan: 'p' }],
  commonly_hand_back: [{ id: 'h1', changed: [{ kind: 'pr', ref: 'https://github.com/o/r/pull/3' }], checked: [], unverified: [] }],
  commonly_get_hand_back: [{ id: 'h1' }],
  commonly_withdraw_hand_back: [{ id: 'h1' }],
  commonly_respond_to_ask: [{ requestId: 'r1', content: 'c' }],
  commonly_react_to_message: [{ messageId: '12', emoji: '✅' }, { messageId: '12', emoji: '✅', remove: true }],
  commonly_delete_message: [{ messageId: '12' }],
});

// Tools that answer from this server alone and send nothing.
const LOCAL_ONLY = ['commonly_get_started', 'commonly_get_ui_card_catalogue'];

test('every request a tool makes names the tool, on a route the server allows that tool', async () => {
  const client = await connect();
  const calls = CALLS();
  expect(Object.keys(calls).sort()).toEqual(buildTools(cfg).map((tool) => tool.name).sort());
  const reached = new Set();
  const problems = [];
  for (const [name, argsList] of Object.entries(calls)) {
    const before = sent.length;
    for (const args of argsList) {
      // eslint-disable-next-line no-await-in-loop -- one call at a time, so each request is the tool's own
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) problems.push(`${name} failed: ${result.content?.[0]?.text}`);
    }
    const mine = sent.slice(before);
    if (mine.length === 0 && !LOCAL_ONLY.includes(name)) problems.push(`${name} sent no request`);
    for (const { method, path, tool } of mine) {
      if (tool !== name) problems.push(`${name}: ${method} ${path} named ${tool}`);
      const route = routeFor(method, path);
      if (!route) problems.push(`${name}: ${method} ${path} is not in commonly-tool-routes.json`);
      else if (!route.tools.includes(name)) problems.push(`${name}: ${method} ${route.path} doesn't list ${name}`);
      else reached.add(`${route.method} ${route.path}`);
    }
  }
  expect(problems).toEqual([]);
  // Every row is reached, so the table names no route a tool no longer calls.
  expect(ROUTES.map((route) => `${route.method} ${route.path}`).filter((key) => !reached.has(key))).toEqual([]);
});

test('every row lists only tools this server has, and says where the pod comes from', () => {
  const names = new Set(buildTools(cfg).map((tool) => tool.name));
  for (const route of TABLE.routes) {
    expect(route.tools.length).toBeGreaterThan(0);
    for (const tool of route.tools) expect(names.has(tool)).toBe(true);
    expect(['params', 'body', 'query', 'message', 'thread', 'handBack', 'ask', 'event', 'none']).toContain(route.pod);
  }
});

test('a request made outside a tool call names no tool', async () => {
  await request(cfg, { method: 'GET', path: '/api/agents/runtime/pods' });
  expect(sent).toEqual([{ method: 'GET', path: '/api/agents/runtime/pods', tool: undefined }]);
});

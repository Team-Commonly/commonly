// The Commonly arm's layer: a Commonly server built from this checkout, one pod
// for the run, one person and one agent for each part, and Commonly's own MCP
// server in each agent. The server starts empty for every run and calls no
// model. Nothing here tells an agent more about the task than the other arms
// do: the two tasks on the board repeat the line each owner's request ends with.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DownloadFailed } from '../lib/box.mjs';
import { must, sh, tail } from '../lib/sh.mjs';

// The version under test can be another commit than the runner's own.
const REPO = process.env.COMMONLY_SOURCE || fileURLToPath(new URL('../..', import.meta.url));
export const MCP_DIR = join(REPO, 'commonly-mcp');
const API = 'http://127.0.0.1:5000';
const BACKEND = 'commonly-backend';
const SERVICES = ['mongo', 'postgres', 'backend'];
const PROJECT = 'bench-commonly';
export const SERVER_IMAGE = `${PROJECT}-backend`;
const START_TIMEOUT_MS = 180_000;
const PAGE = 200;

const secret = () => randomBytes(24).toString('hex');
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

async function call(method, path, body, token) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Commonly answered ${response.status} to ${method} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function waitUntilUp() {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // Refused connections are normal until the server listens.
    const up = await fetch(`${API}/api/health`).then((r) => r.ok, () => false);
    if (up) return;
    await pause(2000);
  }
  throw new Error(`Commonly did not come up in ${START_TIMEOUT_MS / 1000} seconds`);
}

async function signUp(username) {
  const email = `${username}@bench.example.com`;
  const password = secret();
  await call('POST', '/api/auth/register', { username, email, password });
  return (await call('POST', '/api/auth/login', { email, password })).token;
}

// The same three steps `commonly agent attach` takes.
async function attachAgent({ name, tool }, podId, token) {
  await call('POST', '/api/registry/publish', { manifest: { name, version: '1.0.0', description: 'A coding agent.', runtimeType: tool }, displayName: name }, token);
  const { runtimeToken } = await call('POST', '/api/registry/install', {
    agentName: name, podId, displayName: name, version: '1.0.0', config: { runtime: { runtimeType: tool, host: 'byo' } },
    scopes: ['context:read', 'messages:write', 'memory:read', 'memory:write'],
  }, token);
  return runtimeToken ?? (await call('POST', `/api/registry/pods/${podId}/agents/${name}/runtime-tokens`, { force: true }, token)).token;
}

// What the agents said in a pod, oldest first. The server hands out at most one
// page at a time, so this reads back until it meets a message it already has.
export function podTalk(names) {
  const known = new Map();
  return {
    async read(getPage) {
      const fresh = [];
      let query = `limit=${PAGE}`;
      for (;;) {
        const page = [...await getPage(query)].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const unknown = page.filter((m) => !known.has(m.id) && !fresh.some((f) => f.id === m.id));
        fresh.push(...unknown);
        if (page.length < PAGE || unknown.length < page.length) break;
        query = `limit=${PAGE}&before=${encodeURIComponent(page.at(-1).createdAt)}`;
      }
      for (const m of fresh.reverse()) known.set(m.id, { at: m.createdAt, from: m.userId?.username, text: m.content });
      // The server's own lines, such as someone joining, are not from an agent.
      return [...known.values()].filter((m) => names.includes(m.from));
    },
  };
}

const brief = (podId, taskId) => `You and the other agent also share a Commonly pod, through the commonly tools. The pod is ${podId}, and your task on its board is ${taskId}.
commonly_get_messages reads the pod and commonly_post_message writes to it. commonly_get_tasks shows both tasks. Claim yours with commonly_claim_task and close it with commonly_complete_task.`;

export async function version() {
  const git = (...args) => must('git', ['-C', REPO, ...args]);
  return {
    commit: (await git('rev-parse', 'HEAD')).trim(),
    // Anything here means the commit alone doesn't say what ran.
    changed_files: (await git('status', '--porcelain', '--', 'backend', 'commonly-mcp', 'docker-compose.local.yml')).split('\n').filter(Boolean),
    mcp: JSON.parse(readFileSync(join(MCP_DIR, 'package.json'), 'utf8')).version,
  };
}

function composeFor(work) {
  const envFile = join(work, 'commonly.env');
  // Both people sign up on their own, and this server is reachable from this
  // machine only.
  if (!existsSync(envFile)) writeFileSync(envFile, `JWT_SECRET=${secret()}\nPG_PASSWORD=${secret()}\nREGISTRATION_INVITE_ONLY=false\n`, { mode: 0o600 });
  return (...args) => ['compose', '-p', PROJECT, '--env-file', envFile, '-f', join(REPO, 'docker-compose.local.yml'), ...args];
}

// Once for all the runs that use it.
export async function build() {
  await must('docker', ['build', '-q', '-t', SERVER_IMAGE, join(REPO, 'backend')], { timeoutMs: 1_800_000 });
  await must('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefix', MCP_DIR], { timeoutMs: 600_000 });
}

// What each run downloads for itself. What fails here is a lost download. What
// fails in setUp is Commonly's own fault and costs its arm the whole run.
export async function prepare({ work }) {
  const pull = await sh('docker', composeFor(work)('pull', '-q', 'mongo', 'postgres'), { timeoutMs: 900_000 });
  if (pull.code !== 0) throw new DownloadFailed(`Commonly's databases: ${tail(pull.err, 5)}`);
}

export async function setUp({ network, seats, requests, work }) {
  const compose = composeFor(work);
  const close = async () => {
    const logs = await sh('docker', compose('logs', '--no-color', '--tail', '2000', 'backend'));
    writeFileSync(join(work, 'commonly-backend.log'), logs.out);
    await sh('docker', ['network', 'disconnect', '-f', network.name, BACKEND]);
    await sh('docker', compose('down', '-v'));
  };
  try {
    await must('docker', compose('up', '-d', '--no-build', '--pull', 'never', ...SERVICES), { timeoutMs: 600_000 });
    await waitUntilUp();
    await must('docker', ['network', 'connect', network.name, BACKEND]);

    const people = [];
    for (const { name } of seats) people.push(await signUp(`person-${name}`));
    const pod = await call('POST', '/api/pods', { name: 'Shared work', description: 'Two owners, one change.', type: 'chat' }, people[0]);
    const invite = await call('POST', `/api/pods/${pod._id}/invites`, {}, people[0]);
    await call('POST', `/api/invites/${invite.token}/redeem`, {}, people[1]);

    const said = podTalk(seats.map((seat) => seat.name));
    const layer = { servers: {}, brief: {}, script: {} };
    for (const [i, { name: seat, tool }] of seats.entries()) {
      const token = await attachAgent({ name: seat, tool }, pod._id, people[i]);
      const { task } = await call('POST', `/api/v1/tasks/${pod._id}`, { title: requests?.[`owner_${i + 1}`] ?? `The part of ${seat}`, assignee: seat }, people[i]);
      const at = { podId: pod._id, taskId: task.taskId };
      layer.servers[seat] = {
        commonly: { command: '/bench/node/bin/node', args: ['/bench/commonly-mcp/src/index.js'], env: { COMMONLY_API_URL: `http://${BACKEND}:5000`, COMMONLY_AGENT_TOKEN: token } },
      };
      layer.brief[seat] = brief(pod._id, task.taskId);
      // A script can't react when the server holds a call because the other
      // agent has just said something, so it goes on without looking.
      const goOn = { continueAnyway: true };
      layer.script[seat] = {
        before: [
          { server: 'commonly', tool: 'commonly_get_messages', args: { podId: pod._id } },
          { server: 'commonly', tool: 'commonly_claim_task', args: { ...at, ...goOn } },
          { server: 'commonly', tool: 'commonly_post_message', args: { podId: pod._id, content: 'Starting on my part.', ...goOn } },
        ],
        after: [{ server: 'commonly', tool: 'commonly_complete_task', args: { ...at, notes: 'Committed.' } }],
      };
    }

    return {
      ...layer,
      name: 'the Commonly pod',
      version: await version(),
      mounts: [`${MCP_DIR}:/bench/commonly-mcp:ro`],
      messages: () => said.read((query) => call('GET', `/api/messages/${pod._id}?${query}`, null, people[0])),
      async openClaims() {
        const { tasks } = await call('GET', `/api/v1/tasks/${pod._id}`, null, people[0]);
        return tasks.filter((task) => task.claimedAt && !task.completedAt).map((task) => ({ task: task.taskId, by: task.claimedBy, claimed_at: task.claimedAt }));
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

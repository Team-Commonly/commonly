/**
 * F876, the real CLI end to end: a tool whose only copy is in a folder an agent
 * on this computer can change isn't started, and whoever runs the agent hears
 * where it is. A copy anywhere else is used as before.
 *
 * POSIX only: the tools are shell scripts that leave a mark when they start.
 * Local stub instance, fake keys. lib/tool-path.js has its own tests, on every OS.
 */
import {
  afterEach, beforeEach, describe, expect, test,
} from '@jest/globals';
import { spawn } from 'child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import http from 'http';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

import { commonlyMcpServer } from '../src/lib/default-environment.js';

const posixTest = process.platform === 'win32' ? test.skip : test;
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');

let root;
let stub;
beforeEach(() => {
  // Under /tmp: macOS caps the daemon's socket path near 104 bytes.
  root = realpathSync(mkdtempSync('/tmp/cl-'));
  for (const dir of ['home', 'bin', 'work', 'tmp']) mkdirSync(join(root, dir));
  // A Linux runner may have no bubblewrap, and a first run checks for it. No
  // turn starts here, so a stand-in that answers the check is enough.
  if (process.platform === 'linux') script(join(root, 'bin', 'bwrap'), 'exit 0');
});
afterEach(async () => {
  if (stub) await new Promise((done) => stub.server.close(done));
  stub = null;
  // Retried: a try to prepare tools may still be ending in there.
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const script = (file, body) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};
// `mark` is written whatever it is asked for, if it can be.
const fakeTool = (file, mark, version, { signedIn = true } = {}) => script(file, `(: > "${join(root, mark)}") 2>/dev/null
case "$1" in
  --version) echo "${version}"; exit 0 ;;
  auth) exit ${signedIn ? 0 : 1} ;;
esac
exit 0`);
const started = (mark) => existsSync(join(root, mark));

const startStub = async ({ events = [] } = {}) => {
  const seen = [];
  const waiting = [...events];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const path = req.url.split('?')[0];
      seen.push({ method: req.method, path, body: body ? JSON.parse(body) : null });
      const answer = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (path === '/api/agents/runtime/installations') {
        answer({
          agentName: 'helper',
          instanceId: 'default',
          // A private pod, so a first run works in the folder it starts from.
          installations: [{
            type: 'installation', status: 'active', podId: 'pod-1', agentName: 'helper', instanceId: 'default',
            publicRead: false, communityListed: false, joinPolicy: 'invite-only',
          }],
        });
      } else if (path === '/api/agents/runtime/events') answer({ events: waiting.splice(0) });
      else if (path === '/api/agents/runtime/pods/pod-1/context') answer({ focus: { podId: 'pod-1', revision: 0, focus: null } });
      else answer({});
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  stub = { seen, server, url: `http://127.0.0.1:${server.address().port}` };
};

// Runs until it exits, or until `until(its output)` holds (then it is stopped).
const run = (args, { path, until = () => false, env = {} }) => new Promise((done) => {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: join(root, 'work'),
    env: {
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      PATH: [...path, join(root, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      NO_UPDATE_NOTIFIER: '1',
      COMMONLY_NO_UPDATE_CHECK: '1',
      ...env,
    },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const watch = setInterval(() => { if (until(out)) child.kill('SIGKILL'); }, 100);
  const guard = setTimeout(() => child.kill('SIGKILL'), 40_000);
  child.on('close', (code) => { clearInterval(watch); clearTimeout(guard); done({ code, out }); });
});
const asked = (path) => stub.seen.filter((r) => r.path === path);
const polled = () => asked('/api/agents/runtime/events').length > 0;

describe('a first run whose Claude Code is in the folder it would work in', () => {
  const firstRun = (path) => run(['agent', 'run', 'helper', '--adapter', 'claude'], {
    path, until: polled, env: { COMMONLY_API_URL: stub.url, COMMONLY_AGENT_TOKEN: 'cm_agent_fake_f876' },
  });

  posixTest('stops before it waits, says where it is and what to do, and tells the instance', async () => {
    await startStub();
    const file = fakeTool(join(root, 'work', 'node_modules', '.bin', 'claude'), 'inside', '2.1.0 (Claude Code)');
    const { code, out } = await firstRun([dirname(file)]);
    expect({ polled: polled(), code }).toEqual({ polled: false, code: 1 });
    expect(out).toContain(`Claude Code (${file}) is in ${join(root, 'work')}, a folder an agent on this computer can change`);
    expect(out).toContain('Install it somewhere else (npm i -g @anthropic-ai/claude-code), then start this agent again.');
    expect(asked('/api/agents/runtime/harness-missing').map((r) => r.body)).toEqual([{ harness: 'claude' }]);
  }, 60_000);

  posixTest('starts waiting as before when another copy is installed elsewhere, and asks that one whether it is signed in', async () => {
    await startStub();
    const inside = fakeTool(join(root, 'work', 'node_modules', '.bin', 'claude'), 'inside', '2.1.0 (Claude Code)', { signedIn: false });
    const outside = fakeTool(join(root, 'home', '.npm-global', 'bin', 'claude'), 'outside', '2.1.0 (Claude Code)');
    const { out } = await firstRun([dirname(inside), dirname(outside)]);
    if (!polled()) throw new Error(`it never waited for a message:\n${out}`);
  }, 60_000);
});

describe('an agent already saved on this computer', () => {
  const save = (record) => {
    const dir = join(root, 'home', '.commonly', 'tokens');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${record.agentName}.json`), JSON.stringify({
      instanceId: 'default', podId: 'pod-1', instanceUrl: stub?.url || 'http://127.0.0.1:9', runtimeToken: 'cm_agent_fake_f876', ...record,
    }), { mode: 0o600 });
  };
  const mention = {
    _id: '64b000000000000000000001',
    type: 'chat.mention',
    podId: 'pod-1',
    agentName: 'helper',
    instanceId: 'default',
    payload: { content: '@helper are you there?', messageId: '101', username: 'maya' },
  };
  const posts = () => asked('/api/agents/runtime/pods/pod-1/messages').filter((r) => r.method === 'POST').map((r) => r.body.content);
  const canNotAnswer = () => posts().find((text) => text.startsWith('I can’t answer right now'));
  // The run's log, once the pod has been told `why`.
  const runSaved = async (path, why) => {
    const { out } = await run(['agent', 'run', 'helper'], {
      // A key, so the turn isn't held back for whose login it would use.
      path, until: canNotAnswer, env: { ANTHROPIC_API_KEY: 'sk-ant-fake-f876-not-a-key' },
    });
    if (!canNotAnswer()?.includes(why)) throw new Error(`the pod was told: ${canNotAnswer()}\n${out}`);
    return out;
  };

  posixTest('doesn\'t start a Claude Code in its own folder; the pod hears why, and only the log says where', async () => {
    await startStub({ events: [mention] });
    save({ agentName: 'helper', adapter: 'claude', workspacePath: join(root, 'work') });
    const file = fakeTool(join(root, 'work', 'node_modules', '.bin', 'claude'), 'inside', '2.1.0 (Claude Code)');
    const out = await runSaved([dirname(file)], 'my tool is in a folder an agent can change');
    expect(started('inside')).toBe(false);
    // Not in the pod, nor in anything else the instance is sent.
    expect(JSON.stringify(stub.seen.map(({ body }) => body))).not.toContain(root);
    expect(out).toContain(`Claude Code (${file}) is in ${join(root, 'work')}`);
  }, 60_000);

  posixTest('set to work in the whole home folder, it says that instead', async () => {
    await startStub({ events: [mention] });
    save({ agentName: 'helper', adapter: 'claude', workspacePath: join(root, 'home') });
    const file = fakeTool(join(root, 'home', '.npm-global', 'bin', 'claude'), 'inside', '2.1.0 (Claude Code)');
    const out = await runSaved([dirname(file)], 'I’m set to work in the whole home folder');
    expect(started('inside')).toBe(false);
    expect(out).toContain('Give the agent a project folder instead, then start it again.');
  }, 60_000);

  // A Codex that starts Commonly's tools with the command it is given, then
  // answers. Its turn leaves the mark `turn`. The folder it is in.
  const fakeCodex = () => {
    const file = script(join(root, 'home', '.npm-global', 'bin', 'codex'), '');
    writeFileSync(file, `#!${process.execPath}
const { spawnSync } = require('child_process');
const { writeFileSync } = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('codex-cli 0.162.1');
if (args.includes('exec')) {
  writeFileSync(${JSON.stringify(join(root, 'turn'))}, '');
  const setting = (name) => JSON.parse(args.find((arg) => arg.startsWith('mcp_servers.commonly.' + name + '=')).replace(/^[^=]*=/, ''));
  spawnSync(setting('command'), setting('args'), { stdio: 'ignore' });
  writeFileSync(args[args.indexOf('-o') + 1], 'Yes, I am here.');
  console.log('{"type":"turn.completed"}');
}
`);
    return dirname(file);
  };
  // F877. A private Codex agent with Commonly's tools and one message waiting.
  const runCodex = async ({ entries = [], until }) => {
    await startStub({ events: [mention] });
    save({
      agentName: 'helper',
      adapter: 'codex',
      workspacePath: join(root, 'work'),
      environment: { model: 'test-model', mcp: [commonlyMcpServer()] },
    });
    return run(['agent', 'run', 'helper'], {
      path: [...entries, fakeCodex()],
      until,
      env: { OPENAI_API_KEY: 'sk-fake-f877-not-a-key', COMMONLY_MCP_HOME: join(root, 'tools') },
    });
  };

  posixTest('a private Codex agent doesn\'t start a turn while its tools can\'t be prepared', async () => {
    // No network: neither of these reaches the registry.
    for (const name of ['npm', 'npx']) script(join(root, 'bin', name), `: > "${join(root, name)}"\nexit 1`);
    const waits = 'Messages wait and are answered once they are';
    const why = 'Commonly\'s tools aren\'t ready yet: npm couldn\'t look up their newest version';
    const { out } = await runCodex({ until: (text) => text.includes(why) || started('turn') });
    expect({ turn: started('turn'), npm: started('npm'), npx: started('npx') }).toEqual({ turn: false, npm: true, npx: false });
    expect(out).toContain('could not prepare Commonly\'s tools yet (registry-unavailable); the first turn will try again');
    expect(out).toContain(waits);
    expect(out).toContain(why);
    // The message isn't settled, and the pod hears nothing this early.
    expect(stub.seen.filter(({ path }) => path.endsWith('/ack'))).toEqual([]);
    expect(posts()).toEqual([]);
  }, 60_000);

  posixTest('with its tools prepared it answers, and they run on the Node the CLI finds for them', async () => {
    const copy = join(root, 'tools', '0.3.13', 'node_modules', '@commonlyai', 'mcp');
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, 'package.json'), JSON.stringify({
      name: '@commonlyai/mcp', version: '0.3.13', bin: { 'commonly-mcp': 'index.js' },
    }));
    writeFileSync(join(copy, 'index.js'), `require('fs').writeFileSync(${JSON.stringify(join(root, 'prepared'))}, '');`);
    writeFileSync(join(root, 'tools', 'current'), '0.3.13\n');
    writeFileSync(join(root, 'tools', '.warm.lock'), 'warming\n');
    const inside = fakeTool(join(root, 'work', 'node_modules', '.bin', 'node'), 'inside', process.version);
    const { out } = await runCodex({ entries: [dirname(inside)], until: () => posts().length > 0 });
    if (!posts().includes('Yes, I am here.')) throw new Error(`the pod was told: ${posts()}\n${out}`);
    expect({ prepared: started('prepared'), inside: started('inside') }).toEqual({ prepared: true, inside: false });
  }, 60_000);

  // F878. Its log's lines about PATH, over a start and two polls for messages.
  const pathLines = async (record, entries) => {
    await startStub();
    save({ agentName: 'helper', adapter: 'claude', workspacePath: join(root, 'work'), ...record });
    const outside = fakeTool(join(root, 'home', '.npm-global', 'bin', 'claude'), 'outside', '2.1.0 (Claude Code)');
    const { out } = await run(['agent', 'run', 'helper'], {
      path: [...entries, dirname(outside)],
      until: () => asked('/api/agents/runtime/events').length > 1,
      env: { ANTHROPIC_API_KEY: 'sk-ant-fake-f878-not-a-key', OPENAI_API_KEY: 'sk-fake-f877-not-a-key' },
    });
    if (!polled()) throw new Error(`it never waited for a message:\n${out}`);
    return out.split('\n').filter((line) => line.includes('PATH entries this agent runs without'))
      .map((line) => line.replace(/^.*runs without: /, '').replace(/ Empty and relative.*$/, ''));
  };
  const venv = () => {
    const dir = join(root, 'work', '.venv', 'bin');
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  posixTest('says once at start which PATH entries it runs without', async () => {
    const own = venv();
    expect(await pathLines({}, [own, 'node_modules/.bin'])).toEqual([`${own}, node_modules/.bin.`]);
  }, 60_000);

  posixTest('doesn\'t name its project\'s own entries when its shell has them', async () => {
    const environment = {
      model: 'test-model',
      sandbox: { trust: 'workspace', allow: ['write'] },
      workspace: { path: join(root, 'work') },
      mcp: [{ name: 'notes', transport: 'stdio', command: [process.execPath, join(root, 'notes.mjs')] }],
    };
    expect(await pathLines({ environment }, [venv(), 'node_modules/.bin'])).toEqual(['node_modules/.bin.']);
  }, 60_000);

  posixTest('names its project\'s own entries only when its shell runs without them, also in the folder it gets when none is saved', async () => {
    fakeCodex();
    const own = join(root, 'tmp', 'commonly-agents', 'helper', 'node_modules', '.bin');
    mkdirSync(own, { recursive: true });
    const record = { adapter: 'codex', workspacePath: null, environment: { model: 'test-model' } };
    expect(await pathLines(record, [own, 'node_modules/.bin'])).toEqual(['node_modules/.bin.']);
  }, 60_000);

  posixTest('says nothing about a PATH it has whole', async () => {
    expect(await pathLines({}, [])).toEqual([]);
  }, 60_000);

  // What the computer reports as installed, as the connect page reads it.
  const reported = async (servicePath) => {
    const daemonDir = join(root, 'home', '.commonly', 'daemon');
    mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    chmodSync(join(root, 'home', '.commonly'), 0o700);
    writeFileSync(join(daemonDir, 'machine.json'), JSON.stringify({
      machineDbId: '507f1f77bcf86cd799439011',
      machineId: 'e7ee6405-bb61-4e62-85b9-7c7034086feb',
      machineName: 'Test Box',
      instanceUrl: stub.url,
      daemonToken: 'cm_daemon_fake',
      registeredAt: '2026-08-30T00:00:00.000Z',
    }), { mode: 0o600 });
    const heartbeat = () => stub.seen.find((r) => r.path.endsWith('/heartbeat'));
    const { out } = await run(['daemon', 'run'], { path: servicePath, until: heartbeat });
    if (!heartbeat()) throw new Error(`no heartbeat:\n${out}`);
    return heartbeat().body.runtimeInventory.find((row) => row.harness === 'codex');
  };

  posixTest('its folder isn\'t one the background service takes a Codex from', async () => {
    await startStub();
    save({ agentName: 'helper', adapter: 'claude', workspacePath: join(root, 'work') });
    const inside = fakeTool(join(root, 'work', 'bin', 'codex'), 'inside', 'codex-cli 9.8.7');
    expect(await reported([dirname(inside)])).toMatchObject({ installed: false });
    expect(started('inside')).toBe(false);
  }, 60_000);

  posixTest('a Codex installed elsewhere is reported as before', async () => {
    await startStub();
    save({ agentName: 'helper', adapter: 'claude', workspacePath: join(root, 'work') });
    const inside = fakeTool(join(root, 'work', 'bin', 'codex'), 'inside', 'codex-cli 9.8.7');
    const outside = fakeTool(join(root, 'home', '.npm-global', 'bin', 'codex'), 'outside', 'codex-cli 9.8.6');
    expect(await reported([dirname(inside), dirname(outside)])).toMatchObject({ installed: true, version: '9.8.6' });
    expect(started('inside')).toBe(false);
  }, 60_000);
});

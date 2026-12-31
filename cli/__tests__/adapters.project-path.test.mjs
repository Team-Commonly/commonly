/**
 * F878: which PATH an agent's own shell gets, and which one its tool is started
 * with. Claude Code reads the shell's from a file of the turn, Codex from its
 * shell settings. Which entries come back is tested in tool-path.test.mjs; here,
 * that each adapter hands them to the shell and to nothing else.
 *
 * Nothing real starts: `_spawnImpl` stands in for the tool.
 */
import {
  afterEach, beforeEach, describe, expect, jest, test,
} from '@jest/globals';
import { spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const posixDescribe = process.platform === 'win32' ? describe.skip : describe;
const hostPath = process.env.PATH;
const hostPlatform = process.platform;

let root;
let project;
let tools;
let envFile;
let calls;
let lostSession;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-project-path-')));
  project = path.join(root, 'project');
  tools = path.join(project, '.venv', 'bin');
  for (const dir of [tools, path.join(root, 'bin'), path.join(root, 'state')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  // An agent that can write in its project needs a repository there on Linux.
  expect(spawnSync('git', ['init', '-q', project]).status).toBe(0);
  envFile = null;
  calls = [];
  lostSession = false;
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: hostPlatform });
  process.env.PATH = hostPath;
  fs.rmSync(root, { recursive: true, force: true });
});

const spawnImpl = (cmd, args, opts) => {
  calls.push({ cmd, args, opts });
  // Read now: the turn's own files are gone once it ends.
  const file = opts.env.CLAUDE_ENV_FILE;
  if (file?.startsWith(os.tmpdir()) && fs.existsSync(file)) {
    envFile = { text: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777, beside: fs.readdirSync(path.dirname(file)) };
  }
  const lost = lostSession && calls.length === 1;
  if (lost) envFile = null;
  const reply = args.indexOf('-o');
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
  setTimeout(() => {
    if (reply !== -1) fs.writeFileSync(args[reply + 1], 'ok');
    const said = lost ? 'Error: No conversation found with session ID' : 'ok';
    child.stdout.emit('data', Buffer.from(reply === -1 ? said : '{"type":"turn.completed"}\n'));
    child.emit('close', lost ? 1 : 0);
  }, 0);
  return child;
};

// What agent run does before a turn: the PATH it was started with, and what it
// leaves of it. Each test gets its own copy of the module that remembers both.
const startedWith = async (entries) => {
  jest.resetModules();
  const { leaveOutAgentFolders } = await import('../src/lib/tool-path.js');
  process.env.PATH = entries.join(path.delimiter);
  leaveOutAgentFolders({ workspacePath: project });
  return process.env.PATH;
};
const inProject = () => [tools, path.join(root, 'bin'), '/usr/bin', '/bin'];
const without = () => [path.join(root, 'bin'), '/usr/bin', '/bin'].join(path.delimiter);

posixDescribe('Claude Code', () => {
  const turn = async ({ platform, sandbox, env = {}, mcp = [{ name: 'notes', transport: 'stdio', command: [process.execPath, 'notes.mjs'] }] }) => {
    const { default: claude } = await import('../src/lib/adapters/claude.js');
    Object.defineProperty(process, 'platform', { value: platform });
    const environment = { model: 'test-model', ...(sandbox ? { sandbox } : {}), mcp };
    const seatEnv = { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sk-fake', ...env };
    const says = await claude.restoresProjectPath({ environment, env: seatEnv, platform });
    await claude.spawn('hi', {
      agentName: 'project-path-test',
      sessionId: lostSession ? '11111111-1111-4111-8111-111111111111' : null,
      cwd: project,
      env: seatEnv,
      environment,
      memoryLongTerm: '',
      _publicClaudeState: path.join(root, 'state'),
      _detectBwrap: () => ({ available: true, path: 'bwrap' }),
      _startProviderProxy: async () => ({ baseURL: 'http://127.0.0.1:41234/', token: 'per-turn-token', close: async () => {} }),
      _spawnImpl: spawnImpl,
    });
    expect(calls).toHaveLength(lostSession ? 2 : 1);
    return { says, env: calls.at(-1).opts.env };
  };
  const canWrite = { trust: 'workspace', allow: ['write'] };

  test.each([
    ['on macOS, the shell of an agent that can write in its project', 'darwin', { ...canWrite, mode: 'workspace' }],
    ['on Linux, the shell of an agent that can write in its project', 'linux', canWrite],
    ['the shell of a sandboxed agent of its owner\'s own', 'linux', { mode: 'bwrap' }],
  ])('%s gets the project\'s entries', async (_label, platform, sandbox) => {
    const kept = await startedWith(inProject());
    expect(kept).toBe(without());
    const { says, env } = await turn({ platform, sandbox });
    expect(says).toBe(true);
    // Claude Code's own PATH: what is kept, and its installer's folder at the end.
    expect(env.PATH.startsWith(kept)).toBe(true);
    expect(envFile).toMatchObject({ text: `export PATH='${tools}:${env.PATH}'\n`, mode: 0o600 });
    // One of the turn's own files, which go when it ends.
    expect(envFile.beside).toContain('mcp-config.json');
    expect(fs.existsSync(env.CLAUDE_ENV_FILE)).toBe(false);
    expect(env.PATH.split(path.delimiter)).not.toContain(tools);
  });

  test('a turn started again after a lost session gets them too', async () => {
    await startedWith(inProject());
    lostSession = true;
    const { env } = await turn({ platform: 'linux', sandbox: canWrite });
    expect(envFile.text).toBe(`export PATH='${tools}:${env.PATH}'\n`);
  });

  test('a folder name with a quote in it reaches the shell whole', async () => {
    const quoted = path.join(project, "it's here", 'bin');
    fs.mkdirSync(quoted, { recursive: true });
    await startedWith([quoted, ...inProject().slice(1)]);
    const { env } = await turn({ platform: 'linux', sandbox: canWrite });
    expect(envFile.text).toBe(`export PATH='${project}/it'\\''s here/bin:${env.PATH}'\n`);
  });

  test('nothing is set when no entry leads into the project', async () => {
    await startedWith(inProject().slice(1));
    const { env } = await turn({ platform: 'linux', sandbox: canWrite });
    expect(env).not.toHaveProperty('CLAUDE_ENV_FILE');
  });

  test.each([
    ['has no sandbox', 'darwin', undefined],
    ['can only read its project', 'linux', { trust: 'workspace' }],
    ['answers strangers', 'linux', { trust: 'public' }],
  ])('nothing is set for an agent that %s', async (_label, platform, sandbox) => {
    await startedWith(inProject());
    const { says, env } = await turn({ platform, sandbox });
    expect(says).toBe(false);
    expect(env).not.toHaveProperty('CLAUDE_ENV_FILE');
  });

  test('a sandboxed agent of its owner\'s own keeps the file its owner set', async () => {
    await startedWith(inProject());
    const own = path.join(root, 'own-setup.sh');
    const { says, env } = await turn({ platform: 'linux', sandbox: { mode: 'bwrap' }, env: { CLAUDE_ENV_FILE: own } });
    expect(says).toBe(false);
    expect(env.CLAUDE_ENV_FILE).toBe(own);
  });
});

posixDescribe('Codex', () => {
  const turn = async ({ sandbox, version = '0.162.0', ...ctx } = {}) => {
    const { default: codex } = await import('../src/lib/adapters/codex.js');
    const environment = { model: 'test-model', ...(sandbox ? { sandbox } : {}) };
    const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: path.join(root, '.codex'), ...ctx.env };
    const says = await codex.restoresProjectPath({
      environment, env, unconfined: ctx.hostUnconfined, platform: 'darwin', _codexVersion: version,
    });
    await codex.spawn('hi', {
      sessionId: null,
      cwd: project,
      environment,
      agentName: 'project-path-test',
      _homeDir: root,
      _platform: 'darwin',
      _publicCodexHome: path.join(root, 'public-home'),
      _refuseCodeRunningGitSetup: () => {},
      _checkOfferedTools: async () => {},
      _codexVersion: version,
      _spawnImpl: spawnImpl,
      ...ctx,
      env,
    });
    expect(calls).toHaveLength(1);
    const { args, opts } = calls[0];
    const flag = (name) => args.find((arg) => arg.startsWith(`shell_environment_policy.${name}=`)) || '';
    return { says, env: opts.env, set: flag('set'), only: flag('include_only') };
  };

  test('the shell of a private agent gets the project\'s entries, and Codex itself doesn\'t', async () => {
    const kept = await startedWith(inProject());
    const { says, set, env } = await turn();
    expect(says).toBe(true);
    expect(set).toContain(`"PATH"=${JSON.stringify(`${tools}:${kept}`)}`);
    expect(env.PATH.split(path.delimiter)).not.toContain(tools);
  });

  test('so does the shell of a public agent that can write in its project', async () => {
    const kept = await startedWith(inProject());
    const { says, set, only, env } = await turn({ sandbox: { trust: 'public', mode: 'workspace' } });
    expect(says).toBe(true);
    expect(set).toContain(`"PATH"=${JSON.stringify(`${tools}:${kept}`)}`);
    // Codex drops a value it is given for a name that isn't on this list.
    expect(only).toContain('"PATH"');
    expect(env.PATH.split(path.delimiter)).not.toContain(tools);
  });

  test('nothing is set when no entry leads into the project', async () => {
    await startedWith(inProject().slice(1));
    expect((await turn()).set).not.toContain('"PATH"=');
  });

  test.each([
    ['a public agent that can only read its project', { sandbox: { trust: 'public', mode: 'read-only' } }],
    ['an agent its owner runs without a sandbox', { hostUnconfined: true }],
    ['an agent whose container is its sandbox', { env: { COMMONLY_CODEX_TRUSTED_PERIMETER: '1' } }],
    ['a Codex before 0.162.0', { version: '0.161.2' }],
  ])('nothing is set for %s', async (_label, options) => {
    await startedWith(inProject());
    const { says, set } = await turn(options);
    expect(says).toBe(false);
    expect(set).not.toContain('"PATH"=');
  });
});

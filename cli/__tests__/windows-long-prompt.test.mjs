// F873: Windows allows 32,767 characters for a whole command line. The prompt
// was an argument there, so a few long messages kept an agent from starting at
// all. These tests hold what the CLI hands each tool on native Windows, and
// that macOS and Linux keep the arguments they had.
import { jest } from '@jest/globals';
import { spawn as realSpawn } from 'child_process';
import { EventEmitter } from 'events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import {
  basename, dirname, join, resolve,
} from 'path';

import claude from '../src/lib/adapters/claude.js';
import codex from '../src/lib/adapters/codex.js';
import { removeLeftInstructions, sendPrompt, writeInstructionsFile } from '../src/lib/windows-long-prompt.js';
import { currentExeShim, currentJsShim, fakeFs } from './fixtures/windows-shims.cjs';

const WINDOWS_LIMIT = 32_767;
const NODEJS = 'C:\\Program Files\\nodejs';
const NODE = `${NODEJS}\\node.exe`;
const NPM = 'C:\\Users\\ada\\AppData\\Roaming\\npm';
const CODEX_IN_NPM = 'node_modules\\@openai\\codex\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe';
const windows = () => ({
  platform: 'win32',
  env: { Path: `C:\\Windows\\System32;${NODEJS};${NPM}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
  execPath: NODE,
  ...fakeFs({
    [`${NPM}\\claude.cmd`]: currentJsShim('node_modules\\@anthropic-ai\\claude-code\\cli.js'),
    [`${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`]: '',
    [`${NPM}\\codex.cmd`]: currentExeShim(CODEX_IN_NPM),
    [`${NPM}\\${CODEX_IN_NPM}`]: 'MZ',
    [NODE]: 'MZ',
  }),
});

const LONG = 'Please read this 😀 你好，这条消息很长。 '.repeat(700).slice(0, 20_000);
const TEN = Array.from({ length: 10 }, (_, i) => `message ${i + 1}: ${'lorem ipsum '.repeat(330)}`).join('\n\n');
const commandLine = ({ cmd, args }) => [cmd, ...args].join(' ').length;
const after = (args, flag) => args[args.indexOf(flag) + 1];

// Records each start, what its standard input was given, and the instructions
// file while the turn runs.
const recorder = (outcome = () => ({})) => {
  const calls = [];
  const impl = (cmd, args, opts) => {
    const call = { cmd, args, opts, input: null };
    calls.push(call);
    const { code = 0, stderr = '', throws = null } = outcome(calls.length) || {};
    if (args.includes('--append-system-prompt-file')) {
      call.file = after(args, '--append-system-prompt-file');
      call.instructions = readFileSync(call.file, 'utf8');
      call.fileMode = statSync(call.file).mode;
      call.folderMode = statSync(dirname(call.file)).mode;
    }
    if (throws) throw throws;
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = opts.stdio[0] === 'pipe'
      ? Object.assign(new EventEmitter(), { end: (text) => { call.input = text; } }) : null;
    proc.kill = jest.fn();
    setTimeout(() => {
      const output = args.indexOf('-o');
      if (output !== -1) writeFileSync(args[output + 1], 'ok');
      if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
      else proc.stdout.emit('data', Buffer.from(output === -1 ? 'ok' : '{"type":"turn.completed"}\n'));
      proc.emit('close', code);
    }, 0);
    return proc;
  };
  return { impl, calls };
};

const env = () => ({
  Path: `C:\\Windows\\System32;${NODEJS}`, SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\ada',
});
const PUBLIC = { model: 'test-model', sandbox: { trust: 'public' } };
let cwd;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'cli-f873-ws-')); });
afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });

const claudeTurn = (prompt, over = {}, outcome = undefined) => {
  const fake = recorder(outcome);
  const run = claude.spawn(prompt, {
    environment: PUBLIC, sessionId: null, cwd, hostUnconfined: true, env: env(),
    _platform: 'win32', _home: 'C:\\Users\\ada', _spawnImpl: fake.impl, _commandResolution: windows(),
    ...over,
  });
  return { ...fake, run };
};

describe('Claude Code on native Windows', () => {
  test.each([['a message of 20,000 characters', LONG], ['ten messages of about 4,000', TEN]])(
    '%s fits: it goes to standard input, whole', async (_label, prompt) => {
      const { run, calls } = claudeTurn(prompt);
      await run;
      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call.input).toContain(prompt);
      expect(call.args.join(' ')).not.toContain(prompt.slice(0, 40));
      expect(call.opts.stdio.slice(0, 3)).toEqual(['pipe', 'pipe', 'pipe']);
      // `-p` has no text of its own: the next element is an option.
      expect(after(call.args, '-p')).toBe('--output-format');
      expect(commandLine(call)).toBeLessThan(WINDOWS_LIMIT / 2);
    },
  );

  test('its instructions are in a file outside the working folder, which is gone after the turn', async () => {
    const { run, calls } = claudeTurn('hi');
    await run;
    const [call] = calls;
    expect(call.args).not.toContain('--append-system-prompt');
    expect(call.instructions).toContain('## What you can do on this machine');
    expect(resolve(call.file).startsWith(resolve(cwd))).toBe(false);
    if (process.platform !== 'win32') {
      expect(call.fileMode & 0o777).toBe(0o600);
      expect(call.folderMode & 0o777).toBe(0o700);
    }
    expect(existsSync(dirname(call.file))).toBe(false);
  });

  test('the runtime token is not in that file', async () => {
    const { run, calls } = claudeTurn('hi', { runtimeToken: 'cm_agent_f873_token' });
    await run;
    expect(calls[0].instructions).not.toContain('cm_agent_f873_token');
  });

  test.each([
    ['a turn that exits with an error', () => ({ code: 1, stderr: 'boom' })],
    ['a turn that never starts', () => ({ throws: Object.assign(new Error('spawn EACCES'), { code: 'EACCES', syscall: 'spawn' }) })],
  ])('the file is gone after %s', async (_label, outcome) => {
    const { run, calls } = claudeTurn('hi', {}, outcome);
    await expect(run).rejects.toThrow();
    expect(calls[0].file).toBeTruthy();
    expect(existsSync(dirname(calls[0].file))).toBe(false);
  });

  test('a turn started again with a new session gets its prompt and instructions the same way', async () => {
    const { run, calls } = claudeTurn(LONG, { sessionId: '11111111-1111-4111-8111-111111111111' }, (n) => (
      n === 1 ? { code: 1, stderr: 'No conversation found with session ID' } : {}));
    await run;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.input).toContain(LONG);
      expect(call.instructions).toContain('## What you can do on this machine');
      expect(commandLine(call)).toBeLessThan(WINDOWS_LIMIT / 2);
    }
    expect(existsSync(dirname(calls[1].file))).toBe(false);
  });

  test('a private agent gets its prompt on standard input too, and has no instructions file', async () => {
    const { run, calls } = claudeTurn(LONG, { environment: { model: 'test-model' }, hostUnconfined: false });
    await run;
    expect(calls[0].input).toContain(LONG);
    expect(calls[0].args).not.toContain('--append-system-prompt-file');
    expect(commandLine(calls[0])).toBeLessThan(WINDOWS_LIMIT / 2);
  });

  test('a working folder that holds the temp folder is refused, so the agent never has the file in reach', async () => {
    const { run, calls } = claudeTurn('hi', { cwd: dirname(tmpdir()) });
    await expect(run).rejects.toThrow(/it contains the temp folder/);
    expect(calls).toHaveLength(0);
  });

  // The last two are what 2.0.60 and 2.0.32 said on Windows (2026-12-31).
  test.each([
    ['--tools', "error: unknown option '--tools'"],
    ['--disable-slash-commands', "error: unknown option '--disable-slash-commands'"],
    ['--append-system-prompt-file', "error: unknown option '--append-system-prompt-file'"],
    ['--no-chrome', "error: unknown option '--no-chrome'"],
    ['--permission-mode dontAsk', "error: option '--permission-mode <mode>' argument 'dontAsk' is invalid. "
      + 'Allowed choices are acceptEdits, bypassPermissions, default, plan.'],
  ])('a Claude Code too old to know %s is named as such, with what fixes it', async (option, stderr) => {
    const { run } = claudeTurn('hi', {}, () => ({ code: 1, stderr: `${stderr}\n` }));
    await expect(run).rejects.toThrow(`too old for a confined seat, which needs ${option}: run \`claude update\``);
  });
});

describe('Codex on native Windows', () => {
  const turn = (prompt, over = {}) => {
    const fake = recorder();
    const run = codex.spawn(prompt, {
      environment: { model: 'test-model' }, sessionId: null, cwd, hostUnconfined: true, env: env(),
      _platform: 'win32', _spawnImpl: fake.impl, _commandResolution: windows(), ...over,
    });
    return { ...fake, run };
  };

  test.each([
    ['a new thread', null, ['exec']],
    ['a resumed thread', 'thread-1', ['exec', 'resume', 'thread-1']],
  ])('%s reads the prompt from standard input', async (_label, sessionId, start) => {
    const { run, calls } = turn(LONG, { sessionId });
    await run;
    const [call] = calls;
    expect(call.args.slice(0, start.length)).toEqual(start);
    expect(call.args.at(-1)).toBe('-');
    expect(call.input).toContain(LONG);
    expect(call.args.join(' ')).not.toContain(LONG.slice(0, 40));
    expect(commandLine(call)).toBeLessThan(WINDOWS_LIMIT / 2);
  });
});

describe('macOS and Linux keep the argument', () => {
  test.each(['darwin', 'linux'])('Claude Code on %s', async (platform) => {
    const { run, calls } = claudeTurn(LONG, {
      environment: { model: 'test-model' }, hostUnconfined: false, _platform: platform, _commandResolution: { platform },
    });
    await run;
    expect(after(calls[0].args, '-p')).toContain(LONG);
    expect(calls[0].opts.stdio[0]).toBe('ignore');
  });

  test('Codex on Linux', async () => {
    const fake = recorder();
    await codex.spawn(LONG, {
      environment: { model: 'test-model' }, sessionId: null, cwd, hostUnconfined: true, env: env(),
      _platform: 'linux', _spawnImpl: fake.impl, _commandResolution: { platform: 'linux' },
    });
    expect(fake.calls[0].args.at(-1)).toContain(LONG);
    expect(fake.calls[0].opts.stdio[0]).toBe('ignore');
  });
});

describe('sendPrompt, with a real process', () => {
  const start = (script) => realSpawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });

  test('the whole text arrives, and the process sees its end', async () => {
    const text = LONG.repeat(12);
    const child = start("const c=[];process.stdin.on('data',(d)=>c.push(d));process.stdin.on('end',()=>process.stdout.write(require('crypto').createHash('sha256').update(Buffer.concat(c)).digest('hex')))");
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    sendPrompt(child, text);
    await new Promise((done) => { child.on('close', done); });
    const { createHash } = await import('crypto');
    expect(out).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
  });

  test('a process that ended without reading it breaks nothing here', async () => {
    const child = start('process.exit(3)');
    sendPrompt(child, LONG.repeat(50));
    await expect(new Promise((done) => { child.on('close', done); })).resolves.toBe(3);
  });
});

describe('instructions a stopped run left behind', () => {
  let root;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cli-f873-temp-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });
  const left = (pid, hoursOld = 0) => {
    const dir = join(root, `commonly-claude-instructions-${pid}-abc123`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'instructions.md'), 'old');
    const at = new Date(Date.now() - hoursOld * 3_600_000);
    utimesSync(dir, at, at);
    return dir;
  };

  test('the next turn on that computer removes them, and leaves a running agent\'s alone', async () => {
    const ended = left(2 ** 30);
    const mine = left(process.pid, 48);
    writeFileSync(join(root, 'commonly-claude-instructions-note.txt'), 'not a folder of ours');
    const { dir, file } = await writeInstructionsFile('new', { root });
    expect(existsSync(ended)).toBe(false);
    expect(existsSync(mine)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(readdirSync(root).sort()).toEqual([basename(mine), basename(dir), 'commonly-claude-instructions-note.txt'].sort());
  });

  test('one whose number another process has now goes after a day', async () => {
    const recent = left(4242, 1);
    const old = left(4243, 25);
    await removeLeftInstructions({ root, running: () => true });
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });
});

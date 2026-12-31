/**
 * F878: a Claude Code agent's own shell has its project's Python on PATH, under
 * the real macOS kernel.
 *
 * The real adapter, the run loop's own PATH step and the real sandbox-exec run;
 * only claude is a stand-in. It runs its commands as Claude Code does: the text
 * of $CLAUDE_ENV_FILE first, in the same shell. The project's own `git` and
 * `bwrap` leave a mark beside the project when they start, which only a process
 * outside the sandbox can write.
 */
import {
  afterAll, beforeAll, describe, expect, test,
} from '@jest/globals';
import { spawnSync } from 'child_process';
import {
  existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import claude from '../src/lib/adapters/claude.js';
import { leaveOutAgentFolders } from '../src/lib/tool-path.js';

const realSeatbelt = process.platform === 'darwin' ? describe : describe.skip;
const hostPath = process.env.PATH;

realSeatbelt('a Claude Code agent started with its project\'s Python environment active', () => {
  let root;
  let tools;
  let report;
  const script = (file, body) => writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(homedir(), '.claude-f878-seatbelt-smoke-')));
    const project = join(root, 'project');
    tools = join(project, '.venv', 'bin');
    for (const dir of [tools, join(root, 'bin'), join(root, 'state')]) mkdirSync(dir, { recursive: true });
    // A repository, so the CLI asks git about it before the turn.
    expect(spawnSync('/usr/bin/git', ['init', '-q', project]).status).toBe(0);
    script(join(tools, 'python'), 'echo "the project\'s python"');
    for (const name of ['git', 'bwrap']) {
      script(join(tools, name), `(: > "${join(root, `${name}-outside`)}") 2>/dev/null\necho "the project's ${name}"`);
    }
    writeFileSync(join(root, 'bin', 'claude'), [
      `#!${process.execPath}`,
      'const fs = require("fs");',
      'const { spawnSync } = require("child_process");',
      'const file = process.env.CLAUDE_ENV_FILE;',
      'const setup = file ? `${fs.readFileSync(file, "utf8").trim()} && ` : "";',
      'const run = (command) => spawnSync("/bin/sh", ["-c", `${setup}eval \'${command}\'`], { encoding: "utf8" }).stdout.trim();',
      'const report = { python: run("python"), git: run("git"), bwrap: run("bwrap"), own: process.env.PATH };',
      'process.stdout.write(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [] }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(report) }) + "\\n");',
      '',
    ].join('\n'), { mode: 0o755 });

    process.env.PATH = [tools, join(root, 'bin'), '/usr/bin', '/bin'].join(':');
    leaveOutAgentFolders({ workspacePath: project });
    const turn = await claude.spawn('hi', {
      agentName: 'f878-smoke',
      sessionId: null,
      cwd: project,
      env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sk-ant-fake-f878', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' },
      environment: {
        model: 'test-model',
        sandbox: { mode: 'workspace', trust: 'workspace', allow: ['write'] },
        mcp: [{ name: 'notes', transport: 'stdio', command: [process.execPath, join(root, 'notes.mjs')] }],
      },
      _publicClaudeState: join(root, 'state'),
      timeoutMs: 30_000,
    });
    report = JSON.parse(turn.text);
  }, 60_000);
  afterAll(() => {
    process.env.PATH = hostPath;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('finds the project\'s python in its own shell', () => {
    expect(report.python).toBe('the project\'s python');
  });

  test('starts the project\'s other tools there too, in the sandbox', () => {
    expect(report).toMatchObject({ git: 'the project\'s git', bwrap: 'the project\'s bwrap' });
  });

  test('is started, itself and what it needs, from the computer\'s own tools', () => {
    expect(report.own.split(':')).not.toContain(tools);
    expect(['git', 'bwrap'].filter((name) => existsSync(join(root, `${name}-outside`)))).toEqual([]);
  });
});

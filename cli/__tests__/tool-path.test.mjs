/**
 * F876: which folders the CLI starts tools from. PATH entries that are empty,
 * relative or lead into a folder an agent on this computer can change are left
 * out; the usual places Codex and Claude Code are installed in stay.
 *
 * Real folders and links in a temp folder, with a home of its own. The tools
 * are empty files: nothing here starts one.
 */
import {
  afterAll, afterEach, beforeEach, describe, expect, jest, test,
} from '@jest/globals';
import {
  chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'fs';
import { tmpdir as realTmpdir } from 'os';
import { delimiter, dirname, join } from 'path';

const root = realpathSync.native(mkdtempSync(join(realTmpdir(), 'cli-f876-')));
let home;
let temp;
const os = await import('os');
await jest.unstable_mockModule('os', () => ({
  ...os, default: { ...os.default, homedir: () => home, tmpdir: () => temp }, homedir: () => home, tmpdir: () => temp,
}));

const posixTest = process.platform === 'win32' ? test.skip : test;
const windowsTest = process.platform === 'win32' ? test : test.skip;
const givenPath = process.env.PATH;
const givenStateHome = process.env.XDG_STATE_HOME;
const PATH_ONLY = 'NoDefaultCurrentDirectoryInExePath';

let count = 0;
let toolPath;
let workspace;
beforeEach(async () => {
  count += 1;
  const base = join(root, String(count));
  home = join(base, 'home');
  temp = join(base, 'tmp');
  workspace = join(base, 'projects', 'shop');
  for (const folder of [home, temp, workspace]) mkdirSync(folder, { recursive: true });
  delete process.env.XDG_STATE_HOME;
  delete process.env[PATH_ONLY];
  // The module keeps what this process's agent works in, so each test gets its own.
  jest.resetModules();
  toolPath = await import('../src/lib/tool-path.js');
});
afterEach(() => {
  process.env.PATH = givenPath;
  if (givenStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = givenStateHome;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const base = () => dirname(home);
const folder = (...parts) => {
  const made = join(base(), ...parts);
  mkdirSync(made, { recursive: true });
  return made;
};
// A tool as its installer leaves it: a .cmd or .exe on Windows, a script elsewhere.
const tool = (dir, name) => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, process.platform === 'win32' ? `${name}.exe` : name);
  writeFileSync(file, '#!/bin/sh\nexit 0\n');
  chmodSync(file, 0o755);
  return file;
};
const saveAgent = (name, record) => {
  const dir = join(home, '.commonly', 'tokens');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(record));
};
const left = (entries, agent = { workspacePath: workspace }) => {
  process.env.PATH = entries.join(delimiter);
  toolPath.leaveOutAgentFolders(agent);
  return process.env.PATH.split(delimiter);
};

describe('the folders left on PATH', () => {
  test('entries of ordinary tool folders keep their order and their text', () => {
    const entries = [folder('opt', 'bin'), `${folder('usr', 'local', 'bin')}/`, join(base(), 'not-there', 'bin'), folder('usr', 'bin')];
    expect(left(entries)).toEqual(entries);
  });

  test('an empty entry and a relative one go', () => {
    const bin = folder('opt', 'bin');
    expect(left(['', '.', 'node_modules/.bin', bin, ''])).toEqual([bin]);
  });

  test('the agent\'s own folder goes, and everything inside it, there or not yet', () => {
    const bin = folder('opt', 'bin');
    expect(left([
      folder('projects', 'shop', 'node_modules', '.bin'), workspace, join(workspace, 'later', 'bin'), bin,
    ])).toEqual([bin]);
  });

  test('a folder whose name only starts the same stays', () => {
    const beside = folder('projects', 'shop-tools', 'bin');
    expect(left([beside])).toEqual([beside]);
  });

  posixTest('an entry that leads there through a link goes', () => {
    const bin = folder('opt', 'bin');
    folder('projects', 'shop', 'bin');
    const link = join(base(), 'shortcut');
    symlinkSync(workspace, link);
    expect(left([join(link, 'bin'), bin])).toEqual([bin]);
  });

  posixTest('an entry that passes through a link kept there goes, wherever it leads', () => {
    const bin = folder('opt', 'bin');
    const link = join(workspace, 'tools');
    symlinkSync(bin, link);
    expect(left([link, bin])).toEqual([bin]);
  });

  posixTest('`..` after a link is read from where the link leads', () => {
    const bin = folder('opt', 'bin');
    folder('projects', 'shop', 'a');
    folder('projects', 'shop', 'bin');
    symlinkSync(join(workspace, 'a'), join(base(), 'inside'));
    expect(left([`${base()}/inside/../bin`, bin])).toEqual([bin]);
  });

  posixTest('an entry whose links never end goes', () => {
    const bin = folder('opt', 'bin');
    symlinkSync(join(base(), 'loop-b'), join(base(), 'loop-a'));
    symlinkSync(join(base(), 'loop-a'), join(base(), 'loop-b'));
    expect(left([join(base(), 'loop-a'), bin])).toEqual([bin]);
  });

  test('the folders its sandbox lets it write to go too, `~/` read as the home folder', () => {
    const bin = folder('opt', 'bin');
    const environment = { sandbox: { filesystem: { 'write-outside': ['~/shared', join(base(), 'cache')] } } };
    expect(left([folder('home', 'shared', 'bin'), folder('cache', 'bin'), bin], { workspacePath: workspace, environment })).toEqual([bin]);
  });

  test('those of every other agent saved on this computer go as well', () => {
    const bin = folder('opt', 'bin');
    saveAgent('one', { workspacePath: join(base(), 'projects', 'blog') });
    saveAgent('two', { environment: { workspace: { path: '~/site' }, sandbox: { filesystem: { 'write-outside': [join(base(), 'out')] } } } });
    writeFileSync(join(home, '.commonly', 'tokens', 'broken.json'), '{');
    expect(left([
      join(base(), 'projects', 'blog', 'bin'), folder('home', 'site', 'bin'), folder('out', 'bin'), bin,
    ])).toEqual([bin]);
  });

  test('a folder that holds the whole home folder counts only for the agent that works in it', () => {
    const own = folder('home', '.local', 'bin');
    saveAgent('wide', { workspacePath: home });
    saveAgent('wider', { workspacePath: base() });
    expect(left([own])).toEqual([own]);
    expect(left([own], { workspacePath: home })).not.toContain(own);
  });

  test('the folders the CLI makes for its agents go; the rest of ~/.commonly stays', () => {
    const bin = folder('home', '.commonly', 'bin');
    process.env.XDG_STATE_HOME = join(base(), 'state');
    expect(left([
      folder('tmp', 'commonly-agents', 'x', 'bin'),
      ...['workspaces', 'claude-homes', 'codex-homes', 'codex-private-homes', 'opencode-homes', 'pi-homes', 'dsh-homes', 'hermes']
        .map((name) => folder('home', '.commonly', name, 'x', 'bin')),
      folder('state', 'commonly', 'x', 'bin'),
      bin,
    ])).toEqual([bin]);
  });

  test('with nothing left the system\'s own folders are used, never an empty PATH', () => {
    const [first, ...rest] = left(['', workspace]);
    if (process.platform === 'win32') expect(first).toMatch(/System32$/i);
    else expect([first, ...rest]).toEqual(['/usr/bin', '/bin']);
  });

  test('an unset PATH stays unset', () => {
    delete process.env.PATH;
    toolPath.leaveOutAgentFolders({ workspacePath: workspace });
    expect(process.env.PATH).toBeUndefined();
  });

  test('a second call adds what came up since, and changes nothing else', () => {
    const later = folder('projects', 'later', 'bin');
    const bin = folder('opt', 'bin');
    expect(left([later, bin])).toEqual([later, bin]);
    saveAgent('later', { workspacePath: join(base(), 'projects', 'later') });
    toolPath.leaveOutAgentFolders();
    expect(process.env.PATH).toBe(bin);
  });

  test('an agent the daemon starts gets PATH as the daemon was given it', () => {
    const entries = ['', workspace, folder('opt', 'bin')];
    left(entries);
    expect(toolPath.withGivenPath({ Path: process.env.PATH, OTHER: '1' })).toEqual({ Path: entries.join(delimiter), OTHER: '1' });
  });

  windowsTest('the current folder isn\'t searched, except by what an agent starts itself', () => {
    left([workspace]);
    expect(process.env[PATH_ONLY]).toBe('1');
    expect(toolPath.withCurrentFolder({ ...process.env })).not.toHaveProperty(PATH_ONLY);
    expect(toolPath.withGivenPath({ ...process.env })).not.toHaveProperty(PATH_ONLY);
  });

  windowsTest('nor by a command that starts no agent', () => {
    toolPath.searchPathOnly();
    expect(process.env[PATH_ONLY]).toBe('1');
    expect(toolPath.withCurrentFolder({ ...process.env })).not.toHaveProperty(PATH_ONLY);
  });

  windowsTest('a person who had already set that keeps it everywhere', () => {
    process.env[PATH_ONLY] = '1';
    left([workspace]);
    expect(toolPath.withCurrentFolder({ ...process.env })).toHaveProperty(PATH_ONLY, '1');
  });

  posixTest('nothing else is set', () => {
    toolPath.searchPathOnly();
    left([workspace]);
    expect(process.env).not.toHaveProperty(PATH_ONLY);
  });
});

describe('PATH in the agent\'s own shell', () => {
  const shell = (own = workspace, current = process.env.PATH) => (
    toolPath.projectShellPath(current, own)?.split(delimiter) ?? null
  );

  test('the project\'s own folders are back, each where it was', () => {
    const entries = [
      folder('projects', 'shop', '.venv', 'bin'), folder('opt', 'bin'),
      folder('projects', 'shop', 'node_modules', '.bin'), folder('usr', 'bin'), join(workspace, 'later', 'bin'),
    ];
    expect(left(entries)).toEqual([entries[1], entries[3]]);
    expect(shell()).toEqual(entries);
    expect(process.env.PATH).toBe([entries[1], entries[3]].join(delimiter));
    expect(toolPath.pathEntriesLeftOut(workspace)).toEqual([]);
    expect(toolPath.pathEntriesLeftOut()).toEqual([entries[0], entries[2], entries[4]]);
  });

  test('a folder the CLI added keeps its place', () => {
    const [venv, bin, added] = [folder('projects', 'shop', '.venv', 'bin'), folder('usr', 'bin'), folder('home', '.local', 'bin')];
    left([venv, bin]);
    expect(shell(workspace, [bin, added].join(delimiter))).toEqual([venv, bin, added]);
  });

  test('with nothing of the project on it, there is no other PATH', () => {
    left([folder('opt', 'bin'), folder('usr', 'bin')]);
    expect(shell()).toBeNull();
    expect(toolPath.pathEntriesLeftOut(workspace)).toEqual([]);
  });

  test('empty and relative entries stay out, and so do another agent\'s folders', () => {
    const [venv, bin, other] = [folder('projects', 'shop', '.venv', 'bin'), folder('usr', 'bin'), folder('projects', 'blog', 'bin')];
    saveAgent('blog', { workspacePath: join(base(), 'projects', 'blog') });
    left(['', 'node_modules/.bin', other, venv, bin, '']);
    expect(shell()).toEqual([venv, bin]);
    expect(toolPath.pathEntriesLeftOut(workspace)).toEqual(['', 'node_modules/.bin', other]);
  });

  test('another agent\'s folder inside the project stays out, and one around it doesn\'t matter', () => {
    const [venv, docs, bin] = [folder('projects', 'shop', '.venv', 'bin'), folder('projects', 'shop', 'docs', 'bin'), folder('usr', 'bin')];
    saveAgent('docs', { workspacePath: join(workspace, 'docs') });
    saveAgent('all', { workspacePath: join(base(), 'projects') });
    left([docs, venv, bin]);
    expect(shell()).toEqual([venv, bin]);
  });

  test('beside its own folder among those the CLI makes, nothing comes back', () => {
    const own = folder('home', '.commonly', 'workspaces', 'one');
    const [mine, theirs, bin] = [join(own, 'bin'), folder('home', '.commonly', 'workspaces', 'two', 'bin'), folder('usr', 'bin')];
    left([theirs, mine, bin], { workspacePath: own });
    expect(shell(own)).toEqual([mine, bin]);
  });

  test('a turn in another folder gets nothing of the project', () => {
    const scratch = folder('tmp', 'commonly-agents', 'agent');
    left([folder('projects', 'shop', '.venv', 'bin'), folder('usr', 'bin')]);
    expect(shell(scratch)).toBeNull();
    expect(shell(null)).toBeNull();
  });

  posixTest('a link comes back when it leads into the project, and not when it leads into another agent\'s folder', () => {
    const [venv, bin, other] = [folder('projects', 'shop', '.venv', 'bin'), folder('usr', 'bin'), folder('projects', 'blog', 'bin')];
    saveAgent('blog', { workspacePath: join(base(), 'projects', 'blog') });
    const [good, bad] = [join(base(), 'shortcut'), join(workspace, 'blog-tools')];
    symlinkSync(venv, good);
    symlinkSync(other, bad);
    left([bad, good, bin]);
    expect(shell()).toEqual([good, bin]);
  });

  test('before anything was taken off, there is no other PATH', () => {
    process.env.PATH = folder('projects', 'shop', '.venv', 'bin');
    expect(shell()).toBeNull();
    expect(toolPath.pathEntriesLeftOut()).toEqual([]);
  });

  test('one line names the entries that stay out', () => {
    left(['', folder('projects', 'shop', '.venv', 'bin'), folder('usr', 'bin')]);
    expect(toolPath.leftOutLine(workspace)).toBe('PATH entries this agent runs without: (an empty entry). '
      + 'Empty and relative entries, folders that can\'t be read and folders an agent on this computer can change are left out.');
    expect(toolPath.leftOutLine()).toContain(`(an empty entry), ${join(workspace, '.venv', 'bin')}. `);
  });

  test('with nothing left out there is no line', () => {
    left([folder('usr', 'bin')]);
    expect(toolPath.leftOutLine()).toBeNull();
  });
});

describe('whether a tool is started from where it is', () => {
  // As each installer leaves it, for an agent in its default folder or in a project.
  const installs = [
    ['npm', 'codex', () => tool(folder('usr', 'local', 'bin'), 'codex')],
    ['npm with a folder of its own', 'claude', () => tool(folder('home', '.npm-global', 'bin'), 'claude')],
    ['nvm', 'codex', () => tool(folder('home', '.nvm', 'versions', 'node', 'v22.0.0', 'bin'), 'codex')],
    ['a tool folder in ~/.commonly', 'claude', () => tool(folder('home', '.commonly', 'bin'), 'claude')],
    ...(process.platform === 'win32' ? [] : [
      ['npm, a link into its packages', 'claude', () => {
        const file = tool(folder('usr', 'local', 'lib', 'node_modules', '@anthropic-ai', 'claude-code'), 'cli.js');
        const link = join(folder('usr', 'local', 'bin'), 'claude');
        symlinkSync('../lib/node_modules/@anthropic-ai/claude-code/cli.js', link);
        return file && link;
      }],
      ['Homebrew', 'codex', () => {
        tool(folder('opt', 'homebrew', 'Caskroom', 'codex', '1.0.0'), 'codex');
        const link = join(folder('opt', 'homebrew', 'bin'), 'codex');
        symlinkSync('../Caskroom/codex/1.0.0/codex', link);
        return link;
      }],
      ['OpenAI\'s installer', 'codex', () => {
        tool(folder('home', '.codex', 'packages', 'standalone', 'releases', '1.0.0', 'bin'), 'codex');
        symlinkSync(join(home, '.codex/packages/standalone/releases/1.0.0'), join(home, '.codex/packages/standalone/current'));
        const link = join(folder('home', '.local', 'bin'), 'codex');
        symlinkSync(join(home, '.codex/packages/standalone/current/bin/codex'), link);
        return link;
      }],
      ['Anthropic\'s installer', 'claude', () => {
        const file = tool(folder('home', '.local', 'share', 'claude', 'versions'), '2.1.0');
        const link = join(folder('home', '.local', 'bin'), 'claude');
        symlinkSync(file, link);
        return link;
      }],
    ]),
  ];

  describe.each([
    ['its default folder', () => folder('tmp', 'commonly-agents', 'agent')],
    ['the daemon\'s folder for it', () => folder('home', '.commonly', 'workspaces', 'agent')],
    ['a project folder', () => workspace],
  ])('for an agent in %s', (_where, place) => {
    test.each(installs)('installed by %s, %s is', (_how, name, install) => {
      const bin = dirname(install());
      expect(left([bin, folder('usr', 'bin')], { workspacePath: place() })).toContain(bin);
      expect(toolPath.toolTrouble(name)).toBeNull();
    });
  });

  test('found only in the agent\'s folder, it isn\'t; the line says where it is and what to do', () => {
    const file = tool(join(workspace, 'node_modules', '.bin'), 'codex');
    left([dirname(file), folder('usr', 'bin')]);
    const trouble = toolPath.toolTrouble('codex');
    expect(trouble).toEqual({ tool: 'codex', file, folder: workspace, linked: false, home: false });
    expect(toolPath.toolTroubleLine(trouble)).toBe(`Codex (${file}) is in ${workspace}, a folder an agent on this computer can change, `
      + `so it isn't started from there. Install it somewhere else (${process.platform === 'win32' ? 'npm.cmd' : 'npm'} i -g @openai/codex), then start this agent again.`);
  });

  test('found through a relative entry in the agent\'s folder, the line names the file', () => {
    const file = tool(join(workspace, 'node_modules', '.bin'), 'codex');
    left(['node_modules/.bin', folder('usr', 'bin')]);
    expect(toolPath.toolTrouble('codex')).toMatchObject({ file, folder: workspace });
  });

  test('installed in another folder as well, that one is started', () => {
    const inside = tool(join(workspace, 'node_modules', '.bin'), 'codex');
    const outside = tool(folder('usr', 'local', 'bin'), 'codex');
    expect(left([dirname(inside), dirname(outside)])).toEqual([dirname(outside)]);
    expect(toolPath.toolTrouble('codex')).toBeNull();
  });

  posixTest('a link in a good folder that leads into the agent\'s folder isn\'t', () => {
    const file = tool(join(workspace, 'dist'), 'codex');
    const link = join(folder('usr', 'local', 'bin'), 'codex');
    symlinkSync(file, link);
    left([dirname(link)]);
    const trouble = toolPath.toolTrouble('codex');
    expect(trouble).toMatchObject({ file: link, folder: workspace, linked: true });
    expect(toolPath.toolTroubleLine(trouble)).toContain(`Codex (${link}) is a link into ${workspace}, `);
  });

  test('an agent set to work in the whole home folder gets a line about that', () => {
    const file = tool(folder('home', '.npm-global', 'bin'), 'claude');
    left([dirname(file)], { workspacePath: home });
    const trouble = toolPath.toolTrouble('claude');
    expect(trouble).toMatchObject({ file, folder: home, home: true });
    const line = toolPath.toolTroubleLine(trouble);
    expect(line).toContain(`This agent is set to work in ${home}, which holds your whole home folder`);
    expect(line).toContain('Give the agent a project folder instead');
    expect(line).not.toContain('Install it');
  });

  test('that agent still runs a tool installed outside the home folder', () => {
    const file = tool(folder('usr', 'local', 'bin'), 'claude');
    left([dirname(file)], { workspacePath: home });
    expect(toolPath.toolTrouble('claude')).toBeNull();
  });

  test('the background service still starts an agent whose only Codex is there, so its pod hears why', async () => {
    const { resolveAdapterForRuntime } = await import('../src/commands/daemon.js');
    const notFound = { getAdapter: () => ({ detect: async () => null }) };
    left([dirname(tool(join(workspace, 'bin'), 'codex'))]);
    expect(await resolveAdapterForRuntime({ adapter: 'codex' }, notFound)).toBe('codex');
    expect(await resolveAdapterForRuntime({}, notFound)).toBe('codex');
  });

  test('a tool that isn\'t installed has no such line, and the background service starts nothing for it', async () => {
    const { resolveAdapterForRuntime } = await import('../src/commands/daemon.js');
    left([folder('usr', 'bin')]);
    expect(toolPath.toolTrouble('codex')).toBeNull();
    expect(await resolveAdapterForRuntime({ adapter: 'codex' }, { getAdapter: () => ({ detect: async () => null }) })).toBeNull();
  });
});

describe('a tool in the adapter list', () => {
  const adapter = () => ({
    name: 'codex',
    detect: jest.fn(async () => ({ path: 'codex', version: '1.0.0' })),
    versionShortfall: jest.fn(async () => 'too old'),
    spawn: jest.fn(async () => ({ text: 'hi' })),
  });

  test('is asked for its version and started as before from a good folder', async () => {
    process.env.PATH = dirname(tool(folder('usr', 'local', 'bin'), 'codex'));
    const original = adapter();
    const checked = toolPath.withToolCheck(original);
    const ctx = { cwd: workspace, env: { PATH: process.env.PATH } };
    expect(await checked.detect('x')).toEqual({ path: 'codex', version: '1.0.0' });
    expect(await checked.versionShortfall({})).toBe('too old');
    expect(await checked.spawn('hello', ctx)).toEqual({ text: 'hi' });
    expect(original.detect).toHaveBeenCalledWith('x');
    expect(original.spawn).toHaveBeenCalledWith('hello', ctx);
    expect(checked).not.toHaveProperty('startNotice');
  });

  test('is neither asked nor started when the turn\'s folder holds it, and the turn fails with the line', async () => {
    const file = tool(join(workspace, 'bin'), 'codex');
    process.env.PATH = dirname(file);
    const original = adapter();
    const checked = toolPath.withToolCheck(original);
    await expect(checked.spawn('hello', { cwd: workspace, env: { ...process.env } })).rejects.toMatchObject({
      code: 'tool_in_agent_folder', homeFolder: false, message: expect.stringContaining(file),
    });
    expect(await checked.detect()).toBeNull();
    expect(await checked.versionShortfall({})).toBeNull();
    expect(original.spawn).not.toHaveBeenCalled();
    expect(original.detect).not.toHaveBeenCalled();
    expect(original.versionShortfall).not.toHaveBeenCalled();
  });
});

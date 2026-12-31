/**
 * Which folders the CLI starts tools from (F876).
 *
 * The CLI finds Codex, Claude Code, git and the rest by name on PATH. The
 * folders that agents on this computer can change aren't among those it starts
 * them from: `leaveOutAgentFolders` takes them off this process's own PATH, and
 * every tool the CLI starts after that, version checks included, is found
 * without them. An entry goes when it is empty, relative, or passes through
 * such a folder, links followed. The others keep their order and their text.
 *
 * A tool can also be a link out of a good folder into one of those.
 * `toolTrouble` answers for one tool whether it can be started, and if not,
 * where it is, for the line whoever runs the agent needs.
 */
import fs from 'fs';
import { homedir, tmpdir } from 'os';
import path from 'path';

import { withHomeBin } from './home-bin.js';
import { harnessUpdateCommand, TOOL_FOLDER_CODE, toolLabel } from './missing-harness.js';
import { resolveOnPath } from './resolve-on-path.js';
import { resolveWindowsCommandWithReason } from './windows-command.js';

// The tools an agent runs on that the adapter list checks one by one.
const CHECKED_TOOLS = new Set(['claude', 'codex', 'opencode', 'pi', 'goose', 'qwen', 'dsh']);

// Under ~/.commonly: the folders the CLI makes for its agents. Not all of
// ~/.commonly, where people keep commands of their own.
const AGENT_HOMES = [
  'workspaces', 'claude-homes', 'codex-homes', 'codex-private-homes', 'opencode-homes', 'pi-homes', 'dsh-homes', 'hermes',
];
const MAX_LINKS = 40;

const onWindows = process.platform === 'win32';
const foldCase = (file) => (onWindows ? file.toLowerCase() : file);

const holds = (folder, file) => {
  const outer = foldCase(folder);
  const inner = foldCase(file);
  return inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
};

// The disk's own path of a file that may not exist yet: its nearest existing
// folder resolved, the rest appended.
const realOf = (file) => {
  const rest = [];
  let current = path.resolve(file);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(file);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
};

const partsOf = (file) => file.split(onWindows ? /[\\/]+/ : /\/+/).filter(Boolean);

/**
 * Every place the system passes on its way to `file`: each folder, and each
 * link before it is followed. Null when the links don't end, or a place can't
 * be read: this process couldn't start anything there either.
 */
const placesOf = (given) => {
  // Windows takes `..` off the text; elsewhere it leaves the folder a link led to.
  const file = onWindows ? path.normalize(given) : given;
  let at = path.parse(file).root;
  let left = partsOf(file.slice(at.length));
  let links = 0;
  const places = [at];
  while (left.length) {
    const part = left.shift();
    if (part === '..') at = path.dirname(at);
    else if (part !== '.') {
      const next = path.join(at, part);
      let target = null;
      try {
        if (fs.lstatSync(next).isSymbolicLink()) target = fs.readlinkSync(next);
        // The disk's own spelling, for a volume that folds case.
        else at = fs.realpathSync.native(next);
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
        at = next;
      }
      if (target !== null) {
        links += 1;
        if (links > MAX_LINKS) return null;
        places.push(next);
        const { root } = path.parse(target);
        if (root) at = path.resolve(at, root);
        left = [...partsOf(target.slice(root.length)), ...left];
      }
    }
    places.push(at);
  }
  return places;
};

// ── The folders agents can change ───────────────────────────────────────────

const fromHome = (file) => (file === '~' || file.startsWith('~/') ? path.join(homedir(), file.slice(1)) : file);

/** What one agent works in: its folder, and any other its sandbox lets it write to. */
const foldersOf = ({ workspacePath, environment } = {}) => {
  const more = environment?.sandbox?.filesystem?.['write-outside'];
  return [workspacePath, environment?.workspace?.path, ...(Array.isArray(more) ? more : [])]
    .filter((file) => typeof file === 'string' && file)
    .map(fromHome)
    .filter((file) => path.isAbsolute(file));
};

// Read here rather than through commands/agent.js, which loads the adapters
// that load this file. Only the folders are taken from a record.
const savedAgentFolders = () => {
  const dir = path.join(homedir(), '.commonly', 'tokens');
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      return foldersOf(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) || {});
    } catch {
      return [];
    }
  });
};

const sharedFolders = () => {
  const stateHome = process.env.XDG_STATE_HOME;
  return [
    path.join(tmpdir(), 'commonly-agents'),
    ...AGENT_HOMES.map((name) => path.join(homedir(), '.commonly', name)),
    path.join(stateHome && path.isAbsolute(stateHome) ? stateHome : path.join(homedir(), '.local', 'state'), 'commonly'),
  ];
};

// The folders of the agent this process runs, which count whatever they hold.
const ownFolders = new Set();
// As of the last leaveOutAgentFolders, which every check below goes by.
let agentFolders = [];
// PATH before anything was taken off it, to say where a tool was found.
let givenPath = null;
// Windows reads the current folder before PATH unless this is set. Node and
// cmd.exe go by it, and Claude Code sets it for itself as well.
const PATH_ONLY = 'NoDefaultCurrentDirectoryInExePath';
let pathOnlyIsOurs = false;

/** On Windows, has every program the CLI starts by name come from PATH alone. Called once as the CLI starts. */
export const searchPathOnly = () => {
  if (!onWindows || PATH_ONLY in process.env) return;
  process.env[PATH_ONLY] = '1';
  pathOnlyIsOurs = true;
};

/** The agent folder a path passes through, or null. */
const folderHolding = (file) => {
  if (!agentFolders.length) return null;
  const places = placesOf(file);
  if (!places) return null;
  return agentFolders.find((folder) => places.some((place) => holds(folder, place))) || null;
};

// ── PATH ────────────────────────────────────────────────────────────────────

const pathKey = (env) => Object.keys(env).find((key) => key.toUpperCase() === 'PATH');

const isToolFolder = (entry) => {
  // Windows allows quotes around an entry.
  const folder = onWindows ? entry.trim().replace(/^"(.*)"$/, '$1') : entry;
  return Boolean(folder) && path.isAbsolute(folder) && placesOf(folder) !== null && !folderHolding(folder);
};

// For a PATH with nothing left on it: an empty one means the current folder.
const systemPath = () => (onWindows
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  : ['/usr/bin', '/bin'].join(path.delimiter));

/**
 * Takes the folders agents can change off this process's PATH: those of every
 * agent saved on this computer, those the CLI makes for its agents, and those
 * of `agent`, the one this process runs. Called again before each turn. An
 * unset PATH stays unset. On Windows the current folder isn't searched either.
 *
 * A folder that holds the whole home folder, where most tools people install
 * for themselves are, counts only for the agent that works in it.
 */
export const leaveOutAgentFolders = (agent = {}) => {
  foldersOf(agent).forEach((folder) => ownFolders.add(folder));
  const home = realOf(homedir());
  agentFolders = [...new Set([
    ...[...ownFolders].map(realOf),
    ...savedAgentFolders().map(realOf).filter((folder) => !holds(folder, home)),
    ...sharedFolders().map(realOf),
  ])];
  searchPathOnly();
  const key = pathKey(process.env);
  if (!key) return;
  if (givenPath === null) givenPath = process.env[key];
  const kept = process.env[key].split(path.delimiter).filter(isToolFolder);
  process.env[key] = kept.length ? kept.join(path.delimiter) : systemPath();
};

/** `env` for an agent's own tool, whose commands may name a program in the current folder on Windows. */
export const withCurrentFolder = (env) => {
  if (!pathOnlyIsOurs) return env;
  const { [PATH_ONLY]: _ours, ...rest } = env;
  return rest;
};

/**
 * `env` as it was before anything was taken off it, for an agent the daemon
 * starts: that process takes the folders off itself, and can then say where it
 * found a tool.
 */
export const withGivenPath = (env) => {
  const key = pathKey(env);
  return withCurrentFolder(givenPath === null || !key ? env : { ...env, [key]: givenPath });
};

/** `withHomeBin`, unless ~/.local/bin is itself in a folder an agent can change. */
export const withHomeToolBin = (input) => (folderHolding(path.join(homedir(), '.local', 'bin'))
  ? { ...(input || process.env) }
  : withHomeBin(input));

// Whether an entry leads into `own`, the folder this agent works in, and
// through no other agent's folder on the way. A folder around `own` counts only
// for what is beside it.
const isProjectFolder = (entry, own) => {
  const places = path.isAbsolute(entry) ? placesOf(entry) : null;
  if (!places?.some((place) => holds(own, place))) return false;
  return places.every((place) => !agentFolders.some((folder) => holds(folder, place)
    && !(holds(folder, own) && (holds(own, place) || holds(place, own)))));
};

/**
 * `current` with the entries that lead into `workspace` back where they were,
 * for the shell an agent runs its own commands in (F878): a project's Python
 * environment or `node_modules/.bin`. Only for commands inside the agent's
 * sandbox. The CLI and the tools it starts keep `current`. Null when no entry
 * comes back.
 */
export const projectShellPath = (current, workspace) => {
  if (givenPath === null || !workspace) return null;
  const own = realOf(workspace);
  const entries = String(current || '').split(path.delimiter).filter(Boolean);
  let at = 0;
  let back = false;
  for (const entry of givenPath.split(path.delimiter)) {
    if (isToolFolder(entry)) {
      const found = entries.indexOf(entry, at);
      if (found !== -1) at = found + 1;
    } else if (isProjectFolder(entry, own)) {
      entries.splice(at, 0, entry);
      at += 1;
      back = true;
    }
  }
  return back ? entries.join(path.delimiter) : null;
};

/** The entries taken off PATH, once each. With a `workspace`, without those its agent's own shell has back. */
export const pathEntriesLeftOut = (workspace = null) => {
  if (givenPath === null) return [];
  const own = workspace ? realOf(workspace) : null;
  return [...new Set(givenPath.split(path.delimiter))]
    .filter((entry) => !isToolFolder(entry) && !(own && isProjectFolder(entry, own)));
};

/** Those entries as one line for the computer's own log, or null: it names paths, so it never goes to a pod. */
export const leftOutLine = (workspace = null) => {
  const entries = pathEntriesLeftOut(workspace);
  if (!entries.length) return null;
  return `PATH entries this agent runs without: ${entries.map((entry) => entry || '(an empty entry)').join(', ')}. `
    + 'Empty and relative entries, folders that can\'t be read and folders an agent on this computer can change are left out.';
};

// ── One tool ────────────────────────────────────────────────────────────────

/** The files that start `tool` on this PATH, the one found first in front; none when it isn't there. */
const locate = (tool, pathValue) => {
  if (!onWindows) {
    const found = resolveOnPath(tool, pathValue);
    return found ? [found] : [];
  }
  const { source, command, args = [] } = resolveWindowsCommandWithReason(tool, { env: { Path: pathValue } });
  return [source, command, ...args].filter((file) => typeof file === 'string' && path.isAbsolute(file));
};

/**
 * Why `tool` can't be started on this computer although it is installed:
 * `{ tool, file, folder, linked, home }`, with `folder` the agent folder it is
 * in, `linked` when a link leads there, and `home` when that folder holds the
 * whole home folder. Null when it can be started, and when it isn't installed.
 */
export const toolTrouble = (tool, env = process.env) => {
  if (!CHECKED_TOOLS.has(tool)) return null;
  const own = env[pathKey(env)] ?? '';
  let files = locate(tool, tool === 'claude' ? withHomeToolBin({ PATH: own }).PATH : own);
  if (!files.length && givenPath !== null) {
    // A relative entry was read in the agent's own folder.
    const given = givenPath.split(path.delimiter)
      .flatMap((entry) => (path.isAbsolute(entry) ? [entry] : [...ownFolders].map((folder) => path.join(folder, entry))))
      .join(path.delimiter);
    files = locate(tool, tool === 'claude' ? withHomeBin({ PATH: given }).PATH : given);
  }
  const folder = files.map(folderHolding).find(Boolean);
  if (!folder) return null;
  return {
    tool,
    file: files[0],
    folder,
    linked: !holds(folder, realOf(path.dirname(files[0]))),
    home: holds(folder, realOf(homedir())),
  };
};

/** That trouble as one line for the computer's own terminal or log: it names paths, so it never goes to a pod. */
export const toolTroubleLine = ({ tool, file, folder, linked, home }) => {
  const label = toolLabel(tool);
  if (home) {
    return `This agent is set to work in ${folder}, which holds your whole home folder, and ${label} (${file}) is in there too, `
      + 'so it isn\'t started. Give the agent a project folder instead, then start it again.';
  }
  const command = harnessUpdateCommand(tool);
  return `${label} (${file}) ${linked ? 'is a link into' : 'is in'} ${folder}, a folder an agent on this computer can change, `
    + `so it isn't started from there. Install it somewhere else${command ? ` (${command})` : ''}, then start this agent again.`;
};

/** The failure a turn ends with instead of starting that tool. */
export const toolTroubleError = (trouble) => Object.assign(
  new Error(toolTroubleLine(trouble)),
  { code: TOOL_FOLDER_CODE, homeFolder: trouble.home },
);

/**
 * An adapter whose tool is looked at each time before it is asked for its
 * version or started. A tool with trouble reads as not installed, and a turn
 * fails with `toolTroubleError`.
 */
export const withToolCheck = (adapter) => {
  const unlessTrouble = (method) => async (...args) => {
    leaveOutAgentFolders();
    return toolTrouble(adapter.name) ? null : adapter[method](...args);
  };
  // Not a spread: an adapter's getters are read each time (requiresModel).
  const checked = Object.defineProperties({}, Object.getOwnPropertyDescriptors(adapter));
  for (const method of ['detect', 'inventory', 'startNotice', 'versionShortfall', 'restoresProjectPath']) {
    if (typeof adapter[method] === 'function') checked[method] = unlessTrouble(method);
  }
  checked.spawn = async (prompt, ctx) => {
    leaveOutAgentFolders({ workspacePath: ctx?.cwd, environment: ctx?.environment });
    const trouble = toolTrouble(adapter.name, ctx?.env || process.env);
    if (trouble) throw toolTroubleError(trouble);
    return adapter.spawn(prompt, ctx);
  };
  return checked;
};

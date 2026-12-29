import {
  constants as fsConstants, lstatSync, mkdirSync, realpathSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import {
  dirname, isAbsolute, join, relative, resolve as pathResolve, sep,
} from 'node:path';
import { effectiveSandboxTrust } from './environment.js';
import { resolveProviderKeyFile } from './provider-proxy.js';
import { claudeJailBinaryFolders } from './adapters/claude.js';
import { resolveOriginalHooksPath } from './commit-attribution.js';
import { publicClaudeStateRoot } from './sandbox/seatbelt.js';
import { fileIdentity } from './sandbox/bind-fd.js';

/**
 * A Claude Code or Codex agent's own API key, kept in a file (F784).
 *
 * The daemon starts at boot with a clean environment, and `daemon install`
 * carries no key for these two adapters: one machine-wide ANTHROPIC_API_KEY
 * would put every Claude agent on this computer on that key, and an agent on a
 * key answers the people in its pod, not only its owner (F700). So a team
 * agent on a key ran only from a shell that had the key, and stopped with it.
 *
 * The agent's local record names its key file (`apiKeyFile`), saved by
 * `agent run --key-file` or `agent config --key-file`. Each `agent run`, the
 * daemon's included, reads it at start into its own process, under the name
 * the adapter already reads, so the key reaches that agent and none of the
 * computer's others, and every existing key path (the turn credential, the
 * account guard, a confined seat's proxy) works unchanged.
 *
 * The path lives on the record, not in the environment spec: it is host-local
 * like `provider.keyFile`, but an environment the server never declared is
 * what gives a seat the default sandbox, and every record write already
 * carries the record's other fields along.
 */

/** The variable each adapter already reads its API key from. */
export const SEAT_KEY_ENV = Object.freeze({ claude: 'ANTHROPIC_API_KEY', codex: 'CODEX_API_KEY' });

/**
 * Tokens that would win over the key in that adapter, so the seat's process
 * drops them: with both set, a Linux workspace Claude seat runs on
 * CLAUDE_CODE_OAUTH_TOKEN, an unconfined `claude -p` sends ANTHROPIC_AUTH_TOKEN
 * before ANTHROPIC_API_KEY, and Codex counts CODEX_ACCESS_TOKEN as a login.
 */
const LOGIN_ENVS = Object.freeze({
  claude: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['CODEX_ACCESS_TOKEN'],
});

const LABEL = 'The key file';

// Where an adapter with no provider block gets its key instead.
const OWN_KEY = Object.freeze({
  hermes: 'a Hermes agent takes no provider block; set OPENROUTER_API_KEY where it runs',
  acp: 'an ACP agent takes no provider block, and signs in or reads its key on its own where it runs',
});

/** Why this adapter can't take a key file, or null when it can. */
export const keyFileRefusal = (adapterName) => (SEAT_KEY_ENV[adapterName] ? null
  : `--key-file is for Claude Code and Codex agents; ${OWN_KEY[adapterName]
    || `a ${adapterName || 'other'} agent reads its key from provider.keyFile in its environment file`}`);

/** An absolute path for a `--key-file` the person typed, relative to where they typed it. */
export const keyFileArgument = (value, cwd = process.cwd()) => pathResolve(cwd, String(value));

/**
 * The record with a `--key-file` choice applied: a path sets it, `false`
 * (`--no-key-file`) removes it, and no flag leaves the record as it was, so
 * a daemon-started run, which passes no flag, keeps the saved choice.
 */
export const withKeyFileChoice = (record, choice) => {
  if (choice === undefined || !record) return record;
  const { apiKeyFile: _previous, ...rest } = record;
  if (choice === false) return 'apiKeyFile' in record ? rest : record;
  return record.apiKeyFile === choice ? record : { ...rest, apiKeyFile: choice };
};

/** Where a seat with no workspace works: every agent's scratch folder sits under it. */
export const seatScratchRoot = () => join(tmpdir(), 'commonly-agents');

// The shared checks speak of a provider key file; this is the agent's own.
const renamed = (error) => new Error(String(error?.message || error).trim()
  .replace(/^provider key file is unavailable/, `${LABEL} can't be read`)
  .replace(/^provider key path could not be resolved/, `${LABEL}'s path could not be resolved`)
  .replace(/^provider\.keyFile/, LABEL)
  .replace(/outside the workspace$/, 'outside the folder the agent works in'));

const expandHome = (entry) => {
  if (entry === '~') return homedir();
  return entry.startsWith('~/') ? join(homedir(), entry.slice(2)) : entry;
};

/**
 * What a confined Claude seat's sandbox reads beyond the platform baseline, or
 * null when this seat isn't confined that way. Claude confines public and
 * workspace seats alike (adapters/claude.js isConfinedTrust), on Seatbelt or
 * bwrap, and either jail reads the seat's declared read-outside and
 * write-outside, and its own folder under ~/.commonly/claude-homes. The whole
 * claude-homes folder is named, so no agent name is needed to find the seat's.
 * The shared check reads bwrap's binds on Linux but only Seatbelt's baseline on
 * macOS, so the declared folders are named here for both. On Linux the jail
 * also binds the folders its binaries run from (claudeJailBinaryFolders), so
 * a key beside `claude` or `node` would be readable there too, and the hooks
 * folder git runs in the seat's workspace, which a global core.hooksPath can
 * put anywhere.
 */
export const confinedClaudeReads = (adapterName, environment, {
  platform = process.platform, binaryFolders = claudeJailBinaryFolders, workspacePath = null,
  hooksFolder = (cwd) => resolveOriginalHooksPath(cwd, process.env),
} = {}) => {
  if (adapterName !== 'claude') return null;
  const trust = effectiveSandboxTrust(environment?.sandbox?.trust);
  if (trust !== 'public' && trust !== 'workspace') return null;
  const filesystem = environment?.sandbox?.filesystem || {};
  const declared = ['read-outside', 'write-outside']
    .flatMap((key) => (Array.isArray(filesystem[key]) ? filesystem[key] : []))
    .filter((entry) => typeof entry === 'string')
    .map(expandHome)
    .filter((entry) => isAbsolute(entry));
  const linux = platform === 'linux'
    ? [...binaryFolders(), workspacePath ? hooksFolder(workspacePath) : null].filter((entry) => typeof entry === 'string' && isAbsolute(entry))
    : [];
  return [dirname(publicClaudeStateRoot('seat')), ...declared, ...linux];
};

/**
 * The git hooks folder a confined Claude turn is about to bind, when the
 * seat's key file is inside it; null when it isn't, or when this seat's turns
 * bind no hooks folder. On Linux the jail binds, read-only, the hooks folder
 * git resolves for the turn's working folder, each turn. The startup check
 * reads that folder for the workspace once, but a seat with no workspace works
 * in a scratch folder its own shell can `git init`, and a turn can set that
 * repository's core.hooksPath to the key's folder; an operator can change a
 * global core.hooksPath at any time. So each turn checks the folder it binds.
 * On macOS the jail runs only the hooks that are executable, and the key file
 * is mode 0600, so none of this applies there. A folder that can't be resolved
 * is compared as given.
 */
export const keyInsideTurnHooks = (args) => {
  const { folder, holdsKey } = checkTurnHooks(args);
  return holdsKey ? folder : null;
};

/**
 * The check above, with the folder it compared: `folder` is the hooks folder
 * this turn's jail binds, resolved once to its real path (or as given, when it
 * can't be resolved), null when the turn binds none; `holdsKey` says whether the
 * seat's key file is inside it. `agent run` hands the same `folder` to the
 * adapter, which mounts exactly that folder (F793): a link on the hooks path
 * retargeted after this check can't move the mount onto the key's folder.
 * `identity` is that folder's device and inode, so a different folder put at
 * the same path afterwards is refused; absent when it couldn't be read.
 */
export const checkTurnHooks = ({
  keyFile, adapterName, environment, hooksPath, platform = process.platform, realpath = realpathSync,
}) => {
  if (typeof hooksPath !== 'string' || !isAbsolute(hooksPath)) return { folder: null, holdsKey: false };
  if (platform !== 'linux' || !confinedClaudeReads(adapterName, environment, { platform, binaryFolders: () => [] })) {
    return { folder: null, holdsKey: false };
  }
  let folder = hooksPath;
  try {
    folder = realpath(hooksPath);
  } catch {
    // Compared as given.
  }
  let identity;
  try {
    // lstat: a link put at the resolved path is not the folder compared.
    identity = fileIdentity(lstatSync(folder, { bigint: true }));
  } catch {
    // Gone since git named it; the adapter refuses whatever is there later.
  }
  if (!keyFile) return { folder, identity, holdsKey: false };
  const inside = relative(folder, keyFile);
  const outside = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  return { folder, identity, holdsKey: !outside };
};

/**
 * What a turn whose hooks folder holds the key is acked with: a setup fault,
 * never retried. Kept with the pod line it is told with (turn-failure-notice
 * can't import this file: the Claude adapter this file reads imports it).
 */
export { KEY_IN_HOOKS_REASON } from './turn-failure-notice.js';

/**
 * The key file's real path, after the checks a provider key file gets: an
 * absolute path to a regular file with mode 0600 and one link, outside what
 * the agent's sandbox can read, and outside both folders its turns can work
 * in (its workspace, and the scratch folders, where a workspace agent's
 * public turns run). Reads nothing.
 */
export const resolveSeatKeyFile = async ({
  keyFile, adapterName, environment, workspacePath, platform = process.platform, resolve = resolveProviderKeyFile,
  scratchRoot = seatScratchRoot(),
}) => {
  // Windows reports every file as mode 0666 or 0444, so the 0600 check can
  // never pass there; say so rather than ask for a mode that can't be set.
  if (platform === 'win32') {
    throw new Error(`${LABEL} can't be checked on Windows, which has no file modes. Set `
      + `${SEAT_KEY_ENV[adapterName] || 'the key'} in the shell you start the agent from instead`);
  }
  if (typeof keyFile !== 'string' || !isAbsolute(keyFile)) throw new Error(`${LABEL} must be an absolute path`);
  if (/[\r\n]/.test(keyFile)) throw new Error(`${LABEL}'s path must be one line`);
  // The shared check resolves each folder's real path, so it has to exist;
  // `agent run` creates it anyway before the first turn.
  mkdirSync(scratchRoot, { recursive: true });
  const seatReads = confinedClaudeReads(adapterName, environment, { platform, workspacePath });
  const sandbox = seatReads ? { sandboxed: true, seatDirectories: seatReads } : {};
  try {
    let real = null;
    for (const folder of [workspacePath, scratchRoot].filter(Boolean)) {
      // eslint-disable-next-line no-await-in-loop -- two folders at most
      real = await resolve({ keyFile }, folder, '', { environment, platform, ...sandbox });
    }
    return real;
  } catch (error) {
    throw renamed(error);
  }
};

const readKey = async (keyFile) => {
  const handle = await open(keyFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  try {
    const details = await handle.stat();
    if (!details.isFile() || (details.mode & 0o777) !== 0o600 || details.nlink !== 1) {
      throw new Error(`${LABEL} changed after it was checked; it must stay a regular mode-0600 file with one link`);
    }
    const key = (await handle.readFile()).toString('utf8').trim();
    if (!key) throw new Error(`${LABEL} ${keyFile} is empty`);
    if (/[\r\n]/.test(key)) throw new Error(`${LABEL} ${keyFile} must hold one key on one line`);
    return key;
  } finally {
    await handle.close();
  }
};

/**
 * Put the agent's key in `env` (its own process), under the adapter's name for
 * it, and drop the login tokens that would win over it. Returns what was
 * loaded, or null when no key file is set; `ignored` marks one this adapter
 * doesn't use. Throws when the file fails a check, with a message that names
 * the path but never the key.
 */
export const applySeatKeyFile = async ({
  adapterName, keyFile, environment, workspacePath, env = process.env, platform = process.platform, scratchRoot,
}) => {
  if (!keyFile) return null;
  const envName = SEAT_KEY_ENV[adapterName];
  if (!envName) return { ignored: true, keyFile };
  const real = await resolveSeatKeyFile({
    keyFile, adapterName, environment, workspacePath, platform, ...(scratchRoot ? { scratchRoot } : {}),
  });
  const key = await readKey(real);
  env[envName] = key;
  const dropped = [];
  for (const name of LOGIN_ENVS[adapterName]) {
    if (env[name] !== undefined) {
      delete env[name];
      dropped.push(name);
    }
  }
  return { keyFile: real, envName, dropped };
};

/**
 * What `agent attach --key-file` saves and says. The agent is attached by the
 * time this runs, so a file that fails its check is left off the record with
 * the reason, never a lost agent. It checks into a throwaway env: this process
 * isn't the agent's. Neither the fields nor the line hold the key.
 */
export const attachKeyFile = async ({
  adapterName, keyFile, environment, workspacePath, agentName, cli = 'commonly', platform = process.platform,
  scratchRoot,
}) => {
  try {
    await applySeatKeyFile({
      adapterName, keyFile, environment, workspacePath, env: {}, platform, ...(scratchRoot ? { scratchRoot } : {}),
    });
    return { saved: true, fields: { apiKeyFile: keyFile }, line: `✓ Runs on the API key in ${keyFile}` };
  } catch (error) {
    // On Windows no key file passes, so there's nothing to fix and rerun.
    const next = platform === 'win32'
      ? 'The agent runs on your own login'
      : `The agent runs on your own login until you fix it and run: ${cli} agent config ${agentName} --key-file ${keyFile}`;
    return { saved: false, fields: {}, line: `! The key file was not saved: ${error.message}. ${next}` };
  }
};

/**
 * The line `agent run` logs once a key file is loaded. It names the file, never
 * the key. `environment` is the seat's: a public Codex seat always runs on the
 * key, through the proxy, so it gets no caveat.
 */
export const seatKeyFileLine = ({
  keyFile, envName, dropped = [], ignored = false,
}, adapterName, { environment } = {}) => {
  if (ignored) {
    return `the saved key file ${keyFile} is not used: only Claude Code and Codex agents read one, `
      + `and this agent runs ${adapterName}`;
  }
  const without = dropped.length ? `, and ${dropped.join(' and ')} ${dropped.length > 1 ? 'are' : 'is'} left out` : '';
  const loaded = `the API key in ${keyFile} is loaded as ${envName}, in this agent's process only${without}`;
  // The account guard reads each turn's real credential, so the line doesn't
  // promise the key wins. On a personal ChatGPT plan the key does win, but
  // Codex keeps a sign-in over it when one could fetch a managed policy or is
  // forced (adapters/codex.js codexEnvKeyWins, storedLoginMayFetchBundle).
  const publicSeat = effectiveSandboxTrust(environment?.sandbox?.trust) === 'public';
  const codexNote = adapterName === 'codex' && !publicSeat
    ? '. Codex still uses a sign-in over it when this computer has a Codex managed policy, when a Codex '
      + 'config requires a sign-in, or when the ChatGPT login here is on a Business, Enterprise or Edu plan '
      + 'or kept in the system keyring'
    : '';
  return `${loaded}${codexNote}. Each turn checks what it runs on, and one on your own login `
    + 'takes requests only from you';
};

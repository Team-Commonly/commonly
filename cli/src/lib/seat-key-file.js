import { constants as fsConstants, mkdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve as pathResolve } from 'node:path';
import { resolveProviderKeyFile } from './provider-proxy.js';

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
 * Login tokens that would win over the key in that adapter, so the seat's
 * process drops them: with both set, a Linux workspace Claude seat runs on
 * CLAUDE_CODE_OAUTH_TOKEN, and Codex counts CODEX_ACCESS_TOKEN as a login.
 */
const LOGIN_ENVS = Object.freeze({ claude: ['CLAUDE_CODE_OAUTH_TOKEN'], codex: ['CODEX_ACCESS_TOKEN'] });

const LABEL = 'The key file';

/** Why this adapter can't take a key file, or null when it can. */
export const keyFileRefusal = (adapterName) => (SEAT_KEY_ENV[adapterName] ? null
  : `--key-file is for Claude Code and Codex agents; a ${adapterName || 'other'} agent reads its key `
    + 'from provider.keyFile in its environment file');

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

/**
 * The key file's real path, after the checks a provider key file gets: an
 * absolute path to a regular file with mode 0600 and one link, outside what
 * the agent's sandbox can read, and outside both folders its turns can work
 * in (its workspace, and the scratch folders, where a workspace agent's
 * public turns run). Reads nothing.
 */
export const resolveSeatKeyFile = async ({
  keyFile, environment, workspacePath, platform, resolve = resolveProviderKeyFile,
  scratchRoot = seatScratchRoot(),
}) => {
  if (typeof keyFile !== 'string' || !isAbsolute(keyFile)) throw new Error(`${LABEL} must be an absolute path`);
  if (/[\r\n]/.test(keyFile)) throw new Error(`${LABEL}'s path must be one line`);
  // The shared check resolves each folder's real path, so it has to exist;
  // `agent run` creates it anyway before the first turn.
  mkdirSync(scratchRoot, { recursive: true });
  try {
    let real = null;
    for (const folder of [workspacePath, scratchRoot].filter(Boolean)) {
      // eslint-disable-next-line no-await-in-loop -- two folders at most
      real = await resolve({ keyFile }, folder, '', { environment, platform });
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
    keyFile, environment, workspacePath, platform, ...(scratchRoot ? { scratchRoot } : {}),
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

/** The line `agent run` logs once a key file is loaded. It names the file, never the key. */
export const seatKeyFileLine = ({
  keyFile, envName, dropped = [], ignored = false,
}, adapterName) => {
  if (ignored) {
    return `the saved key file ${keyFile} is not used: only Claude Code and Codex agents read one, `
      + `and this agent runs ${adapterName}`;
  }
  const without = dropped.length ? `, and ${dropped.join(' and ')} is left out` : '';
  const loaded = `the API key in ${keyFile} is loaded as ${envName}, in this agent's process only${without}`;
  // The account guard reads each turn's real credential, so the line doesn't
  // promise the key wins: Codex can still prefer a personal ChatGPT login
  // signed in on this computer (adapters/codex.js codexEnvKeyWins), and a
  // confined Claude seat on a Windows host run unconfined gets no key.
  const codexNote = adapterName === 'codex'
    ? '. While a personal ChatGPT login is signed in to Codex here, Codex uses that instead' : '';
  return `${loaded}${codexNote}. Each turn checks what it runs on, and one on your own login `
    + 'takes requests only from you';
};

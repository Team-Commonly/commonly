import { claudeRuntimeInventory } from '../native-runtime-inventory.js';
import { observeSpawn, controlsFromArguments } from '../runtime-observation.js';
import {
  firstOutputWindowMs, killStallSurvivors, physicalPath, spawnStalledError, STALL_KILL_GRACE_MS, watchFirstOutput,
} from '../first-output-watchdog.js';
import {
  descendantsOf, killProcessTree, readProcessTable, spawnInOwnGroup, wantsOwnProcessGroup,
} from '@commonlyai/seats/process-group';
import { describeTurnReap, markTurn, turnReapEnabled } from '@commonlyai/seats/turn-processes';
/**
 * claude adapter — wraps the local `claude` CLI as a Commonly agent.
 *
 * Contract: ADR-005 §Adapter pattern.
 *
 * Memory preamble: the adapter prepends the kernel's long-term memory context
 * on every turn. A fresh underlying session additionally receives the
 * read-first and durable-state-at-boundary cues (§Memory bridge).
 *
 * Environment (ADR-008 Phase 1): if ctx.environment is present, the adapter
 * symlinks declared Claude skills into `<cwd>/.claude/skills/`, writes an MCP
 * config file into a mode-0700 per-spawn temp directory outside the workspace
 * when `mcp` is declared, and wraps the argv with bwrap when
 * `sandbox.mode === 'bwrap'`. The spawn binary becomes `bwrap` in that case —
 * claude moves to the inner argv.
 * A public `workspace` / `read-only` sandbox maps to an outer deny-default
 * Seatbelt profile on macOS. Claude gets an isolated HOME, a credential-starved
 * child environment, and an explicit tool allow/deny policy; Claude and every
 * declared MCP child inherit the same kernel filesystem boundary.
 * When ctx.environment is absent, behaviour is identical to pre-ADR-008.
 *
 * Session continuity (IMPORTANT — the two claude flags are not interchangeable):
 *   - First turn (no persisted id): mint a UUID and pass `--session-id <uuid>`.
 *     claude treats `--session-id` as "CREATE a session with this exact UUID"
 *     and rejects with "Session ID ... is already in use" if the UUID was
 *     already used.
 *   - Subsequent turns (persisted id present): pass `--resume <uuid>` instead.
 *     `--resume` means "continue this existing session."
 *   The wrapper persists the UUID so the SAME id is used across turns — this
 *   adapter just picks the right flag for it.
 *
 * Purity (§Load-bearing invariants #1): input = argv + env + prompt;
 * output = text + session id. No direct network, no direct CAP calls.
 *
 * Test seam: `ctx._spawnImpl` is the sanctioned way for any adapter in this
 * codebase to swap `child_process.spawn` out for a mock. Unit tests pass a
 * fake that returns an EventEmitter; production never sets `_spawnImpl` so
 * the default `childSpawn` is used. Future adapters should follow the same
 * convention rather than inventing their own seam.
 *
 * Timeout caveat: we SIGTERM at `timeoutMs` and wait for `close`. If claude
 * ignores SIGTERM the promise never resolves — the run loop stalls silently.
 * SIGKILL escalation is a post-v1 concern (ADR-005 §Spawning semantics).
 */

import { requireSeatModel, seatModelRequired } from './seat-model.js';
import { buildReplyReceipt, claudeRunStats, REPLY_RECEIPT_ENV } from '../reply-receipt.js';
import { claudeTurnUsage } from '../turn-usage.js';
import { spawn as childSpawn, spawnSync } from 'child_process';
import {
  createHash, randomBytes, randomUUID, timingSafeEqual,
} from 'crypto';
import {
  accessSync, constants, readdirSync, realpathSync,
} from 'fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'fs/promises';
import { createServer } from 'net';
import { homedir, tmpdir } from 'os';
import { dirname, isAbsolute, join } from 'path';

import {
  isLegacySandboxTrust,
  mountSkills,
  normalizeSandboxTrust,
} from '../environment.js';
import { detectBwrap, wrapArgvWithBwrap } from '../sandbox/bwrap.js';
import { refuseWorkspaceHoldingTurnDirs } from '../sandbox/turn-dir.js';
import { holdWorkspaceRealpath, workspacePinDir } from '../sandbox/workspace-pin.js';
import { closeHeldPaths, openHeldPath } from '../sandbox/bind-fd.js';
import { PUBLIC_SANDBOX_MODES, resolvePublicSandboxMode } from '../sandbox/mode.js';
import { UNSANDBOXED_FLAG } from '../sandbox/host-check.js';
import { projectShellPath, withHomeToolBin } from '../tool-path.js';
import {
  GUEST_CLAUDE, GUEST_HOME, GUEST_MCP_CONFIG, buildMicrovmRunArgs, checkMicrovmAttach, guestClaudeEnv,
  microvmSeatHome, msbHostEnv, prepareMicrovmHost, probeWhp, startMicrovmTurn, writeMicrovmTurn,
} from '../sandbox/microsandbox.js';
import {
  HOST_READ_DOT_ALLOW,
  publicClaudeStateRoot,
  resolveHostReadDirectories,
  wrapArgvWithSeatbelt,
} from '../sandbox/seatbelt.js';
import {
  CREDENTIAL_FILE_VAR, CREDENTIAL_KEY, armCredentialRelease, restoreCredentialFile, writeCredentialFile,
} from '../credential-file.js';
import { MCP_READY_FILE_ENV, commonlyMcpReadyFile } from '../mcp-ready.js';
import { supportedGitHooks } from '../commit-attribution.js';
import {
  resolveRealGit, WORKSPACE_GIT_SERVER, workspaceGitAttachment, workspaceGitEnabled,
} from '../workspace-git.js';
import { deliverSeatCredential, withholdRuntimeCredential } from '../mcp-credential-delivery.js';
import {
  mcpHomeDir, prepareMcpSpawn, PUBLIC_MCP_UNAVAILABLE_CODE, publicMcpUnavailableError, selectedMcpVersionDir,
  selectedMcpWithholdsTools,
} from '../mcp-home.js';
import { BACKGROUND_PROCESS_CUE, buildMemoryPreamble, ROW_SLICING_CUE } from '../memory-bridge.js';
import { claudeConfigDirFor, claudeContextTokens, claudeTranscriptPath } from '../session-recycle.js';
import { skillsAsText } from '../skill-prompt.js';
import { adapterFailure, redactKnownCredentials, spawnCredentials } from '../upstream-refusal.js';
import { PUBLIC_WITHHELD_TOOLS, publicSeatWithheldTools } from '../public-withheld-tools.js';
import { isShippedCommonlyMcpCommand } from '../declared-mcp-guard.js';
import { describeMcpCommand } from '../mcp-server-version.js';
import { isAnswerableToolError, PUBLIC_MCP_NOT_READY_CODE, PUBLIC_TOOL_FAILED_CODE } from '../public-tool-error.js';
import { resolveLaunch, resolveMcpCommand, resolveWindowsCommandWithReason } from '../windows-command.js';
import { startProviderProxy } from '../provider-proxy.js';
import { isNativeWindows, sendPrompt, writeInstructionsFile } from '../windows-long-prompt.js';
import { CLI } from '../cli-hint.js';

// See codex.js for the rationale on bumping the default + env override.
// Keeping both adapters in lockstep so any wrapper agent runtime has the
// same timeout posture regardless of which CLI is underneath.
const DEFAULT_TIMEOUT_MS = (() => {
  const fallback = 15 * 60 * 1000;
  const raw = process.env.COMMONLY_AGENT_RUN_TIMEOUT_MS;
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
})();

const buildPrompt = buildMemoryPreamble;

// The working habits a private claude seat is taught on a fresh session
// (TASK-545). Parallel reads live here because the cue names this CLI's Agent
// tool; codex is passed row slicing and the background-process cue. A public
// seat is passed none: its argv allows Read and the MCP under dontAsk, so it
// has no subagent to spawn or shell to background from, and it answers
// strangers rather than working board rows.
const PARALLEL_READS_CUE = 'Parallel reads: when a row needs several files or sources read, '
  + 'use the Agent tool. Spawn read-only subagents in parallel, brief each one with the files '
  + 'to read and the question to answer, and keep only their conclusions.';
const WORK_CUES = [PARALLEL_READS_CUE, ROW_SLICING_CUE, BACKGROUND_PROCESS_CUE];
const RUNTIME_CREDENTIAL_PLACEHOLDER = '${COMMONLY_AGENT_TOKEN}';

// A workspace seat's sandbox.filesystem.read-outside, with `~` expanded the way
// bwrap.js expands it. resolveHostReadDirectories refuses anything still
// relative, naming the entry, before the turn spawns.
const workspaceReadOutside = (env) => {
  const declared = env?.sandbox?.filesystem?.['read-outside'];
  if (!Array.isArray(declared)) return [];
  return declared.map((p) => {
    if (p === '~') return homedir();
    return typeof p === 'string' && p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
  });
};

const QUOTE_SHELL_ARGUMENT = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

// The helper takes the token from one of two places. With a socket path and a
// key file as its second and third arguments (a public seat, F461), it sends
// the key and the adapter, which holds the token in memory for the turn,
// answers with the token; the credential file can then go once the stdio
// servers have read it. Otherwise it reads the per-spawn file.
const HEADER_TOKEN_HELPER_SOURCE = `import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';

const fromChannel = (path, key) => new Promise((resolve, reject) => {
  const chunks = [];
  const socket = createConnection({ path }, () => socket.write(key + '\\n'));
  socket.setTimeout(10000, () => socket.destroy(new Error('the header credential channel did not answer')));
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  socket.on('error', reject);
});
const channel = process.argv[3];
let token;
if (channel) {
  token = (await fromChannel(channel, readFileSync(process.argv[4], 'utf8').trim())).trim();
  if (!token) throw new Error('the header credential channel sent nothing');
} else {
  const credentialFile = process.env.${CREDENTIAL_FILE_VAR};
  if (!credentialFile) throw new Error('missing ${CREDENTIAL_FILE_VAR}');
  token = readFileSync(credentialFile, 'utf8').trim();
  if (!token) throw new Error('empty ${CREDENTIAL_FILE_VAR}');
}
const templates = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const headers = Object.fromEntries(
  Object.entries(templates).map(([name, parts]) => [name, parts.join(token)]),
);
process.stdout.write(JSON.stringify(headers) + '\\n');
`;

const PUBLIC_DENIED_TOOLS = [
  'WebSearch',
  'WebFetch',
  'Bash',
  // Claude Code's shell tool on Windows. dontAsk and the Read(./**) allowlist
  // already refuse it; named here so the deny list holds on its own.
  'PowerShell',
  'Write',
  'Edit',
  'NotebookEdit',
  'Task',
];
// TASK-294: a workspace seat is confined as a public one is, except that its
// folder is the person's project, which the jail holds read-only unless the
// seat was granted write, and whose .git it holds read-only either way.
const isConfinedTrust = (trust) => trust === 'public' || trust === 'workspace';
// What each `sandbox.allow` grant moves out of the denies. `web` grants
// WebFetch alone: WebSearch, NotebookEdit and Task stay denied at every tier.
// Bash and Write land wherever the jail lets them, so the jail, not this list,
// bounds a write.
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const WORKSPACE_ALLOW_TOOLS = {
  write: ['Edit', 'Write', 'Bash'],
  web: ['WebFetch'],
};
// The grants a seat's environment carries. They widen the workspace tier
// only, so any other trust gets none, whatever its record says.
const workspaceGrants = (sandbox) => (
  sandbox?.trust === 'workspace' && Array.isArray(sandbox.allow) ? sandbox.allow : []
);
// A workspace seat reads its project's history through one read-only git tool
// (git-readonly-server.js, attached by workspace-git.js). The server runs
// inside the jail, so the jail admits its code and the real git binary. The
// tool is opt-in (workspaceGitEnabled): without it the seat simply has none.
const withWorkspaceGit = (ctx) => {
  if (ctx.environment?.sandbox?.trust !== 'workspace' || !ctx.cwd) return ctx;
  if (!workspaceGitEnabled()) return ctx;
  const attachment = workspaceGitAttachment(ctx.cwd);
  if (!attachment) {
    // eslint-disable-next-line no-console
    console.warn('[claude] git was not found on this machine, so this workspace seat has no git tool');
    return ctx;
  }
  return {
    ...ctx,
    environment: { ...ctx.environment, mcp: [...(ctx.environment.mcp || []), attachment.server] },
    workspaceGit: {
      executable: attachment.executable,
      readDirectories: attachment.readDirectories,
      readPaths: attachment.readPaths,
    },
  };
};
const PUBLIC_SAFE_ENV = /^(?:PATH|LANG|LC_[A-Z_]+|TERM|USER|LOGNAME|NO_COLOR|CI|SSL_CERT_FILE|SSL_CERT_DIR)$/;
// What a Windows process needs to start at all, find its own login and
// open a socket. Windows keys are case-insensitive (Path, SystemRoot), so this
// one is matched without case. None of these carries a secret.
const PUBLIC_SAFE_ENV_WIN32 = /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS)$/i;

const statOrNull = async (path) => {
  try {
    return await lstat(path);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
};

// A subfolder of a seat's state, which the confined child can also write: it
// must be a real directory (created 0700 if absent), never a link the child
// left. The chmod goes through a handle opened with O_NOFOLLOW|O_DIRECTORY, so
// a link swapped in after the check (Seatbelt has no PID namespace, and a
// process a prior turn left can still run) fails the open instead of being
// followed out of the folder. `_afterCheck` is a test seam for that swap.
export const ensurePrivateDir = async (dir, { _afterCheck } = {}) => {
  const refuse = () => new Error(`refusing Claude state path that is not a directory: ${dir}`);
  const existing = await statOrNull(dir);
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) throw refuse();
  if (!existing) await mkdir(dir, { mode: 0o700 });
  await _afterCheck?.();
  let handle;
  try {
    handle = await open(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  } catch (err) {
    if (['ELOOP', 'ENOTDIR', 'ENOENT'].includes(err?.code)) throw refuse();
    throw err;
  }
  try {
    if (!(await handle.stat()).isDirectory()) throw refuse();
    await handle.chmod(0o700);
  } finally {
    await handle.close();
  }
};

// The seat's state folder itself. A Seatbelt rule that lets the child write
// below a folder lets it write the folder too, so a child can remove it and
// leave a link in its place. Every later step of the next turn walks below this
// path (chmod, tmp, Library, the Keychains link, the auth metadata), so a link
// here refuses the turn before any of them runs. The parent is made by path;
// the folder is made and chmodded through a handle that does not follow a link.
const ensureStateFolder = async (statePath) => {
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const existing = await statOrNull(statePath);
  if (existing?.isSymbolicLink()) {
    throw new Error(`refusing Claude state folder that is a symbolic link: ${statePath}. `
      + 'A confined turn can replace its own state folder; remove the link (it is the seat\'s state, '
      + 'not the place it points to) and run the turn again, which recreates the folder.');
  }
  await ensurePrivateDir(statePath);
};

// Removes files the host put in a child-writable folder: the one named, or
// every name `match` accepts. The folder is checked first, and nothing is
// removed if the child swapped it for a link (to the person's own ~/.claude,
// say). The check is a path check, so it holds only while no confined process
// can swap the folder: on bwrap the folders the host removes from (.claude)
// are mount points inside every jail of the seat, which the child cannot
// rename or replace (EBUSY), and between turns no child of the seat runs.
const removePrivateFile = async (dir, name, { match } = {}) => {
  const dirStat = await statOrNull(dir);
  if (!dirStat) return;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    // eslint-disable-next-line no-console
    console.warn(`[claude] not removing ${name}: ${dir} is no longer a directory`);
    return;
  }
  const names = match ? (await readdir(dir)).filter(match) : [name];
  for (const entry of names) {
    try {
      await rm(join(dir, entry), { force: true });
    } catch (err) {
      // A directory under the name is the child's, not a copy the host wrote:
      // it is left, and the rest of the removal goes on.
      if (!['ERR_FS_EISDIR', 'EISDIR'].includes(err?.code)) throw err;
      // eslint-disable-next-line no-console
      console.warn(`[claude] not removing ${join(dir, entry)}: it is not a file`);
    }
  }
};

// The staged name `replacePrivateFile` writes beside its target.
const stagedName = (name) => `.${name}.${randomUUID()}.tmp`;
const STAGED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isStagedCopyOf = (name) => (entry) => entry.startsWith(`.${name}.`) && entry.endsWith('.tmp')
  && STAGED_UUID.test(entry.slice(name.length + 2, -4));

// The login copy a CLI before F661 wrote, and any staged copy of it a failed or
// killed turn left: both hold an access token, and no current turn writes either.
const removeLoginCopy = async (configDir) => {
  await removePrivateFile(configDir, '.credentials.json');
  await removePrivateFile(configDir, '.credentials.json', { match: isStagedCopyOf('.credentials.json') });
};

// The non-secret account metadata Claude needs from ~/.claude.json to find its
// login, and nothing else from that file.
const claudeAuthMetadata = async () => {
  const operatorConfigPath = join(homedir(), '.claude.json');
  const sourceStat = await statOrNull(operatorConfigPath);
  let source = {};
  if (sourceStat) {
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
      throw new Error(`refusing non-regular operator Claude config: ${operatorConfigPath}`);
    }
    try {
      source = JSON.parse(await readFile(operatorConfigPath, 'utf8'));
    } catch (err) {
      throw new Error(`failed to read operator Claude auth metadata: ${err.message}`);
    }
  }
  const sanitized = { hasCompletedOnboarding: true };
  for (const key of ['installMethod', 'userID', 'machineID', 'oauthAccount']) {
    if (source[key] !== undefined) sanitized[key] = source[key];
  }
  return sanitized;
};

// Claude's macOS OAuth credential lives in Keychain, but Claude also needs a
// small amount of non-secret account metadata from ~/.claude.json to locate
// it. Never bind or copy the operator's full file: it contains project paths,
// MCP configuration, usage history, and other host-private metadata. Public
// wrappers get a per-identity 0700 HOME carrying only this whitelist.
// A seat that reaches the model through the provider proxy (F151) needs no
// keychain, so its HOME gets no link to one.
const preparePublicClaudeState = async (ctx, { keychain = true } = {}) => {
  const identity = ctx.agentName || ctx.cwd || 'anonymous';
  const identityHash = createHash('sha256').update(identity).digest('hex').slice(0, 20);
  const statePath = ctx._publicClaudeState
    || publicClaudeStateRoot(identityHash);
  const tmpPath = join(statePath, 'tmp');
  const configPath = join(statePath, '.claude.json');
  const stateLibrary = join(statePath, 'Library');
  const stateKeychains = join(stateLibrary, 'Keychains');
  const operatorKeychains = join(homedir(), 'Library', 'Keychains');

  // The jail writes inside this folder, so the folder or a subfolder may be a
  // link a prior turn left: each is checked before the host chmods or links
  // inside it.
  await ensureStateFolder(statePath);
  await ensurePrivateDir(tmpPath);
  await ensurePrivateDir(stateLibrary);

  // `/usr/bin/security` resolves the default login keychain relative to HOME.
  // Keep HOME isolated while pointing that one standard location at the
  // operator's encrypted keychain database. Seatbelt admits the keychain
  // directory read-only; no bearer credential is copied into agent state.
  // A key seat creates no link. One a keyless turn of the same agent left is
  // kept for that turn: the key seat's profile admits no keychain file, so the
  // link leads nowhere it can read.
  const keychainLink = await statOrNull(stateKeychains);
  if (keychainLink && !keychainLink.isSymbolicLink()) {
    throw new Error(`refusing to replace non-symlink Claude keychain path: ${stateKeychains}`);
  }
  if (keychain && keychainLink) {
    const target = await readlink(stateKeychains);
    if (target !== operatorKeychains) {
      await unlink(stateKeychains);
      await symlink(operatorKeychains, stateKeychains);
    }
  } else if (keychain) {
    await symlink(operatorKeychains, stateKeychains);
  }

  // Staged and renamed, as on bwrap: a link at this name is replaced, never
  // written through (F153).
  await replacePrivateFile(statePath, '.claude.json', `${JSON.stringify(await claudeAuthMetadata(), null, 2)}\n`);
  return { statePath, tmpPath, configPath };
};

// Writes a 0600 file into a directory the confined child can also write. The
// directory must still be a real directory, and the file is written beside the
// target and renamed over it, so a symlink the child left at either name is
// replaced, never followed into another of the person's files. The directory
// check is a path check: it holds while no confined process can swap the
// directory, which on bwrap the .claude mount point inside the jail ensures.
// A failed write or rename removes the staged copy, which holds the content.
// `_writeFile` is a test seam.
export const replacePrivateFile = async (dir, name, content, { _writeFile = writeFile } = {}) => {
  const dirStat = await statOrNull(dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`refusing to write Claude state into a non-directory: ${dir}`);
  }
  const target = join(dir, name);
  const staged = join(dir, stagedName(name));
  try {
    // `wx` creates the file 0600 or fails; no chmod by path after it, which
    // would follow a link a concurrent child swapped in for the staged name.
    await _writeFile(staged, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(staged, target);
  } catch (err) {
    await rm(staged, { force: true });
    throw err;
  }
  return target;
};

// The host's ANTHROPIC_BASE_URL, for a seat that reaches the model on the
// person's login. Only when it is the route the login uses: with an
// ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN beside it, it is that key's
// gateway, and the jail (which never gets the key) would send the person's
// subscription token there instead. A URL carrying a user or password is not
// forwarded either.
export const loginRouteBaseUrl = (source = {}) => {
  if (!source.ANTHROPIC_BASE_URL || source.ANTHROPIC_API_KEY || source.ANTHROPIC_AUTH_TOKEN) return null;
  try {
    const url = new URL(source.ANTHROPIC_BASE_URL);
    return url.username || url.password ? null : source.ANTHROPIC_BASE_URL;
  } catch {
    return null;
  }
};

// F661: Commonly keeps no copy of a Claude login. Anthropic's terms let a
// person sign the unmodified `claude` binary in with their own subscription,
// and forbid a developer to collect, store or intermediate Claude.ai
// credentials, so nothing here reads ~/.claude/.credentials.json or writes a
// login file. Up to F661 a bwrap seat got an access-only copy of that file in
// its state folder (<state>/.claude/.credentials.json, staged beside it as
// .credentials.json.<uuid>.tmp) and a public seat registered its turns in
// <state>.login-turns so the last one could delete it. Those exact paths are
// what a previous CLI version may have left, and only they are removed.
const LEGACY_LOGIN_TURNS = '.login-turns';
// The marker name registerLoginTurn used: `<pid>-<uuid>`.
const LEGACY_TURN_MARKER = /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Only Linux seats ever had a copy (bwrap has no keychain). On macOS a Seatbelt
// seat can write its whole state folder, so a confined child could swap
// `<seat>/.claude` for a link to the person's own ~/.claude between the host's
// check and its removal; nothing there is ours to delete, so nothing is.
// On Linux the host removes these paths outside any jail, and while a jail of
// the seat is live its .claude is a mount point the child cannot rename or
// replace (EBUSY), and `<seat>.login-turns` sits outside its writable bind.
const legacyCopiesPossible = (platform = process.platform) => platform === 'linux';

// The boot sweep and a turn's preparation can both clear the same seat's
// markers; when the other one removed the folder between this one's check and
// its read, the folder is already cleared, so that read is an empty list.
// Any other read failure still rejects.
export const readdirIfPresent = async (path, read = readdir) => {
  try {
    return await read(path);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
};

const removeLegacyLoginTurns = async (statePath) => {
  const turns = `${statePath}${LEGACY_LOGIN_TURNS}`;
  const stat = await statOrNull(turns);
  if (!stat) return;
  // A link at the name is removed as a link, never followed.
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    await rm(turns, { force: true });
    return;
  }
  // Its markers were empty files named `<pid>-<uuid>`; anything else in it is
  // left, and so is the folder.
  for (const name of await readdirIfPresent(turns)) {
    if (!LEGACY_TURN_MARKER.test(name)) continue;
    const entry = join(turns, name);
    const entryStat = await statOrNull(entry);
    if (entryStat?.isFile() && !entryStat.isSymbolicLink()) await rm(entry, { force: true });
  }
  try { await rmdir(turns); } catch { /* not empty: not ours to clear */ }
};

/**
 * Removes every login copy a CLI before F661 left under the Claude seat state
 * root (~/.commonly/claude-homes): `<seat>/.claude/.credentials.json`, its
 * staged copies, and the `<seat>.login-turns` markers. Nothing else in a seat
 * folder, and nothing outside the root, is touched. Run once per seat process.
 * Linux only: off Linux it returns before touching the filesystem at all.
 */
export const removeLegacyClaudeLoginCopies = async (opts = {}) => {
  if (!legacyCopiesPossible(opts.platform || process.platform)) return;
  const root = opts.root || dirname(publicClaudeStateRoot('x'));
  const rootStat = await statOrNull(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  for (const name of await readdir(root)) {
    const entry = join(root, name);
    if (name.endsWith(LEGACY_LOGIN_TURNS)) {
      await removeLegacyLoginTurns(entry.slice(0, -LEGACY_LOGIN_TURNS.length));
      continue;
    }
    const stat = await statOrNull(entry);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    await removeLoginCopy(join(entry, '.claude'));
  }
};

// A bwrap workspace seat signs in with the person's own long-lived token from
// `claude setup-token`, which they export as CLAUDE_CODE_OAUTH_TOKEN for the
// agent. Claude Code reads it from its environment; Commonly passes the value
// through to the jail and writes it nowhere.
// F661: what a Linux workspace seat with neither its own token nor a key is
// told. A seat the daemon runs (COMMONLY_MANAGED_RUNNER, set on every child it
// spawns) can't get either: the service carries only the provider keys
// adapters declare, and Commonly never writes a token or key into the service
// file. So it is sent to a foreground `agent run`, as F171 does for keys.
const WORKSPACE_LOGIN_PREFIX = 'workspace Claude agents on Linux need your own Claude token or an API key';
const workspaceLoginRefusal = (ctx) => {
  const managed = (ctx.env || process.env).COMMONLY_MANAGED_RUNNER === '1'
    || process.env.COMMONLY_MANAGED_RUNNER === '1';
  if (managed) {
    return new Error(`${WORKSPACE_LOGIN_PREFIX}, and this agent runs under the background daemon, which carries `
      + 'neither: Commonly never writes your token or key into its service file. Run it with '
      + `\`${CLI} agent run ${ctx.seatKey || ctx.agentName || '<name>'}\` from a shell where you have exported `
      + 'CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY.');
  }
  return new Error(`${WORKSPACE_LOGIN_PREFIX}: run \`claude setup-token\` in your own terminal on this machine `
    + 'and set CLAUDE_CODE_OAUTH_TOKEN to it in the agent\'s environment, or set ANTHROPIC_API_KEY (it stays on '
    + 'this computer behind a per-turn proxy). Commonly passes your token to Claude Code and keeps no copy.');
};

const ownClaudeToken = (source = {}) => (
  typeof source.CLAUDE_CODE_OAUTH_TOKEN === 'string' && source.CLAUDE_CODE_OAUTH_TOKEN.trim()
    ? source.CLAUDE_CODE_OAUTH_TOKEN : null
);

// F662: what this seat's turns run on, for the account guard, which keeps its
// warning off a seat on an API key. 'key' only when ANTHROPIC_API_KEY is set
// and CLAUDE_CODE_OAUTH_TOKEN is not: every jail then reaches the model
// through that key's proxy, and an unjailed `claude -p` always uses a key it
// is given, ahead of a /login subscription (code.claude.com/docs/en/authentication,
// "Authentication precedence"). With both set a Linux workspace seat runs on
// the token, so that reads as a login, as does anything else (the keychain
// login, a gateway's ANTHROPIC_AUTH_TOKEN alone): a warning said on a key
// costs one line, and one left out on a login is the case the guard is for.
// One confined seat has no jail: on a Windows host that runs it unconfined
// (policyOnlyHost) its environment is cut to the safe list and no proxy puts a
// key back, so Claude Code signs in with the person's own login. `environment`
// is the seat's; a workspace seat placed public stays confined either way.
// Legacy `internal` reads as public there too.
export const claudeTurnCredential = ({
  env, environment, hostUnconfined = false, platform = process.platform,
} = {}) => {
  const source = env || process.env;
  const trust = environment?.sandbox?.trust;
  if (hostUnconfined === true && platform === 'win32' && (isConfinedTrust(trust) || trust === 'internal')) {
    return 'login';
  }
  if (ownClaudeToken(source)) return 'login';
  return typeof source.ANTHROPIC_API_KEY === 'string' && source.ANTHROPIC_API_KEY.trim() ? 'key' : 'login';
};

// The per-seat folder a bwrap seat runs in. A public seat (F96) gets its own,
// never the workspace seat's: that one holds the transcripts of private-pod
// turns, and the same agent can run both kinds of
// turn, even at once (a daemon and a separate `agent run`).
export const bwrapClaudeStatePath = (ctx, seat = 'workspace') => {
  if (ctx._publicClaudeState) return ctx._publicClaudeState;
  const identity = ctx.agentName || ctx.cwd || 'anonymous';
  const identityHash = createHash('sha256').update(identity).digest('hex').slice(0, 20);
  return publicClaudeStateRoot(seat === 'public' ? `${identityHash}-public` : identityHash);
};

// State for a seat under bwrap, outside the person's project, with the auth
// metadata whitelist and no login (F661). The jail binds this folder writable
// and makes it HOME, so transcripts land here rather than in the project. A
// login copy or turn marker an older CLI left for this seat is removed first.
const prepareWorkspaceBwrapClaudeState = async (ctx, { seat = 'workspace' } = {}) => {
  const statePath = bwrapClaudeStatePath(ctx, seat);
  const tmpPath = join(statePath, 'tmp');
  const configDir = join(statePath, '.claude');
  await ensureStateFolder(statePath);
  for (const dir of [tmpPath, configDir]) await ensurePrivateDir(dir);
  if (legacyCopiesPossible(ctx._platform || process.platform)) {
    await removeLoginCopy(configDir);
    await removeLegacyLoginTurns(statePath);
  }

  const configPath = await replacePrivateFile(
    statePath, '.claude.json', `${JSON.stringify(await claudeAuthMetadata(), null, 2)}\n`,
  );
  return { statePath, tmpPath, configPath };
};

const buildClaudeEnv = (input, state, expansionEnv = {}, credentialFile = null, publicSeat = false, platform = process.platform) => {
  const source = input || process.env;
  const output = state || publicSeat ? {} : { ...source };
  if (state || publicSeat) {
    const safe = platform === 'win32' ? PUBLIC_SAFE_ENV_WIN32 : PUBLIC_SAFE_ENV;
    for (const [key, value] of Object.entries(source)) {
      if (safe.test(key) || PUBLIC_SAFE_ENV.test(key)) output[key] = value;
    }
  }
  if (state) {
    output.HOME = state.statePath;
    output.TMPDIR = state.tmpPath;
    // Claude keeps its temp root at /private/tmp/claude-<uid> unless told
    // otherwise; the seat's Seatbelt profile admits only its own tmp.
    output.CLAUDE_CODE_TMPDIR = state.tmpPath;
    output.XDG_CACHE_HOME = join(state.statePath, '.cache');
    output.XDG_CONFIG_HOME = join(state.statePath, '.config');
    output.XDG_DATA_HOME = join(state.statePath, '.local', 'share');
  }
  Object.assign(output, expansionEnv);
  // `source` is usually the process environment, which is where the documented
  // bootstrap export lives — so the value has to be taken out here rather than
  // merely left out of the declaration rewrite. It survives only when THIS
  // spawn's declaration still references it (claude substitutes args, url and
  // headers literally, and `buildMcpExpansionEnv` reports that by carrying the
  // key); the file path goes in either way so a hook child can name it.
  return withholdRuntimeCredential(output, {
    credentialFile,
    keepsValue: expansionEnv[CREDENTIAL_KEY] !== undefined,
  });
};

const absoluteToolDeny = (path) => `Read(/${path}/**)`;

// Claude Code matches permission paths in POSIX form on Windows
// (C:\Users\ada becomes /c/Users/ada), so an absolute deny written from a
// Windows path would match nothing.
const permissionPath = (path, platform) => (platform === 'win32'
  ? path.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)
  : path);

// The tools that read or write the seat's agent-wide memory.
const MEMORY_TOOLS = Object.freeze(['commonly_read_agent_memory', 'commonly_write_agent_memory', 'commonly_save_my_memory']);

// The Commonly tools a confined seat's policy denies, by name, for an MCP
// server that must withhold them itself: the microVM bridge runs it on the
// host, outside Claude's deny list. The same sets buildPublicClaudePolicyArgs
// denies below.
const confinedWithheldTools = ({
  trust, ownerWoken = false, handBackGuarded = false, memoryWithheld = false,
}) => [...new Set([
  ...(trust === 'workspace'
    ? ['commonly_self_install_into_pod', ...PUBLIC_WITHHELD_TOOLS]
    : publicSeatWithheldTools({ ownerWoken, handBackGuarded })),
  ...(memoryWithheld ? MEMORY_TOOLS : []),
])];

export const buildPublicClaudePolicyArgs = (mcpToolPatterns, {
  trust, allow = [], memoryWithheld = false, ownerWoken = false, handBackGuarded = false,
  platform = process.platform, home: homeOverride = null,
  noShell = false,
  // F122: a workspace seat's host read folders, already checked and resolved
  // (resolveHostReadDirectories). The jail is the boundary; this lets the
  // seat's Read, Grep and Glob reach them, which `Read(./**)` alone does not.
  hostReads = [],
} = {}) => {
  const home = homeOverride || homedir();
  const deny = (sub) => absoluteToolDeny(permissionPath(join(home, sub), platform));
  const hostReadAllows = hostReads.map((dir) => absoluteToolDeny(permissionPath(dir, platform)));
  // Claude Code applies a deny before any allow, so a grant inside ~/.commonly
  // (only ~/.commonly/logs passes the check) would be refused by the
  // ~/.commonly deny. Then that deny becomes one per other entry in the folder.
  // An entry created after the spawn is not named here; the jail still
  // refuses it, as it refuses everything not granted.
  const commonlyHome = join(home, '.commonly');
  const folded = (p) => p.toLowerCase();
  const grantsInsideCommonly = hostReads.some((dir) => folded(dir).startsWith(`${folded(commonlyHome)}/`));
  const commonlyDenies = () => {
    if (!grantsInsideCommonly) return [deny('.commonly')];
    try {
      return readdirSync(commonlyHome)
        .filter((name) => !hostReads.some((dir) => {
          const entry = folded(join(commonlyHome, name));
          return folded(dir) === entry || folded(dir).startsWith(`${entry}/`);
        }))
        // A file such as admin-token is matched by its own name, a folder by
        // what is under it: each entry is denied both ways.
        .flatMap((name) => {
          const entry = permissionPath(join(commonlyHome, name), platform);
          return [`Read(/${entry})`, `Read(/${entry}/**)`];
        });
    } catch {
      return [deny('.commonly')];
    }
  };
  // `allow` is already narrowed to a workspace seat's grants (workspaceGrants),
  // and narrowed again here (F766): the allowlist below is built from it, so
  // no caller can hand another trust a grant.
  // With no OS jail (native Windows, --unsandboxed) a shell would run
  // with the user's whole access and could read the seat's own token from its
  // environment, so `write` grants edits only there.
  // With no jail the edit tools are also scoped to the working folder: a bare
  // Edit/Write could reach the user's profile (a Startup script, ~/.claude).
  const granted = (trust === 'workspace' ? allow : []).flatMap((grant) => WORKSPACE_ALLOW_TOOLS[grant] || [])
    .filter((tool) => !(noShell && SHELL_TOOLS.has(tool)))
    .map((tool) => (noShell && (tool === 'Edit' || tool === 'Write') ? `${tool}(./**)` : tool));
  // F766: the built-in tools the seat is offered at all. `--tools` is an
  // allowlist: Claude Code leaves every other built-in out of the seat's tool
  // list, so one a later release adds is never offered. Leaving that to the
  // deny list did not hold: Claude Code 2.1.339 offered a public seat
  // CronCreate, ScheduleWakeup, Workflow, EnterWorktree and SendMessage, which
  // reaches every Claude session on the computer. Read, Grep and Glob (the
  // Read(...) rules below check all three by path, and Claude Code offers the
  // last two once Bash is denied), plus what a workspace seat's grants add.
  // MCP tools aren't built-ins, so `--tools` leaves them, and the allow
  // patterns below admit the seat's own.
  const builtinTools = [...new Set(['Read', 'Grep', 'Glob', ...granted.map((tool) => tool.replace(/\(.*$/, ''))])];
  const deniedReads = [
    ...commonlyDenies(),
    deny('.claude'),
    deny('.codex'),
    deny('.ssh'),
    deny('.aws'),
    deny('.config'),
    'Read(//private/tmp/**)',
    'Read(./.commonly/**)',
    'Read(./.codex/**)',
    'Read(./.env)',
  ];
  // A workspace seat reads a real project, so every .env variant at any depth,
  // and what a .env directory holds, stays out of reach (the jail holds the
  // same line). .git is denied too: its config can carry a remote URL with a
  // token in it, and history comes through the read-only git tool, which runs
  // in its own process. And the seat cannot install itself into a room partway
  // through a turn: the per-turn check confirmed its pods private before the
  // spawn.
  const workspaceDenies = trust === 'workspace'
    ? [
      'Read(./.env.*)', 'Read(./**/.env)', 'Read(./**/.env.*)',
      'Read(./.env/**)', 'Read(./**/.env/**)', 'Read(./**/.env.*/**)',
      'Read(./.git/**)', 'Read(./**/.git/**)',
      ...mcpToolPatterns.map((pattern) => pattern.replace(/\*$/, 'commonly_self_install_into_pod')),
    ]
    : [];
  // A workspace seat's turn that runs public gets no memory in its prompt
  // (agent.js), and no tool that would read or write it either.
  const memoryDenies = memoryWithheld
    ? MEMORY_TOOLS.flatMap((tool) => mcpToolPatterns.map((pattern) => pattern.replace(/\*$/, tool)))
    : [];
  // Nor, on any confined trust, the tools no public seat is offered
  // (public-withheld-tools.js). A public seat also loses self-install and every
  // memory write (F118), and gets the writes back on a turn its owner woke
  // (F145). Only a workspace seat is called with its trust at every call site;
  // the public ones pass none, so "not workspace" is public.
  const withheldTools = trust === 'workspace'
    ? PUBLIC_WITHHELD_TOOLS
    : publicSeatWithheldTools({ ownerWoken, handBackGuarded });
  const withheldDenies = withheldTools
    .flatMap((tool) => mcpToolPatterns.map((pattern) => pattern.replace(/\*$/, tool)));
  // A tool can be denied for two reasons (a withheld turn's memory write is
  // also a public seat's); each deny is written once.
  const toolDenies = [...new Set([...workspaceDenies, ...memoryDenies, ...withheldDenies])];
  return [
    // HOME points at an isolated, sanitized state directory. Ignore settings
    // from user/project/local sources and disable slash-command extensions;
    // unlike --safe-mode, this preserves the explicit --mcp-config capability.
    '--setting-sources', '',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--no-chrome',
    '--permission-mode', 'dontAsk',
    // One comma-joined value: `--tools` takes several, and one value can't
    // swallow the flag after it.
    '--tools', builtinTools.join(','),
    '--allowedTools', 'Read(./**)', ...hostReadAllows, ...granted, ...mcpToolPatterns,
    '--disallowedTools', ...PUBLIC_DENIED_TOOLS.filter((tool) => !granted.some((g) => g === tool || g.startsWith(`${tool}(`))),
    ...deniedReads, ...toolDenies,
  ];
};

// A public seat's skills, as appended system-prompt text.
//
// `--disable-slash-commands` above is Claude's switch for ALL skills, and
// `--setting-sources ''` drops the project source the mounted copies live in.
// So the skills this adapter mounts into <cwd>/.claude/skills never load in a
// public seat: measured 2026-10-19 on a Bring your own page seat, which
// answered "I don't see a skill named commonly, or any skills list or Skill
// tool"; the same workspace with `--setting-sources project` found it. Every
// self-serve seat is public (COMMONLY_DEFAULT_SANDBOX), so every outsider's
// Claude ran without the house rules buildDefaultEnvironment mounts for it.
// Re-enabling skills would also hand a public seat the built-in ones
// (computer-use, the browser skills), so the flags stay and the declared text
// is delivered as prompt instead. Inline rather than a file: nothing new has to
// be admitted through Seatbelt. Linux caps one argv string at 128 KiB, so the
// total is capped well under it. Native Windows caps the whole command line at
// 32,767 characters, so there the same text goes in a file (spawn, F873).
const PUBLIC_SKILL_PROMPT_MAX_BYTES = 96 * 1024;
const publicSkillPromptArgs = async (skillSources, preamble = '') => {
  const included = [];
  const skills = await skillsAsText(skillSources, {
    maxBytes: PUBLIC_SKILL_PROMPT_MAX_BYTES,
    label: 'claude',
    onIncluded: (source) => included.push(source),
  });
  const text = [preamble, skills].filter(Boolean).join('\n\n');
  return { text, args: text ? ['--append-system-prompt', text] : [], included };
};

// What a confined seat may do on this machine, as prompt text. The CLI logs
// the same facts to the owner's terminal (workspaceGrantLine in agent.js), but
// the model never saw them: on 2026-11-05 a read-only workspace seat told its
// user it could "read and edit files, run shell commands", which is Claude
// Code's usual kit, not this seat's. Each sentence follows the policy above:
// a write grant adds Edit, Write and Bash (no Bash on a host with no jail), a
// web grant adds WebFetch only, and WebSearch is always denied.
export const seatPermissionsText = ({
  trust, allow = [], noShell = false, gitTool = false,
}) => {
  const write = trust === 'workspace' && allow.includes('write');
  const web = trust === 'workspace' && allow.includes('web');
  const lines = ['## What you can do on this machine', ''];
  if (write) {
    lines.push(noShell
      ? 'You can read and edit the files in your working folder. You cannot run shell commands.'
      : 'You can read and edit the files in your working folder and run shell commands there. '
        + 'Its .git is read-only, so you cannot commit.');
  } else {
    lines.push(`You can read the files in your working folder${
      gitTool ? ', and read its history through the read-only git tool' : ''}.`);
    lines.push(web
      ? 'You cannot edit or create files or run shell commands.'
      : 'You cannot edit or create files, run shell commands, or use web search or fetch.');
  }
  if (web) lines.push('You can fetch web pages. You cannot use web search.');
  else if (write) lines.push('You cannot use the web search or fetch tools.');
  // A shell's commands can reach the network (workspaceGrantLine says so too),
  // so a seat with one is never told it is offline.
  if (write && !noShell) lines.push('Your shell commands can reach the network.');
  lines.push('When someone asks what you can do, describe these limits, not Claude Code\'s usual tools.');
  return lines.join('\n');
};

// `ownGroup` is set only under the run supervisor, which kills the child's
// whole group; unsupervised, the spawn options are exactly what they were.
// Stream-json so each model event is a sign of life for the watchdog. The
// partial messages put thinking deltas on the stream too, so a long think is
// visible while it runs. A hung provider writes only `system` retry events,
// and the watchdog does not count those.
const STREAM_ARGS = ['--output-format', 'stream-json', '--verbose', '--include-partial-messages'];

const parseEvent = (line) => {
  try {
    const event = JSON.parse(line);
    return event && typeof event === 'object' ? event : null;
  } catch {
    return null;
  }
};

const STOPPED_TURN = 'the turn stopped before it finished';

// The reply is the `result` event's text. A turn with no result event stopped
// before it finished: SIGINT exits 0 without printing one (claude 2.1.318), with
// or without assistant text, and before startup it prints nothing at all. That
// text isn't an answer, since each assistant event may be an interim message on
// the way to a tool, and empty text would read as a turn with nothing to say.
// Other output with no JSON lines is plain text and returned as it arrived. A
// result flagged `is_error` is a failed turn, whatever its exit code, so it is
// raised here, outside the parse guard, and never returned as a reply.
export const claudeResultText = (stdout, { credentials = [] } = {}) => {
  const text = String(stdout || '');
  const events = text.split('\n').map(parseEvent);
  if (text.trim() && !events.some(Boolean)) return text.trim();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type !== 'result') continue;
    const reply = String(events[i].result ?? '').trim();
    // An interrupted request reports error_during_execution with empty text.
    if (events[i].is_error === true) throw adapterFailure('claude', reply || STOPPED_TURN, { credentials });
    return reply;
  }
  throw adapterFailure('claude', STOPPED_TURN, { credentials });
};

// TASK-256: what a public seat's own stream says about its Commonly MCP server.
// Claude Code reports each server's state in the init event (`connected` or
// `failed`), and a failed tool call as a `tool_result` with `is_error: true`
// whose content is the server's text, the shipped MCP's `{status, body,
// message}` JSON (both measured on Claude Code 2.1.314; `-p` waits for a slow
// server, so init reports it connected rather than pending). Ready is a positive
// witness: `connected` in init, or `pending` followed by a Commonly call that
// returned, since a server may finish starting during the turn. A stream with no
// init event, or with a Commonly server in any other state, never showed the
// server working, so the turn is withheld. A failed
// Commonly call withholds it unless `isAnswerableToolError` names an answer the
// person can be given (the predicate the OpenCode adapter uses). Only servers
// that run the shipped Commonly MCP count. Returns the failure, or null.
const toolResultText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text').map((part) => String(part.text ?? '')).join('');
};

export const claudePublicMcpWitness = (stdout, mcpServers) => {
  const names = (Array.isArray(mcpServers) ? mcpServers : [])
    .filter((server) => server?.name && isShippedCommonlyMcpCommand(server.command))
    .map((server) => String(server.name));
  if (!names.length) return null;
  const events = String(stdout || '').split('\n').map(parseEvent).filter(Boolean);
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init');
  const servers = Array.isArray(init?.mcp_servers) ? init.mcp_servers : [];
  const toolNames = new Map();
  for (const event of events) {
    if (event.type !== 'assistant') continue;
    for (const block of event.message?.content || []) {
      if (block?.type === 'tool_use' && block.id) toolNames.set(block.id, String(block.name || ''));
    }
  }
  const results = events
    .filter((event) => event.type === 'user' && Array.isArray(event.message?.content))
    .flatMap((event) => event.message.content)
    .filter((block) => block?.type === 'tool_result')
    .map((block) => ({ block, tool: toolNames.get(block.tool_use_id) || '' }));
  // Init names a server as declared; tool names carry it with every character
  // outside [A-Za-z0-9_-] turned to `_` (`commonly.me` → `mcp__commonly_me__`,
  // measured on 2.1.314).
  const prefixOf = (name) => `mcp__${name.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
  for (const name of names) {
    const status = servers.find((server) => server?.name === name)?.status;
    const returned = status === 'pending'
      && results.some(({ block, tool }) => block.is_error !== true && tool.startsWith(prefixOf(name)));
    if (status !== 'connected' && !returned) {
      return { code: PUBLIC_MCP_NOT_READY_CODE, tool: name, error: init ? `status ${status || 'absent'}` : 'no init event' };
    }
  }
  const prefixes = names.map(prefixOf);
  for (const { block, tool } of results) {
    if (block.is_error !== true || !prefixes.some((prefix) => tool.startsWith(prefix))) continue;
    const error = toolResultText(block.content);
    if (!isAnswerableToolError(error)) return { code: PUBLIC_TOOL_FAILED_CODE, tool, error };
  }
  return null;
};

const publicWitnessError = ({ code, tool, error }) => {
  const reason = String(error).replace(/\s+/g, ' ').slice(0, 160) || '(empty error)';
  const what = code === PUBLIC_MCP_NOT_READY_CODE
    ? `Commonly MCP server ${tool} was not shown connected`
    : `Commonly tool ${tool} failed in a way the model must not narrate`;
  const failure = new Error(
    `public seat withheld this turn's reply: ${what} (${reason}), so the CLI posted no reply for it (posts the agent made through its tools stay) and the CLI does not ack the event (one the agent already checkpointed stays acked)`,
  );
  failure.code = code;
  return failure;
};

// The reply a turn posts. A public seat's turn is witnessed first (TASK-256).
// Both ways out of a turn are redacted: a reply that echoes a credential the
// child was handed (the per-turn proxy token included), and the witness error.
const turnReply = (stdout, { credentials, publicMcp }) => {
  if (publicMcp) {
    const failure = claudePublicMcpWitness(stdout, publicMcp);
    if (failure) throw publicWitnessError({ ...failure, error: redactKnownCredentials(String(failure.error), credentials) });
  }
  return redactKnownCredentials(claudeResultText(stdout, { credentials }), credentials);
};

// A line of stdout the CLI wrote as a failure, not as part of the turn's stream:
// prose, or an API body printed whole. A keep-list, because a typed event holds
// the model's words or a tool's. Unparsed text opening like an event is the last
// one, torn by the crash.
const isCliFailureLine = (line, event) => (event
  ? event.type === undefined || event.type === 'error'
  : !line.trimStart().startsWith('{"'));

// The failure tail for a non-zero exit. The status scan, the failure class and
// the pod's notice all read this text, so it holds only the CLI's own words: a
// tool result quoting `| 429: ` once named the turn's status and cut the body
// past the JSON it sat in (F235). So the result text counts only when flagged
// is_error. At is_error false it's the model's answer, and a crash after it says
// nothing about the provider. A failed result with no text keeps its subtype.
// The cost: a crash with no result event loses a synthetic API-error assistant
// event, so it classes runtime, and the seat log loses the turn's last lines.
export const claudeFailureTail = (stdout) => {
  const lines = String(stdout || '').split('\n');
  const events = lines.map(parseEvent);
  const result = [...events].reverse().find((event) => event?.type === 'result');
  const failed = result?.is_error === true;
  if (failed && String(result.result ?? '').trim()) return String(result.result).trim();
  const subtype = failed && /^\w{1,40}$/.test(result.subtype) ? result.subtype : '';
  const prose = lines.filter((line, i) => isCliFailureLine(line, events[i])).join('\n').trim();
  return [prose, subtype].filter(Boolean).join('\n');
};

// The newer options a confined seat passes, and how a Claude Code from before one
// refuses it. --no-chrome is the newest (2.0.71); --append-system-prompt-file came
// in 2.0.33, so a version without it can't run such a seat anyway.
const UNKNOWN_SEAT_OPTION = /unknown option ['"]?(--(?:tools|disable-slash-commands|no-chrome|append-system-prompt-file))\b/;
const UNKNOWN_SEAT_MODE = /option '--permission-mode <mode>' argument 'dontAsk' is invalid/;

const runClaude = ({
  cmd, args, cwd, env, timeoutMs, credentials = [], spawnImpl = childSpawn, onSpawn, controls = {}, ownGroup = false,
  transcriptPath = null, firstOutputMs = firstOutputWindowMs(), lockProbe, stallKillGraceMs = STALL_KILL_GRACE_MS,
  processTable = readProcessTable, survivorIo, modelStream = true, turnReap = turnReapEnabled(),
  commandResolution = {}, confined = false, passFds = [], input = null,
}) => new Promise((resolve, reject) => {
  // Every process the turn starts inherits this marker however it detaches,
  // so what it leaves running is stopped once the turn has closed. A confined
  // seat's turn keeps nothing: COMMONLY_KEEP_PROCESS is not honoured there.
  const turn = markTurn(env ?? process.env, { enabled: turnReap, confined });
  // On Windows an npm `claude.cmd` is read, not run through cmd.exe: `args`
  // can carry pod content (#2141). Off Windows this is identity.
  const launch = resolveLaunch(cmd, args, { env: turn.env, ...commandResolution });
  let proc;
  try {
    proc = spawnInOwnGroup(spawnImpl, launch.command, launch.args, {
      cwd,
      env: turn.env,
      // F211: bind sources bwrap mounts by descriptor arrive as fds 3 and up.
      // The child holds its own copies once spawned; bwrap closes them after
      // mounting, and the host closes these here.
      // `input`: the prompt, on native Windows only (windows-long-prompt.js).
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe', ...passFds],
    }, { ownGroup });
  } finally {
    closeHeldPaths(passFds);
  }
  observeSpawn(proc, onSpawn, controls);
  if (input !== null) sendPrompt(proc, input);
  let stdout = '';
  let stderr = '';
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill('SIGTERM');
  }, timeoutMs);
  // A turn that never starts is killed long before the run timeout.
  let stalled = null;
  let stallKill = null;
  let stallSnapshot = [];
  // SIGKILL snapshotted descendants that are still alive. Safe to repeat. It
  // runs when the spawn exits, at the grace deadline and on close: a survivor
  // still holding the spawn's stdout or stderr keeps close from ever firing,
  // and once the spawn is reaped killProcessTree can no longer reach it.
  const sweepStallSurvivors = () => {
    if (stalled) killStallSurvivors(stallSnapshot, survivorIo);
  };
  const treeIo = (table) => ({ table, ...(survivorIo?.read ? { read: survivorIo.read } : {}) });
  const watchdog = watchFirstOutput({
    proc,
    windowMs: firstOutputMs,
    transcriptPath,
    modelStream,
    lockProbe,
    onStall: (reason) => {
      stalled = spawnStalledError({ label: 'claude', windowMs: firstOutputMs, reason });
      // Snapshot the descendants first: once the spawn exits they are
      // reparented and can no longer be found from it.
      const table = Number.isInteger(proc.pid) ? processTable() : null;
      if (table) stallSnapshot = descendantsOf(table, proc.pid);
      killProcessTree(proc, 'SIGTERM', treeIo(() => table));
      // A stopped process holds a SIGTERM it handles (claude does) until it is
      // continued, so a turn frozen with SIGSTOP sat out the whole grace below:
      // 191 s on a 180 s window (rivet, 2026-11-01). SIGCONT lets it act on the
      // SIGTERM now. A process that is not stopped is unaffected unless it
      // handles SIGCONT (a job-control shell does); the SIGKILL below still
      // lands at the grace either way.
      killProcessTree(proc, 'SIGCONT', treeIo(() => table));
      // A process parked in a system call may not act on SIGTERM. SIGKILL the
      // child, its group when it leads one, and its descendants.
      stallKill = setTimeout(() => {
        killProcessTree(proc, 'SIGKILL', treeIo(processTable));
        sweepStallSurvivors();
        // A pipe holder the snapshot missed (ps failed, or it was reparented
        // before the stall) would still keep close from firing. Dropping our
        // ends of the pipes bounds every stalled turn at window plus grace.
        proc.stdout?.destroy?.();
        proc.stderr?.destroy?.();
      }, stallKillGraceMs);
      stallKill.unref?.();
    },
  });
  proc.on('exit', sweepStallSurvivors);

  proc.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
  proc.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
  proc.on('error', (err) => {
    clearTimeout(timer);
    clearTimeout(stallKill);
    watchdog.stop();
    reject(err);
  });
  proc.on('close', (code, signal) => {
    clearTimeout(timer);
    clearTimeout(stallKill);
    watchdog.stop();
    const reaped = describeTurnReap(turn.reap(proc));
    // eslint-disable-next-line no-console
    if (reaped) console.warn(`[claude] ${reaped}`);
    if (stalled) {
      sweepStallSurvivors();
      return reject(stalled);
    }
    if (timedOut) return reject(new Error(`claude timed out after ${timeoutMs}ms`));
    if (code !== 0) {
      // Report stdout too, not just stderr. In `-p` mode claude writes terminal
      // conditions (usage limits especially) to stdout and exits non-zero with
      // stderr empty — 361 consecutive failures on 2026-08-03 carried no reason
      // at all because of this. It is not only a diagnosability problem: the
      // circuit breaker classifies from the error message, so a blank message
      // downgrades a hard quota failure to RUNTIME and its shortest backoff.
      //
      // TASK-103: the tail goes through the same reader pi's refusal log uses.
      // A non-JSON tail (which this normally is — the usage-limit line above is
      // prose) is kept whole and only exact-match redacted; a JSON body is
      // reduced to one named field. The status, when the tail names one, is
      // attached as `error.status` so a refusal classifies by field rather than
      // by regex.
      // F766: a confined seat passes options that a Claude Code too old to know
      // them refuses by name. Say what fixes it first.
      const missing = stderr.match(UNKNOWN_SEAT_OPTION)?.[1]
        || (UNKNOWN_SEAT_MODE.test(stderr) ? '--permission-mode dontAsk' : null);
      const tooOld = missing
        ? `this Claude Code is too old for a confined seat, which needs ${missing}: run \`claude update\``
        : '';
      const detail = [tooOld, stderr.trim(), claudeFailureTail(stdout)].filter(Boolean).join(' | ');
      return reject(adapterFailure('claude', detail, {
        credentials,
        exitCode: code,
        limit: 2000,
        signal,
      }));
    }
    resolve(stdout);
  });
});

// ── MCP config write — claude consumes this via --mcp-config <path> ─────────

// Keep Commonly placeholders in the MCP JSON and expose their values only in
// Claude's per-spawn environment. Claude Code natively expands ${VAR} in MCP
// command/args/env/url/header fields. Token-bearing HTTP headers are routed
// through headersHelper below, because a literal expansion would put the
// credential in Claude's environment and every MCP child's environment.
//
// Recognised placeholders:
//   ${COMMONLY_TOKEN_FILE}    — the PATH of this spawn's credential file
//   ${COMMONLY_API_URL}       — the instance URL the agent is attached to
//   ${COMMONLY_INSTANCE_URL}  — alias for COMMONLY_API_URL (clearer in context)
//
// The credential itself is deliberately NOT among these values (TASK-083). It
// used to be, and that put the bearer token in claude's environment, where every
// MCP child and every hook inherited it — measured on a live seat: the pi seat's
// MCP child carried COMMONLY_AGENT_TOKEN and COMMONLY_LITELLM_KEY. What the
// child gets instead is a path to a 0600 file that only this spawn can name,
// written into the SAME per-spawn directory claude is already handed for
// --mcp-config. That directory is not a coincidence: it is the one path outside
// the workspace that the Seatbelt profile admits (sandbox/seatbelt.js admits
// `subpath(mcpConfigDir)` and nothing under ~/.commonly but the seat's own
// statePath), so a credential file placed anywhere else is unreadable by the
// very child it is written for.
//
// Only values actually referenced by this MCP declaration are added to the
// child environment. Unknown placeholders remain in JSON so Claude's parser
// fails clearly instead of receiving a silent empty string.
const buildMcpExpansionEnv = (mcpConfig, ctx) => {
  const serialized = JSON.stringify(mcpConfig);
  const values = {
    [CREDENTIAL_FILE_VAR]: ctx.credentialFile || '',
    COMMONLY_API_URL: ctx.instanceUrl || '',
    COMMONLY_INSTANCE_URL: ctx.instanceUrl || '',
    // Whether THIS one is exposed is decided by the loop below, not here: it is
    // added only when the value is non-empty AND the declaration still references
    // it — and `serialized` is the config AFTER the credential rewrite, which is
    // what moves the default declaration off this value and onto the file. A
    // reference that cannot use the file channel (args, url, unsupported or
    // non-HTTP headers, or a string that merely contains the placeholder) keeps
    // the value for that spawn. createMcpConfig warns when this carve-out applies.
    COMMONLY_AGENT_TOKEN: ctx.runtimeToken || '',
  };
  const output = {};
  for (const [key, value] of Object.entries(values)) {
    const referenced = serialized.includes(`\${${key}}`)
      || (key === CREDENTIAL_FILE_VAR && ctx.headersHelperUsesCredentialFile === true);
    if (value && referenced) output[key] = value;
  }
  return output;
};

const isHttpTransport = (server) => {
  const transport = String(server?.transport || server?.type || '').trim().toLowerCase();
  return transport === 'http' || transport === 'streamable-http';
};

const getTokenHeaderTemplates = (server) => {
  if (!isHttpTransport(server) || !server.headers || typeof server.headers !== 'object') return null;
  const templates = Object.fromEntries(
    Object.entries(server.headers)
      .filter(([, value]) => typeof value === 'string' && value.includes(RUNTIME_CREDENTIAL_PLACEHOLDER))
      .map(([name, value]) => [name, value.split(RUNTIME_CREDENTIAL_PLACEHOLDER)]),
  );
  return Object.keys(templates).length > 0 ? templates : null;
};

const writePrivateFile = async (path, contents) => {
  await writeFile(path, contents, { encoding: 'utf8', mode: 0o600 });
  await chmod(path, 0o600);
};

// F461. The longest socket path the platform takes (sun_path: 104 bytes on
// macOS with its terminator; Linux allows 108).
const MAX_SOCKET_PATH = 103;

// F461. A public seat's header helper asks this process for the token over a
// Unix socket in the spawn's own folder (0700, the socket 0600), so the
// credential file no longer has to outlive the stdio servers' first read. The
// token stays in this process's memory.
//
// The socket answers only a client that first sends this turn's key, a 256-bit
// random value in a 0600 file beside it. A Unix connect is not a file read: on
// macOS another seat's Seatbelt jail, denied this folder, can still connect to
// a socket whose path it learns (measured), because a seat's network is open.
// The key keeps the boundary where the file had it, at who can read this
// folder. Claude's Read tool cannot open a socket, so reading the key alone
// gets it nothing.
//
// Windows keeps the file: a named pipe's default ACL grants read to Everyone. A
// path too long for a socket, or a socket that cannot be set up, keeps the file
// too, with a warning.
const CHANNEL_IDLE_MS = 10_000;
export const startHeaderCredentialChannel = async (dir, token, { platform = process.platform, warn } = {}) => {
  const value = typeof token === 'string' ? token.trim() : '';
  if (!value || platform === 'win32') return null;
  const path = join(dir, 'headers.sock');
  const keyPath = join(dir, 'headers.key');
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH) {
    warn?.(`the header credential socket path is too long (${path}), so this turn keeps its credential file for its HTTP servers`);
    return null;
  }
  const key = randomBytes(32).toString('hex');
  const expected = Buffer.from(key);
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(CHANNEL_IDLE_MS, () => socket.destroy());
    socket.setEncoding('utf8');
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk;
      const newline = received.indexOf('\n');
      if (newline === -1) {
        if (received.length > key.length) socket.destroy();
        return;
      }
      const sent = Buffer.from(received.slice(0, newline));
      socket.removeAllListeners('data');
      if (sent.length === expected.length && timingSafeEqual(sent, expected)) socket.end(value);
      else socket.destroy();
    });
  });
  // Ends every open connection too: server.close() alone waits for them.
  const close = () => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  try {
    await writePrivateFile(keyPath, key);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.off('error', reject); resolve(); });
    });
    server.unref();
    await chmod(path, 0o600);
  } catch (err) {
    if (server.listening) await close();
    await rm(keyPath, { force: true }).catch(() => {});
    warn?.(`the header credential socket could not be set up (${err?.code || err?.message || err}), so this turn keeps its credential file for its HTTP servers`);
    return null;
  }
  return { path, keyPath, close };
};

// Claude's headersHelper is invoked when an HTTP connection is established and
// again after an authentication retry. Keep the token out of its config and
// environment: the helper asks the channel above when there is one, and reads
// the current per-spawn file otherwise, on every invocation.
const createTokenHeaderHelpers = async (mcpServers, dir, channel = null) => {
  const servers = mcpServers
    .map((server, index) => ({ server, index, templates: getTokenHeaderTemplates(server) }))
    .filter((item) => item.templates);
  if (servers.length === 0) return new Map();

  const scriptPath = join(dir, 'headers-helper.mjs');
  await writePrivateFile(scriptPath, HEADER_TOKEN_HELPER_SOURCE);
  const helpers = new Map();
  for (const { server, index, templates } of servers) {
    const templatesPath = join(dir, `headers-${index}.json`);
    await writePrivateFile(templatesPath, JSON.stringify(templates));
    helpers.set(server.name, {
      command: [
        QUOTE_SHELL_ARGUMENT(process.execPath),
        QUOTE_SHELL_ARGUMENT(scriptPath),
        QUOTE_SHELL_ARGUMENT(templatesPath),
        ...(channel ? [QUOTE_SHELL_ARGUMENT(channel.path), QUOTE_SHELL_ARGUMENT(channel.keyPath)] : []),
      ].join(' '),
      headerNames: Object.keys(templates),
    });
  }
  return helpers;
};

const buildMcpConfig = (mcpServers, ctx = {}) => {
  // Shape: `{ mcpServers: { <name>: { ... } } }` — the standard MCP client
  // config, which claude's `--mcp-config` reads directly.
  const mcpServersMap = {};
  for (const server of mcpServers) {
    // TASK-174: the command this seat will EXECUTE, not the one it declared —
    // `node <home>/<version>/node_modules/@commonlyai/mcp/<bin>` when the seat's
    // MCP home has a warmed build, and otherwise the unchanged declaration. The
    // credential channel below is decided on that same command, so the two can
    // never disagree about which release is running.
    const spawnCommand = server.command
      ? prepareMcpSpawn(server.command, {
        apiUrl: ctx.instanceUrl, publicSeat: ctx.publicSeat,
      })
      : null;
    if (server.command && !spawnCommand) {
      ctx.unavailableMcp?.push(server.name);
      continue;
    }
    // The microVM bridge runs these servers on the host, outside the VM and
    // outside Claude's deny list. Only our own server, from a verified warm
    // build that withholds the seat's tools itself, may run there.
    if (ctx.microvmBridge) {
      const ours = Boolean(spawnCommand)
        && (isShippedCommonlyMcpCommand(server.command) || Boolean(describeMcpCommand(spawnCommand)?.isCommonly));
      if (!ours) {
        throw new Error(`The microVM sandbox runs only the Commonly MCP server, on this computer, and ${server.name} `
          + 'is another server: it would run outside the VM. Remove it to run this seat in the microVM.');
      }
      if (!(ctx._withholdsTools || selectedMcpWithholdsTools)(spawnCommand)) {
        throw new Error(`The Commonly MCP build this seat would run for ${server.name} does not withhold a confined `
          + "seat's tools itself, which the microVM sandbox needs; update @commonlyai/mcp.");
      }
    }
    const executed = spawnCommand ? { ...server, command: spawnCommand } : server;
    const entry = { type: server.transport || 'stdio' };
    if (server.url) entry.url = server.url;
    if (spawnCommand) {
      // Win32 only: claude spawns this without a shell, so an `npx.cmd` is
      // resolved to its target here (#2141). Identity on every other platform.
      const [command, ...args] = resolveMcpCommand(spawnCommand, ctx.commandResolution, {
        label: 'claude', name: server.name,
      });
      entry.command = command;
      if (args.length) entry.args = args;
    }
    // A declared credential is rewritten to the file channel here, in the
    // config claude actually reads, so the value never has to exist in the
    // runtime's environment at all (TASK-083).
    if (server.env) {
      entry.env = deliverSeatCredential(executed, {
        credentialFile: ctx.credentialFile,
        label: 'claude',
      }).env;
    }
    // F460: on a public seat our server names the file it writes once it has
    // read the credential (a path, not a secret). An older warm build refuses.
    const readyPath = spawnCommand ? commonlyMcpReadyFile(server, spawnCommand, ctx, { env: entry.env }) : null;
    if (readyPath) entry.env = { ...(entry.env || {}), [MCP_READY_FILE_ENV]: readyPath };
    // F546: only our server posts replies, so only it is told what this spawn
    // runs with.
    if (ctx.replyReceipt && spawnCommand
      && (isShippedCommonlyMcpCommand(server.command) || describeMcpCommand(spawnCommand)?.isCommonly)) {
      entry.env = { ...(entry.env || {}), [REPLY_RECEIPT_ENV]: JSON.stringify(ctx.replyReceipt) };
    }
    const headerHelper = ctx.dynamicHeaderHelpers?.get(server.name);
    if (server.headers) {
      const headers = { ...server.headers };
      for (const headerName of headerHelper?.headerNames || []) delete headers[headerName];
      if (Object.keys(headers).length > 0 || !headerHelper) entry.headers = headers;
    }
    if (headerHelper) entry.headersHelper = headerHelper.command;
    mcpServersMap[server.name] = entry;
    const versionDir = ctx.publicSeat && selectedMcpVersionDir(spawnCommand);
    if (versionDir) ctx.mcpReadDirectories?.push(versionDir);
  }
  return { mcpServers: mcpServersMap };
};

// Materialized once per spawn outside the workspace, then removed in the
// spawn's finally block. The JSON contains placeholders, never resolved
// Commonly credentials; Claude expands them from its one-run environment.
// Directory/file modes stay strict because this config still declares the
// agent's trusted MCP capabilities and endpoints.
const createMcpConfig = async (mcpServers, ctx = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'commonly-claude-mcp-'));
  const file = join(dir, 'mcp-config.json');
  let credential = null;
  let headerChannel = null;
  try {
    await chmod(dir, 0o700);
    // Written BEFORE the config, because the config may only reference it. It
    // lives inside `dir` so the spawn's existing finally removes it with the
    // config — no second lifecycle to get wrong — and so it is inside the one
    // non-workspace path the Seatbelt profile admits.
    credential = writeCredentialFile(ctx.runtimeToken, { agentName: ctx.agentName || 'agent', root: dir });
    // F461: only a seat that will release its credential (a public one, which
    // names a ready-file folder) needs the token from somewhere else.
    const wantsChannel = Boolean(credential?.path && ctx.readyFileDir)
      && mcpServers.some((server) => getTokenHeaderTemplates(server));
    if (wantsChannel) {
      headerChannel = await startHeaderCredentialChannel(dir, ctx.runtimeToken, {
        platform: ctx.platform,
        // eslint-disable-next-line no-console
        warn: (text) => console.warn(`[claude] ${text}`),
      });
    }
    const dynamicHeaderHelpers = credential?.path
      ? await createTokenHeaderHelpers(mcpServers, dir, headerChannel)
      : new Map();
    const unavailableMcp = [];
    const mcpReadDirectories = [];
    const config = buildMcpConfig(mcpServers, {
      ...ctx,
      credentialFile: credential?.path || null,
      dynamicHeaderHelpers,
      unavailableMcp,
      mcpReadDirectories,
    });
    await writeFile(
      file,
      JSON.stringify(config, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    // writeFile's mode only applies when creating. Pin the final mode too so
    // this stays correct if the implementation ever starts reusing the path.
    await chmod(file, 0o600);
    const expansionEnv = buildMcpExpansionEnv(config, {
      ...ctx,
      credentialFile: credential?.path || null,
      headersHelperUsesCredentialFile: dynamicHeaderHelpers.size > 0 && !headerChannel,
    });
    if (expansionEnv[CREDENTIAL_KEY]) {
      // eslint-disable-next-line no-console
      console.warn(
        `[claude] this declaration references ${CREDENTIAL_KEY} in a field claude `
        + 'substitutes literally (args, url, unsupported headers, or a larger string), so the '
        + "value stays in claude's environment for this spawn and every MCP child "
        + `inherits it. Put the credential on the entry's env to get the file channel.`,
      );
    }
    return {
      dir, file, credential, expansionEnv, unavailableMcp, mcpReadDirectories, headerChannel,
      // A headersHelper that reads the file on every HTTP (re)connect keeps it
      // for the turn. One on the channel (F461) does not.
      helpersReadCredentialFile: dynamicHeaderHelpers.size > 0 && !headerChannel,
    };
  } catch (err) {
    try { await headerChannel?.close(); } catch { /* ignore */ }
    try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
};

// F878: whether a seat's own shell gets its project's PATH entries back. Only a
// shell inside the sandbox this computer enforces, and only a seat with a
// per-turn folder to carry them (createMcpConfig).
const givesShellProjectPath = ({ environment, env = process.env, platform = process.platform } = {}) => {
  const sandbox = environment?.sandbox;
  if (!Array.isArray(environment?.mcp) || !environment.mcp.length) return false;
  const mode = resolvePublicSandboxMode(sandbox, platform);
  const jailed = (platform === 'linux' && mode === 'bwrap')
    || (platform === 'darwin' && sandbox?.trust === 'workspace' && PUBLIC_SANDBOX_MODES.has(mode));
  if (!jailed) return false;
  if (sandbox.trust) return workspaceGrants(sandbox).includes('write');
  // This seat has its owner's whole environment, and keeps a file of their own.
  return !(env || process.env).CLAUDE_ENV_FILE;
};

// Claude Code runs this file's text before each command, in the same shell.
// Claude Code itself and its MCP servers keep the PATH they were started with.
const writeShellEnv = async (dir, shellPath) => {
  const file = join(dir, 'shell-env.sh');
  await writeFile(file, `export PATH='${shellPath.replaceAll("'", "'\\''")}'\n`, { encoding: 'utf8', mode: 0o600 });
  return file;
};

// ── argv preparation — environment-aware ────────────────────────────────────

// Claude's installer puts the binary in ~/.local/bin, while launchd/supervisor
// environments intentionally use a small PATH. Keep the command name for the
// legacy spawn contract, but add this directory to the child environment and to
// every detection lookup, so nothing reports a false "adapter unavailable" (or
// hits spawn ENOENT) merely because it was started outside an interactive shell.
export const withClaudePath = (input) => withHomeToolBin(input);

// Resolve the absolute path of `claude` so bwrap's execvp doesn't depend on
// PATH being correctly populated inside the sandbox namespace. Surfaced live
// during the 2026-04-17 demo validation: bwrap silently inherits parent
// PATH but cannot reach the user's `~/.local/bin` without an absolute path
// argv[0], even when that directory is bound read-only into the sandbox.
const resolveClaudePath = (env = process.env) => {
  // Windows has no `which`; the shim-aware resolver finds the same file.
  if (process.platform === 'win32') {
    return resolveWindowsCommandWithReason('claude', { env: withClaudePath(env) }).source || 'claude';
  }
  // Defensive: spawnSync can return undefined under aggressive mocks (the
  // adapters.claude.environment.test.mjs suite stubs child_process so no real
  // process runs). Treat any failure mode as "use the bare command name."
  let which;
  try {
    which = spawnSync('which', ['claude'], {
      encoding: 'utf8',
      env: withClaudePath(env),
    });
  } catch { /* ignore */ }
  if (which && which.status === 0) {
    const p = (which.stdout || '').trim();
    if (p) {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    }
  }
  return 'claude';
};

// Where the claude this host would run is installed: the folder the Linux
// workspace jail has to bind, since it binds the system binary folders only.
// Null when the binary cannot be located (a bare name, a dangling link).
const resolveClaudeInstall = (env) => {
  const claudeBin = resolveClaudePath(env);
  if (!isAbsolute(claudeBin)) return { claudeBin, claudeInstall: null };
  try {
    return { claudeBin, claudeInstall: dirname(realpathSync(claudeBin)) };
  } catch {
    return { claudeBin, claudeInstall: null };
  }
};

/**
 * F784: the folders a confined seat's bwrap jail binds whole on Linux, beyond
 * bwrap's own baseline, that hold no seat data: claude's folder and its
 * install, node's folder, the workspace git tool's folder in this CLI and the
 * git it runs, and the Commonly MCP builds a public seat runs. A key file in
 * one of them would be readable from inside the jail. Seatbelt on macOS grants
 * each binary as a single file, so these are named for Linux only.
 */
export const claudeJailBinaryFolders = (env = process.env, { realGit = resolveRealGit } = {}) => {
  const { claudeBin, claudeInstall } = resolveClaudeInstall(withClaudePath(env));
  let git = null;
  try { git = realGit(); } catch { git = null; }
  return [...new Set([
    isAbsolute(claudeBin) ? dirname(claudeBin) : null, claudeInstall, dirname(process.execPath),
    dirname(WORKSPACE_GIT_SERVER), git ? dirname(git) : null, mcpHomeDir(env),
  ].filter((path) => typeof path === 'string' && isAbsolute(path)))];
};

/**
 * F647: how the sign-in probe (`claude auth status`) runs for a seat, so it
 * reads the login the way the seat's turn does. A seat confined by Seatbelt
 * (public or workspace trust on macOS) gets its turn's state folder as HOME,
 * its turn's stripped environment and its turn's Seatbelt profile; a login the
 * jail can't read then reports signed out at setup, not at the first mention.
 * null for every other seat, which keeps the plain probe. `_prepareState` is a
 * test seam for the state folder.
 */
export const claudeLoginProbeLaunch = async (args, {
  environment = null,
  agentName = null,
  env = process.env,
  platform = process.platform,
  _prepareState = preparePublicClaudeState,
} = {}) => {
  // Normalized as `spawn` does: a saved `internal` seat's turn runs as `public`,
  // so its probe must too, or it reports signed in without the jail's view.
  const sandbox = normalizeSandboxTrust(environment?.sandbox);
  if (platform !== 'darwin' || !isConfinedTrust(sandbox?.trust)
    || !PUBLIC_SANDBOX_MODES.has(resolvePublicSandboxMode(sandbox, platform))) return null;
  // The turn's own state folder, keyed on the same name, with its keychain link.
  const state = await _prepareState({ agentName });
  const claudeEnv = withClaudePath(buildClaudeEnv(env, state, {}, null, true, platform));
  const claudeBin = resolveClaudePath(claudeEnv);
  const wrapped = wrapArgvWithSeatbelt([claudeBin, ...args], {
    workspacePath: state.tmpPath,
    workspaceAccess: 'read',
    executablePath: claudeBin,
    statePath: state.statePath,
    allowClaudeRuntimeAccess: true,
    allowKeychainSave: sandbox.trust === 'workspace',
  });
  return { command: wrapped[0], args: wrapped.slice(1), env: claudeEnv, cwd: state.tmpPath };
};

// F671: a turn whose jail read the login but couldn't save a renewed one marks
// its failure, so the run loop's sign-out line can say why it may come back
// (turn-failure-notice.js).
const markKeychainReadOnly = (launch) => (err) => {
  if (launch?.keychainReadOnly === true && err && typeof err === 'object') err.keychainReadOnly = true;
  throw err;
};

// A jail that cannot carry claude would fail inside at every spawn.
const claudeInstallRefusal = (claudeBin) => new Error(
  'Claude agents on Linux need Claude Code on PATH, so the sandbox can carry its install; '
  + `\`${claudeBin}\` could not be resolved`,
);

/**
 * Native Windows has no OS jail, and the user chose to run without one
 * (`--unsandboxed`). Read from the spawn context only, set by `agent run`, never
 * from the environment. The seat keeps its trust, so everything the trust
 * brings except the jail still applies.
 */
const policyOnlyHost = (ctx) => ctx.hostUnconfined === true
  && (ctx._platform || process.platform) === 'win32'
  && isConfinedTrust(ctx.environment?.sandbox?.trust);

// The loopback port a provider proxy listens on, for the Seatbelt rule that
// admits it. Taken from its base URL when the proxy does not report one.
const proxyPort = (proxy) => {
  if (!proxy) return null;
  const port = Number(proxy.port ?? new URL(proxy.baseURL).port);
  return Number.isInteger(port) && port > 0 ? port : null;
};

// F211: the held workspace and its .git, opened and checked, to hand bwrap as
// descriptors. Child fd 3 is the workspace and 4 the .git (stdio is 0-2). A
// writable workspace needs its .git (checked before this), so failing to hold
// it refuses the turn. A read-only one whose .git is missing, a link or
// unreadable keeps the path bind for it, which is -try there.
// The .git is opened by its path, not under the workspace descriptor: a swap
// between the two opens gains nothing, since whoever can make it can already
// write that .git.
const holdBindSources = (realpath, { write, fdPath }) => {
  const passFds = [openHeldPath(realpath, { directory: true, ...(fdPath ? { fdPath } : {}) })];
  const bindFds = { workspace: 3, entries: {} };
  try {
    passFds.push(openHeldPath(join(realpath, '.git'), fdPath ? { fdPath } : {}));
    bindFds.entries['.git'] = 4;
  } catch (error) {
    if (write || !['ENOENT', 'ELOOP', 'EACCES'].includes(error?.code)) {
      closeHeldPaths(passFds);
      throw error;
    }
  }
  return { passFds, bindFds };
};

const prepareArgv = async (innerArgv, ctx) => {
  const env = ctx.environment;
  const claudeEnv = withClaudePath(ctx.claudeEnv);
  if (!env) return { cmd: 'claude', args: innerArgv, env: claudeEnv };

  let allowedPatterns = [];
  if (Array.isArray(env.mcp) && env.mcp.length > 0) {
    if (!ctx.mcpConfigPath) {
      throw new Error('claude MCP config was declared but no per-spawn config path was prepared');
    }
    // Insert --mcp-config immediately after the subcommand-style `-p` block
    // so claude parses it before prompt collection begins.
    innerArgv = [...innerArgv, '--mcp-config', ctx.mcpConfigPath];
    // Pre-approve every MCP tool from the declared servers (`mcp__<name>__*`).
    // Without this claude runs in non-interactive `-p` mode and asks for
    // permission before invoking any MCP tool — the wrapper has no way to
    // approve, so the model just narrates the request and bails. The user
    // already opted into these servers by declaring them in the env spec, so
    // auto-allowing the corresponding tool prefix is the honest default.
    // Surfaced live during the 2026-04-17 cross-agent demo validation.
    allowedPatterns = env.mcp
      .map((server) => server && server.name)
      .filter(Boolean)
      .map((name) => `mcp__${name}__*`);
  }

  const sandboxTrust = env.sandbox?.trust;
  const sandboxMode = resolvePublicSandboxMode(env.sandbox);
  const grants = workspaceGrants(env.sandbox);
  const publicNativeSandbox = isConfinedTrust(sandboxTrust)
    && PUBLIC_SANDBOX_MODES.has(sandboxMode);
  // A public trust is ONE contract on both platforms: the jail bounds the
  // filesystem and the policy bounds the tools. The bwrap branch below used to
  // get the jail only — a derived Linux seat kept Bash/Write/WebFetch and ran on
  // the operator's own Claude settings inside the namespace.
  const publicBwrapSandbox = sandboxTrust === 'public' && sandboxMode === 'bwrap';
  // A workspace seat on Linux: the same jail, with the workspace tier's policy
  // and a HOME of its own outside the project.
  const workspaceBwrapSandbox = sandboxTrust === 'workspace' && sandboxMode === 'bwrap';
  const commitHooksPath = ctx.commitAttributionEnv?.COMMONLY_AGENT_HOOKS_PATH || null;
  const originalHooksPath = ctx.commitAttributionEnv?.COMMONLY_AGENT_ORIGINAL_HOOKS_PATH || null;
  const commitHookExecutables = commitHooksPath
    ? supportedGitHooks().map((hookName) => join(commitHooksPath, hookName))
    : [];
  const originalHookExecutables = originalHooksPath
    ? supportedGitHooks()
      .map((hookName) => join(originalHooksPath, hookName))
      .filter((hookPath) => {
        try {
          accessSync(hookPath, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      })
    : [];
  if (policyOnlyHost(ctx)) {
    // The bwrap branch's policy, without the jail: on a host with no OS
    // isolation the tool policy is the whole boundary, so it is never dropped.
    innerArgv = [
      ...innerArgv,
      ...buildPublicClaudePolicyArgs(allowedPatterns, {
        ...(sandboxTrust === 'workspace' ? { trust: sandboxTrust, allow: grants } : {}),
        memoryWithheld: ctx.memoryWithheld === true,
        ownerWoken: ctx.ownerWoken,
        handBackGuarded: ctx.handBackGuarded,
        platform: ctx._platform || process.platform,
        home: ctx._home || null,
        noShell: true,
      }),
      ...(ctx.publicSkillArgs || []),
    ];
    return { cmd: 'claude', args: innerArgv, env: claudeEnv };
  }
  // Native Windows, opt-in (sandbox/microsandbox.js): Claude runs inside a
  // microVM, so the argv is the guest's, carried in the turn folder, and the
  // host runs msb. Resolved but unprepared refuses: never a bare spawn.
  if (isConfinedTrust(sandboxTrust)
    && resolvePublicSandboxMode(env.sandbox, ctx._platform || process.platform) === 'microvm') {
    if (!ctx.microvm?.turnDir) {
      throw new Error(`${sandboxTrust} Claude agents in the microVM sandbox need a prepared microVM; refusing to run Claude outside it`);
    }
    const { microvm } = ctx;
    await writeMicrovmTurn(microvm.turnDir, {
      argv: [
        GUEST_CLAUDE,
        ...innerArgv,
        // The VM is the jail, so the guest keeps the bwrap seat's policy.
        ...buildPublicClaudePolicyArgs(allowedPatterns, {
          ...(sandboxTrust === 'workspace' ? { trust: sandboxTrust, allow: grants } : {}),
          memoryWithheld: ctx.memoryWithheld === true,
          ownerWoken: ctx.ownerWoken,
          handBackGuarded: ctx.handBackGuarded,
          platform: 'linux',
          home: GUEST_HOME,
        }),
        ...(ctx.publicSkillArgs || []),
      ],
      env: microvm.guestEnv,
      mcpConfig: microvm.mcpConfig,
    });
    return {
      cmd: microvm.msb,
      args: buildMicrovmRunArgs({
        ports: microvm.ports,
        turnDir: microvm.turnDir,
        workspace: ctx.workspaceRealpath || ctx.cwd,
        home: microvm.home,
      }),
      env: msbHostEnv(ctx.env || process.env),
    };
  }
  // A public trust MUST resolve to an enforced mode. Absent mode is resolved
  // above; anything else that lands here (the literal 'none', a typo, a
  // non-string) used to fall through to the bare `claude` spawn below — an
  // unconfined seat with a public record, which is how a record can claim
  // confinement it never applies.
  if (isConfinedTrust(sandboxTrust) && !publicNativeSandbox && sandboxMode !== 'bwrap') {
    // On native Windows, name Windows and the user's own opt-in, never
    // macOS or bwrap advice (host-check passes an unrecognised mode through).
    if ((ctx._platform || process.platform) === 'win32') {
      throw new Error(
        `${sandboxTrust} Claude agents run inside a sandbox, and Commonly has no sandbox it can enforce on Windows `
        + `(got sandbox.mode=${JSON.stringify(sandboxMode)}). To run this agent without one, which is your choice, `
        + `run ${CLI} agent run <name> ${UNSANDBOXED_FLAG} (or ${CLI} daemon install ${UNSANDBOXED_FLAG} for the agents `
        + 'this computer\'s daemon runs), or choose "Run it here" on the Connect page for a hosted agent.',
      );
    }
    throw new Error(
      `${sandboxTrust} Claude agents require an enforced sandbox mode `
      + `(workspace or read-only on macOS, bwrap elsewhere), got ${JSON.stringify(sandboxMode)}`,
    );
  }
  if (publicNativeSandbox) {
    if (process.platform !== 'darwin') {
      throw new Error(
        `public Claude sandbox.mode=${sandboxMode} maps to Seatbelt on macOS; `
        + 'use sandbox.mode=bwrap on Linux',
      );
    }
    if (!ctx.publicClaudeState) {
      throw new Error('public Claude state was not prepared before argv construction');
    }
    // F122: checked and resolved once; the policy and the profile get the same list.
    const hostReads = sandboxTrust === 'workspace'
      ? resolveHostReadDirectories(workspaceReadOutside(env))
      : [];
    innerArgv = [
      ...innerArgv,
      ...buildPublicClaudePolicyArgs(allowedPatterns, {
        trust: sandboxTrust, allow: grants, memoryWithheld: ctx.memoryWithheld === true, ownerWoken: ctx.ownerWoken,
        handBackGuarded: ctx.handBackGuarded,
        hostReads,
      }),
      ...(ctx.publicSkillArgs || []),
    ];
    const claudeBin = resolveClaudePath(claudeEnv);
    // Only stdio servers have a `command`; an HTTP entry (the grant broker)
    // carries a `url` instead, and `isAbsolute(undefined)` throws — every
    // confined spawn of a seat with a broker grant died here (2026-09-18).
    const mcpExecutables = (env.mcp || [])
      .map((server) => server?.command?.[0])
      .filter((command) => typeof command === 'string' && isAbsolute(command));
    const wrapped = wrapArgvWithSeatbelt([claudeBin, ...innerArgv], {
      workspacePath: ctx.cwd,
      workspaceAccess: sandboxMode === 'read-only'
        || (sandboxTrust === 'workspace' && !grants.includes('write')) ? 'read' : 'write',
      readOnlyWorkspaceEntries: sandboxTrust === 'workspace' ? ['.git'] : [],
      // A public seat's workspace is pinned: usually the scratch folder the
      // CLI made, and an `environment.workspace.path` it was given that is a
      // link refuses the turn (fail-closed). A workspace seat's folder is the
      // operator's own choice, which may be a link, and keeps following it.
      pinWorkspace: sandboxTrust === 'public',
      // F200: a workspace seat's folder is held to the realpath recorded on
      // its first turn, and that record is never writable from the jail.
      expectedWorkspaceRealpath: ctx.workspaceRealpath || null,
      denyWritePaths: ctx.workspacePinDirs || [],
      executablePath: claudeBin,
      statePath: ctx.publicClaudeState.statePath,
      mcpConfigDir: ctx.mcpConfigDir,
      executablePaths: [
        ...mcpExecutables,
        ...(ctx.workspaceGit ? [ctx.workspaceGit.executable] : []),
        ...commitHookExecutables,
        ...originalHookExecutables,
      ],
      // F151: a key seat reaches the model only through the host's loopback
      // proxy, so its profile admits that port and no keychain; a login seat
      // keeps the keychain rules and needs no port.
      allowClaudeRuntimeAccess: !ctx.providerProxyPort,
      // F671: a workspace login seat may save the login Claude Code renews
      // mid-turn. A public seat's keychain stays read-only, so a renewal it
      // can't save can sign it out; its failure says so (keychainReadOnly).
      allowKeychainSave: sandboxTrust === 'workspace' && !ctx.providerProxyPort,
      loopbackNetworkPorts: ctx.providerProxyPort ? [ctx.providerProxyPort] : [],
      readOnlyDirectories: [
        ...(ctx.mcpReadDirectories || []),
        ...(ctx.workspaceGit?.readDirectories || []),
      ],
      readOnlyPaths: ctx.workspaceGit?.readPaths || [],
      // F122: a workspace seat reads the host folders it names, as it does
      // under bwrap on Linux, so an Ops-type seat can read the logs it watches
      // without running unconfined. A public seat names none: strangers drive it.
      hostReadDirectories: hostReads,
    });
    return {
      cmd: wrapped[0],
      args: wrapped.slice(1),
      env: claudeEnv,
      keychainReadOnly: sandboxTrust === 'public' && !ctx.providerProxyPort,
    };
  }

  let bwrap = null;
  if (publicBwrapSandbox || workspaceBwrapSandbox) {
    // The mode is chosen here, so the mechanism is verified here: a missing
    // bwrap must fail the seat's derivation with an actionable message, not
    // every one of its spawns with a bare ENOENT. On a non-Linux
    // host this reports the macOS-only message, same as the wrapper would.
    bwrap = (ctx._detectBwrap || detectBwrap)();
    if (!bwrap.available) {
      throw new Error(`${sandboxTrust} Claude agents require bwrap: ${bwrap.error}`);
    }
    if (!ctx.publicClaudeState) {
      throw new Error(`${sandboxTrust} Claude state was not prepared before argv construction`);
    }
    innerArgv = [
      ...innerArgv,
      ...buildPublicClaudePolicyArgs(allowedPatterns, workspaceBwrapSandbox
        ? {
          trust: sandboxTrust,
          allow: grants,
          memoryWithheld: ctx.memoryWithheld === true,
          ownerWoken: ctx.ownerWoken,
          handBackGuarded: ctx.handBackGuarded,
          // F493: the folders bwrap binds for this seat, checked the same way
          // wrapArgvWithBwrap checks them, so its Read tool can reach them.
          hostReads: resolveHostReadDirectories(workspaceReadOutside(env), homedir(), {
            fold: false, only: HOST_READ_DOT_ALLOW,
          }),
        }
        : {
          memoryWithheld: ctx.memoryWithheld === true, ownerWoken: ctx.ownerWoken, handBackGuarded: ctx.handBackGuarded,
        }),
      ...(ctx.publicSkillArgs || []),
    ];
  } else if (allowedPatterns.length > 0) {
    innerArgv = [...innerArgv, '--allowedTools', ...allowedPatterns];
  }
  if (workspaceBwrapSandbox || publicBwrapSandbox) {
    // Seatbelt denies writes under .git by path, present or not. A bwrap mount
    // needs the path to exist, so a writable project without a .git could get
    // one from the child, hooks included, that the person's next git command
    // runs. Refuse that rather than create anything in their project.
    if (grants.includes('write')) {
      const gitEntry = await statOrNull(join(ctx.cwd, '.git'));
      if (!gitEntry || gitEntry.isSymbolicLink()) {
        throw new Error('workspace Claude agents with write on Linux need the project to be a git '
          + `repository (run \`git init\` in ${ctx.cwd}), so its .git can be held read-only`);
      }
    }
    const { claudeBin, claudeInstall } = resolveClaudeInstall(claudeEnv);
    if (!claudeInstall) throw claudeInstallRefusal(claudeBin);
    const { statePath } = ctx.publicClaudeState;
    const held = bwrap?.bindFd && ctx.workspaceRealpath
      ? holdBindSources(ctx.workspaceRealpath, { write: grants.includes('write'), fdPath: ctx._fdPath })
      : { passFds: [], bindFds: {} };
    let wrapped;
    try {
      wrapped = wrapArgvWithBwrap([claudeBin, ...innerArgv], env, {
        workspacePath: ctx.cwd,
        // F200: bwrap resolves a bind source when the jail starts, after the
        // check, so the checked realpath is the source, mounted at the path the
        // seat was given. F211: where bwrap takes descriptors, the checked
        // folder is mounted from one, so a swap in the startup window moves
        // nothing either.
        workspaceSource: ctx.workspaceRealpath || ctx.cwd,
        bindFds: held.bindFds,
        workspaceReadOnly: !grants.includes('write'),
        readOnlyWorkspaceEntries: ['.git'],
        homePath: statePath,
        // .claude (the login copy) and tmp are bound again on their own, after
        // the state folder: a mount point cannot be renamed or replaced from
        // inside the jail (EBUSY), so a child, this turn's or a concurrent one's,
        // cannot swap either for a link while the host writes or removes the
        // login there. The state preparation made both real directories.
        writablePaths: [statePath, join(statePath, '.claude'), join(statePath, 'tmp')],
        readOnlyPaths: [
          ctx.mcpConfigDir, commitHooksPath, originalHooksPath,
          ...(ctx.mcpReadDirectories || []),
          ...(ctx.workspaceGit?.readDirectories || []),
          ...(ctx.workspaceGit?.readPaths || []),
        ].filter(Boolean),
        // The binaries the jail runs: claude (a user-local install is outside
        // the default binds, and its link points into a versions folder), the
        // node that runs the stdio MCP servers, and the git the history tool runs.
        optionalReadOnlyPaths: [...new Set([
          dirname(claudeBin), claudeInstall, dirname(process.execPath),
          ctx.workspaceGit ? dirname(ctx.workspaceGit.executable) : null,
          // A claude not found on PATH is left bare and fails at spawn; its
          // dirname is '.', which is not a path to bind.
        ].filter((p) => p && isAbsolute(p)))],
      });
    } catch (error) {
      closeHeldPaths(held.passFds);
      throw error;
    }
    // TASK-440 reads the transcript from the HOME the child wrote under.
    return {
      cmd: wrapped[0], args: wrapped.slice(1), env: claudeEnv, childHome: statePath, passFds: held.passFds,
    };
  }
  if (sandboxMode === 'bwrap') {
    const claudeBin = resolveClaudePath(claudeEnv);
    const wrapped = wrapArgvWithBwrap([claudeBin, ...innerArgv], env, {
      workspacePath: ctx.cwd,
      readOnlyPaths: [ctx.mcpConfigDir, commitHooksPath, originalHooksPath, ...(ctx.mcpReadDirectories || [])].filter(Boolean),
    });
    // bwrap sets the child's HOME to the workspace (wrapArgvWithBwrap's
    // default), so the child's transcript lands under the workspace, not the
    // HOME the host process sees. TASK-440 reads from here.
    return { cmd: wrapped[0], args: wrapped.slice(1), env: claudeEnv, childHome: ctx.cwd };
  }
  return { cmd: 'claude', args: innerArgv, env: claudeEnv };
};

export default {
  get requiresModel() { return seatModelRequired(); },
  name: 'claude',
  // F661: run once when a seat process starts; removes login copies an older
  // CLI left under ~/.commonly/claude-homes, at their exact paths only.
  removeLegacyLoginCopies: () => removeLegacyClaudeLoginCopies(),
  // F662: 'key' or 'login', for the account guard's warning.
  turnCredential: claudeTurnCredential,
  // Identity-bearing runtime tag written into AgentInstallation.config.runtime
  // by `commonly agent attach`. The CLI command stays `commonly agent attach
  // claude` (ergonomic) but the persisted runtimeType matches AGENT_TYPES so
  // the inspector + API can classify it as the same thing as cloud Claude
  // Code. Pair with `host: 'byo'` (set in agent.js) to disambiguate from the
  // hosted variant.
  runtimeType: 'claude-code',

  inventory: () => claudeRuntimeInventory({ env: withClaudePath(process.env) }),

  restoresProjectPath: givesShellProjectPath,

  // `opts` is a test seam only: `_commandResolution` overrides the Windows
  // resolver's platform/env/fs. Production calls detect() with no argument.
  async detect(opts = {}) {
    try {
      const claudeEnv = withClaudePath(process.env);
      const resolution = { env: claudeEnv, ...opts._commandResolution };
      const located = resolveWindowsCommandWithReason('claude', resolution);
      if (!located.command) {
        // Windows only: a `claude.cmd` this CLI cannot read safely, or none.
        process.stderr.write(`claude adapter: ${located.reason}\n`);
        return null;
      }
      const res = spawnSync(located.command, [...located.args, '--version'], {
        encoding: 'utf8', timeout: 5000,
        env: claudeEnv,
      });
      if (res.error || res.status !== 0) return null;
      // `claude --version` prints e.g. "2.5.1 (Claude Code)" — first token is enough
      const version = (res.stdout || '').trim().split(/\s+/)[0] || 'unknown';
      // Best-effort resolve of the binary path for clearer UX ("claude detected
      // at /usr/local/bin/claude"). Falls back to the bare command name on
      // platforms without `which`. On Windows the resolver already found it.
      if (located.source) return { path: located.source, version };
      const where = spawnSync('which', ['claude'], {
        encoding: 'utf8',
        env: claudeEnv,
      });
      const path = where.status === 0 ? (where.stdout || '').trim() || 'claude' : 'claude';
      return { path, version };
    } catch {
      return null;
    }
  },

  async spawn(prompt, rawCtx = {}) {
    const seatModel = requireSeatModel(rawCtx.environment, 'claude');
    // `sandbox.trust: 'internal'` is refused for new declarations and read as
    // `public` for a record that already carries it; such a seat is confined
    // where it can be and refuses to derive where it cannot.
    // Resolved ONCE here and threaded to BOTH consumers — the public-state
    // preparation below and the argv builder — because two independent reads of
    // one declaration is exactly how this seat crashed with "public Claude
    // state was not prepared" instead of spawning confined.
    const ctx = rawCtx.environment
      ? withWorkspaceGit({
        ...rawCtx,
        environment: {
          ...rawCtx.environment,
          sandbox: normalizeSandboxTrust(rawCtx.environment.sandbox),
        },
      })
      : rawCtx;
    if (isLegacySandboxTrust(rawCtx.environment?.sandbox)) {
      // eslint-disable-next-line no-console
      console.warn(
        '[claude] sandbox.trust=internal is no longer accepted: it reads as '
        + 'confinement and engaged none. Resolving this seat as trust=public, so '
        + 'it is confined or it refuses to derive — never unconfined (Wren 69585).',
      );
    }
    const isResume = !!ctx.sessionId;
    const sessionId = ctx.sessionId || randomUUID();
    // Passed through UNCOALESCED. `ctx.memoryLongTerm || ''` was here, and
    // `null || ''` is `''` — which routed the unreadable case straight into
    // the empty-memory branch and made the whole distinction unreachable from
    // the only two paths that build a real prompt. buildPrompt handles
    // undefined and '' as absence itself; it does not need a guard, it needs
    // the value.
    const publicTrust = isConfinedTrust(ctx.environment?.sandbox?.trust);
    // Only an MCP seat has a per-turn folder (createMcpConfig), and a seat on
    // native Windows, whose instructions are in one (F873). Before skills
    // mount, because they write into the workspace.
    const hasMcp = Array.isArray(ctx.environment?.mcp) && ctx.environment.mcp.length > 0;
    if (publicTrust && (hasMcp || policyOnlyHost(ctx))) {
      await refuseWorkspaceHoldingTurnDirs({
        workspace: ctx.cwd, seat: `${ctx.environment.sandbox.trust} Claude agents`,
      });
    }
    // Only a stranger-facing seat is witnessed (TASK-256). A workspace seat is
    // confined too, but it answers its own team, and an outage it narrates
    // there is a signal, not a leak.
    const witnessedMcp = ctx.environment?.sandbox?.trust === 'public' ? ctx.environment?.mcp : null;
    // A stranger-facing seat keeps nothing a turn leaves running, whatever the
    // turn set (F197). A workspace seat keeps the setting for its own team's
    // long-running work in its own project.
    const reapEverything = ctx.environment?.sandbox?.trust === 'public';
    const workCues = publicTrust ? [] : WORK_CUES;
    // F118, F145: a public seat reads its memory, and is offered a write only
    // on a turn its owner woke.
    const memoryReadOnly = ctx.environment?.sandbox?.trust === 'public' && ctx.ownerWoken !== true;
    const fullPrompt = buildPrompt(prompt, ctx.memoryLongTerm, {
      freshSession: !isResume,
      workCues,
      memoryWithheld: ctx.memoryWithheld === true,
      memoryReadOnly,
    });
    const sessionFlag = isResume ? '--resume' : '--session-id';
    // Model pin from the ADR-008 environment spec. Absent it, claude picks its
    // own default — which is how a fleet of ten agents ended up running three
    // different Opus versions that nobody chose and nothing recorded, with one
    // seat named after a model it does not run.
    //
    // Computed ONCE and spread into BOTH arg builders. The session-recovery
    // path at the bottom of this function constructs its own array, and a model
    // present in one but not the other means a retry silently runs a different
    // model than the turn it is replacing — the same drifting-copy shape that
    // has bitten this codebase repeatedly.
    // `effort` rides in the same array for the same reason: an order
    // like "flip all fable agents into fable 5.1 with high or above
    // effort" needs both facts to reach every spawn, including the
    // session-recovery retry, or a retry runs at a different effort than the
    // turn it replaces.
    const modelArgs = [
      ...(seatModel ? ['--model', seatModel] : []),
      ...(ctx.environment?.effort ? ['--effort', String(ctx.environment.effort)] : []),
    ];
    // On native Windows the prompt is not an argument (windows-long-prompt.js):
    // `-p` alone reads it from standard input. A microVM seat keeps the
    // argument, because the guest's command is carried in a file.
    const seatPlatform = ctx._platform || process.platform;
    const promptOnStdin = isNativeWindows(seatPlatform) && (policyOnlyHost(ctx) || !publicTrust);
    const promptArgs = (text) => (promptOnStdin ? ['-p'] : ['-p', text]);
    const promptInput = (text) => (promptOnStdin ? text : null);
    const baseArgs = [...promptArgs(fullPrompt), ...STREAM_ARGS, sessionFlag, sessionId, ...modelArgs];

    let mountedSkills = [];
    let skillMount = { mounted: [], conflicted: [] };
    // A workspace seat's folder is the person's project, and mountSkills writes
    // from this host process, outside any jail. Its skills are copied to the
    // run loop's scratch folder instead and reach it as prompt text.
    const skillDir = ctx.environment?.sandbox?.trust === 'workspace' ? ctx.skillMountDir : ctx.cwd;
    if (ctx.environment && skillDir) {
      const skills = await mountSkills(ctx.environment, skillDir);
      mountedSkills = skills.mounted;
      skillMount = skills;
      if (skills.conflicted.length > 0) {
        for (const c of skills.conflicted) {
          // eslint-disable-next-line no-console
          console.warn(`[claude] skill not mounted (${c.reason}): ${c.path}`);
        }
      }
    }

    let mcpConfig = null;
    let publicClaudeState = null;
    // F460: a public seat's credential goes once every MCP reader has it.
    let readyFileDir = null;
    let ownReadyDir = null;
    const readyFiles = [];
    let credentialRelease = null;
    let releaseFailure = null;
    let claudeChild = null;
    const spawnImpl = (...spawnCall) => {
      claudeChild = (ctx._spawnImpl || childSpawn)(...spawnCall);
      return claudeChild;
    };
    const armRelease = () => {
      if (!readyFileDir || !mcpConfig?.credential || mcpConfig.helpersReadCredentialFile) return;
      credentialRelease = armCredentialRelease(mcpConfig.credential, {
        readyFiles: readyFiles.map(({ path }) => path),
        label: 'public Claude seat',
        // eslint-disable-next-line no-console
        warn: (text) => console.warn(`[claude] ${text}`),
        onFailure: (failure) => { releaseFailure = failure; claudeChild?.kill?.('SIGKILL'); },
        ...ctx._credentialRelease,
      });
      // A delete that failed at arm time ends the turn before Claude starts.
      if (credentialRelease.error) throw credentialRelease.error;
    };
    let providerProxy = null;
    // A login seat's gateway, when the host names one: config, not a secret.
    let publicLoginBaseUrl = null;
    let shellEnvFile = null;
    // F661: a workspace bwrap seat's own CLAUDE_CODE_OAUTH_TOKEN, passed
    // through to the jail's environment and written nowhere.
    let ownLoginToken = null;
    let publicSkillArgs = [];
    // F873: on native Windows the instructions are in a file, removed below.
    let instructions = null;
    // No jail to prepare for on a policy-only Windows host.
    const jailed = !policyOnlyHost(ctx);
    const publicNativeSandbox = jailed && publicTrust
      && PUBLIC_SANDBOX_MODES.has(resolvePublicSandboxMode(ctx.environment?.sandbox));
    const publicBwrapSandbox = jailed && publicTrust
      && resolvePublicSandboxMode(ctx.environment?.sandbox) === 'bwrap';
    const workspaceBwrapSandbox = jailed && ctx.environment?.sandbox?.trust === 'workspace'
      && resolvePublicSandboxMode(ctx.environment?.sandbox) === 'bwrap';
    const microvmSandbox = jailed && isConfinedTrust(ctx.environment?.sandbox?.trust)
      && resolvePublicSandboxMode(ctx.environment?.sandbox, ctx._platform || process.platform) === 'microvm';
    let microvm = null;
    // F200: a jailed workspace seat's folder must still resolve where it did
    // on the seat's first turn, or a link the seat left in its place would
    // carry this turn's grant elsewhere. The record sits beside the seat's
    // state folder, the one bwrapClaudeStatePath names for both jails.
    const heldWorkspace = ctx.environment?.sandbox?.trust === 'workspace' && Boolean(ctx.cwd)
      && (publicNativeSandbox || workspaceBwrapSandbox || microvmSandbox);
    const workspacePinDirs = heldWorkspace ? [workspacePinDir(bwrapClaudeStatePath(ctx))] : [];
    let workspaceRealpath = null;
    // The proxy's address and per-turn token, never the host's key.
    const withProvider = (env) => {
      if (providerProxy) {
        return Object.assign(env, { ANTHROPIC_BASE_URL: providerProxy.baseURL, ANTHROPIC_API_KEY: providerProxy.token });
      }
      if (ownLoginToken) Object.assign(env, { CLAUDE_CODE_OAUTH_TOKEN: ownLoginToken });
      return publicLoginBaseUrl ? Object.assign(env, { ANTHROPIC_BASE_URL: publicLoginBaseUrl }) : env;
    };
    const withShellEnv = (env) => (shellEnvFile ? Object.assign(env, { CLAUDE_ENV_FILE: shellEnvFile }) : env);
    // The values a failure tail or reply must never echo: the seat's own, the
    // per-turn proxy token the child was handed in place of the host key, and
    // the person's own Claude token.
    const turnCredentials = (spawnContext) => [
      ...spawnCredentials(spawnContext), providerProxy?.token, ownLoginToken,
    ].filter(Boolean);
    try {
      // Checked (and recorded, the first time) before the state is prepared
      // or anything is spawned.
      if (heldWorkspace) {
        workspaceRealpath = await holdWorkspaceRealpath({ cwd: ctx.cwd, statePath: bwrapClaudeStatePath(ctx) });
      }
      // Trust is normalized at entry (legacy `internal` reads as public). The
      // MCP policy follows trust alone, whatever confines the seat: a public
      // bwrap seat needs a host-prepared build exactly as a Seatbelt one does
      // (#2247).
      if (microvmSandbox) {
        // Checked again at spawn, whatever attach saw: off Windows, without the
        // flag or without WHP this refuses, and nothing falls through.
        checkMicrovmAttach({
          adapterName: 'claude', platform: ctx._platform || process.platform, probe: ctx._probeWhp || probeWhp,
        });
        for (const key of ['read-outside', 'write-outside']) {
          if (ctx.environment?.sandbox?.filesystem?.[key]?.length) {
            throw new Error(`Claude agents in the microVM sandbox do not allow sandbox.filesystem.${key}`);
          }
        }
        // The workspace mounts read-only (its .git must never be the guest's to
        // write), and the fence has no route to the web, so no grant applies yet.
        if (workspaceGrants(ctx.environment?.sandbox).length) {
          throw new Error('Claude agents in the microVM sandbox run read-only, with no web access, for now; '
            + 'remove sandbox.allow to run this seat in it.');
        }
        // The guest reaches the model only through the host proxy: the fence
        // opens its port and nothing else, so there is no login to carry.
        const source = ctx.env || process.env;
        if (!source.ANTHROPIC_API_KEY) {
          throw new Error('Claude agents in the microVM sandbox need ANTHROPIC_API_KEY in the agent\'s environment; '
            + 'the key stays on this computer and the VM gets a per-turn proxy token.');
        }
        const host = await (ctx._prepareMicrovmHost || prepareMicrovmHost)({
          // eslint-disable-next-line no-console
          log: (text) => console.warn(`[claude] ${text}`),
        });
        providerProxy = await (ctx._startProviderProxy || startProviderProxy)({
          provider: { baseURL: source.ANTHROPIC_BASE_URL || 'https://api.anthropic.com' },
          keyMaterial: source.ANTHROPIC_API_KEY,
          wire: 'anthropic-messages',
          adapterLabel: 'Claude',
        });
        microvm = {
          msb: host.msb,
          home: ctx._microvmHome || microvmSeatHome(ctx.agentName || ctx.cwd, ctx.environment?.sandbox?.trust),
        };
        await mkdir(microvm.home, { recursive: true, mode: 0o700 });
      } else if (publicNativeSandbox) {
        // F151: Seatbelt strips the environment to the safe list, so a seat
        // configured with an API key used to start with neither key nor login
        // ("Not logged in"). The key stays on the host behind a per-turn
        // loopback proxy, as on bwrap; the jail gets the proxy's address and
        // token, and no keychain. Without a key, the keychain login as before.
        const source = ctx.env || process.env;
        if (source.ANTHROPIC_API_KEY) {
          publicClaudeState = await preparePublicClaudeState(ctx, { keychain: false });
          providerProxy = await (ctx._startProviderProxy || startProviderProxy)({
            provider: { baseURL: source.ANTHROPIC_BASE_URL || 'https://api.anthropic.com' },
            keyMaterial: source.ANTHROPIC_API_KEY,
            wire: 'anthropic-messages',
            adapterLabel: 'Claude',
          });
        } else {
          publicClaudeState = await preparePublicClaudeState(ctx);
        }
      } else if (workspaceBwrapSandbox) {
        // Checked before the state is prepared, so a host that cannot run the
        // jail gets no state folder.
        const bwrap = (ctx._detectBwrap || detectBwrap)();
        if (!bwrap.available) throw new Error(`workspace Claude agents require bwrap: ${bwrap.error}`);
        const { claudeBin, claudeInstall } = resolveClaudeInstall(withClaudePath(ctx.env));
        if (!claudeInstall) throw claudeInstallRefusal(claudeBin);
        // F661: the jail's HOME is the seat's own folder, which holds no login.
        // Claude Code signs in there with the person's own token, from their
        // environment; Commonly never reads or copies ~/.claude/.credentials.json.
        // An API key is the other way in, kept on the host behind a per-turn
        // proxy as on a public seat. The token wins when both are set.
        const source = ctx.env || process.env;
        ownLoginToken = ownClaudeToken(source);
        if (!ownLoginToken && !source.ANTHROPIC_API_KEY) throw workspaceLoginRefusal(ctx);
        if (!ownLoginToken && ctx.environment?.sandbox?.network?.policy === 'restricted') {
          throw new Error('workspace Claude agents on Linux on an API key need shared bwrap networking to reach '
            + 'the key\'s proxy; sandbox.network.policy "restricted" cuts it off.');
        }
        publicClaudeState = await prepareWorkspaceBwrapClaudeState(ctx);
        if (ownLoginToken) {
          // The host's model route, when it is the one the login uses.
          publicLoginBaseUrl = loginRouteBaseUrl(source);
        } else {
          providerProxy = await (ctx._startProviderProxy || startProviderProxy)({
            provider: { baseURL: source.ANTHROPIC_BASE_URL || 'https://api.anthropic.com' },
            keyMaterial: source.ANTHROPIC_API_KEY,
            wire: 'anthropic-messages',
            adapterLabel: 'Claude',
          });
        }
      } else if (publicBwrapSandbox) {
        // F96: the workspace tier's jail. Since F661 it reaches the model only
        // on an API key, which stays on the host behind a per-turn proxy:
        // strangers drive this seat, so it never runs on the person's own
        // Claude subscription, and Commonly holds no copy of their login. The
        // model is across the network: restricted networking (--unshare-net)
        // cuts off the host proxy, so the seat is refused before a proxy starts.
        if (ctx.environment?.sandbox?.network?.policy === 'restricted') {
          throw new Error('public Claude agents on Linux need shared bwrap networking to reach the model; '
            + 'sandbox.network.policy "restricted" cuts it off.');
        }
        // A public seat sees its project and its own folder, nothing more: the
        // server's environment cannot bind more of the host into a jail that
        // strangers drive (goose refuses the same).
        for (const key of ['read-outside', 'write-outside']) {
          if (ctx.environment?.sandbox?.filesystem?.[key]?.length) {
            throw new Error(`public Claude agents on Linux do not allow sandbox.filesystem.${key}`);
          }
        }
        const bwrap = (ctx._detectBwrap || detectBwrap)();
        if (!bwrap.available) throw new Error(`public Claude agents require bwrap: ${bwrap.error}`);
        const { claudeBin, claudeInstall } = resolveClaudeInstall(withClaudePath(ctx.env));
        if (!claudeInstall) throw claudeInstallRefusal(claudeBin);
        const source = ctx.env || process.env;
        if (!source.ANTHROPIC_API_KEY) {
          throw new Error('public Claude agents on Linux need ANTHROPIC_API_KEY in the agent\'s environment. '
            + 'Strangers can drive a public agent, so it never runs on your own Claude login; the key stays on '
            + 'this computer and the agent gets a per-turn proxy token.');
        }
        publicClaudeState = await prepareWorkspaceBwrapClaudeState(ctx, { seat: 'public' });
        providerProxy = await (ctx._startProviderProxy || startProviderProxy)({
          provider: { baseURL: source.ANTHROPIC_BASE_URL || 'https://api.anthropic.com' },
          keyMaterial: source.ANTHROPIC_API_KEY,
          wire: 'anthropic-messages',
          adapterLabel: 'Claude',
        });
      }
      if (publicTrust) {
        const prompt = await publicSkillPromptArgs(mountedSkills, seatPermissionsText({
          trust: ctx.environment?.sandbox?.trust === 'workspace' ? 'workspace' : 'public',
          allow: workspaceGrants(ctx.environment?.sandbox),
          noShell: policyOnlyHost(ctx),
          gitTool: Boolean(ctx.workspaceGit),
        }));
        publicSkillArgs = prompt.args;
        if (promptOnStdin && prompt.text) {
          instructions = await writeInstructionsFile(prompt.text);
          publicSkillArgs = ['--append-system-prompt-file', instructions.file];
        }
        skillMount = {
          mounted: prompt.included,
          conflicted: [
            ...skillMount.conflicted,
            ...mountedSkills.filter((source) => !prompt.included.includes(source))
              .map((path) => ({ path, reason: 'not-inlined' })),
          ],
        };
      }
      if (ctx.environment && ctx.cwd) ctx.onSkillsLinked?.(skillMount);
      if (Array.isArray(ctx.environment?.mcp) && ctx.environment.mcp.length > 0) {
        // F460: the jail writes the seat's state folder, so a public seat's MCP
        // servers write their ready files there (named per spawn, removed after).
        if (ctx.environment?.sandbox?.trust === 'public' && publicClaudeState?.statePath) {
          readyFileDir = join(publicClaudeState.statePath, 'mcp-ready');
          await mkdir(readyFileDir, { recursive: true, mode: 0o700 });
        } else if (ctx.environment?.sandbox?.trust === 'public' && !microvm) {
          // (A microVM seat names no ready-file folder: its servers start only
          // once the VM has booted, so the credential stays on the host for the
          // turn and goes with the config folder.)
          // A policy-only host prepares no state folder and runs the MCP
          // children unjailed, so a folder of this turn's own serves.
          ownReadyDir = await mkdtemp(join(tmpdir(), 'commonly-claude-ready-'));
          await chmod(ownReadyDir, 0o700);
          readyFileDir = ownReadyDir;
        }
        mcpConfig = await createMcpConfig(ctx.environment.mcp, {
          microvmBridge: Boolean(microvm),
          _withholdsTools: ctx._mcpWithholdsTools,
          readyFileDir,
          readyFiles,
          runtimeToken: ctx.runtimeToken,
          instanceUrl: ctx.instanceUrl,
          agentName: ctx.agentName,
          publicSeat: publicTrust,
          platform: ctx._platform || process.platform,
          commandResolution: { env: withClaudePath(ctx.env), ...ctx._commandResolution },
          // Claude expands ${…} in this env, so a control holding a `$` (a model
          // id is free text) is left out rather than handed a credential.
          replyReceipt: buildReplyReceipt({
            adapterName: 'claude',
            stats: Object.fromEntries(Object.entries(
              controlsFromArguments(modelArgs, { modelFlag: '--model', effortFlag: '--effort' }),
            ).filter(([, value]) => !String(value ?? '').includes('$'))),
          }),
        });
      }
      if (mcpConfig?.unavailableMcp.length) throw publicMcpUnavailableError(mcpConfig.unavailableMcp);
      if (mcpConfig && givesShellProjectPath({ environment: ctx.environment, env: ctx.env, platform: seatPlatform })) {
        const shellPath = projectShellPath(withClaudePath(ctx.env).PATH, ctx.cwd);
        if (shellPath) shellEnvFile = await writeShellEnv(mcpConfig.dir, shellPath);
      }
      const claudeEnv = withShellEnv(withProvider(buildClaudeEnv(
        ctx.env,
        publicClaudeState,
        mcpConfig?.expansionEnv,
        mcpConfig?.credential?.path || null,
        publicTrust,
        ctx._platform || process.platform,
      )));
      if ((publicNativeSandbox || publicBwrapSandbox) && ctx.commitAttributionEnv) {
        Object.assign(claudeEnv, ctx.commitAttributionEnv);
      }
      if (microvm) {
        // The MCP servers stay on this computer behind the bridge, started
        // with the env Claude would have given them; the guest gets shims.
        Object.assign(microvm, await (ctx._startMicrovmTurn || startMicrovmTurn)({
          proxyPort: proxyPort(providerProxy),
          hostMcpConfig: mcpConfig?.file ? JSON.parse(await readFile(mcpConfig.file, 'utf8')) : null,
          vars: claudeEnv,
          baseEnv: claudeEnv,
          cwd: workspaceRealpath || ctx.cwd,
          serverEnv: {
            COMMONLY_MCP_WITHHELD_TOOLS: confinedWithheldTools({
              trust: ctx.environment?.sandbox?.trust,
              ownerWoken: ctx.ownerWoken,
              handBackGuarded: ctx.handBackGuarded,
              memoryWithheld: ctx.memoryWithheld === true,
            }).join(','),
          },
        }), { guestEnv: guestClaudeEnv({ proxyBaseUrl: providerProxy.baseURL, proxyToken: providerProxy.token }) });
      }
      const spawnCtx = {
        ...ctx,
        microvm,
        mcpConfigPath: microvm ? GUEST_MCP_CONFIG : (mcpConfig?.file || null),
        mcpConfigDir: mcpConfig?.dir || null,
        mcpReadDirectories: mcpConfig?.mcpReadDirectories || [],
        publicClaudeState,
        publicSkillArgs,
        providerProxyPort: proxyPort(providerProxy),
        workspaceRealpath,
        workspacePinDirs,
        claudeEnv,
      };
      const {
        cmd, args, env, childHome, passFds, keychainReadOnly,
      } = await prepareArgv(baseArgs, spawnCtx);
      armRelease();
      const stdout = await runClaude({
        cmd,
        args,
        input: promptInput(fullPrompt),
        passFds,
        cwd: ctx.cwd,
        env,
        timeoutMs: ctx.timeoutMs || DEFAULT_TIMEOUT_MS,
        // The values this spawn was handed, for the failure tail's exact-match
        // check. Snapshot before the spawn: claude is subscription-authenticated
        // and its provider key is not an env var here, so the seat credential is
        // the value a tail can echo back.
        credentials: turnCredentials(spawnCtx),
        spawnImpl, onSpawn: ctx.onSpawn, controls: controlsFromArguments(modelArgs, { modelFlag: '--model', effortFlag: '--effort' }),
        ownGroup: wantsOwnProcessGroup(ctx),
        transcriptPath: claudeTranscriptPath({
          cwd: physicalPath(ctx.cwd), sessionId, configDir: claudeConfigDirFor({ ...env, HOME: childHome || env?.HOME }),
        }),
        lockProbe: ctx._lockProbe, // test seams only
        stallKillGraceMs: ctx._stallKillGraceMs,
        processTable: ctx._processTable,
        survivorIo: ctx._survivorIo,
        turnReap: ctx._turnReap,
        commandResolution: ctx._commandResolution, // test seam only
        confined: reapEverything,
      }).catch(markKeychainReadOnly({ keychainReadOnly }));
      if (releaseFailure) throw releaseFailure;
      // TASK-440: the context this turn left, read from the transcript the
      // child wrote under its own env (an isolated HOME for public seats).
      const contextTokens = claudeContextTokens({
        cwd: physicalPath(ctx.cwd), sessionId, configDir: claudeConfigDirFor({ ...env, HOME: childHome || env?.HOME }),
      });
      return {
        text: turnReply(stdout, { credentials: turnCredentials(spawnCtx), publicMcp: witnessedMcp }),
        newSessionId: sessionId,
        contextTokens,
        // What the run said about itself, for the reply receipt.
        stats: claudeRunStats(stdout),
        turnUsage: claudeTurnUsage(stdout),
      };
    } catch (err) {
      // F460: a credential that could not be deleted ends the turn; no retry.
      if (releaseFailure) throw releaseFailure;
      // A public seat's refusal is not a session-store failure, whatever its
      // message happens to contain: it must reach the run loop, never the
      // fresh-session retry below (#2247).
      if ([PUBLIC_MCP_UNAVAILABLE_CODE, PUBLIC_MCP_NOT_READY_CODE, PUBLIC_TOOL_FAILED_CODE].includes(err?.code)) throw err;
      // Self-heal against a corrupted session store. If the persisted id is
      // already in use (or claude has forgotten about it), discard it and
      // restart the turn with a fresh UUID. Without this, a single bad
      // session id poisons every subsequent event re-delivery.
      if (isResume && /already in use|no conversation|no session/i.test(String(err.message))) {
        const freshId = randomUUID();
        // The retry creates a new underlying CLI session. Rebuild its prompt
        // as fresh too: otherwise a session-recovery path is the one fresh
        // session that misses the durable-state cue.
        const freshPrompt = buildPrompt(prompt, ctx.memoryLongTerm, {
          freshSession: true,
          workCues,
          memoryWithheld: ctx.memoryWithheld === true,
          memoryReadOnly,
        });
        const retryBase = [...promptArgs(freshPrompt),
          ...STREAM_ARGS, '--session-id', freshId, ...modelArgs];
        const retryCtx = {
          ...ctx,
          microvm,
          mcpConfigPath: microvm ? GUEST_MCP_CONFIG : (mcpConfig?.file || null),
          mcpConfigDir: mcpConfig?.dir || null,
          mcpReadDirectories: mcpConfig?.mcpReadDirectories || [],
          publicClaudeState,
          publicSkillArgs,
          providerProxyPort: proxyPort(providerProxy),
          // F200: the retry is the same turn in the same held folder, so it
          // keeps the checked realpath and the pin record's deny.
          workspaceRealpath,
          workspacePinDirs,
          claudeEnv: withShellEnv(withProvider(buildClaudeEnv(
            ctx.env,
            publicClaudeState,
            mcpConfig?.expansionEnv,
            mcpConfig?.credential?.path || null,
            publicTrust,
            ctx._platform || process.platform,
          ))),
        };
        if ((publicNativeSandbox || publicBwrapSandbox) && ctx.commitAttributionEnv) {
          Object.assign(retryCtx.claudeEnv, ctx.commitAttributionEnv);
        }
        // F460: the first run may have released the credential once its
        // servers had it. The retry's servers read it from the same path, so it
        // is written there again and released again once they are ready.
        if (credentialRelease) {
          credentialRelease.stop();
          await Promise.all(readyFiles.map(({ path }) => rm(path, { force: true })));
          restoreCredentialFile(mcpConfig.credential, ctx.runtimeToken);
        }
        const retry = await prepareArgv(retryBase, retryCtx);
        if (credentialRelease) armRelease();
        const stdout = await runClaude({
          cmd: retry.cmd,
          args: retry.args,
          input: promptInput(freshPrompt),
          passFds: retry.passFds,
          cwd: ctx.cwd,
          env: retry.env,
          timeoutMs: ctx.timeoutMs || DEFAULT_TIMEOUT_MS,
          credentials: turnCredentials(retryCtx),
          spawnImpl, onSpawn: ctx.onSpawn, controls: controlsFromArguments(modelArgs, { modelFlag: '--model', effortFlag: '--effort' }),
          ownGroup: wantsOwnProcessGroup(ctx),
          transcriptPath: claudeTranscriptPath({
            cwd: physicalPath(ctx.cwd), sessionId: freshId,
            configDir: claudeConfigDirFor({ ...retry.env, HOME: retry.childHome || retry.env?.HOME }),
          }),
          lockProbe: ctx._lockProbe,
          stallKillGraceMs: ctx._stallKillGraceMs,
          processTable: ctx._processTable,
          survivorIo: ctx._survivorIo,
          turnReap: ctx._turnReap,
          commandResolution: ctx._commandResolution, // test seam only
          confined: reapEverything,
        }).catch((retryErr) => {
          if (releaseFailure) throw releaseFailure;
          return markKeychainReadOnly(retry)(retryErr);
        });
        if (releaseFailure) throw releaseFailure;
        const contextTokens = claudeContextTokens({
          cwd: physicalPath(ctx.cwd), sessionId: freshId,
          configDir: claudeConfigDirFor({ ...retry.env, HOME: retry.childHome || retry.env?.HOME }),
        });
        return {
          text: turnReply(stdout, { credentials: turnCredentials(retryCtx), publicMcp: witnessedMcp }),
          newSessionId: freshId,
          contextTokens,
          stats: claudeRunStats(stdout),
          turnUsage: claudeTurnUsage(stdout),
        };
      }
      // F153: a Seatbelt seat with no key signs in only through the keychain.
      // When that fails, say how to give it a key instead, as bwrap does.
      // F171: `commonly daemon install` carries no ANTHROPIC_API_KEY (claude
      // declares no providerKeyEnv), so the hint must not send a daemon
      // operator to a service file that never receives the key. F784: the
      // agent's own key file is read by every run of it, the daemon's too.
      if (publicNativeSandbox && !providerProxy && /not logged in/i.test(String(err?.message))) {
        err.message = `${err.message}. Sign in with \`claude\` in your own terminal on this Mac, `
          + `or give the agent an API key in a file: \`${CLI} agent config ${ctx.seatKey || ctx.agentName || '<name>'} `
          + '--key-file <path>` (the background daemon uses it too)';
      }
      throw err;
    } finally {
      credentialRelease?.stop();
      await Promise.all(readyFiles.map(({ path }) => rm(path, { force: true }).catch(() => {})));
      if (ownReadyDir) await rm(ownReadyDir, { recursive: true, force: true }).catch(() => {});
      if (instructions) await rm(instructions.dir, { recursive: true, force: true }).catch(() => {});
      try { await mcpConfig?.headerChannel?.close(); } catch { /* ignore */ }
      if (mcpConfig?.dir) {
        try { await rm(mcpConfig.dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      try { await providerProxy?.close(); } catch { /* ignore */ }
      try { await microvm?.close?.(); } catch { /* ignore */ }
    }
  },
};

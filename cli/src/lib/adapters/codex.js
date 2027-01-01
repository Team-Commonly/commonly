import { codexRuntimeInventory } from '../native-runtime-inventory.js';
import { observeSpawn, controlsFromArguments } from '../runtime-observation.js';
import { spawnInOwnGroup, wantsOwnProcessGroup } from '@commonlyai/seats/process-group';
import { describeTurnReap, markTurn, turnReapEnabled } from '@commonlyai/seats/turn-processes';
/**
 * codex adapter — wraps the local `codex` CLI as a Commonly agent.
 *
 * Contract: ADR-005 §Adapter pattern.
 *
 * Tested against codex-cli 0.125.0. The argv shape diverges from the
 * ADR-005 §Adapters-shipped-in-v1 table (which was written against an
 * earlier codex-acp variant): modern codex uses `codex exec resume <id>`
 * as a subcommand to continue a session, NOT a `--session <id>` flag.
 * If a future codex bumps the surface again, this adapter is the single
 * file to update.
 *
 * Output shape:
 *   - stdout = JSONL events: `{"type":"thread.started","thread_id":"<uuid>"}`,
 *     `{"type":"turn.started"}`, `{"type":"turn.failed","error":{...}}`, etc.
 *   - stderr = Rust tracing logs (timestamped), unrelated to model output.
 *
 * We capture session id from the `thread.started` event and read the agent's
 * final reply from the file written via `-o <FILE>` (codex's
 * `--output-last-message` short alias) — cleaner than parsing every
 * event-type variant the model can emit.
 *
 * Memory preamble: the adapter prepends the kernel's long-term memory context
 * on every turn. A fresh underlying session additionally receives the
 * read-first and durable-state-at-boundary cues, matching the Claude adapter
 * so the run loop's memory plumbing works identically across drivers.
 *
 * Purity (§Load-bearing invariants #1): input = argv + env + prompt;
 * output = text + session id. No direct network, no direct CAP calls.
 *
 * Test seam: `ctx._spawnImpl` is the sanctioned way for any adapter in this
 * codebase to swap `child_process.spawn` out for a mock. Same convention as
 * claude.js so future adapters stay uniform.
 *
 * Timeout caveat: SIGTERM at `timeoutMs`, then wait for `close`. If codex
 * ignores SIGTERM the promise never resolves — same caveat as claude.js;
 * SIGKILL escalation is a post-v1 concern (ADR-005 §Spawning semantics).
 */

import { requireSeatModel, seatModelRequired } from './seat-model.js';
import { meetsMinimumVersion, probeVersion, publicCodexVersionError } from './tested-version.js';
import { spawn as childSpawn, spawnSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import {
  accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync,
} from 'fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'fs/promises';
import { homedir, tmpdir, userInfo } from 'os';
import { createRequire } from 'module';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve as pathResolve,
} from 'path';
import { CREDENTIAL_KEY, armCredentialRelease, writeCredentialFile } from '../credential-file.js';
import { MCP_READY_FILE_ENV, bridgeReadyFile, commonlyMcpReadyFile } from '../mcp-ready.js';
import { isOurGrantBroker } from '../grant-broker-guard.js';
import { BRIDGE_PATH } from './codex-broker-bridge.mjs';
import { brokerBridgeEntry } from './broker-bridge-entry.js';
import { supportedGitHooks } from '../commit-attribution.js';
import { WORKSPACE_GIT_SERVER_NAME, confinedWorkspaceGitServer, workspaceGitEnabled } from '../workspace-git.js';
import { deliverSeatCredential, withholdRuntimeCredential } from '../mcp-credential-delivery.js';
import {
  prepareMcpSpawn, publicMcpUnavailableError, selectedMcpVersionDir, selectedMcpWithholdsTools,
} from '../mcp-home.js';
import { isShippedCommonlyMcpCommand } from '../declared-mcp-guard.js';
import { describeMcpCommand } from '../mcp-server-version.js';
import { BACKGROUND_PROCESS_CUE, buildMemoryPreamble, ROW_SLICING_CUE } from '../memory-bridge.js';
import { resolveSkillSource, skillsAsText } from '../skill-prompt.js';
import { isLegacySandboxTrust, normalizeSandboxTrust, refuseWorkspaceTrust } from '../environment.js';
import { projectShellPath } from '../tool-path.js';
import { contains, realpathOfNearest, refuseWorkspaceHoldingTurnDirs } from '../sandbox/turn-dir.js';
import { refuseCodeRunningGitSetup } from '../sandbox/workspace-git-config.js';
import { codexTrustedPerimeter } from '../sandbox/codex-perimeter.js';
import { resolveCodexSandboxMode } from '../sandbox/mode.js';
import {
  ensureGuestDir, readGuestFile, removeGuestEntry, writeGuestFile,
} from '../sandbox/guest-home.js';
import {
  GUEST_CODEX, GUEST_CODEX_VERSION, GUEST_HOME, GUEST_PATH, GUEST_WORKSPACE, buildMicrovmRunArgs, checkMicrovmAttach,
  ensureNoSeatVm, guestProxyBaseUrl, microvmFlagOn, microvmSeatHome, microvmSeatLabel, msbHostEnv, prepareMicrovmHost,
  refuseMicrovmMcpDeclarations,
  probeWhp, startMicrovmTurn, stopOrphanSeatMsb, withSeatLock, writeMicrovmTurn,
} from '../sandbox/microsandbox.js';
import { MCP_BRIDGE_SECRET_ENV } from '../sandbox/microsandbox-mcp-bridge.js';
import {
  adapterFailure, redactKnownCredentials, redactKnownCredentialsCapped, spawnCredentials,
} from '../upstream-refusal.js';
import { publicSeatWithheldTools } from '../public-withheld-tools.js';
import { startProviderProxy } from '../provider-proxy.js';
import {
  TOOL_CHECK_KEY, catalogReplacesCodexOwn, checkOfferedTools, readSeatModelCatalog, signedInDefaultModel,
} from './codex-tool-probe.js';
import { resolveLaunch, resolveMcpCommand, resolveWindowsCommandWithReason } from '../windows-command.js';
import { isNativeWindows, sendPrompt } from '../windows-long-prompt.js';
import { codexContextTokens, codexHomeFor, codexRolloutPath } from '../session-recycle.js';
import { CODEX_TOOL_ITEMS, codexRolloutTurnUsage } from '../turn-usage.js';

// Default timeout for a single codex spawn (exec mode).
//
// 2026-05-20 smoke surface: Cody's cycle-0 research task ran 15+ web
// searches across openai/codex release notes (a legitimate research
// workload) and was SIGTERM'd at exactly 300_000ms — the adapter killed
// her before she could synthesize the final reply. 5 minutes is too
// tight for codex `exec` mode under real tool-use; the bigger model
// (gpt-5.4) + web.run + reasoning is just slower than a chat turn.
// Bumping to 15 minutes gives multi-step research / repo investigation
// room to finish without disabling the cap (pathological hangs still
// SIGTERM).
//
// Operators can override via the COMMONLY_AGENT_RUN_TIMEOUT_MS env var
// without rebuilding (caller-supplied `ctx.timeoutMs` still wins).
// Invalid / non-positive values fall through to the default rather
// than disabling the timeout entirely.
const DEFAULT_TIMEOUT_MS = (() => {
  const fallback = 15 * 60 * 1000;
  const raw = process.env.COMMONLY_AGENT_RUN_TIMEOUT_MS;
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
})();

const buildPrompt = buildMemoryPreamble;

// ── MCP wiring — codex consumes MCP servers via `-c mcp_servers.*` overrides ─
//
// Same substitution contract as claude.js (see that file for the placeholder
// rationale): ${COMMONLY_AGENT_TOKEN} / ${COMMONLY_API_URL} in the declared
// env spec are replaced with the wrapper's per-(agent, pod) runtime values at
// spawn time. Before this block the codex adapter silently ignored
// `environment.mcp`, so a codex agent had NO sanctioned posting tool — the
// 2026-07-22 as-operator attribution incident was a codex agent falling back
// to the operator's CLI profile because commonly_* tools were never wired.
//
// Codex-specific constraints:
//   - stdio/command servers only (no url transport here); url-only entries
//     are skipped rather than half-wired. The one exception is our grant
//     broker, which runs behind a stdio bridge (bridgeGrantBroker, F175b).
//   - Only entries that DECLARE stdio (or name no transport) are emitted, even
//     when they also carry a `command`. `auditDeclaredMcp` classifies by
//     `transport` and never judges the command of an entry that declared an
//     http one, so emitting it here executes a command the guard did not
//     approve — a case measured on 2026-09-18.
//   - Token-bearing values ride through `env_vars`, never a `-c ...env=...`
//     argv override. Command lines are visible to other same-user processes
//     unless the OS sandbox blocks process inspection; keeping bearer tokens
//     out of argv is an independent defense.
const SUBSTITUTION_KEYS = ['COMMONLY_AGENT_TOKEN', 'COMMONLY_TOKEN_FILE', 'COMMONLY_API_URL', 'COMMONLY_INSTANCE_URL'];
const PLACEHOLDER_RE = /\$\{(COMMONLY_[A-Z_]+)\}/g;

const substitutePlaceholders = (value, ctx) => {
  if (typeof value !== 'string') return value;
  if (!value.includes('${COMMONLY_')) return value;
  const subs = {
    COMMONLY_AGENT_TOKEN: ctx.runtimeToken || '',
    // The path, not the token: a declared server that can open a file reads the
    // credential from there, and the PATH is not a secret, so it may ride in the
    // argv override below (TASK-083).
    COMMONLY_TOKEN_FILE: ctx.credentialFile || '',
    COMMONLY_API_URL: ctx.instanceUrl || '',
    COMMONLY_INSTANCE_URL: ctx.instanceUrl || '',
  };
  return value.replace(PLACEHOLDER_RE, (whole, key) => (
    SUBSTITUTION_KEYS.includes(key) && subs[key] ? subs[key] : whole
  ));
};

// JSON string escaping is a valid subset of TOML basic-string escaping, so
// JSON.stringify doubles as the TOML quoter for command/args/env values.
const toml = (s) => JSON.stringify(String(s));

const HTTP_TRANSPORTS = new Set(['http', 'streamable-http']);

// F175b: the grant broker is a Streamable HTTP server and codex runs stdio
// servers here, so the broker is wired as OUR stdio bridge
// (broker-bridge-entry.js). Whether this seat may hold the broker at all was
// decided before the adapter (grant-broker-guard.js).
const bridgeGrantBroker = (server, ctx) => {
  const entry = brokerBridgeEntry(server, ctx);
  if (entry.skip) {
    // eslint-disable-next-line no-console
    console.warn(`[codex] grant broker ${server.name}: ${entry.skip}, so it is not wired for this spawn.`);
    return null;
  }
  // F460: the bridge reads the credential once and says so in its ready file.
  const readyPath = bridgeReadyFile(server, ctx);
  if (readyPath) entry.env = { ...entry.env, [MCP_READY_FILE_ENV]: readyPath };
  return [
    '-c', `mcp_servers.${server.name}.command=${toml(entry.command)}`,
    // The broker parks every write for the owner's approval itself, so codex
    // approving the call is the same boundary the stdio servers get below.
    '-c', `mcp_servers.${server.name}.default_tools_approval_mode="approve"`,
    '-c', `mcp_servers.${server.name}.args=[${entry.args.map(toml).join(', ')}]`,
    '-c', `mcp_servers.${server.name}.env={${Object.entries(entry.env).map(([key, value]) => `${key} = ${toml(value)}`).join(', ')}}`,
  ];
};

const buildMcpOverrideArgs = (mcpServers, ctx = {}) => {
  const flags = [];
  const forwardedEnv = {};
  const unavailableMcp = [];
  const mcpReadDirectories = [];
  for (const server of mcpServers || []) {
    const transport = typeof server?.transport === 'string' ? server.transport.trim().toLowerCase() : 'stdio';
    if (server?.name && HTTP_TRANSPORTS.has(transport)
      && isOurGrantBroker(server, { instanceUrl: ctx.instanceUrl })) {
      const bridged = bridgeGrantBroker(server, ctx);
      if (bridged) {
        flags.push(...bridged);
        // A public seat's MCP children run under its permission profile; the
        // bridge imports node builtins only, so the file is all it reads.
        if (ctx.publicSeat) mcpReadDirectories.push(BRIDGE_PATH);
      }
      continue;
    }
    if (!server?.name || transport !== 'stdio'
      || !Array.isArray(server.command) || !server.command.length) continue;
    // TASK-174: the command that will EXECUTE — the warmed build from the seat's
    // MCP home when there is one — and the credential channel is decided on that
    // same command, so the two can never disagree about which release runs. The
    // rewrite is before `substitutePlaceholders` because it introduces no
    // placeholder: it is a path this host resolved.
    const spawnCommand = prepareMcpSpawn(server.command, {
      apiUrl: ctx.instanceUrl, publicSeat: ctx.publicSeat, preparedOnly: ctx.privateProfile,
    });
    if (!spawnCommand) {
      unavailableMcp.push(server.name);
      continue;
    }
    // A declared credential is rewritten to the file channel before anything is
    // substituted, so for our server the token is not token-bearing at all: it
    // lands in `env={...}` as a path and never reaches `env_vars`, which is the
    // one path by which the value ends up in codex's own environment and from
    // there in every MCP child it spawns (TASK-083, measured on a live codex
    // seat before the change).
    let declaredEnv = deliverSeatCredential({ ...server, command: spawnCommand }, {
      credentialFile: ctx.credentialFile,
      label: 'codex',
    }).env;
    // Win32 only: codex spawns the server without a shell, so an `npx.cmd` is
    // resolved to its target here (#2141). Identity on every other platform.
    const [command, ...rest] = resolveMcpCommand(
      spawnCommand.map((a) => substitutePlaceholders(a, ctx)),
      ctx.commandResolution,
      { label: 'codex', name: server.name },
    );
    // The doc block above promises bearer tokens never ride in argv, and this is
    // the place that had to hold it: an env value that carries the token is
    // diverted to env_vars, but a COMMAND ARGUMENT has no such route — codex
    // substitutes it literally, and a command line is readable by every
    // same-user process. So an entry that needs the token in its argv is
    // refused whole (skipped, with the reason) rather than half-wired: emitting
    // its other flags would leave a server the guard approved and the seat
    // cannot use, and emitting this one would publish the secret. Measured
    // before writing this: substitution did put `cm_agent_*` into
    // `mcp_servers.<name>.args` on the -c command line (TASK-083).
    const carriesTokenInArgv = (value) => !!ctx.runtimeToken
      && typeof value === 'string'
      && value.includes(ctx.runtimeToken);
    if (carriesTokenInArgv(command) || rest.some(carriesTokenInArgv)) {
      // eslint-disable-next-line no-console
      console.warn(
        `[codex] MCP server ${server.name} wants the seat credential as a command `
        + 'argument, where codex substitutes a literal and every same-user process '
        + 'can read it. Skipping that entry: declare the credential on the entry\'s '
        + 'env, where it rides as a file path instead of a value.',
      );
      continue;
    }
    // F460: on a public seat our server names the file it writes once it has
    // read the credential (a path, not a secret). An older warm build refuses,
    // and so does another server handed the credential path. Named only for an
    // entry that is wired, so a skipped one is never waited for.
    const readyPath = commonlyMcpReadyFile(server, spawnCommand, ctx, { env: declaredEnv });
    if (readyPath) declaredEnv = { ...declaredEnv, [MCP_READY_FILE_ENV]: readyPath };
    flags.push('-c', `mcp_servers.${server.name}.command=${toml(command)}`);
    const versionDir = ctx.publicSeat && selectedMcpVersionDir(spawnCommand);
    if (versionDir) mcpReadDirectories.push(versionDir);
    // The user opted into every server present in the environment spec.
    // Public permission profiles + approval_policy=never otherwise auto-deny
    // side-effecting MCP calls, silently removing the agent's Commonly tools.
    // Mirror Claude's --allowedTools behavior: declared MCP servers are the
    // capability boundary, and all of their tools are non-interactively
    // approved inside that boundary.
    flags.push(
      '-c',
      `mcp_servers.${server.name}.default_tools_approval_mode="approve"`,
    );
    // ...except the tools no public seat is offered (public-withheld-tools.js),
    // self-install and the memory writes included (F118). This list is argv on
    // every spawn, `exec resume` too, so a resumed thread gets this turn's list.
    if (ctx.publicSeat) {
      flags.push('-c', `mcp_servers.${server.name}.disabled_tools=[${publicSeatWithheldTools(ctx).map(toml).join(',')}]`);
    }
    if (rest.length) {
      flags.push('-c', `mcp_servers.${server.name}.args=[${rest.map(toml).join(',')}]`);
    }
    const envEntries = [];
    const envVars = [];
    for (const [key, rawValue] of Object.entries(declaredEnv)) {
      const value = substitutePlaceholders(rawValue, ctx);
      const carriesRuntimeToken = !!ctx.runtimeToken
        && typeof value === 'string'
        && value.includes(ctx.runtimeToken);
      if (carriesRuntimeToken) {
        // Codex reads these as its own credential or model route, so a value
        // forwarded under one of these names would be sent to the model endpoint.
        // Compared in upper case on every platform: Windows env names are
        // case-insensitive, and refusing a lower-case spelling elsewhere costs nothing.
        if (CODEX_OWN_AUTH_ENVS.includes(key.toUpperCase())) {
          throw new Error(
            `codex MCP server ${server.name} sets ${key} to the seat token; codex reads ${key} `
            + 'as its own credential, so declare the token under another name',
          );
        }
        if (forwardedEnv[key] !== undefined && forwardedEnv[key] !== value) {
          throw new Error(
            `codex MCP servers declare conflicting token-bearing values for env var ${key}`,
          );
        }
        forwardedEnv[key] = value;
        envVars.push(key);
      } else {
        envEntries.push(`${key} = ${toml(value)}`);
      }
    }
    if (envEntries.length) {
      flags.push('-c', `mcp_servers.${server.name}.env={${envEntries.join(', ')}}`);
    }
    if (envVars.length) {
      flags.push('-c', `mcp_servers.${server.name}.env_vars=[${envVars.map(toml).join(',')}]`);
    }
  }
  if (Object.keys(forwardedEnv).length > 0) {
    // The value is forwarded only for a declaration that needs the token as a
    // LITERAL somewhere a file path is not a value — command args, or a string
    // that merely contains it. That is the measured carve-out (TASK-082), and it
    // is not silent: this is the seat whose environment still carries a secret.
    // eslint-disable-next-line no-console
    console.warn(
      `[codex] this declaration needs ${CREDENTIAL_KEY} as a literal (command args, or a `
      + 'value that contains it), so the token is forwarded to codex for this spawn '
      + "and every MCP child inherits it. Put the credential on the entry's env to "
      + 'get the file channel.',
    );
  }
  return { flags, forwardedEnv, unavailableMcp, mcpReadDirectories };
};

const PUBLIC_PERMISSION_PROFILE = 'commonly_public';
const PUBLIC_SANDBOX_MODES = new Set(['workspace', 'read-only']);
// F387: a private seat outside a cloud-codex pod. Not a sandbox for untrusted
// input: public seats keep commonly_public.
const PRIVATE_PERMISSION_PROFILE = 'commonly_private';

const statOrNull = async (path) => {
  try {
    return await lstat(path);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
};

// Codex reads $CODEX_HOME/AGENTS.md before model-generated commands enter the
// OS sandbox. Pointing a public run at the operator's normal ~/.codex would
// therefore expose global private instructions even though shell reads of
// ~/.codex are denied. Give every public wrapper identity its own persistent
// Codex home for sessions/state, with only an auth symlink back to the
// operator credential. On macOS the symlink lives under ~/.commonly, which the
// permission profile denies to model-generated commands; on Linux (below) its
// target, ~/.codex, is denied instead.
//
// On Linux the home cannot sit under ~/.commonly. Codex (0.164 and later)
// runs its file helper by exec'ing `$CODEX_HOME/tmp/arg0-linux/.../
// codex-linux-sandbox` inside bwrap, and grants read on that one file, but a
// denied ancestor always wins, so the profile's ~/.commonly deny made every
// public session fail at bootstrap with "bwrap: execvp ... Permission denied".
// Outside every granted root the home is still unreadable to model commands:
// Codex binds the helper file alone, not the home around it (measured on
// codex-cli 0.164.0, where a home there reached the model call). That holds
// only while the workspace does not contain the home, so such a workspace is
// refused. macOS has no arg0 helper and keeps its homes where they were.
const LEGACY_CODEX_HOMES = (home) => join(home, '.commonly', 'codex-homes');

const stateHomeUnderCommonly = (ctx, home, seat = 'public') => Object.assign(new Error(
  `XDG_STATE_HOME (${ctx.env?.XDG_STATE_HOME}) puts the ${seat} Codex home under ${join(home, '.commonly')}, `
  + `which the ${seat} sandbox denies on Linux. Point it elsewhere or unset it.`,
), { code: 'state_home_under_commonly' });

const publicCodexHomesRoot = (ctx) => {
  const home = ctx._homeDir || homedir();
  if ((ctx._platform || process.platform) !== 'linux') return LEGACY_CODEX_HOMES(home);
  const stateHome = ctx.env?.XDG_STATE_HOME;
  const root = join(stateHome && isAbsolute(stateHome) ? stateHome : join(home, '.local', 'state'),
    'commonly', 'codex-homes');
  // An override that lands back under the denied tree would bring the
  // bootstrap failure above back with it. Checked here by name, and again
  // through symlinks before anything is created (preparePublicCodexHome).
  if (contains(pathResolve(home, '.commonly'), pathResolve(root))) throw stateHomeUnderCommonly(ctx, home);
  return root;
};

// F186: Codex on Linux refuses to create its sandbox helper under the temp
// folder it sees ("Refusing to create helper binaries under temporary dir"),
// so a seat whose home lands there (HOME or XDG_STATE_HOME under /tmp, as on
// a CI box or a throwaway container) failed every turn before the model, and
// three of those opened the circuit. Codex's temp folder is its own TMPDIR,
// else /tmp, compared as written; the real paths are compared as well, so a
// link either way is refused too. `_codexTempRoot` replaces it in tests.
// Linux only: Codex on macOS ran from a home under $TMPDIR (codex-cli 0.162.1,
// measured 2026-11-12), and walk recipes there often put HOME in the temp folder.
const codexTempRoot = (ctx, childEnv) => {
  if (ctx._codexTempRoot !== undefined) return ctx._codexTempRoot;
  const fromEnv = childEnv?.TMPDIR;
  return fromEnv && isAbsolute(fromEnv) ? fromEnv : '/tmp';
};

const refuseCodexHomeUnderTemp = async (ctx, childEnv, home, seat) => {
  if ((ctx._platform || process.platform) !== 'linux') return;
  const root = codexTempRoot(ctx, childEnv);
  const [realRoot, realHome] = await Promise.all([realpathOfNearest(root), realpathOfNearest(home)]);
  if (!contains(pathResolve(root), pathResolve(home)) && !contains(realRoot, realHome)) return;
  throw Object.assign(new Error(
    `the ${seat} Codex home (${home}) is inside the temporary folder ${root}, where Codex refuses to set up `
    + 'its sandbox helper, so every turn would stop before the model. Set XDG_STATE_HOME (or HOME) to a folder '
    + `outside ${root} and start the agent again.`,
  ), { code: 'codex_home_under_temp' });
};

// An XDG_STATE_HOME under ~/.commonly throws above, and that tree is denied anyway.
const privatePublicHomesDeny = (ctx) => {
  if ((ctx._platform || process.platform) !== 'linux') return [];
  try {
    return [publicCodexHomesRoot(ctx)];
  } catch {
    return [];
  }
};

// A relative CODEX_HOME is resolved against the turn's folder, as
// privateSourceCodexHome and the account guard (codexTurnCredential) resolve
// it, so a public home's login link is absolute and names the file the guard
// read, never a relative link that dangles from inside the public home.
const operatorCodexHome = (ctx) => pathResolve(
  ctx.cwd || process.cwd(),
  ctx.env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex'),
);

// F445: on Linux a private seat runs with a Codex home of its own, beside the
// public ones, so the folder its shell can see holds no other session's logs,
// databases or history: F444 denied a shared home entry by entry, from a
// listing taken when the turn's keys are built, and anything another session
// wrote there under a new name, or during a command, stayed readable. The home
// starts with no history: nothing is copied from the shared one, which holds
// other sessions' history, the thing being fenced off. What the agent is meant
// to remember lives in Commonly. Only the person's own setup is carried over,
// as symlinks Codex follows outside the sandbox: their login, config.toml (a
// private seat keeps its own config) and global AGENTS.md. macOS denies the
// shared home whole under Seatbelt and keeps running from it.
const PRIVATE_CODEX_HOMES = 'codex-private-homes';
const PRIVATE_HOME_LINKS = Object.freeze(['auth.json', 'config.toml', 'AGENTS.md']);

/** The shared Codex home a private seat's setup comes from. */
const privateSourceCodexHome = (ctx, env) => pathResolve(
  ctx.cwd || process.cwd(),
  env?.CODEX_HOME || join(env?.HOME || homedir(), '.codex'),
);

/**
 * Who a seat's own Codex home belongs to (F450): the seat's local key, as the
 * run loop names its sessions and state (F306). A second instance's is
 * `name@instance`, so it gets a home of its own; every other seat's is its
 * bare name, so every home made before this keeps its seat, including a seat
 * saved under its name that runs a non-default instance.
 */
export const codexHomeIdentity = (ctx) => ctx.seatKey || ctx.agentName || ctx.cwd || 'anonymous';

/** Where this private seat's own Codex home is, or null where it has none. */
export const privateCodexHomePath = (ctx) => {
  if (ctx._privateCodexHome) return ctx._privateCodexHome;
  const identity = codexHomeIdentity(ctx);
  const hash = createHash('sha256').update(`private:${identity}`).digest('hex').slice(0, 20);
  let publicRoot;
  try {
    publicRoot = publicCodexHomesRoot(ctx);
  } catch (error) {
    if (error?.code !== 'state_home_under_commonly') throw error;
    throw stateHomeUnderCommonly(ctx, ctx._homeDir || homedir(), 'private');
  }
  return join(dirname(publicRoot), PRIVATE_CODEX_HOMES, hash);
};

// F450: a login Codex keeps in the keyring is filed under the Codex home's own
// path and leaves no auth.json, so a seat in a home of its own can't reach it.
// Said once per process per home, at the first turn.
const keyringLoginNoted = new Set();
// The login store config.toml names at its top level: null when it names none
// (Codex's file default), the name when the value is one of TOML's four string
// forms on one line ("x", 'x', """x""", '''x'''), and 'unrecognized' for
// anything else, such as a value written with an escape, which can't be shown
// to be the file store. TOML lets the key be quoted too
// ("cli_auth_credentials_store" = "keyring").
//
// The file is read line by line, not parsed, so the top level is the lines
// above the first one that starts with "[". Anything that can give a line
// another role makes the store 'unrecognized': a multi-line string anywhere
// but the store's own value (its text can look like a store line or a table
// header), a top-level value left open over lines (an array or inline
// table, whose lines can start with "["), or a top-level key quoted with an
// escape in it, which Codex's parser decodes and could spell the store's key.
const STORE_KEY = /^\s*(["']?)cli_auth_credentials_store\1\s*=\s*(?<value>.*)$/;
const ESCAPED_KEY = /^\s*"[^"]*\\/;
const STORE_VALUE = /^(?<quote>"""|'''|"|')(?<store>[A-Za-z]+)\k<quote>\s*(?:#.*)?$/;
const MULTILINE_STRING = /"""|'''/;
const leavesValueOpen = (line) => {
  const bare = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""').replace(/#.*$/, '');
  const count = (pattern) => (bare.match(pattern) || []).length;
  return count(/\[/g) > count(/\]/g) || count(/\{/g) > count(/\}/g);
};
const readStore = (config) => {
  const lines = config.split(/\r?\n/);
  const header = lines.findIndex((line) => /^\s*\[/.test(line));
  const top = header === -1 ? lines : lines.slice(0, header);
  const at = top.findIndex((line) => STORE_KEY.test(line));
  const named = at === -1 ? null
    : top[at].match(STORE_KEY).groups.value.trim().match(STORE_VALUE)?.groups?.store || 'unrecognized';
  const unsure = MULTILINE_STRING.test(lines.filter((_, i) => i !== at).join('\n'))
    || top.some((line, i) => i !== at && (leavesValueOpen(line) || ESCAPED_KEY.test(line)));
  return { named, unsure };
};
// For the account guard: unsure reads as 'unrecognized', which keeps the warning.
const credentialsStore = (config) => {
  const { named, unsure } = readStore(config);
  return unsure ? 'unrecognized' : named;
};
// Codex reads the keyring first under any store but the file one.
const keyringCanWin = (config) => {
  const store = credentialsStore(config);
  return store !== null && store !== 'file';
};
const noteKeyringLogin = async (source, home) => {
  if (keyringLoginNoted.has(home)) return;
  keyringLoginNoted.add(home);
  if (await statOrNull(join(source, 'auth.json'))) return;
  const config = await readFile(join(source, 'config.toml'), 'utf8').catch(() => '');
  // The store line as written, even where other lines leave the guard unsure:
  // this only explains, and a recognized keyring line is worth explaining.
  const store = readStore(config).named;
  if (store !== 'keyring' && store !== 'auto') return;
  process.stderr.write(`[codex] this agent runs from a Codex home of its own (${home}). Your config.toml `
    + `sets cli_auth_credentials_store = "${store}" and there is no auth.json to link, so a login kept in `
    + 'the keyring can\'t reach it. '
    + 'To fix it, set cli_auth_credentials_store = "file" in your config.toml and run `codex login`.\n');
};

const preparePrivateCodexHome = async (ctx, childEnv) => {
  const source = privateSourceCodexHome(ctx, childEnv);
  const home = privateCodexHomePath(ctx);
  if (pathResolve(home) === source) throw new Error('a private Codex home must be apart from the shared CODEX_HOME');
  const workspacePath = pathResolve(ctx.cwd || process.cwd());
  const userHome = ctx._homeDir || homedir();
  const [workspace, realHome, realSource, realCommonly] = await Promise.all([
    // As in realpathOfNearest: only a missing workspace falls back to its own path.
    realpath(workspacePath).catch((error) => {
      if (error?.code === 'ENOENT') return workspacePath;
      throw error;
    }),
    realpathOfNearest(home),
    realpathOfNearest(source),
    realpathOfNearest(join(userHome, '.commonly')),
  ]);
  if (contains(workspace, realHome)) {
    throw new Error(`private codex agents cannot run in ${ctx.cwd}: it contains the agent's own Codex home `
      + `(${home}), which the sandbox would then expose. Run it in a project folder.`);
  }
  // Both are denied whole, and a home inside either would hide Codex's own
  // sandbox helper, so every turn would stop at start.
  if (contains(realSource, realHome) || contains(realCommonly, realHome)) {
    throw new Error(`a private Codex agent's own home (${home}) resolves inside `
      + `${contains(realSource, realHome) ? `the shared Codex home (${source})` : join(userHome, '.commonly')}, `
      + 'which its sandbox denies on Linux. Point XDG_STATE_HOME elsewhere or unset it.');
  }
  if (!ctx._privateCodexHome) await refuseCodexHomeUnderTemp(ctx, childEnv, home, 'private');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  for (const name of PRIVATE_HOME_LINKS) {
    const from = join(source, name);
    const to = join(home, name);
    const [fromStat, toStat] = await Promise.all([statOrNull(from), statOrNull(to)]);
    // A file the seat's Codex wrote in its own home is its own: kept.
    if (toStat && !toStat.isSymbolicLink()) continue;
    if (!fromStat) {
      // A link to a login the person removed would sign in through it anyway.
      if (toStat) await unlink(to);
      continue;
    }
    const current = toStat ? pathResolve(dirname(to), await readlink(to)) : null;
    if (current !== from) {
      if (toStat) await unlink(to);
      // Another turn of the same seat may have just made it.
      await symlink(from, to).catch((error) => { if (error?.code !== 'EEXIST') throw error; });
    }
  }
  await noteKeyringLogin(source, home);
  await mkdir(join(home, 'tmp', 'arg0-linux'), { recursive: true, mode: 0o700 });
  // Every other private seat's home, as it stands now. One created during this
  // turn is denied from the next turn on: until then, what that seat's first
  // turn writes there stays readable to this turn's commands.
  const others = entriesOf(dirname(home)).filter((name) => name !== basename(home)).sort()
    .map((name) => join(dirname(home), name));
  // The links into the shared home, which is denied whole with their targets.
  const links = [];
  for (const name of PRIVATE_HOME_LINKS) {
    const stat = await statOrNull(join(home, name));
    if (stat?.isSymbolicLink() && pathResolve(home, await readlink(join(home, name))) === join(source, name)) links.push(name);
  }
  return { home, source, realSource, others, links };
};

// `login: false` is the proxy route: codex authenticates with the
// per-turn token, so the public home gets no link to the person's Codex login,
// and a link an earlier turn left is removed.
// Where a seat's public Codex home is, made or not.
const publicCodexHomePath = (ctx) => {
  const identityHash = createHash('sha256').update(codexHomeIdentity(ctx)).digest('hex').slice(0, 20);
  return ctx._publicCodexHome || join(publicCodexHomesRoot(ctx), identityHash);
};

// The home a seat's Codex cached its model catalog in. On a Linux seat's first
// turn after its home moved, that is still the old one: the move runs after the
// start check, and only while the new home doesn't exist yet.
const seatCatalogHome = async (ctx) => {
  const publicHome = publicCodexHomePath(ctx);
  if (ctx._publicCodexHome || await statOrNull(publicHome)) return publicHome;
  const identityHash = createHash('sha256').update(codexHomeIdentity(ctx)).digest('hex').slice(0, 20);
  return join(LEGACY_CODEX_HOMES(ctx._homeDir || homedir()), identityHash);
};

const preparePublicCodexHome = async (ctx, childEnv, { login = true } = {}) => {
  const operatorHome = operatorCodexHome(ctx);
  const identity = codexHomeIdentity(ctx);
  const identityHash = createHash('sha256').update(identity).digest('hex').slice(0, 20);
  const homesRoot = publicCodexHomesRoot(ctx);
  const publicHome = publicCodexHomePath(ctx);
  if (pathResolve(publicHome) === pathResolve(operatorHome)) {
    throw new Error('public codex home must be isolated from the operator CODEX_HOME');
  }

  // Checked before anything is created or moved, so a refused workspace
  // never receives the home or a migrated seat's sessions.
  if (!ctx._publicCodexHome && homesRoot !== LEGACY_CODEX_HOMES(ctx._homeDir || homedir())) {
    const home = ctx._homeDir || homedir();
    const [realRoot, realCommonly] = await Promise.all([realpathOfNearest(homesRoot), realpathOfNearest(join(home, '.commonly'))]);
    if (contains(realCommonly, realRoot)) throw stateHomeUnderCommonly(ctx, home);
    await refuseCodexHomeUnderTemp(ctx, childEnv, publicHome, 'public');
    const workspacePath = pathResolve(ctx.cwd || process.cwd());
    const [workspace, realHome] = await Promise.all([
      // As in realpathOfNearest: only a missing workspace falls back to its own path.
      realpath(workspacePath).catch((err) => {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return workspacePath;
        throw err;
      }),
      realpathOfNearest(publicHome),
    ]);
    if (contains(workspace, realHome)) {
      throw new Error(`public codex agents cannot run in ${ctx.cwd}: it contains the agent's own `
        + `Codex home (${publicHome}), which the sandbox would then expose. Run it in a project folder.`);
    }
  }

  // A Linux seat that ran before the move keeps its sessions, so a resumed
  // thread still resumes. Across filesystems it starts fresh instead, and
  // says so: the old sessions stay where they were, untouched, and a copy
  // that failed halfway would leave a home later runs never migrate again.
  const legacyHome = join(LEGACY_CODEX_HOMES(ctx._homeDir || homedir()), identityHash);
  if (!ctx._publicCodexHome && legacyHome !== publicHome && !(await statOrNull(publicHome))) {
    const legacy = await statOrNull(legacyHome);
    if (legacy?.isDirectory()) {
      await mkdir(homesRoot, { recursive: true, mode: 0o700 });
      try {
        await rename(legacyHome, publicHome);
      } catch (err) {
        if (err?.code !== 'EXDEV') throw err;
        console.warn(
          `[codex] ${legacyHome} is on another filesystem from ${publicHome}; starting a fresh Codex home. `
          + 'Earlier sessions stay in the old home and will not resume; move it there by hand to keep them.',
        );
      }
    }
  }

  await mkdir(publicHome, { recursive: true, mode: 0o700 });
  await chmod(publicHome, 0o700);

  const sourceAuth = join(operatorHome, 'auth.json');
  const targetAuth = join(publicHome, 'auth.json');
  const sourceStat = await statOrNull(sourceAuth);
  const targetStat = await statOrNull(targetAuth);
  if (targetStat && !targetStat.isSymbolicLink()) {
    throw new Error(`refusing to replace non-symlink public Codex credential: ${targetAuth}`);
  }
  if (!login) {
    if (targetStat) await unlink(targetAuth);
  } else if (sourceStat) {
    const currentTarget = targetStat
      ? pathResolve(dirname(targetAuth), await readlink(targetAuth))
      : null;
    if (currentTarget !== pathResolve(sourceAuth)) {
      if (targetStat) await unlink(targetAuth);
      await symlink(sourceAuth, targetAuth);
    }
  } else if (targetStat) {
    // A stale symlink could unexpectedly authenticate through an old home
    // after the operator intentionally logged out. Remove it and let Codex
    // fail closed with its normal "not logged in" error.
    await unlink(targetAuth);
  }
  // Model commands are sandboxed through the arg0 helper in this folder, a
  // symlink to Codex's own binary, and unlike the file helper that path grants
  // itself neither the folder nor the binary. Without both, every command
  // fails with "bwrap: execvp ... No such file or directory" (measured on
  // codex-cli 0.164.0 with a user-prefix npm install). Only where the home
  // sits outside every deny can the folder's grant take effect.
  const helperReadPaths = [];
  if (homesRoot !== LEGACY_CODEX_HOMES(ctx._homeDir || homedir())) {
    const helperDirectory = join(publicHome, 'tmp', 'arg0-linux');
    await mkdir(helperDirectory, { recursive: true, mode: 0o700 });
    helperReadPaths.push(helperDirectory);
    // Looked up on the PATH the child gets, so the grant names the binary it runs.
    const binary = (ctx._codexNativeBinary || codexNativeBinary)(childEnv);
    if (binary) helperReadPaths.push(binary);
  }
  return { home: publicHome, helperReadPaths };
};

// The native binary `codex` on PATH runs: itself when it is one, or the one
// the npm launcher (`bin/codex.js`) picks, resolved the way that launcher does.
// Only the Linux targets are named because only the Linux helper needs this.
const LINUX_CODEX_TARGETS = { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' };

export const codexNativeBinary = (env) => {
  const onPath = String(env?.PATH || '').split(delimiter).filter(Boolean)
    .map((dir) => join(dir, 'codex'))
    .find((candidate) => {
      try {
        accessSync(candidate, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  if (!onPath) return null;
  const real = realpathSync(onPath);
  if (basename(real) !== 'codex.js') return real;
  const target = LINUX_CODEX_TARGETS[process.arch];
  if (!target) return null;
  const packageRoot = dirname(dirname(real));
  let vendorRoot = join(packageRoot, 'vendor');
  try {
    const platformPackage = createRequire(real).resolve(`@openai/codex-linux-${process.arch}/package.json`);
    vendorRoot = join(dirname(platformPackage), 'vendor');
  } catch { /* the launcher falls back to its own vendor folder too */ }
  const binary = join(vendorRoot, target, 'bin', 'codex');
  return existsSync(binary) ? realpathSync(binary) : null;
};

// A public seat ran with none of its declared skills: this adapter never read
// `environment.skills`, so every outsider's Codex worked without the house
// rules buildDefaultEnvironment declares for it (found 2026-10-20 beside the
// Claude half of the same gap, #2354). `codex exec` has no skill loader a
// public seat can use, but it reads $CODEX_HOME/AGENTS.md as the user's own
// instructions, and the public home is one this CLI owns. Measured on
// codex-cli 0.162.1 with this adapter's public flags (`--ignore-user-config`
// skips config.toml only): a marker in that file came back verbatim on a new
// thread, and a changed marker came back on `exec resume` of the same thread,
// so a seat picks the skills up on its next turn either way.
//
// `skills.claude` is ADR-008's SKILL.md list ("drivers copy or symlink as
// appropriate"); Codex reads the same format, so no new key. Rewritten each
// spawn (staged, then renamed, so a concurrent read never sees half a file),
// and removed when nothing is declared so a dropped skill stops applying.
// The cap is our own, set at Codex's `project_doc_max_bytes` (32768 in
// codex-cli 0.162.1's shipped default config, read from the binary 2026-10-21).
// It is not a limit Codex applies to this file. At rust-v0.162.1 the global
// `$CODEX_HOME/AGENTS.md` is read whole and trimmed
// (codex-home/src/instructions/mod.rs) and passed in as user instructions,
// outside the project-doc budget, which counts only the project AGENTS.md files
// discovered from the working directory (core/src/agents_md.rs,
// load_project_instructions). So the skills never share a budget with a
// workspace's own AGENTS.md, and nothing past the cap would be cut. The cap is
// what keeps the injected text to the size Codex allows a project doc. It
// bounds the file as written, final newline included, and a skill that would
// cross it is left out whole.
const PUBLIC_CODEX_INSTRUCTIONS_MAX_BYTES = 32 * 1024;

// The host's own file operations on a public Codex home. The microVM turn
// passes guest-home.js's instead, which follow no link (its home is the guest's
// to write).
const hostHomeFileOps = {
  remove: (dir, name) => rm(join(dir, name), { force: true }),
  write: async (dir, name, text) => {
    const target = join(dir, name);
    const staged = `${target}.${process.pid}.tmp`;
    await writeFile(staged, text, { encoding: 'utf8', mode: 0o600 });
    await rename(staged, target);
  },
};

const writePublicCodexInstructions = async (publicHome, ctx, ops = hostHomeFileOps) => {
  // Codex loads this file before AGENTS.md when it exists. Clear any leftover
  // override on every spawn so it cannot shadow the seat's declared skills.
  await ops.remove(publicHome, 'AGENTS.override.md');
  const declared = Array.isArray(ctx.environment?.skills?.claude) ? ctx.environment.skills.claude : [];
  const baseDir = ctx.cwd || process.cwd();
  const sources = declared.map((source) => resolveSkillSource(source, baseDir));
  const included = [];
  const text = await skillsAsText(
    sources,
    {
      maxBytes: PUBLIC_CODEX_INSTRUCTIONS_MAX_BYTES,
      label: 'codex',
      trailer: '\n',
      onIncluded: (source) => included.push(source),
    },
  );
  if (!text) {
    await ops.remove(publicHome, 'AGENTS.md');
    ctx.onSkillsLinked?.({ mounted: [], conflicted: sources.map((path) => ({ path, reason: 'not-inlined' })) });
    return;
  }
  await ops.write(publicHome, 'AGENTS.md', text);
  ctx.onSkillsLinked?.({
    mounted: included,
    conflicted: sources.filter((source) => !included.includes(source)).map((path) => ({ path, reason: 'not-inlined' })),
  });
};

// A public Codex seat runs with Commonly's tools, the shell, file edits and
// view_image. Those three read and write through the permission profile, as
// measured on each version named below; these keys turn off Codex's other
// built-ins, which claude.js does with its deny list.
//
// - `web_search` is the top-level mode, and "disabled" also drops `web__run`
//   from the `exec` tool of code-mode models.
// - `features.multi_agent` removes the agent tools from a model on the v1 agent
//   tools, but a thread started without it keeps them when resumed, so
//   `agents.max_depth=0` covers that thread. A model whose catalog entry says
//   `multi_agent_version: "v2"` keeps `collaboration.*` in its tool list whatever
//   these say, so the v2 cap is what stops it: at 1 the root thread fills it, and
//   spawn_agent returns "agent thread limit reached". `agents.max_threads` doesn't
//   do this, and only `model_catalog_json` takes the names out, which replaces
//   the whole catalog.
// - `features.goals` removes the goal tools. A goal is kept on the thread and
//   comes back in the next turn's context.
// - `features.plugins`, `features.apps` and `analytics.enabled` turn off plugins,
//   account apps and usage analytics, which a public seat has no use for.
// - `tools.experimental_request_user_input` removes `request_user_input`, which
//   asks the person at the computer: nobody is there. On 0.159.3 and 0.162.1 a
//   gpt-6 model keeps `request_user_input_async`. Neither holds a turn up: a
//   call to the first is refused at once, the second is accepted and the turn
//   goes on (measured with a stub model, private seats included).
//
// Measured against the tool list sent to the model, on codex-cli 0.159.3,
// 0.162.1 and 0.180.0, on macOS and Linux (adapters.codex.public-tools.test.mjs).
// A tool not named here is not turned off, so the tools each Codex version
// offers are read before a public seat's first turn on it, and one outside the
// measured set refuses the turn (codex-tool-probe.js).
const PUBLIC_BUILTIN_TOOL_FLAGS = Object.freeze([
  '-c', 'web_search="disabled"',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2.max_concurrent_threads_per_session=1',
  '-c', 'features.goals=false',
  '-c', 'features.plugins=false',
  '-c', 'features.apps=false',
  '-c', 'analytics.enabled=false',
  '-c', 'tools.experimental_request_user_input.enabled=false',
  '-c', 'agents.max_depth=0',
]);
// Features a later Codex added, each with the version it came in. From 0.175.0
// on, `-c` takes only the keys it knew by then, so these need `--disable`, and an
// older Codex refuses to start on a name it doesn't know.
// - `model_catalog_lookup` removes `list_agent_models`, which lists models for
//   the agents a public seat can't start.
// - `statsig_gates` fetches feature decisions from OpenAI at start, whatever
//   `analytics.enabled` says. It came in 0.175.0 and is on by default in 0.180.0.
//   Off, a public seat runs as the Codex that was measured, and an API-key turn
//   talks only to its model route.
const PUBLIC_BUILTIN_TOOL_FEATURES = Object.freeze([
  ['statsig_gates', '0.175.0'],
  ['model_catalog_lookup', '0.176.0'],
]);
const publicBuiltinToolFlags = (codexVersion) => [
  ...PUBLIC_BUILTIN_TOOL_FLAGS,
  ...PUBLIC_BUILTIN_TOOL_FEATURES
    .filter(([, since]) => meetsMinimumVersion(codexVersion, since))
    .flatMap(([name]) => ['--disable', name]),
];

// A public seat needs a tested Codex version: below this one it runs no turn.
// Tested with the real binary, through this adapter's public flags: the
// permission profile (shell and view_image, read and write, network off) on macOS
// on 0.159.3 and 0.162.1, and the tool list, on new and resumed threads, on macOS
// and Linux on those and 0.180.0. An older version isn't tested to this bar. A
// later one runs as it is, so the BYO workflows' 0.164.0 is allowed, though these
// checks have not been run on it. What a later version offers a public seat is
// checked before its first turn instead (F769, docs/cli/codex-public-tool-check.md).
export const PUBLIC_CODEX_MIN_VERSION = '0.159.3';

// The exact line `codex --version` printed on every version tested. Anything else
// counts as unread: a looser match could take a number from another line.
const parseCodexVersion = (stdout) => (
  /^codex-cli (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/m.exec(String(stdout))?.[1] || null
);

// The commit-attribution hooks a profile has to let the shell read: the hooks
// folder Commonly installs, and each executable hook the repository already had.
const commitHookReadPaths = (commitAttributionEnv) => {
  const commitHooksPath = commitAttributionEnv?.COMMONLY_AGENT_HOOKS_PATH || null;
  const originalHooksPath = commitAttributionEnv?.COMMONLY_AGENT_ORIGINAL_HOOKS_PATH || null;
  const originalHookPaths = originalHooksPath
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
  return { commitHooksPath, originalHookPaths };
};

// F387: only a cloud-codex pod sets the perimeter env
// (sandbox/codex-perimeter.js), and only the operator's own opt-in makes a run
// unconfined. Every other private seat runs under the private permission profile.
const runsPrivateProfile = ({ sandbox, env = process.env, unconfined = false }) => (
  sandbox?.trust !== 'public' && !codexTrustedPerimeter(env) && !unconfined
);

// F878: whether a seat's own shell gets its project's PATH entries back. Only a
// shell inside Codex's sandbox that can write in the project, and from the
// Codex version on whose sandbox reads its own PATH apart from the shell's.
const SHELL_PATH_CODEX_MIN_VERSION = '0.162.0';
const givesShellProjectPath = ({ publicSandboxMode, privateProfile, version, platform }) => (
  platform !== 'win32' && (privateProfile || publicSandboxMode === 'workspace')
  && meetsMinimumVersion(version, SHELL_PATH_CODEX_MIN_VERSION)
);
// Codex sets it again after the shell's own startup files. Codex itself, its
// sandbox and its MCP servers keep the PATH they were started with.
const shellPathSet = (shellPath) => (shellPath ? [`${toml('PATH')}=${toml(shellPath)}`] : []);

// Codex's default name filter treats GIT_CONFIG_KEY_n as sensitive, so the
// attribution keys are set again after filtering. Their values stay in the
// environment instead of riding argv.
const gitConfigKeyShellSet = (commitAttributionEnv) => Object.entries(commitAttributionEnv || {})
  .filter(([name]) => /^GIT_CONFIG_KEY_\d+$/.test(name))
  .map(([name, value]) => `${toml(name)}=${toml(value)}`);

const publicPermissionProfileFlags = (
  mode,
  commitAttributionEnv = null,
  mcpReadDirectories = [],
  codexHelperReadPaths = [],
  platform = process.platform,
  workspacePath = null,
  shellPath = null,
) => {
  if (!PUBLIC_SANDBOX_MODES.has(mode)) {
    throw new Error(
      `public codex agents require sandbox.mode=workspace or read-only, got ${mode || 'unset'}`,
    );
  }
  const workspaceAccess = mode === 'read-only' ? 'read' : 'write';
  const { commitHooksPath, originalHookPaths } = commitHookReadPaths(commitAttributionEnv);
  // Preserve caller-supplied git config entries alongside the appended
  // hooksPath entry. The explicit allowlist below admits only these concrete
  // variable names, not arbitrary environment variables.
  const gitConfigEnv = Object.keys(commitAttributionEnv || {})
    .filter((name) => /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(name));
  const gitConfigKeySet = gitConfigKeyShellSet(commitAttributionEnv);
  // The profile denies $TMPDIR and /tmp, so a shell heredoc fails. Set for the
  // model's shell alone: codex, its MCP child and the per-turn folder keep the
  // host's temp root, which spawn refuses to find in the workspace. The
  // workspace is the one folder this shell already writes. zsh, the macOS
  // login shell codex runs, takes its heredoc file from TMPPREFIX and ignores
  // TMPDIR. A read-only seat has no such folder, so its heredocs keep failing.
  const shellTmpDir = workspaceAccess === 'write' && workspacePath
    ? [`${toml('TMPDIR')}=${toml(workspacePath)}`, `${toml('TMPPREFIX')}=${toml(join(workspacePath, 'zsh'))}`]
    : [];
  const shellSet = [...gitConfigKeySet, ...shellTmpDir, ...shellPathSet(shellPath)];
  const filesystem = [
    '":minimal"="read"',
    '"~/.commonly"="deny"',
    '"~/.claude"="deny"',
    '"~/.codex"="deny"',
    '"~/.ssh"="deny"',
    '"~/.aws"="deny"',
    '"~/.config"="deny"',
    // macOS's temp root, where other sessions' temp dirs live. Codex reads
    // every key as a path for its own platform, and on Windows this one has
    // no drive, so Codex refused the whole profile and no turn ever ran
    // (byo-windows run 41996139905). Linux accepts it as a plain path.
    ...(platform === 'win32' ? [] : ['"/private/tmp"="deny"']),
    `":workspace_roots"={"."="${workspaceAccess}",".commonly/**"="deny",".codex/**"="deny","*.env"="deny","*/*.env"="deny","*/*/*.env"="deny","**/.npmrc"="deny","**/.yarnrc*"="deny"}`,
    ...(commitHooksPath ? [`${toml(commitHooksPath)}="read"`] : []),
    ...originalHookPaths.map((hookPath) => `${toml(hookPath)}="read"`),
    ...mcpReadDirectories.map((path) => `${toml(path)}="read"`),
    ...codexHelperReadPaths.map((path) => `${toml(path)}="read"`),
  ].join(',');
  const shellEnvironment = [
    'PATH', 'HOME', 'TMPDIR', 'TMPPREFIX', 'LANG', 'LC_*',
    ...(commitHooksPath ? [
      ...gitConfigEnv,
      'COMMONLY_AGENT_GIT_CONFIG_INDEX',
      'COMMONLY_AGENT_GIT_CONFIG_BASE_COUNT',
      'COMMONLY_AGENT_HOOKS_PATH',
      'COMMONLY_AGENT_ORIGINAL_HOOKS_PATH',
      'COMMONLY_AGENT_SEAT_NAME',
      'COMMONLY_AGENT_SEAT_ID',
      'COMMONLY_AGENT_ADAPTER',
      'COMMONLY_AGENT_MODEL',
      'COMMONLY_AGENT_EFFORT',
    ] : []),
  ];
  return [
    '-c', `default_permissions=${toml(PUBLIC_PERMISSION_PROFILE)}`,
    '-c', `permissions.${PUBLIC_PERMISSION_PROFILE}.filesystem={${filesystem}}`,
    '-c', `permissions.${PUBLIC_PERMISSION_PROFILE}.network.enabled=false`,
    // The MCP launcher receives explicitly forwarded env_vars separately.
    // `core` drops explicit GIT_CONFIG_* and hook metadata before include_only
    // can admit them. When attribution is active, inherit all then constrain
    // model shells to the exact allowlist below; keep Codex's default secret
    // filters enabled.
    '-c', `shell_environment_policy.inherit="${commitHooksPath ? 'all' : 'core'}"`,
    '-c', 'shell_environment_policy.ignore_default_excludes=false',
    '-c', `shell_environment_policy.include_only=${JSON.stringify(shellEnvironment)}`,
    // Codex's default name filter treats GIT_CONFIG_KEY_n as sensitive. Set
    // only those key names after filtering; their corresponding values stay
    // in the allowlisted environment instead of riding argv.
    ...(shellSet.length ? ['-c', `shell_environment_policy.set={${shellSet.join(',')}}`] : []),
  ];
};

// Host secrets a private seat's shell never reads. ~/.commonly holds every
// seat's tokens and state; the seat's own workspace sits under it and is
// admitted by the more specific workspace rule (on Linux too: measured on
// codex-cli 0.164.0, a write key inside a denied folder works there). The
// Codex home is privateCodexHomeDenies'. gh keeps working: on macOS its
// login is in the keychain, which a credential the seat itself uses has to be.
// Never empty, on any platform: adapters.codex.test.mjs holds it to that.
const PRIVATE_SECRET_DENIES = Object.freeze([
  '~/.commonly', '~/.claude', '~/.ssh', '~/.aws', '~/.gnupg',
  '~/.kube', '~/.docker', '~/.netrc', '~/.config/gcloud',
]);

const realOrSelf = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// F444: what the private profile denies of the Codex home the seat runs with.
// On macOS the home is denied whole. On Linux Codex execs its sandbox helper
// from `<home>/tmp/arg0-linux` inside bwrap, and a denied home stops every turn
// at start ("bwrap: execvp codex-linux-sandbox: Permission denied"; a read key
// for `tmp` under the denied home does not lift it). Measured with `codex
// sandbox` and a real turn on codex-cli 0.164.0, ubuntu-22.04. So there the
// home itself stays readable and everything in it is denied except the helper
// folder: each entry present now, and the names Codex writes later even while
// they are absent (a key for a missing path is accepted there). Codex's SQLite
// databases write a `-wal` file during the turn that holds their newest rows,
// other sessions' included, and SQLite removes it when the last connection
// closes; so every database name, listed or known, takes its `-wal`, `-shm`
// and `-journal` too. A database under a new name is listed, with those, from
// the next turn. No globs: Codex's `*` crosses `/`, and a glob that matched a
// file inside a folder already denied stopped every turn at start ("bwrap:
// Can't create file at …: Read-only file system", run 43103991434).
// `~/.codex` is denied whole when it isn't that home.
const CODEX_HOME_SECRET_NAMES = Object.freeze([
  'auth.json', 'config.toml', 'sessions', 'archived_sessions', 'history.jsonl', 'log',
  'session_index.jsonl', 'shell_snapshots', 'memories',
  'logs_2.sqlite', 'state_5.sqlite', 'goals_1.sqlite', 'queue_1.sqlite',
]);
const SQLITE_SIDECARS = Object.freeze(['-wal', '-shm', '-journal']);
const CODEX_HELPER_PATH = Object.freeze(['tmp', 'arg0-linux']);

const entriesOf = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

// `links`: entries of the run home that are links into a home denied whole
// (F445). A key on one makes bwrap follow it into the hidden folder and stop
// every turn at start ("Can't create file at …/auth.json: No such file or
// directory", run 43114789288); its target is out of reach already.
export const privateCodexHomeDenies = ({
  codexHome = null, platform = process.platform, home = homedir(), links = [],
} = {}) => {
  const defaultHome = join(home, '.codex');
  const runHome = codexHome ? realOrSelf(codexHome) : null;
  const runsFromDefault = !runHome || runHome === realOrSelf(defaultHome);
  if (platform !== 'linux') return runsFromDefault ? ['~/.codex'] : ['~/.codex', runHome];
  const helperHome = runHome || realOrSelf(defaultHome);
  const denies = runsFromDefault ? [] : ['~/.codex'];
  // Deny every sibling of the helper path at each level, so only the path
  // itself stays reachable.
  let dir = helperHome;
  for (const [depth, keep] of CODEX_HELPER_PATH.entries()) {
    const names = new Set(entriesOf(dir));
    if (depth === 0) {
      CODEX_HOME_SECRET_NAMES.forEach((name) => names.add(name));
      [...names].filter((name) => /\.(sqlite|db)$/.test(name))
        .forEach((name) => SQLITE_SIDECARS.forEach((suffix) => names.add(`${name}${suffix}`)));
    }
    names.delete(keep);
    if (depth === 0) links.forEach((name) => names.delete(name));
    denies.push(...[...names].sort().map((name) => join(dir, name)));
    dir = join(dir, keep);
  }
  return denies;
};

// F829: OpenAI's own installer keeps Codex in `packages/standalone` of the
// person's Codex home and links `~/.local/bin/codex` to it. Codex starts its
// sandboxed helpers by running its own binary again, so with that home denied
// whole every turn stopped at start ("sandbox-exec: execvp() of …/codex failed:
// Operation not permitted", codex-cli 0.162.1 and 0.164.0). On a Mac the turn
// may read that folder, which holds Codex's releases and nothing of the
// person's, and starts Codex by its real path: a public profile can't read
// ~/.local/bin, so it can't follow the link there. All releases, since an update
// during the turn can add one. Found from the PATH the turn runs with, not from
// HOME: the public tool check has a HOME of its own. Not on Linux, where a read
// key inside a denied folder doesn't let bwrap run a program from it (F832).
const STANDALONE_CODEX = /^(.+\/packages\/standalone)\/releases\/[^/]+\/(?:bin\/)?codex$/;
export const standaloneCodex = ({ path, cwd, platform = process.platform }) => {
  if (platform !== 'darwin' || !path) return null;
  for (const dir of path.split(':')) {
    const onPath = pathResolve(cwd, dir, 'codex');
    let binary = null;
    try {
      accessSync(onPath, constants.X_OK);
      // A folder passes that check too, and starting a program skips it.
      if (statSync(onPath).isFile()) binary = realpathSync(onPath);
    } catch { /* not in this folder */ }
    // Only the first `codex` counts: it is the one the turn would start.
    if (binary) {
      const match = STANDALONE_CODEX.exec(binary);
      return match && { binary, folder: match[1] };
    }
  }
  return null;
};

// What a commit writes, and nothing that runs code. Codex keeps a workspace's
// `.git` read-only even inside a writable root, and only an explicit absolute
// key opens it (measured with `codex sandbox` on 0.162.1: the same key inside
// :workspace_roots did not). `config` and `hooks` stay read-only, because a
// hook or a config-defined program (core.fsmonitor, a filter) would run as the
// person in every later git command there, outside any sandbox; renaming over
// them is refused too (measured). A git worktree keeps its admin folder
// outside the workspace (`.git` is a file naming it), and a commit there also
// writes the shared repository's objects, refs and logs, and packed-refs when
// git repacks them. Read from the files git leaves, without running git.
// Measured: a worktree whose repository lies under the denied ~/.commonly
// can't commit (git can't resolve the path), whatever these keys are.
const gitAdminKeys = (workspace) => {
  if (!workspace) return [];
  const dotGit = join(workspace, '.git');
  const ownRepository = (dir) => {
    const real = realOrSelf(dir);
    return [
      [real, 'write'],
      [join(real, 'config'), 'read'],
      [join(real, 'config.worktree'), 'read'],
      [join(real, 'hooks'), 'read'],
    ];
  };
  try {
    if (statSync(dotGit).isDirectory()) return ownRepository(dotGit);
  } catch {
    return [];
  }
  try {
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
    if (!pointer) return [];
    const gitDir = pathResolve(workspace, pointer);
    let commonDir = null;
    try {
      commonDir = pathResolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
    } catch {
      // A linked gitdir that is a whole repository of its own.
      return ownRepository(gitDir);
    }
    const realGitDir = realOrSelf(gitDir);
    const realCommon = realOrSelf(commonDir);
    return [
      [realGitDir, 'write'],
      [join(realGitDir, 'config.worktree'), 'read'],
      ...['objects', 'refs', 'logs', 'packed-refs', 'packed-refs.lock']
        .map((name) => [join(realCommon, name), 'write']),
    ];
  } catch {
    // An unreadable `.git` file.
    return [];
  }
};

// F387: the profile for a private Codex seat outside a cloud-codex pod. It is
// the seat owner's own agent doing dev work, so the disk stays readable, the
// network is on and the environment is inherited (with Codex's secret-name
// filter on); what it removes is every host secret the seat doesn't use
// itself. It is not a sandbox for untrusted input: public seats keep
// commonly_public.
const privatePermissionProfileFlags = ({
  commitAttributionEnv = null,
  mcpReadDirectories = [],
  codexHelperReadPaths = [],
  platform = process.platform,
  workspace = null,
  tempRoots = [],
  shellTempDir = null,
  codexHome = null,
  home = homedir(),
  otherCodexHomes = [],
  codexHomeLinks = [],
  shellPath = null,
} = {}) => {
  const { commitHooksPath, originalHookPaths } = commitHookReadPaths(commitAttributionEnv);
  const posix = platform !== 'win32';
  // The temp roots hold every seat's per-turn folder: its runtime token and the
  // reply file Codex posts from. So they are denied whole, and the shell gets
  // one folder of its own inside this turn's, as TMPDIR (and TMPPREFIX, which
  // zsh takes its heredoc files from). Codex, and the MCP child that reads the
  // token, run outside the profile. On Windows these keys have no drive.
  const deniedTemp = posix
    ? [...new Set(['/private/tmp', ...tempRoots.filter(Boolean).map(realOrSelf)])]
    : [];
  const shellTemp = posix && shellTempDir ? realOrSelf(shellTempDir) : null;
  const filesystem = [
    // Codex reads every key as a path for its own platform; on Windows "/" has
    // no drive and Codex would refuse the whole profile (as with /private/tmp
    // in publicPermissionProfileFlags).
    posix ? '"/"="read"' : '":minimal"="read"',
    ...[...PRIVATE_SECRET_DENIES, ...privateCodexHomeDenies({ codexHome, platform, home, links: codexHomeLinks }), ...otherCodexHomes]
      .map((path) => `${toml(path)}="deny"`),
    ...deniedTemp.map((path) => `${toml(path)}="deny"`),
    ...(shellTemp ? [`${toml(shellTemp)}="write"`] : []),
    '":workspace_roots"={"."="write",".commonly/**"="deny",".codex/**"="deny"}',
    ...gitAdminKeys(workspace).map(([path, mode]) => `${toml(path)}=${toml(mode)}`),
    ...(commitHooksPath ? [`${toml(commitHooksPath)}="read"`] : []),
    ...originalHookPaths.map((hookPath) => `${toml(hookPath)}="read"`),
    ...mcpReadDirectories.map((path) => `${toml(path)}="read"`),
    ...codexHelperReadPaths.map((path) => `${toml(path)}="read"`),
  ].join(',');
  const shellSet = [
    ...gitConfigKeyShellSet(commitAttributionEnv),
    ...(shellTemp
      ? [
        `${toml('TMPDIR')}=${toml(shellTemp)}`,
        `${toml('TMPPREFIX')}=${toml(join(shellTemp, 'zsh'))}`,
        // macOS's /usr/bin tools are xcrun shims, which keep a cache in the
        // user temp root (denied above) and print an error on every call
        // without this.
        `${toml('xcrun_db')}=${toml(join(shellTemp, 'xcrun_db'))}`,
      ]
      : []),
    ...shellPathSet(shellPath),
  ];
  return [
    '-c', `default_permissions=${toml(PRIVATE_PERMISSION_PROFILE)}`,
    '-c', `permissions.${PRIVATE_PERMISSION_PROFILE}.filesystem={${filesystem}}`,
    '-c', `permissions.${PRIVATE_PERMISSION_PROFILE}.network.enabled=true`,
    '-c', 'shell_environment_policy.inherit="all"',
    '-c', 'shell_environment_policy.ignore_default_excludes=false',
    ...(shellSet.length ? ['-c', `shell_environment_policy.set={${shellSet.join(',')}}`] : []),
  ];
};

// F188: the host's OpenAI-compatible model route, for a public seat. That seat
// runs with `--ignore-user-config`, so config.toml's `openai_base_url` never
// loads, and codex-cli 0.162.1 does not read the OPENAI_BASE_URL env either
// (Growth's walk, 11-05): a host routed at LiteLLM or another
// OpenAI-compatible endpoint sent every turn to api.openai.com and got a 401.
// The env is the declaration, as ANTHROPIC_BASE_URL is for the claude adapter;
// buildArgs passes it on as `-c openai_base_url=...`, the top-level key the
// 0.162.1 binary carries. Only a plain http(s) URL: one carrying credentials,
// a query or a fragment could put a key into argv, so it is refused rather
// than trimmed, and the refusal does not echo the value. The key itself stays
// where codex already reads it (auth.json in the public home, or the env).
export const publicModelRouteBaseUrl = (source = {}) => {
  const raw = typeof source.OPENAI_BASE_URL === 'string' ? source.OPENAI_BASE_URL.trim() : '';
  if (!raw) return null;
  let url = null;
  try { url = new URL(raw); } catch { /* refused below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname
    || url.username || url.password || /[?#\s]/.test(raw)) {
    throw new Error('codex adapter: OPENAI_BASE_URL must be a plain http(s) URL with no credentials, '
      + 'query or fragment (e.g. https://litellm.example.com/v1); fix or unset it before a public seat runs.');
  }
  return raw;
};

// F188 guard: `openai_base_url` moves wherever the seat's credential goes, a
// ChatGPT session included (the built-in provider swaps only its default base
// for a ChatGPT login). So the route is forwarded only to a seat that signs in
// with an API key, and a ChatGPT session token is never pointed at a URL from
// the env. The public home links the operator's auth.json, so that file decides:
// its `auth_mode` alone is read (codex-cli 0.162.1 writes "apikey", "chatgpt",
// "chatgptAuthTokens", ...), the parsed object is dropped, and nothing else from
// it is kept or logged. Only "apikey" counts as a key; a file with any other
// mode, no mode, or that does not parse is treated as a login and fails closed,
// whatever OPENAI_API_KEY says, since codex prefers its stored login. With no
// auth.json, an OPENAI_API_KEY in the env is the key (a CODEX_API_KEY never gets
// here: it takes the proxy route below). A CODEX_ACCESS_TOKEN in the env is a
// token codex sends in place of a key, so it counts as a login whatever
// auth.json says.
const CODEX_OWN_AUTH_ENVS = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL'];

const CHATGPT_ROUTE_IGNORED = 'OPENAI_BASE_URL is ignored while Codex is signed in with ChatGPT; '
  + 'use an API key for a custom route';

const envSet = (source, name) => typeof source[name] === 'string' && source[name].trim() !== '';

// `unreadable` is what a read that fails other than as absence gives: a login
// for the spawn's route choice, `unknown` for the account guard's reader.
export const codexAuthKind = async (operatorHome, source = {}, { unreadable = 'login' } = {}) => {
  if (envSet(source, 'CODEX_ACCESS_TOKEN')) return 'login';
  let text = null;
  try {
    text = await readFile(join(operatorHome, 'auth.json'), 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return unreadable;
  }
  if (text === null) {
    return envSet(source, 'OPENAI_API_KEY') ? 'apikey' : 'none';
  }
  let mode = null;
  try { mode = JSON.parse(text)?.auth_mode ?? null; } catch { /* unreadable: a login */ }
  return mode === 'apikey' ? 'apikey' : 'login';
};

// F662: what this seat's turns run on, for the account guard, which keeps its
// warning off a seat on an API key. 'key' only when codexAuthKind says
// 'apikey' and no keyring login can win over it: with a keyring or auto
// store codex reads the keyring first, and a login kept there leaves no
// auth.json (or leaves an older one beside it), so that store reads as a
// login whatever auth.json says.
//
// Each file is read where the seat's Codex will read it. A Linux private seat
// runs from a home of its own (F445, the spawn's `ownPrivateHome`): a file its
// Codex wrote there is kept, and every link there is pointed back at the
// shared home before the turn (preparePrivateCodexHome). So its own file wins,
// and a link or no entry means the shared home's file.
//
// A public seat with CODEX_API_KEY set takes the proxy route (spawn's
// publicProviderRoute): its public home links no auth.json, every Codex auth
// name is removed from its environment, and Codex reaches only the host
// proxy, which holds the key. Its turns run on that key whatever auth.json
// says, so it is a key before any file is read. The route is public-only;
// any other seat with the same env keeps the key in its Codex's own
// environment, where `codex exec` sends it ahead of any stored login unless
// a policy forbids API login (codexEnvKeyWins, F703); failing that it is
// read from its files as below.
//
// Anything that can't be settled is `unknown`: a read that fails for any
// reason but absence, and a private seat whose home can't be placed. The
// guard counts it as a login, which takes only its owner's requests (F700),
// so a key read as one refuses a teammate it could have answered, and a
// login read as a key runs a teammate's turn on the owner's own account,
// the case the guard is for. The owner-only cue instead keeps the key the
// guard admitted a teammate on (F701), which a plain login would overrule.
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);

// F703: a seat that isn't public keeps CODEX_API_KEY in its Codex's
// environment (the spawn removes it only on the proxy route), and
// `codex exec` sends that key ahead of a stored login, the keyring and
// CODEX_ACCESS_TOKEN unless API login isn't allowed (codex-rs
// rust-v0.162.1: exec/src/lib.rs sets enable_codex_api_key_env, and
// login/src/auth/manager.rs load_auth reads that key first). What can
// forbid it:
// - `forced_login_method` set to anything but "api" in any config layer:
//   the home's, the system's, or a project's `.codex/config.toml` from the
//   turn's folder up (the project denylist doesn't cover this key, so a
//   file in the workspace can set it);
// - managed requirements: a system requirements.toml or the legacy
//   managed_config.toml, macOS managed preferences, or a cloud bundle for
//   a workspace ChatGPT plan. Codex caches the bundle in its home, but it
//   fetches it with the stored login before the first cache exists
//   (cloud-config/src/service.rs), so with no cache the stored login must
//   be one that can't fetch one: none, an API key, or a ChatGPT login on a
//   personal plan (storedLoginMayFetchBundle).
// The key counts only when no config on that path forces another method
// and no managed source is there. Anything this can't settle, a read
// that fails or no turn folder, leaves the seat to its files, as before.
const FORCED_LOGIN_METHOD = /^\s*(["']?)forced_login_method\1\s*=\s*(?<value>[^#]*?)\s*(?:#.*)?$/;
const API_LOGIN = /^(["'])api\1$/;
// A key quoted with an escape (`"forced\u005flogin_method"`) can spell it
// without its literal text, so any such key counts, top-level or in an inline
// table (keyringCanWin's ESCAPED_KEY looks at top-level keys only).
const ESCAPED_KEY_ANYWHERE = /"[^"\n]*\\[^\n]*"\s*=/;
// A line that names the key in any other shape (an inline table, a
// dotted key) counts as forcing another method.
const forcesOtherLogin = (text) => text.split(/\r?\n/).some((line) => {
  if (/^\s*#/.test(line)) return false;
  if (ESCAPED_KEY_ANYWHERE.test(line)) return true;
  if (!line.includes('forced_login_method')) return false;
  const value = FORCED_LOGIN_METHOD.exec(line)?.groups?.value;
  return !value || !API_LOGIN.test(value);
});

// Where Codex reads policy outside the seat's home (codex-rs
// config/src/loader, rust-v0.162.1).
const codexSystemPolicy = (platform, source) => {
  if (platform === 'win32') {
    const dir = join(source.ProgramData || 'C:\\ProgramData', 'OpenAI', 'Codex');
    return { configs: [join(dir, 'config.toml')], managed: [join(dir, 'requirements.toml')] };
  }
  const managed = ['/etc/codex/requirements.toml', '/etc/codex/managed_config.toml'];
  if (platform === 'darwin') {
    managed.push('/Library/Managed Preferences/com.openai.codex.plist');
    let user = null;
    try { user = userInfo().username; } catch { /* no per-user path */ }
    if (user) managed.push(join('/Library/Managed Preferences', user, 'com.openai.codex.plist'));
  }
  return { configs: ['/etc/codex/config.toml'], managed };
};

const readConfigText = (path) => readFile(path, 'utf8').catch((error) => {
  if (ABSENT.has(error?.code)) return '';
  throw error;
});

// The plans codex fetches no cloud bundle for (codex-rs
// protocol/src/auth.rs KnownPlan; cloud_config_eligible_auth takes only the
// workspace and education ones). Any other plan, or none read, may.
const PERSONAL_PLANS = new Set(['free', 'go', 'plus', 'pro', 'prolite', 'promax']);

// Only the plan claim is read from the id token; nothing else from the
// file is kept or logged.
const planOfIdToken = (jwt) => {
  const payload = typeof jwt === 'string' ? jwt.split('.')[1] : null;
  if (!payload) return null;
  try {
    const plan = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      ?.['https://api.openai.com/auth']?.chatgpt_plan_type;
    return typeof plan === 'string' ? plan : null;
  } catch {
    return null;
  }
};

// The configs codex merges besides the home's: the system's, then each
// .codex/config.toml from the turn folder up (a superset of the project
// layers codex loads). Any of them can force a login method or name the
// credential store. The spawned Codex finds its project from its own
// working folder, which is the physical path, so a turn folder reached
// through a link is walked up both ways. `ctx._codexSystemPolicy` is a
// test seam only.
const codexOtherConfigPaths = async (ctx, platform, source) => {
  const system = ctx._codexSystemPolicy || codexSystemPolicy(platform, source);
  const paths = [...system.configs];
  if (!ctx.cwd) return paths;
  const logical = pathResolve(ctx.cwd);
  const physical = await realpath(logical).catch((error) => {
    if (ABSENT.has(error?.code)) return logical;
    throw error;
  });
  for (const start of new Set([logical, physical])) {
    for (let dir = start; ; dir = dirname(dir)) {
      const path = join(dir, '.codex', 'config.toml');
      if (!paths.includes(path)) paths.push(path);
      if (dirname(dir) === dir) break;
    }
  }
  return paths;
};

// A managed source: the system's requirements or managed config, or a
// cached cloud bundle in any home. Each outranks every config layer and a
// `-c` override, and can force a login or set the credential store. A read
// that fails other than as absence throws.
const codexManagedSourcePresent = async (ctx, { platform, source, homes }) => {
  const system = ctx._codexSystemPolicy || codexSystemPolicy(platform, source);
  const managed = [
    ...system.managed,
    ...homes.map((home) => join(home, 'cloud-config-bundle-cache.json')),
  ];
  for (const path of managed) {
    // eslint-disable-next-line no-await-in-loop
    if (await lstat(path).then(() => true, (error) => {
      if (ABSENT.has(error?.code)) return false;
      throw error;
    })) return true;
  }
  return false;
};

// Whether the identity codex would fetch a cloud bundle with could get one:
// CODEX_ACCESS_TOKEN, or a keyring login under a store any config layer
// names (unless the spawn puts the store on file), may; an API key or no
// auth.json can't; and a ChatGPT auth.json may unless its plan is a
// personal one. An empty auth.json is read as unparseable, not as absent.
const storedLoginMayFetchBundle = async ({
  authHome, layers, source, fileStore,
}) => {
  if (envSet(source, 'CODEX_ACCESS_TOKEN') || (!fileStore && layers.some(keyringCanWin))) return true;
  const text = await readFile(join(authHome, 'auth.json'), 'utf8').catch((error) => {
    if (ABSENT.has(error?.code)) return null;
    throw error;
  });
  if (text === null) return false;
  let auth = null;
  try { auth = JSON.parse(text); } catch { return true; }
  if (auth?.auth_mode === 'apikey') return false;
  return !PERSONAL_PLANS.has(planOfIdToken(auth?.tokens?.id_token));
};

// `ctx._codexSystemPolicy` is a test seam only.
const codexEnvKeyWins = async (ctx, {
  platform, source, homes, homeConfig, authHome, fileStore,
}) => {
  if (!ctx.cwd) return false;
  try {
    if (await codexManagedSourcePresent(ctx, { platform, source, homes })) return false;
    const layers = [await readConfigText(homeConfig)];
    for (const path of await codexOtherConfigPaths(ctx, platform, source)) {
      // eslint-disable-next-line no-await-in-loop
      layers.push(await readConfigText(path));
    }
    if (layers.some(forcesOtherLogin)) return false;
    // No cache: the bundle would be fetched on the turn, with this login.
    return !await storedLoginMayFetchBundle({
      authHome, layers, source, fileStore,
    });
  } catch {
    return false;
  }
};
export const codexTurnCredential = async (ctx = {}) => {
  const source = ctx.env || process.env;
  const platform = ctx.platform || ctx._platform || process.platform;
  // As the spawn reads it: a relative CODEX_HOME is the turn's folder's, where
  // the spawned Codex resolves it, not this process's.
  const shared = privateSourceCodexHome(ctx, source);
  const trust = normalizeSandboxTrust(ctx.environment?.sandbox)?.trust;
  // A `workspace` seat's turn is placed public, on the shared home's login,
  // whenever one of its pods isn't confirmed private (workspaceTurnPlacement),
  // and Codex refuses any other turn of it at spawn. Attach refuses that trust
  // for Codex, but `agent config --env` can still set it, so which home a turn
  // reads is decided per turn, after this: the warning stays.
  if (trust === 'workspace') return 'login';
  if (trust === 'public') {
    // A Windows public seat with the microVM flag runs every turn in the VM,
    // which reaches the model only through the host proxy on CODEX_API_KEY or
    // OPENAI_API_KEY and carries no login in (runMicrovmTurn). With neither
    // key the spawn refuses it, so no turn runs on anything.
    if (resolveCodexSandboxMode({ trust }, platform, source) === 'microvm') {
      return microvmProviderKey(source) ? 'key' : 'login';
    }
    // publicProviderRoute's own test; its URL check is left to the spawn,
    // which refuses a bad one before any turn runs.
    if (envSet(source, 'CODEX_API_KEY')) return 'key';
  }
  let own = null;
  if (platform === 'linux' && trust !== 'public'
    && !codexTrustedPerimeter(source) && ctx.hostUnconfined !== true) {
    try {
      own = privateCodexHomePath({ ...ctx, _platform: platform });
    } catch {
      return 'unknown';
    }
  }
  try {
    const homeOf = async (name) => {
      if (!own) return shared;
      const stat = await statOrNull(join(own, name));
      return stat && !stat.isSymbolicLink() ? own : shared;
    };
    const homes = [shared, own].filter(Boolean);
    // A seat with a home of its own runs on the file store: its spawn passes
    // `-c cli_auth_credentials_store="file"` (loginFileStore), which every
    // config layer yields to and only a managed source outranks. While none
    // is present, no layer's keyring or auto store counts for it. A managed
    // path that can't be checked can't be ruled out: the shortcut is off and
    // the checks below run as for any seat, so a readable auth.json still
    // decides rather than the turn failing as unknown.
    const fileStore = Boolean(own) && await codexManagedSourcePresent(ctx, { platform, source, homes })
      .then((present) => !present, () => false);
    if (envSet(source, 'CODEX_API_KEY') && await codexEnvKeyWins(ctx, {
      platform,
      source,
      homes,
      homeConfig: join(await homeOf('config.toml'), 'config.toml'),
      authHome: await homeOf('auth.json'),
      fileStore,
    })) return 'key';
    const kind = await codexAuthKind(await homeOf('auth.json'), source, { unreadable: 'unknown' });
    if (kind !== 'apikey') return kind === 'unknown' ? 'unknown' : 'login';
    if (fileStore) return 'key';
    const config = await readFile(join(await homeOf('config.toml'), 'config.toml'), 'utf8').catch((error) => {
      if (ABSENT.has(error?.code)) return '';
      throw error;
    });
    if (keyringCanWin(config)) return 'login';
    // Codex takes the store from its merged config, so the system's or a
    // project's can put the keyring first too.
    for (const path of await codexOtherConfigPaths(ctx, platform, source)) {
      // eslint-disable-next-line no-await-in-loop
      if (keyringCanWin(await readConfigText(path))) return 'login';
    }
    return 'key';
  } catch {
    return 'unknown';
  }
};

// The F188 route leaves the key in codex's own environment. With
// CODEX_API_KEY in the seat's environment (codex's own name for an exec key),
// the key stays on the host behind the per-turn loopback proxy, as a Claude
// seat's ANTHROPIC_API_KEY does, and codex gets a provider entry naming the
// proxy plus a per-turn token in an env var of our own. Measured on 0.162.1
// with `--ignore-user-config`: these two `-c` overrides sent
// `POST <base_url>/responses` with `Authorization: Bearer $<env_key>`. The URL
// passes the same check as F188's. Without this key the seat takes F188's
// route or the person's Codex login, as before.
const CODEX_PROXY_PROVIDER = 'commonly_proxy';
const CODEX_PROVIDER_TOKEN_ENV = 'COMMONLY_CODEX_PROVIDER_TOKEN';
const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const publicProviderRoute = (source = {}) => {
  if (!envSet(source, 'CODEX_API_KEY')) return null;
  return {
    baseURL: publicModelRouteBaseUrl(source) || OPENAI_DEFAULT_BASE_URL,
    key: source.CODEX_API_KEY.trim(),
  };
};

const providerRouteFlags = (proxy) => {
  if (!proxy) return [];
  // codex appends `/responses` itself, so a trailing slash would double it.
  const baseUrl = proxy.baseURL.replace(/\/+$/, '');
  return [
    '-c', `model_provider=${toml(CODEX_PROXY_PROVIDER)}`,
    '-c', `model_providers.${CODEX_PROXY_PROVIDER}={name=${toml('Commonly host proxy')},`
      + `base_url=${toml(baseUrl)},env_key=${toml(CODEX_PROVIDER_TOKEN_ENV)},wire_api="responses"}`,
  ];
};

// Build the argv after the `codex` binary. Resume vs new turn is a
// subcommand-level distinction in modern codex, not an option flag — keep
// that detail isolated here so the spawn path stays linear.
const buildArgs = ({
  sessionId,
  prompt,
  outputFile,
  mcpFlags = [],
  publicSandboxMode = null,
  model = null,
  effort = null,
  commitAttributionEnv = null,
  mcpReadDirectories = [],
  codexHelperReadPaths = [],
  modelBaseUrl = null,
  providerProxy = null,
  platform = process.platform,
  workspacePath = null,
  trustedContainerPerimeter = false,
  operatorUnconfined = false,
  privateWorkspace = null,
  tempRoots = [],
  shellTempDir = null,
  privateCodexHome = null,
  privateHome = homedir(),
  privateOtherCodexHomes = [],
  privateCodexHomeLinks = [],
  shellPath = null,
  loginFileStore = false,
  // Only the microVM turn passes false: its host writes the Codex home's
  // config.toml fresh each turn (microvmGuestCodexConfig).
  ignoreUserConfig = true,
  // Only the start check's dry turn passes one: the seat's own model catalog
  // (F791, codex-tool-probe.js). A real turn keeps the catalog its Codex fetches.
  modelCatalogJson = null,
  // The version of the Codex these arguments are for, null when it wasn't read.
  codexVersion = null,
}) => {
  const publicSandbox = publicSandboxMode !== null;
  // F387: a private seat keeps the flag below only in a cloud-codex pod, or
  // when its operator opted this run out of the OS sandbox (native
  // Windows only: Codex can't enforce a profile's read denies there).
  const keepsOwnPolicy = trustedContainerPerimeter || operatorUnconfined;
  const privateProfile = !publicSandbox && !keepsOwnPolicy;
  // `--dangerously-bypass-approvals-and-sandbox` disables codex CLI's
  // bubblewrap (bwrap) sandbox + approval prompts. bwrap needs CAP_SYS_ADMIN
  // or unprivileged user-namespaces — neither available to standard k8s
  // containers without elevated securityContext. Without this flag, every
  // shell tool call (git, ls, pwd, ...) fails with "bwrap: Failed to make /
  // slave: Permission denied" inside cloud-codex pods (verified 2026-05-15).
  // The pod is the security perimeter — agent identity is isolated, workspace
  // is PVC-scoped, no host mounts. bwrap inside the pod is redundant.
  // Public laptop wrappers are different: untrusted pod content must never
  // inherit that bypass. Codex permission profiles provide a native
  // deny-by-default read/write/network boundary on macOS and Linux, on the
  // versions spawn admits (PUBLIC_CODEX_MIN_VERSION). Do not
  // pass legacy `--sandbox` alongside them: Codex documents that the legacy
  // mode disables permission-profile composition.
  //
  // F387 (TASK-280): the flag above belongs to a cloud-codex k8s pod, where
  // bwrap cannot run and the pod is the boundary, or to a run its operator
  // opted out (keepsOwnPolicy). Every other private seat gets
  // privatePermissionProfileFlags: readable disk, network on, host secret dirs
  // denied. It keeps the seat's own config and route (no --ignore-user-config),
  // since a private seat relies on its config.toml; the -c profile still wins
  // over config defaults (checked against sandbox_mode, default_permissions and
  // a user [permissions.*] table on codex-cli 0.162.1).
  const executionPolicy = publicSandbox
    ? [
      ...(ignoreUserConfig ? ['--ignore-user-config'] : []),
      '--ignore-rules',
      ...publicPermissionProfileFlags(
        publicSandboxMode,
        commitAttributionEnv,
        mcpReadDirectories,
        codexHelperReadPaths,
        platform,
        workspacePath,
        shellPath,
      ),
      ...providerRouteFlags(providerProxy),
      ...publicBuiltinToolFlags(codexVersion),
    ]
    : keepsOwnPolicy
      ? ['--dangerously-bypass-approvals-and-sandbox']
      : privatePermissionProfileFlags({
        commitAttributionEnv,
        mcpReadDirectories,
        codexHelperReadPaths,
        platform,
        workspace: privateWorkspace,
        tempRoots,
        shellTempDir,
        codexHome: privateCodexHome,
        home: privateHome,
        otherCodexHomes: privateOtherCodexHomes,
        codexHomeLinks: privateCodexHomeLinks,
        shellPath,
      });
  const common = [
    '--json',
    '--skip-git-repo-check',
    ...executionPolicy,
    // F188: only a public seat drops config.toml; a private one keeps its own
    // route there. In `common`, so it lands after `exec` / `exec resume <id>`,
    // the only position codex parses it from.
    ...(publicSandbox && modelBaseUrl ? ['-c', `openai_base_url=${toml(modelBaseUrl)}`] : []),
    ...(model ? ['--model', String(model)] : []),
    ...(effort ? ['-c', 'model_reasoning_effort=' + toml(effort)] : []),
    ...(loginFileStore ? ['-c', 'cli_auth_credentials_store="file"'] : []),
    ...(publicSandbox && modelCatalogJson ? ['-c', `model_catalog_json=${toml(modelCatalogJson)}`] : []),
    ...mcpFlags,
    '-o',
    outputFile,
  ];
  // Approval policy is a global option in Codex 0.144, so it must precede
  // the `exec` subcommand. A denied operation is returned to the model;
  // non-interactive agents never hang waiting for an operator. A private seat
  // under its profile keeps its own config.toml, which may ask for approvals.
  const prefix = publicSandbox || privateProfile ? ['--ask-for-approval', 'never'] : [];
  if (sessionId) {
    // Place <sessionId> immediately after the `exec resume` subcommand so a
    // future codex parser change can't accidentally consume it as the value
    // of a preceding flag (e.g. -o). Codex's CLI signature is documented as
    // `codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]`, and this ordering
    // matches that intent unambiguously regardless of clap version.
    return [...prefix, 'exec', 'resume', sessionId, ...common, prompt];
  }
  return [...prefix, 'exec', ...common, prompt];
};

// Stream-parse JSONL stdout. Codex emits one event per line; partial lines
// across chunk boundaries are buffered and flushed on the next newline.
const makeEventParser = () => {
  let buffer = '';
  let threadId = null;
  let turnFailedMessage = null;
  let turnCompleted = false;
  let toolCalls = 0;

  const consumeLine = (raw) => {
    const line = raw.trim();
    if (!line) return;
    try {
      const evt = JSON.parse(line);
      if (evt.type === 'thread.started' && evt.thread_id && !threadId) {
        threadId = evt.thread_id;
      } else if (evt.type === 'turn.completed') {
        turnCompleted = true;
      } else if (evt.type === 'item.completed' && CODEX_TOOL_ITEMS.has(evt.item?.type)) {
        toolCalls += 1;
      } else if (evt.type === 'turn.failed') {
        // Capture the most recent — codex may emit multiple before exit.
        turnFailedMessage = evt.error?.message || 'codex turn failed';
      }
    } catch {
      // Non-JSON lines on stdout are unexpected but not fatal — skip.
    }
  };

  const consume = (chunk) => {
    buffer += chunk.toString();
    let nl;
    // eslint-disable-next-line no-cond-assign
    while ((nl = buffer.indexOf('\n')) !== -1) {
      consumeLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  };

  const flush = () => {
    consumeLine(buffer);
    buffer = '';
  };

  return {
    consume,
    flush,
    get threadId() { return threadId; },
    get turnFailedMessage() { return turnFailedMessage; },
    get turnCompleted() { return turnCompleted; },
    get toolCalls() { return toolCalls; },
  };
};

/**
 * Provider keys this adapter's route can authenticate with. `env_key` in
 * `~/.codex/config.toml` names one of them (ADR-014 — the HTTPS layer is
 * redirected, the CLI's semantics are not), and the adapter cannot know which
 * one this seat uses, so it snapshots whichever are present. A failure tail that
 * echoes a key must not reach a pod (TASK-103).
 */
const CODEX_PROVIDER_KEY_ENVS = [
  'LITELLM_API_KEY',
  'LITELLM_MASTER_KEY',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
];

// What the turn will launch, asked for its version. 30 s, as in goose: a first
// launch after an upgrade can be slow. A failed probe isn't cached, so the next
// turn reads it again. `_codexVersion` and `_versionProbe` are test seams only.
//
// A Codex that can't be launched at all throws what the turn's own launch would
// (F262), so the pod hears that it won't start, not that it needs upgrading.
// "Can't be launched" is the probe's own ENOENT, the error execFile and the
// turn's spawn share: a codex found any way the OS finds it (a relative PATH
// entry, PATH unset) but exiting non-zero is a version refusal.
const readCodexVersion = async (ctx, env) => {
  if (ctx._codexVersion !== undefined) return ctx._codexVersion;
  const { command, args } = resolveLaunch('codex', [], { env, ...ctx._commandResolution });
  let notFound = false;
  let version = null;
  try {
    version = await probeVersion(command, {
      args, env, timeoutMs: 30000, parse: parseCodexVersion, ...ctx._versionProbe,
      onError: (error) => { if (error?.code === 'ENOENT') notFound = true; },
    });
  } catch {
    version = null;
  }
  if (version === null && notFound) {
    const missing = new Error(`spawn ${command} ENOENT`);
    missing.code = 'ENOENT';
    throw missing;
  }
  return version;
};

// What the reply receipt reads from a turn's codex argv: the flags after
// `exec` (or `exec resume <id>`), before the prompt.
const codexControls = (args) => controlsFromArguments(
  args.slice(args.indexOf('exec') + (args[args.indexOf('exec') + 1] === 'resume' ? 3 : 1), -1),
  { modelFlag: '--model', valueFlags: ['-c', '-o', '--permission-profile'], codex: true },
);

// ── native Windows, opt-in: the turn inside a microVM ─────────────────────────
//
// sandbox/microsandbox.js holds the VM; docs/cli/microvm-sandbox.md says what
// holds. Codex runs in the guest from the agents volume. Its provider key stays
// in the host proxy, the Commonly MCP server and the seat's token stay on this
// computer behind the bridge, and the fence opens exactly those two ports.

// The guest's Codex home, on the seat HOME the host keeps between turns. Not
// ~/.codex: the public profile denies that to the model's shell whole, and the
// profile's arg0 helper lives inside the Codex home (preparePublicCodexHome).
const GUEST_CODEX_HOME_NAME = 'codex-home';
const GUEST_CODEX_HOME = `${GUEST_HOME}/${GUEST_CODEX_HOME_NAME}`;
// Where codex writes the turn's last message, under a name drawn fresh each
// turn, so a guest can't plant a link there for the host to read through.
const GUEST_REPLIES_NAME = 'replies';
// Beyond the profile's minimal set, the model's shell reads the helper folder
// and the agents volume (Codex's own binary; mounted read-only, no secrets).
// Who enforces what for that shell: Codex's Linux sandbox (bwrap, 0.172.0
// linux-sandbox/src/bwrap.rs) starts a restricted-read profile from an empty
// `--tmpfs /` and `--ro-bind`s only these readable roots. So the rest of the
// Codex home (config.toml included) is absent from its view, and a write
// outside the writable roots (none for a read-only seat) lands in that
// private tmpfs and is gone when the command exits: measured on the Windows
// runner, a shell write to the Codex home "succeeds" and never reaches the
// seat HOME. The workspace mount is read-only in the VM as well, and the VM
// has no network but the fence. Codex itself runs outside bwrap and writes
// its home freely, hence the per-turn allowlist (GUEST_CODEX_HOME_KEPT).
const GUEST_CODEX_HELPER_READS = Object.freeze([`${GUEST_CODEX_HOME}/tmp/arg0-linux`, '/opt/agents']);

// The key the host proxy holds. Codex's own name for an exec key first.
const MICROVM_PROVIDER_KEY_ENVS = ['CODEX_API_KEY', 'OPENAI_API_KEY'];
const microvmProviderKey = (source = {}) => {
  const name = MICROVM_PROVIDER_KEY_ENVS.find((key) => envSet(source, key));
  return name ? source[name].trim() : null;
};

const proxyPortOf = (proxy) => {
  const port = Number(proxy?.port ?? new URL(proxy.baseURL).port);
  return Number.isInteger(port) && port > 0 ? port : null;
};

/**
 * The host-side MCP config for the bridge, in the shape startMicrovmTurn
 * reads. The servers run on this computer, outside the VM and outside Codex's
 * `disabled_tools`, so only our own server runs there, from a warm build that
 * withholds the seat's tools itself. Anything else is refused, as claude.js
 * refuses it: on the host it would run with the workspace writable.
 */
export const microvmHostMcpConfig = (servers, ctx = {}) => {
  const mcpServers = {};
  const unavailable = [];
  // The tool check's own stub server (codex-tool-probe.js), which lists one
  // tool and answers nothing else, is let through by identity: the very
  // entries its dry turn was handed. No declared environment can produce one.
  const probeServers = new Set(ctx._probeServers || []);
  // The declaration-level refusal attach runs too, so a seat it would refuse
  // here on every turn is never published.
  refuseMicrovmMcpDeclarations((servers || []).filter((server) => !probeServers.has(server)));
  for (const server of servers || []) {
    if (!server?.name) continue;
    const probe = probeServers.has(server);
    const spawnCommand = prepareMcpSpawn(server.command, { apiUrl: ctx.instanceUrl, publicSeat: true });
    if (!spawnCommand) {
      unavailable.push(server.name);
      continue;
    }
    // Our own server only: refuseMicrovmMcpDeclarations above judged the
    // declared command, and the resolved one must be ours as well.
    if (!probe
      && !(isShippedCommonlyMcpCommand(server.command) || Boolean(describeMcpCommand(spawnCommand)?.isCommonly))) {
      throw new Error(`The microVM sandbox runs only the Commonly MCP server, on this computer, and ${server.name} `
        + 'is another server: it would run outside the VM. Remove it to run this seat in the microVM.');
    }
    if (!probe && !(ctx._withholdsTools || selectedMcpWithholdsTools)(spawnCommand)) {
      throw new Error(`The Commonly MCP build this seat would run for ${server.name} does not withhold a public `
        + "seat's tools itself, which the microVM sandbox needs; update @commonlyai/mcp.");
    }
    // The credential arrives as a file path (TASK-083), never a value.
    const declaredEnv = deliverSeatCredential({ ...server, command: spawnCommand }, {
      credentialFile: ctx.credentialFile,
      label: 'codex',
    }).env;
    const [command, ...args] = resolveMcpCommand(
      spawnCommand.map((arg) => substitutePlaceholders(arg, ctx)),
      ctx.commandResolution,
      { label: 'codex', name: server.name },
    );
    if (ctx.runtimeToken && [command, ...args].some((arg) => String(arg).includes(ctx.runtimeToken))) {
      throw new Error(`MCP server ${server.name} wants the seat credential as a command argument, where every `
        + "process on this computer could read it; declare it on the entry's env instead.");
    }
    mcpServers[server.name] = {
      type: 'stdio',
      command,
      args,
      env: Object.fromEntries(Object.entries(declaredEnv)
        .map(([key, value]) => [key, substitutePlaceholders(value, ctx)])),
    };
  }
  return { config: { mcpServers }, unavailable };
};

// What survives in the guest Codex home from one turn to the next. Before
// every turn the host removes everything else (then writes AGENTS.md and
// config.toml fresh), so no file a turn leaves there (AGENTS.override.md,
// config or hooks files, skills, memories/, history.jsonl, a state database,
// or an extension point a later Codex adds) reaches the next turn.
// - sessions: the seat's rollouts. `exec resume <id>` finds a thread by
//   scanning this folder's file names when the state database has no row
//   (rollout/src/list.rs, 0.172.0), and the database is cleared with the rest.
//   What is in it is the seat's own conversation (docs: Known limits).
// - tmp/arg0-linux: where Codex links its own binary under helper names at
//   every launch and puts only that launch's folder on PATH; it prunes stale
//   ones itself. The profile's read rule names it, and its entries are links
//   by design, which the no-follow remover would refuse. Everything else in
//   tmp/ is removed.
export const GUEST_CODEX_HOME_KEPT = Object.freeze(['sessions', 'tmp']);
const GUEST_CODEX_TMP_KEPT = Object.freeze(['arg0-linux']);

// Removes every entry of `dir` not in `kept`, by the no-follow rules: a link
// is refused, never followed or removed.
const keepOnlyGuestEntries = async (dir, kept) => {
  for (const name of await readdir(dir)) {
    // eslint-disable-next-line no-await-in-loop
    if (!kept.includes(name)) await removeGuestEntry(dir, name);
  }
};

// The reply is posted to a pod: more than this is cut, and says so.
export const MICROVM_REPLY_MAX_BYTES = 256 * 1024;

/**
 * The guest Codex's config.toml, written by the host into its home before each
 * turn and removed after: only the MCP entries. Each runs the guest shim, which
 * dials the bridge. Codex passes its MCP children none of its own environment
 * (repo CLAUDE.md), so the env table carries the bridge address and the turn
 * secret. Kept out of argv on purpose: Codex's argv is readable through
 * /proc/<pid>/cmdline inside the guest, and the profile's minimal read set
 * does not cover the Codex home, so the model's shell can read neither this
 * file nor the turn folder. Everything else rides in `-c` overrides, which
 * win over this file.
 */
export const microvmGuestCodexConfig = (mcpConfig, ctx = {}) => [
  '# Written by the Commonly CLI for one microVM turn, and removed after it.',
  ...Object.entries(mcpConfig?.mcpServers || {}).flatMap(([name, entry]) => [
    '',
    `[mcp_servers.${toml(name)}]`,
    `command = ${toml(entry.command)}`,
    `args = [${(entry.args || []).map(toml).join(', ')}]`,
    'default_tools_approval_mode = "approve"',
    `disabled_tools = [${publicSeatWithheldTools(ctx).map(toml).join(', ')}]`,
    '',
    `[mcp_servers.${toml(name)}.env]`,
    ...Object.entries(entry.env || {}).map(([key, value]) => `${key} = ${toml(value)}`),
  ]),
  '',
].join('\n');

/** The guest Codex's whole environment: the proxy's per-turn token, never a key. */
export const guestCodexEnv = ({ proxyToken }) => ({
  HOME: GUEST_HOME,
  PATH: GUEST_PATH,
  LANG: 'C.UTF-8',
  CODEX_HOME: GUEST_CODEX_HOME,
  [CODEX_PROVIDER_TOKEN_ENV]: proxyToken,
});

// The host MCP servers' base environment: this computer's, less every
// provider key and route name, with the seat token moved onto its file.
const microvmServerBaseEnv = (source, credential) => {
  const env = { ...source };
  const drop = new Set([...CODEX_PROVIDER_KEY_ENVS, ...CODEX_OWN_AUTH_ENVS]);
  for (const name of Object.keys(env)) {
    if (drop.has(name.toUpperCase())) delete env[name];
  }
  return withholdRuntimeCredential(env, { credentialFile: credential?.path || null });
};

// The turn's MCP bridge secret(s), redacted from anything msb or Codex prints.
const bridgeSecrets = (mcpConfig) => Object.values(mcpConfig?.mcpServers || {})
  .map((server) => server?.env?.[MCP_BRIDGE_SECRET_ENV])
  .filter((secret) => typeof secret === 'string' && secret);

// writePublicCodexInstructions' file operations, through guest-home.js: no
// link under the seat HOME is followed.
const guestHomeFileOps = {
  remove: (dir, name) => removeGuestEntry(dir, name),
  write: (dir, name, text) => writeGuestFile(dir, name, text),
};

/**
 * The seat HOME, readied for a turn while no VM of it runs. Every folder is
 * checked for links on the way down, everything in the Codex home but its
 * sessions and its arg0 helper folder is removed (GUEST_CODEX_HOME_KEPT), and
 * AGENTS.md is rewritten from the skills.
 */
export const prepareMicrovmCodexHome = async (home, ctx) => {
  await mkdir(dirname(home), { recursive: true, mode: 0o700 });
  await ensureGuestDir(home);
  await ensureGuestDir(home, [GUEST_CODEX_HOME_NAME, 'tmp', 'arg0-linux']);
  const codexHome = await ensureGuestDir(home, [GUEST_CODEX_HOME_NAME]);
  // Replies a killed turn left behind (its HOME was not touched then) go now,
  // under the seat lock with no VM of the seat running: no turn is active.
  await removeGuestEntry(home, GUEST_REPLIES_NAME);
  const replies = await ensureGuestDir(home, [GUEST_REPLIES_NAME]);
  await keepOnlyGuestEntries(codexHome, GUEST_CODEX_HOME_KEPT);
  await keepOnlyGuestEntries(await ensureGuestDir(home, [GUEST_CODEX_HOME_NAME, 'tmp']), GUEST_CODEX_TMP_KEPT);
  await ensureGuestDir(home, [GUEST_CODEX_HOME_NAME, 'tmp', 'arg0-linux']);
  // sessions/ is kept, so it must be a real folder: a link in its place
  // refuses the turn. Links inside it are never followed (guestRolloutExists).
  await ensureGuestDir(home, [GUEST_CODEX_HOME_NAME, 'sessions']);
  await writePublicCodexInstructions(codexHome, ctx, guestHomeFileOps);
  return { codexHome, replies };
};

// The turn's reply, read from the seat HOME after msb has exited, with every
// folder on the way checked again (the guest could write them during the turn).
// `beforeStep(step)` runs before each host step and throws once the seat
// lock's deadline has passed, so no step starts after it.
// The reply is scrubbed of the values the turn was handed as it is cut to
// the cap (F717): the read runs past the cap by the longest credential, so
// any key that starts before the cap is whole in it, and nothing from the
// cap on is kept (redactKnownCredentialsCapped).
const readMicrovmReply = async (home, name, beforeStep = () => {}, credentials = []) => {
  beforeStep('checking the replies folder');
  const replies = await ensureGuestDir(home, [GUEST_REPLIES_NAME]);
  beforeStep('reading the reply');
  const overlap = Math.max(0, ...credentials.map((value) => Buffer.byteLength(String(value))));
  const read = await readGuestFile(replies, name, { maxBytes: MICROVM_REPLY_MAX_BYTES + overlap });
  if (!read) return '';
  const { text, cut } = redactKnownCredentialsCapped(Buffer.from(read.text), credentials, { maxBytes: MICROVM_REPLY_MAX_BYTES });
  const reply = text.trim();
  return cut || read.truncated ? `${reply}\n\n[reply truncated at ${MICROVM_REPLY_MAX_BYTES / 1024} KB]` : reply;
};

// After the turn: the reply and this turn's config.toml (it names the turn's
// bridge secret) go, by the same no-follow rules. A refusal here leaves the
// entry, since removing through a link is exactly what must not happen. Each
// host step is preceded by `beforeStep`; once it throws (past the seat lock's
// deadline) nothing more is touched, and the next turn's prepare clears what
// is left.
const cleanMicrovmHome = async (home, replyName, beforeStep = () => {}) => {
  const step = async (name, action) => {
    beforeStep(name);
    return action();
  };
  try {
    const replies = await step('checking the replies folder', () => ensureGuestDir(home, [GUEST_REPLIES_NAME]));
    await step('removing the reply', () => removeGuestEntry(replies, replyName));
  } catch (error) {
    if (error?.code === MICROVM_PAST_DEADLINE) return;
  }
  try {
    const codexHome = await step('checking the Codex home', () => ensureGuestDir(home, [GUEST_CODEX_HOME_NAME]));
    await step('removing config.toml', () => removeGuestEntry(codexHome, 'config.toml'));
  } catch { /* left in place */ }
};

const MICROVM_PAST_DEADLINE = 'microvm_past_seat_deadline';

// Whether the guest Codex home holds the rollout of `sessionId`
// (sessions/YYYY/MM/DD/*-<id>.jsonl), walked without following any link: a
// linked folder or file counts as absent. Run under the seat lock, with no VM
// of the seat running.
export const GUEST_ROLLOUT_ENTRY_CAP = 20000;

export const guestRolloutExists = async (codexHome, sessionId, cap = GUEST_ROLLOUT_ENTRY_CAP, {
  openDir = opendir,
} = {}) => {
  if (!sessionId) return false;
  const suffix = `-${sessionId}.jsonl`;
  // sessions/ is guest-writable: a planted tree of many folders, or one folder
  // of a million entries, must not stall the host or run it out of memory
  // (it holds the seat lock meanwhile). Folders are read one entry at a time,
  // and every entry read, in any folder, is charged to one budget for the whole
  // walk. The read that goes past it ends the whole walk (cap + 1 reads at
  // most), and the thread counts as absent and starts fresh, which only costs
  // this seat its thread. Only a list that fits is sorted.
  let budget = cap;
  let exhausted = false;
  const dirsIn = async (dir) => {
    const info = await lstat(dir).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
    const handle = await openDir(dir).catch(() => null);
    if (!handle) return [];
    const entries = [];
    try {
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const entry = await handle.read();
        if (!entry) break;
        budget -= 1;
        if (budget < 0) {
          exhausted = true;
          return null;
        }
        entries.push(entry);
      }
    } finally {
      await handle.close().catch(() => {});
    }
    return entries.sort((a, b) => b.name.localeCompare(a.name));
  };
  const walk = async (dir, depth) => {
    const entries = await dirsIn(dir);
    if (!entries) return false;
    for (const entry of entries) {
      if (exhausted) return false;
      if (entry.isSymbolicLink()) continue;
      if (depth === 3) {
        if (entry.isFile() && entry.name.endsWith(suffix)) return true;
      } else if (entry.isDirectory()) {
        // eslint-disable-next-line no-await-in-loop
        if (await walk(join(dir, entry.name), depth + 1)) return true;
      }
    }
    return false;
  };
  return walk(join(codexHome, 'sessions'), 0);
};

// How far past a turn's timeout the seat lock's deadline sits: the checks, the
// prepare, msb's own stop, the reply read and the cleanup fit well inside it.
const MICROVM_SEAT_LOCK_MARGIN_MS = 15 * 60 * 1000;

// A microVM dry turn boots a VM, as the Windows smoke's turns do in their 5 minutes.
const MICROVM_TOOL_CHECK_TIMEOUT_MS = 5 * 60 * 1000;
// The variables that pick a seat's model route, none of which reaches its dry turn.
const MODEL_ROUTE_ENVS = [...new Set([...CODEX_PROVIDER_KEY_ENVS, ...MICROVM_PROVIDER_KEY_ENVS, 'OPENAI_BASE_URL'])];

// The seat's own host environment (msb reads it), with its model route swapped
// for the tool check's stub: its key and base URL stay out of the dry turn. In
// upper case, as Windows env names are case-insensitive.
export const microvmToolCheckEnv = (source, probeEnv) => {
  const env = Object.fromEntries(Object.entries(source || {})
    .filter(([name]) => !MODEL_ROUTE_ENVS.includes(name.toUpperCase())));
  return { ...env, OPENAI_BASE_URL: probeEnv.OPENAI_BASE_URL, CODEX_API_KEY: TOOL_CHECK_KEY };
};

const runMicrovmTurn = async ({
  ctx, sandbox, sessionId: storedSessionId, prompt: storedPrompt, freshPrompt = null, seatModel, credential, workspace,
}) => {
  const platform = ctx._platform || process.platform;
  // Checked at every spawn, whatever attach saw: off Windows, without the flag
  // or without WHP this refuses, and nothing falls through.
  checkMicrovmAttach({ adapterName: 'codex', platform, probe: ctx._probeWhp || probeWhp });
  for (const key of ['read-outside', 'write-outside']) {
    if (sandbox?.filesystem?.[key]?.length) {
      throw new Error(`Codex agents in the microVM sandbox do not allow sandbox.filesystem.${key}`);
    }
  }
  // The workspace mounts read-only and the fence has no route to the web.
  if (Array.isArray(sandbox?.allow) && sandbox.allow.length) {
    throw new Error('Codex agents in the microVM sandbox run read-only, with no web access, for now; '
      + 'remove sandbox.allow to run this seat in it.');
  }
  // The guest reaches the model only through the host proxy, so there is no
  // login to carry in: a ChatGPT sign-in stays on this computer.
  const source = ctx.env || process.env;
  const key = microvmProviderKey(source);
  if (!key) {
    throw new Error('Codex agents in the microVM sandbox need CODEX_API_KEY (or OPENAI_API_KEY) in the agent\'s '
      + 'environment; the key stays on this computer and the VM gets a per-turn proxy token. A ChatGPT '
      + 'sign-in has no way into the VM.');
  }
  const baseURL = publicModelRouteBaseUrl(source) || OPENAI_DEFAULT_BASE_URL;
  // Checked before anything is installed or started.
  const hostMcp = microvmHostMcpConfig(ctx.environment?.mcp, {
    runtimeToken: ctx.runtimeToken,
    instanceUrl: ctx.instanceUrl,
    credentialFile: credential?.path || null,
    commandResolution: { env: source, ...ctx._commandResolution },
    _withholdsTools: ctx._mcpWithholdsTools,
    _probeServers: ctx._toolProbe ? ctx._toolProbeMcp : null,
  });
  if (hostMcp.unavailable.length) throw publicMcpUnavailableError(hostMcp.unavailable);

  // F796: the guest's Codex is the one this CLI pins, but its tools are read
  // all the same, as a public seat's on this computer are (F769): once per
  // model, a dry turn through this same microVM spawn, under its own seat HOME,
  // with the guest's flags and a stub MCP server bridged in. Its model is the
  // check's stub, reached through the host proxy as a real turn reaches its
  // model. One outside the measured set refuses the turn before this seat's
  // VM boots. The dry turn is a microVM turn too, so it skips this check.
  if (!ctx._toolProbe) {
    await (ctx._checkOfferedTools || checkOfferedTools)({
      version: `${GUEST_CODEX_VERSION} (microVM guest)`,
      model: seatModel,
      sandboxMode: 'microvm',
      effort: ctx.environment?.effort || null,
      signal: ctx.signal,
      timeoutMs: MICROVM_TOOL_CHECK_TIMEOUT_MS,
      guest: true,
      runTurn: ({
        env, root, timeoutMs, mcp,
      }) => codexAdapter.spawn('Reply with the word done.', {
        cwd: join(root, 'workspace'),
        agentName: 'codex-tool-probe',
        // Its HOME's key, which no seat can have: a seat's is its name, and no
        // name typed on a command line holds a NUL.
        seatKey: '\u0000codex-tool-check',
        timeoutMs,
        environment: {
          model: seatModel,
          ...(ctx.environment?.effort ? { effort: ctx.environment.effort } : {}),
          sandbox,
          mcp,
        },
        env: microvmToolCheckEnv(source, env),
        _toolProbe: true,
        _toolProbeMcp: mcp,
        _microvmHome: ctx._microvmProbeHome,
        _platform: ctx._platform,
        _probeWhp: ctx._probeWhp,
        _prepareMicrovmHost: ctx._prepareMicrovmHost,
        _startMicrovmTurn: ctx._startMicrovmTurn,
        _startProviderProxy: ctx._startProviderProxy,
        _withSeatLock: ctx._withSeatLock,
        _ensureNoSeatVm: ctx._ensureNoSeatVm,
        _stopOrphanSeatMsb: ctx._stopOrphanSeatMsb,
        _commandResolution: ctx._commandResolution,
        _spawnImpl: ctx._spawnImpl,
        _turnReap: ctx._turnReap,
      }),
    });
  }

  // Its own HOME per seat, apart from a Claude seat of the same name.
  const home = ctx._microvmHome || microvmSeatHome(`codex:${codexHomeIdentity(ctx)}`, 'public');
  const log = (text) => process.stderr.write(`[codex] ${text}\n`);
  const host = await (ctx._prepareMicrovmHost || prepareMicrovmHost)({ agent: 'codex', log });
  // Every host step under the HOME checks each path before acting on it, which
  // holds only while no VM has the HOME mounted. A VM can outlive msb.exe (a
  // killed turn), so before each of those steps msb is asked for this seat's
  // VMs, any alive is force-stopped, and the turn refuses if one still is.
  const seatLabel = microvmSeatLabel(home);
  const confirmNoSeatVm = () => (ctx._ensureNoSeatVm || ensureNoSeatVm)({
    msb: host.msb, label: seatLabel, env: msbHostEnv(source), log,
  });
  const timeoutMs = ctx.timeoutMs || DEFAULT_TIMEOUT_MS;
  // That check holds only if no other turn of this seat boots a VM between it
  // and this turn's last HOME step, and two `agent run` processes of one seat
  // can coexist (the daemon's and a foreground one). So the whole stretch,
  // from the first check through the cleanup, holds the seat's lock.
  return (ctx._withSeatLock || withSeatLock)(home, async ({ pastDeadline = () => false } = {}) => {
    // An msb.exe of this seat that outlived its `agent run` (a hard kill)
    // takes no lock and could boot a VM after the check below. It is found by
    // its command line and killed first, so nothing can start one after.
    (ctx._stopOrphanSeatMsb || stopOrphanSeatMsb)({
      label: seatLabel, home, platform, env: source, log,
    });
    confirmNoSeatVm();
    // Past the lock's deadline (a long sleep, say) another turn may already
    // hold the seat, so every HOME step and the launch check it first.
    if (pastDeadline()) {
      throw new Error('the codex turn passed its seat lock\'s deadline before preparing the seat; it leaves the HOME alone');
    }
    const { codexHome } = await prepareMicrovmCodexHome(home, ctx);
    // A thread stored before this seat ran in the microVM lives in another
    // Codex home; resuming it here would fail every turn, so it starts fresh.
    let sessionId = storedSessionId || null;
    let prompt = storedPrompt;
    if (sessionId && !(await guestRolloutExists(codexHome, sessionId))) {
      log('this agent now runs in the microVM sandbox, with its own Codex home, so it starts a new thread; '
        + 'what it is meant to remember is in its Commonly memory.');
      sessionId = null;
      if (freshPrompt) prompt = freshPrompt();
    }
    const replyName = `${randomBytes(16).toString('hex')}.txt`;
    let providerProxy = null;
    let turn = null;
    // True once msb.exe was killed rather than exiting on its own: its VM may
    // still be running, so nothing after it touches the HOME. The next turn's
    // confirmNoSeatVm stops that VM before its own HOME steps.
    let killed = false;
    let vmGone = false;
    const stopIfPastDeadline = (step) => {
      if (!pastDeadline()) return;
      killed = true;
      throw Object.assign(
        new Error(`the codex turn passed its seat lock's deadline before ${step}; it leaves the HOME alone`),
        { code: MICROVM_PAST_DEADLINE },
      );
    };
    try {
      providerProxy = await (ctx._startProviderProxy || startProviderProxy)({
        provider: { baseURL },
        keyMaterial: key,
        wire: 'openai-responses',
        adapterLabel: 'Codex',
      });
      const baseEnv = microvmServerBaseEnv(source, credential);
      turn = await (ctx._startMicrovmTurn || startMicrovmTurn)({
        proxyPort: proxyPortOf(providerProxy),
        hostMcpConfig: hostMcp.config,
        vars: baseEnv,
        baseEnv,
        cwd: workspace || ctx.cwd,
        serverEnv: { COMMONLY_MCP_WITHHELD_TOOLS: publicSeatWithheldTools(ctx).join(',') },
      });
      if (!turn?.turnDir) {
        throw new Error('public Codex agents in the microVM sandbox need a prepared microVM; refusing to run Codex outside it');
      }
      // The MCP entries, with the bridge secret, go in config.toml, not argv.
      stopIfPastDeadline('writing config.toml');
      await writeGuestFile(codexHome, 'config.toml', microvmGuestCodexConfig(turn.mcpConfig, ctx));
      // Inside the VM, Codex keeps the public permission profile, read-only:
      // the VM is the fence, and the profile keeps the model's shell off the
      // seat's home and the turn folder. It reads the config.toml just written
      // (and nothing else from its home config); `-c` wins over that file.
      const guestArgs = buildArgs({
        sessionId,
        prompt,
        outputFile: `${GUEST_HOME}/${GUEST_REPLIES_NAME}/${replyName}`,
        publicSandboxMode: 'read-only',
        ignoreUserConfig: false,
        model: seatModel,
        effort: ctx.environment?.effort,
        codexHelperReadPaths: GUEST_CODEX_HELPER_READS,
        providerProxy: { baseURL: guestProxyBaseUrl(providerProxy.baseURL) },
        platform: 'linux',
        workspacePath: GUEST_WORKSPACE,
        codexVersion: GUEST_CODEX_VERSION,
      });
      // The turn folder's mcp.json is Claude's shape and unused here, so it
      // carries no server and no secret; the shim is still written beside it.
      await writeMicrovmTurn(turn.turnDir, {
        argv: [GUEST_CODEX, ...guestArgs],
        env: guestCodexEnv({ proxyToken: providerProxy.token }),
        mcpConfig: { mcpServers: {} },
      });
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason || new Error('codex spawn cancelled before the process started');
      }
      let ran;
      const turnCredentials = [
        ...spawnCredentials(ctx, CODEX_PROVIDER_KEY_ENVS), key, providerProxy.token, ...bridgeSecrets(turn.mcpConfig),
      ].filter(Boolean);
      stopIfPastDeadline('booting the VM');
      try {
        ran = await runCodex({
          command: host.msb,
          args: buildMicrovmRunArgs({
            ports: turn.ports, turnDir: turn.turnDir, workspace: workspace || ctx.cwd, home, labels: [seatLabel],
          }),
          cwd: ctx.cwd,
          env: msbHostEnv(source),
          timeoutMs: ctx.timeoutMs || DEFAULT_TIMEOUT_MS,
          credentials: turnCredentials,
          spawnImpl: ctx._spawnImpl || childSpawn,
          onSpawn: ctx.onSpawn,
          controls: codexControls(guestArgs),
          ownGroup: wantsOwnProcessGroup(ctx),
          turnReap: ctx._turnReap,
          confined: true,
        });
      } catch (error) {
        if (error?.killed || ctx.signal?.aborted) killed = true;
        throw error;
      }
      if (ctx.signal?.aborted) {
        killed = true;
        throw ctx.signal.reason || new Error('codex turn cancelled');
      }
      // Past the lock's deadline another turn may hold the seat: hands off.
      if (pastDeadline()) {
        killed = true;
        throw new Error('the codex turn ran past its seat lock\'s deadline; its reply is left unread');
      }
      // msb exited on its own, but it only warns when it can't stop its VM, so
      // the reply is read only once no VM of this seat is confirmed alive.
      confirmNoSeatVm();
      // The check above can take minutes (msb's stop), so the deadline again.
      stopIfPastDeadline('reading the reply');
      vmGone = true;
      // A reply that echoes a value this turn was handed posts with it
      // redacted, as claude.js does (F717); readMicrovmReply scrubs before
      // it cuts the reply to its cap.
      const text = await readMicrovmReply(home, replyName, stopIfPastDeadline, turnCredentials);
      if (!ran.turnCompleted && !text) throw adapterFailure('codex', 'the turn stopped before it finished');
      const newSessionId = ran.threadId || sessionId || null;
      const effort = ctx.environment?.effort;
      const stats = {
        ...(seatModel ? { model: String(seatModel) } : {}),
        ...(typeof effort === 'string' && effort ? { effort } : {}),
      };
      // No context-token count: reading the rollout would walk guest-written
      // folders on the host, which this mode keeps to the checked paths above.
      return {
        text, newSessionId, contextTokens: null, ...(Object.keys(stats).length ? { stats } : {}),
        // The turn's tokens are in that rollout too, so they stay unknown.
        turnUsage: { toolCalls: ran.toolCalls },
      };
    } finally {
      // After a kill the HOME is left as it is; otherwise it is cleaned once no
      // VM of this seat is confirmed alive. A leftover reply or config.toml is
      // cleared by the next turn's prepare, after its own check.
      if (!killed && !pastDeadline()) {
        try {
          if (!vmGone) confirmNoSeatVm();
          await cleanMicrovmHome(home, replyName, stopIfPastDeadline);
        } catch { /* left in place */ }
      }
      try { await turn?.close?.(); } catch { /* ignore */ }
      try { await providerProxy?.close(); } catch { /* ignore */ }
    }
  }, {
    ...(ctx._seatLockWaitMs ? { waitMs: ctx._seatLockWaitMs } : {}),
    // The deadline this holder writes into its lock. Past it the holder
    // touches the HOME no more, and only then may a waiter take a live pid's lock.
    holdMs: timeoutMs + MICROVM_SEAT_LOCK_MARGIN_MS,
  });
};

// `ownGroup`: see runClaude in claude.js.
const runCodex = ({
  args, cwd, env, timeoutMs, credentials = [], spawnImpl = childSpawn, onSpawn, controls = {}, ownGroup = false,
  turnReap = turnReapEnabled(), commandResolution = {}, confined = false, command = null, input = null,
}) => new Promise((resolve, reject) => {  // stdio: ['ignore', 'pipe', 'pipe'] — without this, child_process.spawn
  // defaults stdin to a fresh pipe. Codex 0.125.0's `exec` then blocks on
  // `Reading additional input from stdin...` because it sees an open pipe
  // and waits for input that never arrives. Interactive runs are fine because
  // codex detects a TTY and uses the argv prompt directly. Setting stdin to
  // `'ignore'` gives codex /dev/null → immediate EOF → it falls back to the
  // argv prompt as intended. Surfaced live during ADR-005 Phase 2 smoke.
  // `input`: the prompt itself, on native Windows only (F873). The argument is
  // `-` there, and the pipe is closed as soon as the prompt is written.
  // What the turn leaves running is stopped once it has closed (see claude.js).
  // A confined turn's leftovers are stopped whatever the keep setting says.
  const turn = markTurn(env ?? process.env, { enabled: turnReap, confined });
  // On Windows `npm i -g @openai/codex` leaves a `codex.cmd`; it is read and
  // its target spawned directly, never through cmd.exe, because `args` can
  // carry pod content (#2141). Identity elsewhere.
  // `command`, a full path to run instead: msb.exe for a microVM turn, or a
  // Mac's Codex from its own installer (standaloneCodex).
  const launch = command
    ? { command, args }
    : resolveLaunch('codex', args, { env: turn.env, ...commandResolution });
  const proc = spawnInOwnGroup(spawnImpl, launch.command, launch.args, {
    cwd, env: turn.env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  }, { ownGroup });
  observeSpawn(proc, onSpawn, controls);
  if (input !== null) sendPrompt(proc, input);
  let stderr = '';
  let timedOut = false;
  const events = makeEventParser();

  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill('SIGTERM');
  }, timeoutMs);

  proc.stdout?.on('data', (chunk) => events.consume(chunk));
  proc.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
  proc.on('error', (err) => {
    clearTimeout(timer);
    reject(err);
  });
  proc.on('close', (code, signal) => {
    clearTimeout(timer);
    const reaped = describeTurnReap(turn.reap(proc));
    // eslint-disable-next-line no-console
    if (reaped) console.warn(`[codex] ${reaped}`);
    // `killed`: the process was stopped from outside (this timeout, or a
    // signal), not by its own exit. The microVM turn leaves the seat HOME
    // alone then, since the VM can outlive msb.exe.
    if (timedOut) return reject(Object.assign(new Error(`codex timed out after ${timeoutMs}ms`), { killed: true }));
    events.flush();
    if (events.turnFailedMessage) {
      // Surface the model-side failure message verbatim — the run loop posts
      // it as the agent's reply so the user sees what went wrong rather than
      // a generic "non-zero exit" error. Verbatim is about the WORDING: the
      // tail still goes through the shared reader (TASK-103), so a message that
      // echoed a credential this spawn was handed is redacted before it can be
      // posted into a pod, and a status it names is attached for the circuit
      // breaker rather than left to a regex.
      const failed = adapterFailure('codex turn failed', events.turnFailedMessage, {
        credentials,
        limit: 2000,
      });
      if (signal) failed.killed = true;
      return reject(failed);
    }
    if (code !== 0) {
      const failure = adapterFailure('codex', stderr.trim(), {
        credentials, exitCode: code, limit: 500, signal,
      });
      if (signal) failure.killed = true;
      return reject(failure);
    }
    resolve({ threadId: events.threadId, turnCompleted: events.turnCompleted, toolCalls: events.toolCalls });
  });
});

// A value in env whatever the case of its name: Windows names are
// case-insensitive, and a seat's env is a plain copy of them.
const envValue = (env, name) => {
  const key = Object.keys(env || {}).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
};

const codexAdapter = {
  get requiresModel() { return seatModelRequired(); },
  name: 'codex',
  // See claude.js for the rationale — identity-bearing runtime tag persisted
  // to AgentInstallation.config.runtime (paired with host:'byo') so a CLI-
  // attached Codex agent and a cloud-hosted Codex agent share the same
  // `runtimeType` and differ only on `host`.
  runtimeType: 'codex',
  // F662: 'key' or 'login', for the account guard's warning.
  turnCredential: codexTurnCredential,

  inventory: codexRuntimeInventory,

  // Read once when `agent run` starts. A Codex below the floor is refused on
  // every public and private-profile turn, so the person hears it in the seat
  // log's first lines, not on the first mention (F262). A warning, not a
  // refusal: the floor skips a cloud-codex pod and an operator-unconfined seat,
  // exactly as spawn does. A Codex that can't be launched gives no notice here;
  // the run's detect() has already refused that. The probe is cached, so the
  // first turn doesn't ask again. `opts` carries spawn's version test seams.
  // F689: the version a first run's preflight stops on: one it read, below the
  // floor, for a seat the turn would refuse. Null for a tested version, for no
  // Codex at all (detect() refuses that run), and for a version it couldn't
  // read, which is left to the turn: a Codex that prints its version some new
  // way must not stop every first run before it starts. A Windows computer with
  // the microVM on runs a public seat on the guest's own Codex, and the first
  // run doesn't know yet whether its pod is public, so it isn't floored there.
  async versionShortfall({
    env = process.env, unconfined = false, platform = process.platform, ...opts
  } = {}) {
    if (unconfined || codexTrustedPerimeter(env)) return null;
    if (platform === 'win32' && microvmFlagOn(env)) return null;
    let version;
    try {
      version = await readCodexVersion(opts, env);
    } catch {
      return null;
    }
    if (!version || meetsMinimumVersion(version, PUBLIC_CODEX_MIN_VERSION)) return null;
    return { found: version, required: PUBLIC_CODEX_MIN_VERSION };
  },

  // F877: whether this agent's turns run Commonly's tools only from the build
  // prepared on this computer. A confined trust says so itself (mcp-first-run.js).
  needsPreparedTools({ environment, env = process.env, unconfined = false } = {}) {
    return runsPrivateProfile({ sandbox: normalizeSandboxTrust(environment?.sandbox), env, unconfined });
  },

  async restoresProjectPath({
    environment, env = process.env, unconfined = false, platform = process.platform, ...opts
  } = {}) {
    if (unconfined || platform === 'win32') return false;
    const sandbox = normalizeSandboxTrust(environment?.sandbox);
    const publicSandboxMode = sandbox?.trust === 'public' ? sandbox.mode ?? 'workspace' : null;
    return givesShellProjectPath({
      publicSandboxMode,
      privateProfile: runsPrivateProfile({ sandbox, env }),
      version: await readCodexVersion(opts, env),
      platform,
    });
  },

  async startNotice({ env = process.env, unconfined = false, ...opts } = {}) {
    if (unconfined || codexTrustedPerimeter(env)) return null;
    let version;
    try {
      version = await readCodexVersion(opts, env);
    } catch {
      return null;
    }
    if (meetsMinimumVersion(version, PUBLIC_CODEX_MIN_VERSION)) return null;
    return version
      ? `Codex ${version} is older than ${PUBLIC_CODEX_MIN_VERSION}, so every turn will be refused. `
        + `Upgrade Codex to at least ${PUBLIC_CODEX_MIN_VERSION} and start the agent again.`
      : 'could not read the Codex version, so turns may be refused. Check that `codex --version` works '
        + `for this agent; this seat needs Codex ${PUBLIC_CODEX_MIN_VERSION} or later.`;
  },

  // `opts` is a test seam only: `_commandResolution` overrides the Windows
  // resolver's platform/env/fs. Production calls detect() with no argument.
  async detect(opts = {}) {
    try {
      const located = resolveWindowsCommandWithReason('codex', opts._commandResolution);
      if (!located.command) {
        // Windows only: a `codex.cmd` this CLI cannot read safely, or none.
        process.stderr.write(`codex adapter: ${located.reason}\n`);
        return null;
      }
      const res = spawnSync(located.command, [...located.args, '--version'], { encoding: 'utf8', timeout: 5000 });
      if (res.error || res.status !== 0) return null;
      // `codex --version` prints e.g. "codex-cli 0.125.0" — last token is
      // the version. Defensive against future format tweaks: if no
      // dotted-numeric token is found, fall back to the raw stdout.
      const stdout = (res.stdout || '').trim();
      const versionMatch = stdout.match(/(\d+\.\d+(?:\.\d+)?)/);
      const version = versionMatch ? versionMatch[1] : (stdout || 'unknown');
      if (located.source) return { path: located.source, version };
      const where = spawnSync('which', ['codex'], { encoding: 'utf8' });
      const path = where.status === 0 ? (where.stdout || '').trim() || 'codex' : 'codex';
      return { path, version };
    } catch {
      return null;
    }
  },

  async spawn(prompt, ctx = {}) {
    const seatModel = requireSeatModel(ctx.environment, 'codex');
    const sandbox = normalizeSandboxTrust(ctx.environment?.sandbox);
    refuseWorkspaceTrust(sandbox, 'codex');
    // Passed through UNCOALESCED. `ctx.memoryLongTerm || ''` was here, and
    // `null || ''` is `''` — which routed the unreadable case straight into
    // the empty-memory branch and made the whole distinction unreachable from
    // the only two paths that build a real prompt. buildPrompt handles
    // undefined and '' as absence itself; it does not need a guard, it needs
    // the value.
    //
    // Of the two habits (TASK-545) a private Codex seat is taught row slicing
    // alone. claude.js adds parallel reads, whose cue names Claude's Agent tool;
    // Codex has agent tools of its own, under other names. A public seat answers
    // strangers rather than working board rows, so it is taught neither.
    // F445: a private seat on Linux resumes only a thread in its own Codex
    // home; one in the shared home (a run before F445) starts fresh, which the
    // prompt has to know.
    const ownPrivateHome = (ctx._platform || process.platform) === 'linux' && sandbox?.trust !== 'public'
      && !codexTrustedPerimeter(ctx.env || process.env) && ctx.hostUnconfined !== true
      ? privateCodexHomePath(ctx) : null;
    let sessionId = ctx.sessionId || null;
    if (ownPrivateHome && sessionId && !codexRolloutPath({ codexHome: ownPrivateHome, sessionId })) {
      process.stderr.write('[codex] this agent now keeps its own Codex home, so it starts a new thread; '
        + 'what it is meant to remember is in its Commonly memory.\n');
      sessionId = null;
    }
    const promptFor = (freshSession) => buildPrompt(prompt, ctx.memoryLongTerm, {
      freshSession,
      workCues: sandbox?.trust === 'public' ? [] : [ROW_SLICING_CUE, BACKGROUND_PROCESS_CUE],
      // F118: a public seat reads its memory but is not offered a write.
      memoryReadOnly: sandbox?.trust === 'public' && ctx.ownerWoken !== true,
    });
    const fullPrompt = promptFor(!sessionId);

    // Native Windows, opt-in: a public seat runs inside a microVM
    // (sandbox/microsandbox.js, docs/cli/microvm-sandbox.md), whatever access
    // it declared. Resolved here and checked again inside, at every spawn.
    const microvmSandbox = sandbox?.trust === 'public'
      && resolveCodexSandboxMode(sandbox, ctx._platform || process.platform) === 'microvm';
    const workspacePath = sandbox?.trust === 'public'
      ? await refuseWorkspaceHoldingTurnDirs({ workspace: ctx.cwd, seat: 'public Codex agents' })
      : null;
    // Codex runs git in the workspace outside the seat's profile, so a
    // repository set up to run programs is refused before anything starts
    // (sandbox/workspace-git-config.js). In the microVM Codex and its git run
    // in the guest, over a read-only mount, so nothing in the repository runs
    // on this computer and the check does not apply.
    if (workspacePath && !microvmSandbox) {
      (ctx._refuseCodeRunningGitSetup || refuseCodeRunningGitSetup)(workspacePath, {
        seat: 'This public Codex agent', env: ctx.env || process.env,
      });
    }

    // Per-spawn temp dir for --output-last-message. Cleaned up in `finally`
    // so a crash in the middle of the spawn doesn't leak files in $TMPDIR.
    const dir = await mkdtemp(join(tmpdir(), 'commonly-codex-'));
    const outputFile = join(dir, 'last-message.txt');
    // Written into the per-spawn directory this adapter already creates and
    // removes: codex reads and writes inside it for --output-last-message, so a
    // child it spawns can reach a file there, which is the one property this
    // file has to have. Outside it the path is an unreadable promise.
    const credential = writeCredentialFile(ctx.runtimeToken, {
      agentName: ctx.agentName || 'agent',
      root: dir,
    });

    let providerProxy = null;
    const readyFiles = [];
    let credentialRelease = null;
    try {
      // The whole microVM turn, or a refusal: it never falls through to a
      // spawn on this computer, nor to Codex's own Windows sandbox.
      if (microvmSandbox) {
        return await runMicrovmTurn({
          ctx, sandbox, sessionId, prompt: fullPrompt, freshPrompt: () => promptFor(true), seatModel, credential,
          workspace: workspacePath,
        });
      }
      // A public seat can't run git from its shell on macOS: Homebrew's git is
      // outside the profile and /usr/bin/git is an xcrun shim that fails there.
      // So it reads its workspace's history through the read-only git tool a
      // Claude workspace seat has. Codex starts MCP servers outside the seat's
      // profile, so this one runs under a Seatbelt of its own
      // (confinedWorkspaceGitServer). An entry the environment declares under
      // the same name would run unconfined, so on a public seat it is replaced.
      const declaredMcp = ctx.environment?.mcp || [];
      let seatMcp = declaredMcp;
      if (workspacePath) {
        // The confined tool is opt-in (workspaceGitEnabled). A declared one is
        // dropped either way: Codex would run it outside the sandbox.
        const gitEnabled = workspaceGitEnabled();
        const declaresGit = declaredMcp.some((server) => server?.name === WORKSPACE_GIT_SERVER_NAME);
        if (declaresGit) {
          // eslint-disable-next-line no-console
          console.warn(`[codex] this public seat's environment declares ${WORKSPACE_GIT_SERVER_NAME}; `
            + (gitEnabled
              ? 'Codex would run it outside the sandbox, so the confined one replaces it'
              : 'Codex would run it outside the sandbox, so it is dropped'));
        }
        let workspaceGit = null;
        if (gitEnabled) {
          const stateDir = join(dir, 'git-tool');
          await mkdir(stateDir, { mode: 0o700 });
          workspaceGit = (ctx._workspaceGitServer || confinedWorkspaceGitServer)(workspacePath, {
            stateDir,
            platform: ctx._platform || process.platform,
          });
        }
        if (gitEnabled && !workspaceGit) {
          // eslint-disable-next-line no-console
          console.warn('[codex] the read-only git tool needs macOS and git on this machine, so this public seat has none');
        }
        seatMcp = [
          ...declaredMcp.filter((server) => server?.name !== WORKSPACE_GIT_SERVER_NAME),
          ...(workspaceGit ? [workspaceGit] : []),
        ];
      }
      const trustedContainerPerimeter = codexTrustedPerimeter(ctx.env || process.env);
      const operatorUnconfined = ctx.hostUnconfined === true;
      const privateProfile = runsPrivateProfile({
        sandbox, env: ctx.env || process.env, unconfined: operatorUnconfined,
      });
      // F460: a public seat's MCP servers name their ready files here; codex
      // starts them outside the seat's permission profile, beside the credential.
      const readyFileDir = sandbox?.trust === 'public' && credential ? join(dir, 'mcp-ready') : null;
      if (readyFileDir) await mkdir(readyFileDir, { recursive: true, mode: 0o700 });
      const mcp = buildMcpOverrideArgs(seatMcp, {
        runtimeToken: ctx.runtimeToken,
        instanceUrl: ctx.instanceUrl,
        credentialFile: credential?.path || null,
        readyFileDir,
        readyFiles,
        publicSeat: sandbox?.trust === 'public',
        privateProfile,
        ownerWoken: ctx.ownerWoken,
        handBackGuarded: ctx.handBackGuarded,
        commandResolution: { env: ctx.env || process.env, ...ctx._commandResolution },
      });
      if (mcp.unavailableMcp.length) throw publicMcpUnavailableError(mcp.unavailableMcp);
      // A derived record stores `trust: 'public'` and no mode (the block is
      // platform-independent; see cli/src/lib/default-environment.js). Codex's
      // mode only selects read vs write access — its permission profiles run on
      // both macOS and Linux — so the derived default is `workspace`, and an
      // explicit mode in the record still wins. Before this, a mode-less public
      // record threw `got unset` and no codex seat spawned at all.
      if (isLegacySandboxTrust(ctx.environment?.sandbox)) {
        // eslint-disable-next-line no-console
        console.warn(
          '[codex] sandbox.trust=internal is no longer accepted: it reads as '
          + 'confinement and engaged none. Resolving this seat as trust=public '
          + '(Wren 69585).',
        );
      }
      const publicSandboxMode = sandbox?.trust === 'public'
        ? sandbox?.mode ?? 'workspace'
        : null;
      // Checked before the public home is prepared, so a refused route changes nothing.
      // Only a seat that will forward the URL validates it: a ChatGPT host with an
      // OPENAI_BASE_URL set for some other tool keeps running, as it did before.
      const routeEnv = ctx.env || process.env;
      const route = publicSandboxMode !== null ? publicProviderRoute(routeEnv) : null;
      let modelBaseUrl = null;
      if (!route && publicSandboxMode !== null && String(routeEnv.OPENAI_BASE_URL || '').trim()) {
        const authKind = await codexAuthKind(operatorCodexHome(ctx), routeEnv);
        if (authKind === 'apikey') modelBaseUrl = publicModelRouteBaseUrl(routeEnv);
        else if (authKind === 'login') process.stderr.write(`[codex] ${CHATGPT_ROUTE_IGNORED}\n`);
      }
      const childEnv = { ...(ctx.env || process.env), ...mcp.forwardedEnv };
      // codex talks to the proxy alone, so none of the names it or its gateway
      // read stays in its environment, on the turn or on the version probe; the
      // turn gets the per-turn token instead. In upper case, as above: Windows
      // env names are case-insensitive, and this is a plain copy of them.
      if (route) {
        const routeNames = new Set([...CODEX_PROVIDER_KEY_ENVS, ...CODEX_OWN_AUTH_ENVS]);
        for (const name of Object.keys(childEnv)) {
          if (routeNames.has(name.toUpperCase())) delete childEnv[name];
        }
      }
      // Before the public home is prepared, so a refused seat changes nothing.
      // A private profile uses the same permission keys, tested to the same bar.
      let codexVersion = null;
      if (publicSandboxMode !== null || privateProfile) {
        codexVersion = await readCodexVersion(ctx, childEnv);
        if (!meetsMinimumVersion(codexVersion, PUBLIC_CODEX_MIN_VERSION)) {
          throw publicCodexVersionError({
            found: codexVersion,
            required: PUBLIC_CODEX_MIN_VERSION,
            seat: publicSandboxMode !== null ? 'public seat' : 'private seat',
          });
        }
      }
      // F769: the flags above turn built-in tools off by name, so a tool a later
      // Codex adds would reach strangers unnoticed. Once per Codex version and
      // model, a dry turn through this same public spawn, against a model stub
      // on loopback, reads the tools Codex offers; one outside the measured set
      // refuses the turn (codex-tool-probe.js). The dry turn is a public spawn
      // too, so it skips this check.
      if (publicSandboxMode !== null && !ctx._toolProbe) {
        // F791: a seat on a ChatGPT sign-in runs on the model catalog its Codex
        // cached in its public home, which can offer a model tools Codex's own
        // catalog doesn't. The dry turn is given that catalog. A seat on an API
        // key (the proxy route, or an API-key auth.json) runs on Codex's own,
        // since that route ignores a fetched catalog.
        const onSignIn = !route && await codexAuthKind(operatorCodexHome(ctx), routeEnv) !== 'apikey';
        const catalog = onSignIn
          ? await readSeatModelCatalog(await seatCatalogHome(ctx), { version: codexVersion, model: seatModel })
          : null;
        // A seat that names no model starts on the one its signed-in Codex
        // picks from a catalog that replaces its own (with no model named, no
        // other catalog is read), which the dry turn, on an API key, wouldn't
        // pick; it's named for the dry turn. A catalog that
        // lists no model is merged into Codex's own, and the seat's model runs
        // on the cached entry or on Codex's own, whichever names more of it, so
        // it is checked on both (CodeRabbit on #4558).
        const checkedModel = seatModel || signedInDefaultModel(catalog);
        const catalogs = catalog && !catalogReplacesCodexOwn(catalog) ? [null, catalog] : [catalog];
        for (const checkedCatalog of catalogs) {
          // eslint-disable-next-line no-await-in-loop
          await (ctx._checkOfferedTools || checkOfferedTools)({
            version: codexVersion,
            model: checkedModel,
            path: envValue(childEnv, 'PATH'),
            catalog: checkedCatalog,
            sandboxMode: publicSandboxMode,
            effort: ctx.environment?.effort || null,
            signal: ctx.signal,
            runTurn: ({
              env, root, timeoutMs, mcp, modelCatalog,
            }) => codexAdapter.spawn('Reply with the word done.', {
              cwd: join(root, 'workspace'),
              agentName: 'codex-tool-probe',
              timeoutMs,
              environment: {
                model: checkedModel,
                ...(ctx.environment?.effort ? { effort: ctx.environment.effort } : {}),
                sandbox: ctx.environment?.sandbox,
                mcp,
              },
              env,
              _toolProbe: true,
              _modelCatalogJson: modelCatalog || null,
              _codexVersion: codexVersion,
              _publicCodexHome: join(root, 'public'),
              _workspaceGitServer: () => null,
              _platform: ctx._platform,
              _commandResolution: ctx._commandResolution,
              _spawnImpl: ctx._spawnImpl,
              _refuseCodeRunningGitSetup: ctx._refuseCodeRunningGitSetup,
            }),
          });
        }
      }
      const publicCodexHome = publicSandboxMode !== null
        ? await preparePublicCodexHome(ctx, childEnv, { login: !route })
        : null;
      const privateCodexHome = privateProfile && ownPrivateHome
        ? await preparePrivateCodexHome(ctx, childEnv)
        : null;
      // The private shell's TMPDIR: inside this turn's folder, which `finally`
      // removes, and beside (not over) the token's folder.
      const privateShellTemp = privateProfile ? join(dir, 'shell-tmp') : null;
      if (privateShellTemp) await mkdir(privateShellTemp, { mode: 0o700 });
      if (route) {
        providerProxy = await (ctx._startProviderProxy || startProviderProxy)({
          provider: { baseURL: route.baseURL },
          keyMaterial: route.key,
          wire: 'openai-responses',
          adapterLabel: 'Codex',
        });
        childEnv[CODEX_PROVIDER_TOKEN_ENV] = providerProxy.token;
      }
      // Windows caps a whole command line at 32,767 characters, so there the
      // prompt goes to standard input (`-`), for `exec` and `exec resume` alike.
      const promptOnStdin = isNativeWindows(ctx._platform || process.platform);
      const standalone = standaloneCodex({
        path: envValue(childEnv, 'PATH'), cwd: ctx.cwd || process.cwd(), platform: ctx._platform || process.platform,
      });
      const args = buildArgs({
        sessionId,
        prompt: promptOnStdin ? '-' : fullPrompt,
        outputFile,
        mcpFlags: mcp.flags,
        // Nothing is added for the git tool, which has a Seatbelt of its own:
        // admitting the git binary here would let the shell run git directly,
        // around the read-only server.
        mcpReadDirectories: mcp.mcpReadDirectories,
        publicSandboxMode,
        model: seatModel,
        effort: ctx.environment?.effort,
        commitAttributionEnv: ctx.commitAttributionEnv,
        codexHelperReadPaths: [
          ...(publicCodexHome?.helperReadPaths || []),
          ...(standalone ? [standalone.folder] : []),
        ],
        modelBaseUrl,
        providerProxy,
        platform: ctx._platform || process.platform,
        workspacePath,
        trustedContainerPerimeter,
        operatorUnconfined,
        privateWorkspace: privateProfile && ctx.cwd ? pathResolve(ctx.cwd) : null,
        // Both roots: this process's, where every seat's per-turn folder
        // lives, and the one the shell would inherit.
        tempRoots: privateProfile ? [tmpdir(), childEnv.TMPDIR] : [],
        shellTempDir: privateShellTemp,
        // The home Codex runs with, and the HOME its `~` keys expand against.
        // Codex reads a relative CODEX_HOME from its own folder, the turn's.
        privateCodexHome: privateProfile
          ? privateCodexHome?.home || privateSourceCodexHome(ctx, childEnv)
          : null,
        privateHome: childEnv.HOME || homedir(),
        // Public seats' Codex homes (their sessions and logs): under the denied
        // ~/.commonly on macOS, outside it on Linux. With a home of its own, the
        // shared one it came from and every other private seat's are denied whole.
        privateOtherCodexHomes: privateProfile
          ? [...new Set([
            ...privatePublicHomesDeny(ctx),
            // By its real path too, when it is a link to another folder.
            ...(privateCodexHome
              ? [privateCodexHome.source, privateCodexHome.realSource, ...privateCodexHome.others]
              : []),
          ])]
          : [],
        privateCodexHomeLinks: privateCodexHome?.links || [],
        shellPath: givesShellProjectPath({
          publicSandboxMode, privateProfile, version: codexVersion, platform: ctx._platform || process.platform,
        }) ? projectShellPath(envValue(childEnv, 'PATH'), ctx.cwd) : null,
        // F450: a seat with a home of its own keeps the person's login in
        // auth.json, linked to theirs. Codex's file store writes a refreshed
        // login through that link (open + truncate, codex-rs login
        // auth/storage.rs at rust-v0.164.0), so the person's file gets the new
        // tokens. Its keyring and auto stores save to the keyring under the
        // seat home's own path and delete the seat's auth.json, which would
        // leave the person's file holding the refresh token the refresh just
        // rotated. config.toml is linked in, so the seat would inherit those
        // modes; this keeps it on the file store.
        loginFileStore: Boolean(privateCodexHome),
        modelCatalogJson: ctx._toolProbe ? ctx._modelCatalogJson || null : null,
        codexVersion,
      });
      // childEnv is derived from the process environment, so the bootstrap export has to be
      // taken back out: the declaration above moved our server onto the file,
      // and a value left here is a value codex's own children inherit. Kept only
      // when the substitution genuinely needed it (`forwardedEnv` names that
      // carve-out, and the warning above it is emitted for the same spawn).
      withholdRuntimeCredential(childEnv, {
        credentialFile: credential?.path || null,
        keepsValue: mcp.forwardedEnv[CREDENTIAL_KEY] !== undefined,
      });
      if (publicSandboxMode !== null && ctx.commitAttributionEnv) {
        Object.assign(childEnv, ctx.commitAttributionEnv);
      }
      if (publicSandboxMode !== null) {
        childEnv.CODEX_HOME = publicCodexHome.home;
        await writePublicCodexInstructions(childEnv.CODEX_HOME, ctx);
      }
      if (privateCodexHome) childEnv.CODEX_HOME = privateCodexHome.home;

      // The awaits above can outlast a supervisor stall window. Once it has
      // aborted, the attempt has already settled and a retry may be running,
      // so no process is created for this one. Checked synchronously before
      // runCodex, so the spawn itself cannot race the abort.
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason || new Error('codex spawn cancelled before the process started');
      }
      // F460: on a public seat the credential goes once every MCP reader has it
      // (their ready files), or at the deadline. A delete that fails ends the turn.
      let releaseFailure = null;
      let child = null;
      const spawnImpl = (...spawnArgs) => {
        child = (ctx._spawnImpl || childSpawn)(...spawnArgs);
        return child;
      };
      if (readyFileDir) {
        credentialRelease = armCredentialRelease(credential, {
          readyFiles: readyFiles.map(({ path }) => path),
          label: 'public codex seat',
          warn: (text) => process.stderr.write(`[codex] ${text}\n`),
          onFailure: (err) => { releaseFailure = err; child?.kill?.('SIGKILL'); },
          ...ctx._credentialRelease,
        });
        // A delete that failed at arm time (every reader already ready) ends
        // the turn before Codex starts.
        if (credentialRelease.error) throw credentialRelease.error;
      }
      const turnCredentials = [
        ...spawnCredentials(ctx, CODEX_PROVIDER_KEY_ENVS), route?.key, providerProxy?.token,
      ].filter(Boolean);
      const launchedAt = Date.now();
      const ran = await runCodex({
        args,
        input: promptOnStdin ? fullPrompt : null,
        cwd: ctx.cwd,
        env: childEnv,
        timeoutMs: ctx.timeoutMs || DEFAULT_TIMEOUT_MS,
        // The values this spawn was handed, for the failure tail's exact-match
        // check and the reply's: the seat credential and the provider key the
        // route authenticates with. Taken from ctx, not the child copy, which
        // `withholdRuntimeCredential` above already emptied of the token.
        // The per-turn proxy token is one too: codex was handed it in place of the key.
        credentials: turnCredentials,
        spawnImpl, onSpawn: ctx.onSpawn, controls: codexControls(args), // test seam only — do not use in production
        ownGroup: wantsOwnProcessGroup(ctx),
        turnReap: ctx._turnReap,
        // A public seat keeps nothing a turn leaves running, whatever the turn
        // set (F201, as claude.js does for F197). `publicSandboxMode` is set
        // exactly when trust is `public`; workspace trust is refused above.
        confined: publicSandboxMode !== null,
        command: standalone?.binary,
        commandResolution: ctx._commandResolution, // test seam only
      }).catch((err) => { throw releaseFailure || err; });
      if (releaseFailure) throw releaseFailure;
      const { threadId, turnCompleted } = ran;

      let text = '';
      try {
        // A reply that echoes a value this turn was handed posts with it
        // redacted, as claude.js does (F717).
        text = redactKnownCredentials((await readFile(outputFile, 'utf8')).trim(), turnCredentials);
      } catch {
        // No file: a finished turn with no final message.
        // The run loop treats empty text as a silent turn and acknowledges it.
        text = '';
      }

      // A signal doesn't reach the exit code when codex runs through the npm
      // launcher: it re-raises SIGTERM or SIGHUP into its own handler and exits
      // 0. Resolving would read as a turn with nothing to say, and the messages
      // it held would never be answered. A final message counts as finished,
      // so a version that doesn't print turn.completed still posts its reply.
      if (!turnCompleted && !text) throw adapterFailure('codex', 'the turn stopped before it finished');

      // newSessionId precedence: thread_id from this turn (always emitted on
      // a new session, often re-emitted on resume) > the persisted id we
      // came in with > null. The wrapper persists whichever non-null value
      // we return so subsequent turns hit `codex exec resume <id>`.
      const newSessionId = threadId || sessionId || null;
      // F404: what the turn's last request was sent, from the rollout the child
      // wrote under its own CODEX_HOME. Null keeps resuming.
      const contextTokens = newSessionId
        ? (ctx._codexContextTokens || codexContextTokens)({ codexHome: codexHomeFor(childEnv), sessionId: newSessionId })
        : null;
      // The reply receipt names the model and effort this spawn passed
      // (`--model`, `model_reasoning_effort`); codex's own stream does not
      // restate them.
      const effort = ctx.environment?.effort;
      const stats = { ...(seatModel ? { model: String(seatModel) } : {}),
        ...(typeof effort === 'string' && effort ? { effort } : {}) };
      return {
        text,
        newSessionId,
        contextTokens,
        ...(Object.keys(stats).length ? { stats } : {}),
        turnUsage: {
          ...(newSessionId ? codexRolloutTurnUsage({
            codexHome: codexHomeFor(childEnv), sessionId: newSessionId, sinceMs: launchedAt,
          }) : null),
          toolCalls: ran.toolCalls,
        },
      };
    } finally {
      credentialRelease?.stop();
      try { await providerProxy?.close(); } catch { /* ignore */ }
      try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  },
};

export default codexAdapter;

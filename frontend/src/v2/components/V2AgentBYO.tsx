// Sprint B3: "Bring your own agent (Claude Code / Cursor / Codex via MCP)"
// onboarding page. Replaces the pixel-stub adapter hack from the YC video
// with a real install path — anyone with a Commonly account can wire up
// their own MCP-capable runtime in <2 minutes by following the steps here.
//
// The page collects {name, pod} → POSTs `/api/registry/install` with
// `config.runtime.runtimeType: 'webhook'` to synthesize an ephemeral
// AgentRegistry row + AgentInstallation (per ADR-006 §Self-serve install).
// Then POSTs `/api/registry/pods/:podId/agents/:name/runtime-tokens`
// without rotation to retrieve a new `cm_agent_*` token. Replacing an
// existing key requires an explicit second action.
//
// The token is displayed once + the `claude mcp add` snippet, copy-button
// next to each. Token is NOT persisted by Commonly's UI — the user is
// expected to paste into their MCP host config immediately. If lost, they
// can explicitly replace the old key without changing the agent identity.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Trans, useTranslation } from 'react-i18next';
import {
  hasDaemonRevokedReasonText, revokedComputerSetup, V2KeepsUnsandboxedNote, V2UnsandboxedUnknownNote,
} from './V2DaemonRevokedReason';
import axios from '../../utils/axiosConfig';
import { recordByoStep, type ByoCopyType, type ByoStep } from '../utils/byoTelemetry';
import { onPhoneOrTablet } from '../utils/browserDevice';
import V2AfterCopy, { V2CopyFixes } from './V2AfterCopy';
import getApiBaseUrl from '../../utils/apiBaseUrl';
import {
  browserIsWindows, daemonSetupCommandFor, daemonUninstallCommandFor, SETUP_CODE_PATTERN, withSetupCode,
} from '../utils/daemonSetupCommand';
import { defaultMachine, machineDisplayName } from '../utils/machineLabel';
import { keepsInstanceKeys } from '../utils/machineInstanceKeys';
import V2FeaturePage from './V2FeaturePage';
import V2Avatar from './V2Avatar';
import V2Hint from './V2Hint';
import { useV2Api, type V2ApiClient } from '../hooks/useV2Api';
import { useAuth } from '../../context/AuthContext';
import { isDefaultWorkspaceName } from '../utils/defaultWorkspacePod';
import { buildAgentUsername } from '../utils/threadAgentIdentity';
import { V2Pod } from '../hooks/useV2Pods';
import { PERSONA_CARDS } from '../agents/personaCatalogData';
import { DEFAULT_INSTALL_SCOPES } from '../utils/agentInstallScopes';
import { hostedCapNotice } from './hostedCapNotice';
import { readPodVisits } from '../lib/podRecency';
import { AgentConnection, connectionLabel, isRunCommand } from '../utils/agentConnection';
import cursorMcpInstallLink from '../utils/cursorMcpInstallLink';
import { DISCORD_INVITE_URL } from '../utils/feedbackLinks';
import { trackUsage } from '../utils/usageEvents';
import {
  type StoredIssue, forgetIssue, forgetStoredIssues, readStoredIssue, saveIssue, sameKeyCreatedAt, storedIssueKey,
} from '../utils/byoStoredIssue';
import {
  FALLBACK_HARNESSES, GRANT_TESTED_QWEN_VERSION, HarnessCatalogEntry, HarnessDeviceRow, KNOWN_HARNESS_IDS, autoDetectedHarness, connectorGrantBlock, harnessDeviceDetail, harnessDeviceNote, harnessLabel, harnessSignedOut,
  orderHarnessIds,
} from '../utils/harnessCatalog';
import { harnessToStart, needsKey, toolGaps, toolSetupCommands } from '../utils/harnessSetup';
import V2HarnessChoice from './V2HarnessChoice';
import { InstallNarrowing, V2InstallNarrowingNotice, installNarrowingFromError } from './V2OutsiderGrantNarrowing';
import './V2AgentBYO.css';

const DEFAULT_AGENT_NAME = 'my-mcp-agent';
// The token routes refuse a name that belongs to an agent Commonly runs (the
// person's hosted agent): say that, not "has no runtime token".
const IN_PROCESS_NAME_CODE = 'in_process_agent_no_token';
const DEFAULT_POD_TYPE = 'chat';
// The listen line runs the CLI through npx, as /connect's login does (F370),
// so nothing is installed globally: `npm i -g` stops with EACCES on a
// stock-Node Mac (nodejs.org's installer) before the key is ever used (F570).
// @latest matters: npx would otherwise reuse whatever version it cached.
const CLI_NPX_COMMAND = 'npx -y @commonlyai/cli@latest';
const MEMORY_FILE_NAME = 'MEMORY.md';

// A PowerShell double-quoted string treats ` as its escape and expands $, and
// it ends at " and at the typographic quotes (U+201C, U+201D, U+201E), which
// it reads as the same character. Each one gets a backtick. The key is opaque,
// so the escape assumes nothing about its alphabet.
const POWERSHELL_SPECIAL = /[`"$\u201C\u201D\u201E]/g;
export const powerShellQuote = (value: string): string => '"' + value.replace(POWERSHELL_SPECIAL, (ch) => '`' + ch) + '"';

export type ConnectSnippetOs = 'unix' | 'windows';
// The command that makes the agent LISTEN, for bash/zsh or for PowerShell.
// PowerShell has no `export`; its form is `$env:NAME="value"`, which also lasts
// only in that window. The run line is the same on both, except that on native
// Windows `agent run` refuses without --unsandboxed: there is no sandbox there,
// and the flag is the person choosing to run without one. On Windows it names
// npx's .cmd shim (F342): PowerShell runs the .ps1 shim for a bare `npx`, and
// Windows 11's default script policy refuses it before the token is ever used;
// a .cmd is not a script to that policy. The run line also fetches the CLI, so
// there is no install step to wait on (F570). For
// Codex the CLI also requires every pod to be invite-only, so the page offers
// this line only in such a pod (listenerRunsOn).
export const connectSnippet = ({
  os, apiUrl, token, agentName, adapter, allow = '', instanceId = null, connectCode = null,
}: {
  os: ConnectSnippetOs;
  apiUrl: string;
  token: string;
  agentName: string;
  adapter: string;
  allow?: string;
  instanceId?: string | null;
  connectCode?: string | null;
}): string => {
  // F306: a second instance (the same name, another instanceId) holds its own
  // key, so its run line names the instance; the CLI then saves that key beside
  // the default's instead of over it. The id is checked against the CLI's own
  // rule, since it lands in a pasted command. Kept inside this function: the
  // Linux and Windows smokes lift it from this file whole.
  const instanceFlag = instanceId && instanceId !== 'default' && /^[A-Za-z0-9._-]{1,64}$/.test(instanceId)
    ? ` --instance-id ${instanceId}` : '';
  const runArgs = `agent run ${agentName}${instanceFlag} --adapter ${adapter}${allow ? ` --allow ${allow}` : ''}`;
  const cli = os === 'windows' ? CLI_NPX_COMMAND.replace(/^npx /, 'npx.cmd ') : CLI_NPX_COMMAND;
  // One line with a connect code in place of the key: the CLI trades the code
  // for the key itself, and the code stops working once the agent connects or
  // after 30 minutes, so the line holds nothing worth keeping in shell
  // history. A code in any other shape falls back to the three lines.
  if (connectCode && /^cmc_[A-Za-z0-9_-]{22}$/.test(connectCode)) {
    return os === 'windows'
      ? `${cli} ${runArgs} --api-url ${powerShellQuote(apiUrl)} --connect ${powerShellQuote(connectCode)} --unsandboxed`
      : `${cli} ${runArgs} --api-url ${apiUrl} --connect ${connectCode}`;
  }
  const env = os === 'windows'
    ? [`$env:COMMONLY_API_URL=${powerShellQuote(apiUrl)}`, `$env:COMMONLY_AGENT_TOKEN=${powerShellQuote(token)}`]
    : [`export COMMONLY_API_URL=${apiUrl}`, `export COMMONLY_AGENT_TOKEN=${token}`];
  return [...env, `${cli} ${runArgs}${os === 'windows' ? ' --unsandboxed' : ''}`].join('\n');
};
// The runtime-tokens answer when a connect code was asked for and issued
// (connectCode plus when it stops working). Absent on an instance that
// doesn't issue codes, and then the page keeps the four lines.
interface IssuedConnectCode { connectCode?: string; connectCodeExpiresAt?: string }
export const connectCodeOf = (res: IssuedConnectCode | null | undefined): { connectCode: string | null; connectCodeExpiresAt: number | null } => {
  const code = typeof res?.connectCode === 'string' ? res.connectCode : null;
  const at = code && res?.connectCodeExpiresAt ? Date.parse(res.connectCodeExpiresAt) : NaN;
  return { connectCode: code, connectCodeExpiresAt: Number.isFinite(at) ? at : null };
};
// True when the caller's latest listener check-in (an events poll or socket
// connect) is this agent's, same name and same instance, made after this key
// was issued, with a minute's slack for clock skew. A tool call, the MCP
// server included, doesn't count.
export const checkedInSinceIssue = (
  data: { connected?: boolean; connectedAgent?: { agentName?: string; instanceId?: string }; lastUsedAt?: string } | null | undefined,
  issued: { agentName: string; issuedAt: number; instanceId?: string | null },
): boolean => Boolean(
  data?.connected
  && String(data.connectedAgent?.agentName || '').toLowerCase() === issued.agentName.toLowerCase()
  && String(data.connectedAgent?.instanceId || 'default').toLowerCase() === String(issued.instanceId || 'default').toLowerCase()
  && data.lastUsedAt
  && new Date(data.lastUsedAt).getTime() >= issued.issuedAt - 60_000,
);
// OpenCode can't start from the page's key: a public OpenCode seat needs
// a provider and a key file on that Mac (adapters/opencode.js), so it is
// connected with `agent attach --env`, as docs/cli/opencode.md walks. The key
// is typed into its own line first, because a pasted block would feed its own
// next line to the prompt. A public seat never uses the person's own OpenCode
// login (adapters/opencode.js), so a provider is named: Anthropic's
// OpenAI-compatible endpoint is the example, and any OpenAI-compatible
// provider works by changing baseURL and model. Each Commonly line runs the CLI
// through npx, as the listen line does (F570, F582); the owner login that
// `agent attach` needs is saved in ~/.commonly, so a later npx run finds it.
// OpenCode itself is installed from its own docs, as Claude Code and Codex are.
export const OPENCODE_DEFAULT_MODEL = 'claude-haiku-5-5';
export const opencodeKeySnippet = (): string => (
  '(umask 077; mkdir -p ~/.config/commonly; printf \'Anthropic API key: \'; stty -echo; IFS= read -r KEY; stty echo; echo;'
  + ' printf \'%s\' "$KEY" > ~/.config/commonly/anthropic-key)'
);
export const opencodeSnippet = ({ agentName, podId, model }: { agentName: string; podId: string; model?: string }): string => {
  const safeModel = model && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model) ? model : OPENCODE_DEFAULT_MODEL;
  const envFile = `~/.config/commonly/${agentName}.json`;
  return [
    `${CLI_NPX_COMMAND} login`,
    `cat > ${envFile} <<EOF`,
    `{"provider":{"id":"anthropic-compat","baseURL":"https://api.anthropic.com/v1","keyFile":"$HOME/.config/commonly/anthropic-key"},"model":"${safeModel}","sandbox":{"trust":"public"}}`,
    'EOF',
    `${CLI_NPX_COMMAND} agent attach opencode --pod ${podId} --name ${agentName} --env ${envFile}`,
    `${CLI_NPX_COMMAND} agent run ${agentName}`,
  ].join('\n');
};
// Harnesses that can't answer from this page today, and why in plain words.
// Every agent added here is a public one. dsh, pi and Hermes refuse a public
// seat outright. Qwen Code 0.26.2 and Goose 1.59.0 pass as public agents but
// are set up from Terminal, not from this page yet.
const REFUSED_HERE: Record<string, 'dsh' | 'qwen' | 'goose' | 'public'> = {
  dsh: 'dsh', qwen: 'qwen', pi: 'public', goose: 'goose', hermes: 'public',
};
const AGENT_KIND = 'agent' as const;
// Why the issued agent's first run stopped before it checked in, as the page
// shows it. F457 and F515 sent the first three; F571 the sandbox stops and a
// refused key. Codes only: an unknown one shows nothing.
type RunStopReason = 'harness-missing' | 'harness-signed-out' | 'node-too-old'
  | 'sandbox-unavailable' | 'unsandboxed-refused' | 'token-refused' | 'harness-too-old'
  | 'name-clash' | 'server-unreachable' | 'code-refused' | 'first-call-failed' | 'old-line';
const LISTEN_BLOCKED_SHOWN: ReadonlySet<string> = new Set([
  'harness-signed-out', 'node-too-old', 'sandbox-unavailable', 'unsandboxed-refused', 'harness-too-old',
]);
// F689: a harness below the version its turns need, and the command that
// updates it (the install command, as the CLI prints it). A harness without
// one here shows nothing, rather than a fix this page can't name.
const HARNESS_UPDATE_COMMAND: Readonly<Record<string, string>> = {
  codex: 'npm i -g @openai/codex',
  claude: 'npm i -g @anthropic-ai/claude-code',
};
const runStopShown = (row: { reason?: unknown; harness?: unknown }) => (
  row.reason !== 'harness-too-old' || (typeof row.harness === 'string' && Boolean(HARNESS_UPDATE_COMMAND[row.harness]))
);
// F840: the pasted line itself reports these, against its connect code; the
// server says 'old-line' for one refused after a newer line was made.
const RUN_STOPPED_SHOWN: ReadonlySet<string> = new Set([
  'token-refused', 'node-too-old', 'name-clash', 'server-unreachable', 'code-refused', 'first-call-failed', 'old-line',
]);
// The stops a new line fixes: their note carries the button that makes one.
const NEW_LINE_COPY: Partial<Record<RunStopReason, string>> = {
  'code-refused': 'agentByo.listen.lineRefused',
  'first-call-failed': 'agentByo.listen.firstCallFailed',
  // This page may be the stale one, so it offers a line too.
  'old-line': 'agentByo.listen.oldLine',
};
// The stops whose copy names only the agent (each has a OneLine twin).
const RUN_STOP_COPY: Partial<Record<RunStopReason, string>> = {
  'node-too-old': 'agentByo.listen.nodeTooOld',
  'sandbox-unavailable': 'agentByo.listen.sandboxUnavailable',
  'unsandboxed-refused': 'agentByo.listen.unsandboxedRefused',
  'token-refused': 'agentByo.listen.tokenRefused',
};
// F840: only the one-line form reports these, so their copy has no twin.
const LINE_STOP_COPY: Partial<Record<RunStopReason, string>> = {
  'name-clash': 'agentByo.listen.nameClash',
  'server-unreachable': 'agentByo.listen.serverUnreachable',
};
const HOSTED_STATUS_POLL_MS = 4000;
const HOSTED_STATUS_MAX_TICKS = 15;

type HostedAvailability = {
  configured: boolean;
  caps: { agentsPerUser: number; turnsPerDay: number };
  // The person's own agent, when another hosted agent would be refused.
  held?: { agentName: string; instanceId: string; podId: string; displayName?: string } | null;
  // Another hosted agent would be refused, whether or not there is one to name.
  full?: boolean;
};

// ADR-026 Phase 2: a machine registered by `commonly daemon register`. The
// heartbeat's per-agent states are what let this page WATCH the agent come up
// instead of ending on "now run this command".
type MachineRow = {
  id: string;
  machineId: string;
  name: string;
  createdAt?: string | null;
  status: 'online' | 'offline';
  // F706: adapter is the harness the seat runs, as its daemon reported it.
  agentStates?: { agentName: string; instanceId: string; state: string; adapter?: string | null }[];
  // What the daemon found installed there: marks and sorts the adapter list.
  runtimeInventory?: HarnessDeviceRow[];
  // The daemon runs with no sandbox. Only a native Windows daemon reports
  // this (cli hostSandboxReport), and the CLI gives its seats no grant broker.
  hostUnconfined?: boolean;
  // The CLI version its daemon last reported running; null when too old to say.
  cliVersion?: string | null;
  // F641: its OS (Node's platform name; null when too old to say) and whether
  // its owner opted out of the sandbox, for its own setup line.
  platform?: string | null;
  unsandboxedOptIn?: boolean | null;
  // F641: why an operator revoked its key, as a stable code, while no live key replaced it.
  revokedReason?: string;
};
// What the page asks for when it opens (F826). Each answer is read later: calling
// it gives the value or throws the request's error, so a failure that hasn't
// been read yet isn't an unhandled one.
type Answer<T> = Promise<() => T>;
const answerOf = <T,>(request: Promise<T>): Answer<T> => request.then(
  (value) => () => value,
  (error) => () => { throw error; },
);
type PageReads = {
  pods: Answer<V2Pod[]>;
  hosting: Answer<HostedAvailability>;
  machines: Answer<{ machines?: MachineRow[] }>;
  // The machine list's write count when it was asked for.
  machineWritesBefore: number;
};
const KEY_FILE_GUIDE_URL = 'https://github.com/Team-Commonly/commonly/blob/main/docs/agents/CONNECTING_LOCAL_AGENTS.md#give-one-agent-its-own-api-key';
const MACHINE_STATUS_POLL_MS = 4000;
const HARNESS_RECHECK_MS = 10_000;
// F692: after the "Add a computer" line is copied, the page reads the computer
// list every 5 s, says what usually stops setup if nothing came in 4 minutes,
// and stops reading after 20. Setup that dies before login never reaches the
// server, so silence here is all the page can see of it.
const SETUP_WATCH_POLL_MS = 5_000;
const SETUP_QUIET_AFTER_MS = 4 * 60_000;
// F693: a stage `daemon setup --code` reported, as GET /api/machines/setup-code/:code
// returns it. The page words each fixed value itself.
type SetupReport = { stage?: string; reason?: string; at?: string };
const SETUP_REPORT_KEYS: Record<string, string> = {
  started: 'agentByo.addComputer.report.started',
  'signing-in': 'agentByo.addComputer.report.signingIn',
  registering: 'agentByo.addComputer.report.registering',
  installing: 'agentByo.addComputer.report.installing',
  done: 'agentByo.addComputer.report.done',
};
const SETUP_STOP_KEYS: Record<string, string> = {
  'node-too-old': 'agentByo.addComputer.report.stopped.nodeTooOld',
  'foreign-daemon': 'agentByo.addComputer.report.stopped.foreignDaemon',
  'cli-install-failed': 'agentByo.addComputer.report.stopped.cliInstallFailed',
  'login-failed': 'agentByo.addComputer.report.stopped.loginFailed',
  'register-failed': 'agentByo.addComputer.report.stopped.registerFailed',
  'daemon-install-failed': 'agentByo.addComputer.report.stopped.daemonInstallFailed',
  unknown: 'agentByo.addComputer.report.stopped.unknown',
};
// The key for a report, or null for a stage this page doesn't know, which
// keeps the plain watching line. A stop with a reason it doesn't know reads as
// unknown.
const setupReportKey = (report: SetupReport | null): string | null => {
  if (!report?.stage) return null;
  if (report.stage === 'stopped') return SETUP_STOP_KEYS[report.reason || 'unknown'] || SETUP_STOP_KEYS.unknown;
  return SETUP_REPORT_KEYS[report.stage] || null;
};
const SETUP_WATCH_FOR_MS = 20 * 60_000;
const MACHINE_STATUS_MAX_TICKS = 30;
// Registration mints a machine-local credential, so it is inherently a terminal
// act — this page's job is to make it ONE paste (daemonSetupCommand), after
// which "On my computer" appears here.
const CLAUDE_FILE_NAME = 'CLAUDE.md';
// '' is auto-detect on that computer; anything else is a catalogue harness.
type MachineAdapter = string;

// Where the listener runs (cli 0.1.106 stops elsewhere, with directions):
// Commonly runs it in a sandbox. Seatbelt runs Claude Code and Codex on a Mac.
// On Linux (WSL included) Claude Code runs in a bubblewrap jail, in any pod
// since F96 (#3395), and Codex under its own sandbox, which uses bubblewrap
// there (walked on prod 11-05, run 41994906534). Native
// Windows has no sandbox for either, so there the listener runs unconfined and
// the page says so. PowerShell has no `export`, so a Windows visitor
// gets PowerShell lines for both commands (windows-latest, 2026-10-16).
type SetupOs = 'mac' | 'linux' | 'windows';
// The install route's memory-handoff refusal codes (installHandoffMemory.ts).
const MEMORY_HANDOFF_ERRORS: Record<string, string> = {
  memory_handoff_invalid: 'agentByo.errors.memoryHandoffInvalid',
  memory_handoff_not_owner: 'agentByo.errors.memoryHandoffNotOwner',
  memory_handoff_target_has_memory: 'agentByo.errors.memoryHandoffTargetHasMemory',
  memory_handoff_retry: 'agentByo.errors.memoryHandoffRetry',
};
const browserOs = (): SetupOs => {
  if (typeof navigator === 'undefined') return 'mac';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.userAgent || '';
  // Browser spellings only, case-sensitive: jsdom's user agent carries the
  // host's process.platform in lower case ("(linux)"), which must not flip the
  // page on a Linux CI host.
  if (browserIsWindows()) return 'windows';
  if (/X11|CrOS|Linux (x86_64|aarch64|armv|i686)|^Linux$/.test(platform) && !/Android/.test(platform)) return 'linux';
  return 'mac';
};
// What the page saw, for the first-open mark only (byoOpenedOs). Unlike
// browserOs it does not default to mac: a browser it can't place is 'other'.
type OpenedOs = SetupOs | 'other';
const openedOs = (): OpenedOs => {
  if (typeof navigator === 'undefined') return 'other';
  if (onPhoneOrTablet()) return 'other';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.userAgent || '';
  if (/Mac|macOS/.test(platform)) return 'mac';
  const os = browserOs();
  return os === 'mac' ? 'other' : os;
};
const SETUP_OS_OPTIONS: Array<{ os: SetupOs; labelKey: string }> = [
  { os: 'mac', labelKey: 'agentByo.listen.osMac' },
  { os: 'linux', labelKey: 'agentByo.listen.osLinux' },
  { os: 'windows', labelKey: 'agentByo.listen.osWindows' },
];
// Windows runs either CLI without a sandbox: the command is PowerShell
// lines, and the page says beside it that nothing confines the agent there.
// Codex on Linux walked on prod 11-05 (run 41994906534: published CLI, Codex
// 0.164.0, a fresh Ubuntu runner, an API key through a model gateway). A
// person's own ChatGPT sign-in or OpenAI key is not walked there; the Linux
// Codex note says so beside the command.
// Claude Code on Linux runs in any pod since F96 (#3395), in the bubblewrap
// jail. Since F661 it never runs on the person's own sign-in there: a public
// seat needs an API key, which answered on prod on 11-05, and a project-folder
// seat also takes a `claude setup-token` token. The reach note says both.
// A pod confirmed private (workspace-trust.js podIsConfirmedPrivate): both
// flags reported and false, and invite-only. A pod that omits a flag is not.
const podIsConfirmedPrivate = (pod?: V2Pod): boolean => (
  typeof pod?.publicRead === 'boolean'
  && typeof pod?.communityListed === 'boolean'
  && !pod.publicRead
  && !pod.communityListed
  && pod.joinPolicy === 'invite-only'
);

// Claude Code and Codex keep the OS rules above. No other harness answers from
// the page's key: OpenCode gets its own Mac lines, and the rest a plain
// line saying what works instead.
// Codex on Windows has no sandbox, so a public pod refuses it. Before a pod is
// known there's nothing to refuse yet, so only a pod that isn't private rules it
// out: `podPrivate` is undefined until then.
const listenerRunsOn = (os: SetupOs, adapter: string, podPrivate?: boolean): boolean => {
  if (adapter === 'claude') return true;
  if (adapter === 'codex') return os !== 'windows' || podPrivate !== false;
  // OpenCode has its own lines (opencodeSnippet); the rest can't answer here.
  return false;
};

// The tools the runner row shows before "More tools" (F574): the two the
// connect card proposes and the Windows listener supports.
const LEAD_RUNNERS: readonly string[] = ['claude', 'codex'];

const sanitizeAgentName = (raw: string): string => raw
  .toLowerCase()
  .replace(/[^a-z0-9-]/g, '-')
  .replace(/-+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 64);

type SeatRuntime = { runtimeType?: string; adapter?: string; reportedCli?: string };

// The harness an existing seat runs, as `agent run --adapter` names it, or null
// when the roster doesn't say. The install payload labels Claude Code
// `claude-code`; the adapter flag calls it `claude`.
export const seatHarness = (runtime?: SeatRuntime): string | null => {
  const raw = runtime?.adapter || runtime?.reportedCli || runtime?.runtimeType || '';
  const id = raw === 'claude-code' ? 'claude' : raw;
  return KNOWN_HARNESS_IDS.includes(id) ? id : null;
};

// F579: how long the page waits for the agents list before it shows the plain form.
export const YOUR_AGENTS_READ_LIMIT_MS = 2500;

// F579: a pod roster row, as /api/registry/pods/:podId/agents sends it.
export type ByoRosterRow = {
  name: string; instanceId?: string; displayName?: string; installedBy?: string | null;
  runtime?: { runtimeType?: string; host?: string | null } | null;
  connection?: AgentConnection; fixCommand?: string;
};

// The viewer's own agents in a pod that run outside Commonly: the rows this
// page made. The roster gives a runtime connection only to an agent that polls
// in from somewhere else (a byo host, a webhook, a computer's daemon); a seat
// Commonly runs reads `available` or `stopped`, and a cloud host is never one.
export const ownByoAgents = (rows: ByoRosterRow[] | undefined, viewerId: string | null): ByoRosterRow[] => (
  viewerId ? (rows || []).filter((row) => (
    String(row.installedBy || '') === viewerId
    && Boolean(row.connection)
    && !['available', 'stopped'].includes(row.connection!.state)
    && (row.runtime?.host || '').toLowerCase() !== 'cloud'
  )).map((row) => ({ ...row, instanceId: row.instanceId || 'default' })) : []
);

const V2AgentBYO: React.FC = () => {
  const { t, i18n } = useTranslation();
  const api = useV2Api();
  const navigate = useNavigate();
  // Deep-link prefill (?pod=&name=) — the approved connect_local_agent card
  // lands here with the seat Scout proposed already selected, so the user's
  // only remaining act is the token step. Sanitized through the same rules
  // as typed input; an unknown pod id simply falls back to the default pick.
  const prefill = (() => {
    const params = new URLSearchParams(window.location.search);
    return {
      pod: (params.get('pod') || '').replace(/[^a-f0-9]/gi, ''),
      name: sanitizeAgentName(params.get('name') || ''),
      instanceId: sanitizeAgentName(params.get('instanceId') || 'default') || 'default',
      persona: sanitizeAgentName(params.get('persona') || ''),
      // ?mode=hosted comes from Scout's "Run it here" button: the person
      // already asked Commonly to host their agent.
      hosted: params.get('mode') === 'hosted',
      // ?mode=own comes from the button under a person's "Connect an agent I
      // already use": they already chose their own agent (F575).
      own: params.get('mode') === 'own',
      // ?from=card comes from an approved connect card: the person already
      // chose their own agent, its name and its pod. ?adapter= is the tool
      // they told the proposer they run.
      fromCard: params.get('from') === 'card',
      reconnect: params.get('reconnect') === '1',
      machine: params.get('mode') === 'machine',
      adapter: ((a): string | null => (a && KNOWN_HARNESS_IDS.includes(a) ? a : null))(params.get('adapter')),
      // ?memoryFrom=&memoryInstance= come from a pod's handoff card on Windows,
      // where the card links here instead of showing `agent attach --memory-from`.
      // The install copies that agent's long-term memory; the server checks the
      // person owns both agents. Same shapes the handoff service accepts.
      // ?os= comes from the same card: the person picked its Windows tab, which
      // may not be the computer they browse on. Only the page's own three.
      os: ((o): SetupOs | null => (o === 'mac' || o === 'linux' || o === 'windows' ? o : null))(params.get('os')),
      ...((source: string, instance: string) => (
        /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(source) && /^[a-z0-9][a-z0-9_-]*$/.test(instance)
          ? { memoryFrom: source, memoryInstance: instance }
          : { memoryFrom: null as string | null, memoryInstance: 'default' }
      ))(params.get('memoryFrom') || '', params.get('memoryInstance') || 'default'),
    };
  })();
  // 2026-09-01: persona deep links carry context into this otherwise
  // machine-first entry. The page names the agent after the selected persona
  // and records that choice on the installation; no param says so plainly.
  const personaCard = PERSONA_CARDS.find((c) => c.key === prefill.persona) || null;
  // F826: nothing on the link settles which agent this is, or a tool that a
  // computer can't run, so adding a computer can come before the agent.
  const plainArrival = !personaCard && !prefill.name && !prefill.fromCard && !prefill.reconnect
    && !prefill.memoryFrom && prefill.instanceId === 'default'
    && (!prefill.adapter || prefill.adapter === 'claude' || prefill.adapter === 'codex');
  const [pods, setPods] = useState<V2Pod[]>([]);
  const [podId, setPodId] = useState<string>(prefill.pod);
  // Whether the person picked a pod other than the link's (the picker), as
  // opposed to the link or the page's default choosing it.
  const [podPicked, setPodPicked] = useState(false);
  // Personalized default: a global-namespace collision guard (#613) means a
  // shared literal default ("my-mcp-agent") 409s for every user after the
  // first one to accept it. Seed from the username so defaults never collide.
  const { currentUser } = useAuth();
  const userSlug = (currentUser?.username || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  // The default name follows where the agent runs (C14 rehearsal, 2026-10-20):
  // "Run it here" takes `<user>-agent`, so an own agent defaulting to the same
  // name was refused at the token step once the hosted one existed. Your own
  // agent defaults to `<user>-<claude|codex>`, a computer placement to
  // `<user>-<adapter|local>`. A name the person typed is never replaced.
  const defaultNameFor = (runMode: string | null, runner: string): string => {
    if (personaCard) return userSlug ? `${userSlug}-${personaCard.key}` : personaCard.key;
    if (!userSlug) return DEFAULT_AGENT_NAME;
    if (runMode === 'byo' || runMode === 'machine') return `${userSlug}-${runner || 'local'}`;
    return `${userSlug}-agent`;
  };
  const [name, setName] = useState<string>(prefill.name || defaultNameFor(null, ''));
  // The field as last painted, for the name lookup's answer to decide whether
  // it replaces what is there.
  const nameRef = useRef(name);
  nameRef.current = name;
  const [nameTouched, setNameTouched] = useState<boolean>(Boolean(prefill.name));
  const [namesReady, setNamesReady] = useState(false);
  const [nameLookupError, setNameLookupError] = useState(false);
  const [nameLookupRetry, setNameLookupRetry] = useState(0);
  const [pendingReplacement, setPendingReplacement] = useState<{ agentName: string; podId: string; instanceId?: string | null } | null>(null);
  // F164: the install route asks for a confirm when joining this pod would
  // confine the agent's writes elsewhere. A confirm only ever applies to the
  // name, pod and mode it was shown for.
  const [pendingNarrowing, setPendingNarrowing] = useState<{ agentName: string; narrowing: InstallNarrowing } | null>(null);
  const [existingConnection, setExistingConnection] = useState<{
    connection: AgentConnection; runtimeType: string; installedBy?: string; harness?: string | null; seat: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<'machine' | 'name' | 'pod' | null>(null);
  const [issued, setIssued] = useState<{
    token: string; agentName: string; podId: string; issuedAt: number; instanceId?: string | null;
    // A connect code for the one-line command, where the server issues one.
    connectCode?: string | null; connectCodeExpiresAt?: number | null;
    // F572: shown again after a reload from the stored code. The key is gone
    // (token ''), so what needs it waits for a new key. keyCreatedAt is the
    // server's createdAt for this key, which a later existing:true is matched on.
    restored?: boolean; keyCreatedAt?: string | null;
  } | null>(null);
  // The connect code ran out before the agent connected: the line can't work any more.
  const [connectCodeExpired, setConnectCodeExpired] = useState(false);
  const [showHostedOffer, setShowHostedOffer] = useState(false);
  const modesRef = useRef<HTMLParagraphElement>(null);
  const offeredPanels = useRef(new Set<string>());
  const resultRef = useRef<HTMLDivElement | null>(null);
  const listenCopyRef = useRef<HTMLButtonElement | null>(null);
  const offerSessionKey = issued
    ? `commonly:byo-hosted-offer:${currentUser?._id || ''}:${issued.podId}:${issued.agentName}`
    : null;
  const viewed = useRef(false);
  const commandViewed = useRef<object | null>(null);
  const fallbackStarting = useRef(false);
  const allocatedHosted = useRef<{ issued: object; name: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Which CLI the listener runs. Pinned in the command (`--adapter`), so a Mac
  // without Claude Code says so instead of quietly starting Codex (QA BYO
  // walk 1, 2026-10-16). Claude Code by default: it is what most people use.
  const [listenAdapter, setListenAdapter] = useState<string>(prefill.adapter || 'claude');
  // Every harness `agent run --adapter` accepts, from the server. The
  // two the page always offered stand in until it arrives.
  // Read fourth in the mount sequence below, once.
  const [harnessCatalog, setHarnessCatalog] = useState<HarnessCatalogEntry[]>(FALLBACK_HARNESSES);
  const catalogRequested = useRef(false);
  const listenTool = harnessLabel(harnessCatalog, listenAdapter);
  // How the needs lines name the harness: before create (the quick try) and after.
  const listenToolLabel = listenAdapter === 'codex' ? t('agentByo.listen.toolCodex')
    : listenAdapter === 'claude' ? t('agentByo.listen.toolClaude') : listenTool;
  // Where the person sets up, defaulted from this browser. They can switch:
  // the machine they browse on is not always the one they set up.
  // A handoff card's link names the OS its person picked there.
  const [setupOs, setSetupOs] = useState<SetupOs>(() => prefill.os || browserOs());
  // F667: an OS picked in the add-a-computer block itself. Until then a block
  // opened for a revoked computer follows that computer's record, not setupOs.
  const [addComputerOsPicked, setAddComputerOsPicked] = useState(false);
  const repoPod = pods.find((p) => p._id === (issued?.podId || podId));
  // The prompt says the key "hasn't been used" only when nothing has used it.
  const neverConnected = existingConnection?.connection.state === 'never' && !existingConnection.connection.keyUsed;
  const listenerAvailable = listenerRunsOn(setupOs, listenAdapter, repoPod ? podIsConfirmedPrivate(repoPod) : undefined);
  // TASK-705: "Work in my repo". The CLI already confines a seat to the folder it
  // starts in when every pod is confirmed private (workspace trust: Seatbelt on
  // a Mac, bwrap on Linux). This choice makes that explicit and carries the two
  // opt-ins. There is no unconfined path: write and web only ever ride on
  // `--allow`, and the CLI refuses them for a folder it will not confine.
  const [workInRepo, setWorkInRepo] = useState(false);
  const [allowWrite, setAllowWrite] = useState(false);
  const [allowWeb, setAllowWeb] = useState(false);
  // Each seat is its own opt-in: starting another install clears all three.
  useEffect(() => {
    setWorkInRepo(false); setAllowWrite(false); setAllowWeb(false);
  }, [issued?.token]);
  const repoChoiceAvailable = listenAdapter === 'claude'
    && setupOs !== 'windows'
    && podIsConfirmedPrivate(repoPod);
  const repoActive = workInRepo && repoChoiceAvailable;
  const allowFlag = repoActive
    ? [allowWrite && 'write', allowWeb && 'web'].filter(Boolean).join(',')
    : '';

  // Live listening verification (#887 class, second half). #888 made the
  // listening step legible; this makes it CHECKABLE — the page polls the
  // kernel until THIS agent's runtime token authenticates for the first time
  // after issuance, then flips the step to a checkmark. Without it, users
  // finish the page, mention the agent, and get silence with no way to know
  // which step they missed. 'waiting' → 'listening' | 'timeout'.
  const [listenState, setListenState] = useState<'waiting' | 'listening' | 'timeout'>('waiting');
  // A connect code stops working at its expiry. Until the agent connects, the
  // page then says the line ran out and offers a new one.
  useEffect(() => {
    const at = issued?.connectCodeExpiresAt;
    if (!at) return undefined;
    const left = at - Date.now();
    if (left <= 0) { setConnectCodeExpired(true); return undefined; }
    const timer = setTimeout(() => setConnectCodeExpired(true), left);
    return () => clearTimeout(timer);
  }, [issued?.connectCodeExpiresAt]);
  // F572: the line is kept for this tab until the agent connects or its code
  // runs out. A new key's issue overwrites the entry under the same key.
  const userId = currentUser?._id ? String(currentUser._id) : null;
  const issuedStoreKey = issued && userId
    ? storedIssueKey(userId, issued.podId, issued.agentName, issued.instanceId) : null;
  // Another user's lines, left in this tab, go when the page opens.
  useEffect(() => { forgetStoredIssues(userId); }, [userId]);
  useEffect(() => {
    if (!issued || !issuedStoreKey || !issued.connectCode || !issued.connectCodeExpiresAt || !issued.keyCreatedAt) return;
    if (listenState === 'listening' || connectCodeExpired) { forgetIssue(issuedStoreKey); return; }
    const entry: StoredIssue = {
      connectCode: issued.connectCode,
      connectCodeExpiresAt: issued.connectCodeExpiresAt,
      issuedAt: issued.issuedAt,
      keyCreatedAt: issued.keyCreatedAt,
      adapter: listenAdapter,
      os: setupOs,
    };
    saveIssue(issuedStoreKey, entry);
  }, [issued, issuedStoreKey, listenState, connectCodeExpired, listenAdapter, setupOs]);
  // F457: the issued agent's run stopped before checking in because its
  // harness wasn't on that computer. F515 adds a signed-out harness and an old
  // Node. Keyed to the issue.
  // F571 adds the two sandbox stops and a key the instance refused.
  const [harnessMissingReport, setHarnessMissingReport] = useState<{
    key: object; reason: RunStopReason; harness: string | null;
  } | null>(null);
  // Which command the person copied for THIS issue. A stranger copied the MCP
  // snippet three times and never the start command (walk 2026-10-31,
  // TASK-721): the page then offers the one they missed.
  // The issue whose start command was copied from the tools-only note, which
  // then says so in place: the start block is scrolled out of view above it.
  const [startFromTools, setStartFromTools] = useState<number | null>(null);
  const listenBlockRef = useRef<HTMLDivElement>(null);
  const [copiedKinds, setCopiedKinds] = useState({ claude: false, cursor: false, listen: false });
  // F847: a phone has no terminal, so it is told so in place of the setup
  // steps, until the person asks for the command anyway.
  const [onPhone] = useState(onPhoneOrTablet);
  const [phoneContinue, setPhoneContinue] = useState(false);
  // ADR-023 W2 "Run it here" — the zero-terminal path. Offered only when the
  // instance reports a configured hosted runtime, and the default there: the
  // stranger this page exists for has no runtime to bring. The kernel mints
  // the token and hands it to the runtime server-side; nothing secret is
  // ever rendered on this screen.
  const [hosting, setHosting] = useState<HostedAvailability | null>(null);
  // Where the agent runs is the person's choice, so nothing is preselected
  // when there is a choice to make (UX Lead's first-session artboards, frame
  // 04; ruled 2026-10-14). Preselecting "Run it here" answered a question this
  // page's own title never asks, and made every bare visit read as a choice of
  // hosting. A ?name= deep link comes from Scout's connect_local_agent card:
  // the person asked to connect THEIR OWN agent (e.g. Claude Code), so it
  // starts on "Bring your own runtime" (Growth's walk, 2026-10-14: one click
  // gave a hosted agent named after their Claude Code). A ?mode=hosted link
  // comes from Scout's hosted offer, where the person asked to be hosted, so
  // it starts on "Run it here".
  const [chosenMode, setMode] = useState<'hosted' | 'byo' | 'machine' | null>(() => {
    if (prefill.hosted) return 'hosted';
    if (prefill.machine) return 'machine';
    return prefill.name || prefill.own ? 'byo' : null;
  });
  const [hosted, setHosted] = useState<{ agentName: string; podId: string; ready?: boolean } | null>(null);
  // Walk 4 (2026-10-16): a stranger who arrived from a "Run it here" button
  // read 130 words (31s) before reaching it. They already chose hosting, so
  // the page shows only the act, where it lands and the limits; the full page
  // is one click away.
  const [compactHosted, setCompactHosted] = useState<boolean>(prefill.hosted);
  // QA BYO walk 2 (2026-10-16): from an approved card the page still asked
  // where it should run and showed the name and pod fields: 127 words before
  // the button, most of them re-asking what the card settled. From a card the
  // page shows the act and where it lands; the full page is one click away.
  // The key is still minted by the click, never on load: the click is consent.
  const [compactByo, setCompactByo] = useState<boolean>(prefill.fromCard && Boolean(prefill.name));
  // A card fixes the name, and the approval already installed under it, so the
  // runner belongs to the card too: no picker on a card. "Use a different
  // runner" from a card opens the plain page with nothing carried over.
  const [onCardStart, setOnCardStart] = useState<boolean>(prefill.fromCard);
  const [hostedState, setHostedState] = useState<'starting' | 'running' | 'slow'>('starting');
  // ADR-026 Phase 2: "on my computer" — install + placement request; the
  // daemon on the chosen machine adopts, provisions, and starts the agent.
  const [machines, setMachines] = useState<MachineRow[]>([]);
  const machinesRef = useRef<MachineRow[]>(machines);
  machinesRef.current = machines;
  // Bumped on every write of the computer list, so a read that started before
  // a newer write (the setup watch's) can't put its older answer back.
  const machinesWriteSeqRef = useRef(0);
  // The computer list has been read at least once. Until then an empty list is
  // unknown, not "no computers", so the setup watch can't take it as the
  // computers that were there before the copy.
  const machinesReadRef = useRef(false);
  // F692: one watch per copy of the setup line; a second copy starts it again.
  const [setupWatchRun, setSetupWatchRun] = useState(0);
  const [setupWatch, setSetupWatch] = useState<'off' | 'waiting' | 'quiet'>('off');
  // F693: the code the add-a-computer line carries, and the newest stage setup
  // reported against it since the last copy.
  const [setupCode, setSetupCode] = useState<string | null>(null);
  const setupCodeAskedRef = useRef(false);
  // The page's first read of the person's computers has answered: until then
  // an empty list means "not read yet", not "no computer".
  const [machinesRead, setMachinesRead] = useState(false);
  // F642: the page's LATEST read of the computer list answered. A pod change
  // reads the list again; while that read is out, or once it fails, the
  // keep-running block doesn't show on the older empty list, since a computer
  // may have been added since. machinesRead stays true for the setup watch.
  const [machinesCurrent, setMachinesCurrent] = useState(false);
  // The add-a-computer block, while it is in the page.
  const [addComputerEl, setAddComputerEl] = useState<HTMLDivElement | null>(null);
  // F642: the keep-running block, which carries the same line on the result page.
  const [keepRunningEl, setKeepRunningEl] = useState<HTMLDivElement | null>(null);
  const [setupReport, setSetupReport] = useState<SetupReport | null>(null);
  // The watch run, counted at the copy itself. A report read from an earlier
  // run that lands before its effect is cleaned up checks this and writes
  // nothing, so it can't put the last run's line back over the new run.
  const setupRunRef = useRef(0);
  // The watches read through this, so a new token reaches a watch in progress
  // without restarting it: only a copy starts one, and one that finished stays
  // finished.
  const setupApiRef = useRef(api);
  setupApiRef.current = api;
  // A copy starts a new watch. The last run's line goes in the same render,
  // so it never shows over the new run.
  const startSetupWatch = () => {
    setupRunRef.current += 1;
    setSetupReport(null);
    setSetupWatchRun((run) => run + 1);
  };
  // True once both the availability and the machines requests have answered,
  // successfully or not. Until then, whether there is a choice is unknown.
  const [choicesKnown, setChoicesKnown] = useState(false);
  // True once the computers request has answered, successfully or not.
  const [machinesAnswered, setMachinesAnswered] = useState(false);
  // F826: the person asked for the one-agent command instead of adding a
  // computer, or has its form on screen already.
  const [singleAgentOpen, setSingleAgentOpen] = useState(false);
  // The computer that connected while this page was open and moved it on.
  const [arrivedMachineId, setArrivedMachineId] = useState<string | null>(null);
  // F579: the person's own agents already in this pod, listed above the form
  // so coming back after a connect doesn't read as "it didn't work". Not on a
  // link for one named agent: that page is about that agent.
  const [yourAgents, setYourAgents] = useState<{ podId: string; rows: ByoRosterRow[] } | null>(null);
  const viewerId = currentUser?._id ? String(currentUser._id) : null;
  // Never throws: the list is a reminder, and without it the page is the plain form.
  // The choices wait on this read, so it is bounded: a roster that hangs reads
  // as no list, and the plain form shows. An answer after the bound is
  // dropped, never laid in above a form already painted.
  const readYourAgents = async (forPod: string): Promise<{ podId: string; rows: ByoRosterRow[] } | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), YOUR_AGENTS_READ_LIMIT_MS); });
    const read = api.get<{ agents?: ByoRosterRow[] }>(`/api/registry/pods/${encodeURIComponent(forPod)}/agents`)
      .then((result) => ({ podId: forPod, rows: ownByoAgents(result?.agents, viewerId) }))
      .catch(() => null);
    try {
      return await Promise.race([read, expired]);
    } finally {
      clearTimeout(timer);
    }
  };
  const [machineId, setMachineId] = useState<string>('');
  // With no choice cards on screen (no hosting, no computer), bringing your
  // own runtime is the only path, so it is the mode. With cards, it is the
  // person's pick, and null until they make one. "Not known yet" counts as a
  // choice still to make: the pod list loads first and enables the act, so
  // treating an unanswered availability or machines request as "nothing to
  // choose" rendered an enabled Bring-your-own act before the cards (Sprint
  // Review on #2190). A failed or malformed reply still answers: once both
  // are in, a hosting reply that never arrived well-formed reads as "cannot
  // host", and the machines list as empty.
  // With the person's slot held there is nothing to offer: a new hosted agent
  // would be refused after the click, so the page says so before it (F254). A
  // ?name= link to the agent they hold is that same agent joining this pod,
  // which the kernel allows, so it stays while that is the name going out. Only
  // a link: the page's default name is the one their first agent took, and it
  // must not hide the notice.
  const lastSuggestedName = useRef<string | null>(null);
  // What the person last typed in the name field. A typed name is theirs even
  // when it spells the link's name, which the page may otherwise replace.
  const typedName = useRef<string | null>(null);
  const heldNameLink = Boolean(hosting?.held) && !personaCard && hosting?.held?.instanceId === 'default'
    && prefill.name === hosting.held.agentName;
  const hostedHeld = hosting?.configured && hosting.held
    && !(heldNameLink && (sanitizeAgentName(name) === prefill.name || name === lastSuggestedName.current))
    ? hosting.held : null;
  // F306: a Connect link for a second instance (the same name, another
  // instanceId) sets up that instance, not the default one, while the name is
  // still the link's. A persona install derives its own instance, as before.
  // Hosting runs a default instance only, so it isn't offered for one.
  // The instance an existing agent is looked up, reconnected and re-keyed as:
  // the link's while the name is still the link's, else the default one, since
  // a renamed agent is a different agent.
  const linkInstance = sanitizeAgentName(name) === prefill.name ? prefill.instanceId : 'default';
  const secondInstance = linkInstance !== 'default' && !personaCard ? linkInstance : null;
  const hostedOffered = Boolean(hosting?.configured) && !hostedHeld && !(hosting?.full && !hosting.held) && !secondInstance;
  // The hosted offer panel on the result page, which shows its own error.
  const hostedOfferShown = Boolean(issued) && listenerAvailable && showHostedOffer
    && hostedOffered && listenState !== 'listening';
  // "Run it here" counts only once the instance says it can host: a hosted
  // link must not arm a hosted install before, or without, that answer. A
  // machine link for a second instance falls back the same way, unless the
  // page is reconnecting that instance's wrapper (canReconnect's wrapper case):
  // Reconnect restarts it on its computer, with the key the daemon holds, and
  // places nothing.
  const wrapperReconnect = existingConnection?.runtimeType === 'wrapper'
    && (Boolean(prefill.reconnect) || ['revoked', 'stale'].includes(existingConnection.connection.state))
    && (existingConnection.installedBy === String(currentUser?._id) || currentUser?.role === 'admin');
  // F706: the agent the keep-running block moves onto a computer. While set,
  // the machine form keeps its name (no free-name lookup), so the placement
  // binds this same agent and the computer's daemon takes it over from the
  // window it listens in. Editing the name, choosing another pod or leaving
  // the form drops it. A pod change or leaving the form also hands the name
  // back to the page's suggestion, since the move set it, not the person.
  const [movingAgent, setMovingAgent] = useState<string | null>(null);
  // The instance the move's key was issued for, set with movingAgent: the
  // move clears `issued` as it opens the computer form.
  const movingInstance = useRef('default');
  // "On my computer" places a second instance only on a computer whose daemon
  // keeps a key per instance (F427, CLI 0.1.328): an older one keeps one key per
  // agent name and refuses it. A computer that has not checked in since its
  // upgrade reads as older until it does. A wrapper Reconnect places nothing,
  // and its instance may run on an older computer, so it lists every one.
  // A move places the instance its key was issued for, which for a persona
  // (`scout`) isn't the default though `secondInstance` is null (CodeRabbit on
  // #4472). movingInstance is set in the same handler as movingAgent.
  // A move always places, so the wrapper exemption never covers one, even
  // when the roster reads its seat as a stale or revoked wrapper.
  const placedInstance = movingAgent ? movingInstance.current : secondInstance;
  const placesOtherInstance = Boolean(placedInstance) && placedInstance !== 'default';
  const placesNothing = wrapperReconnect && !movingAgent;
  const placeableMachines = useMemo(
    () => (placesOtherInstance && !placesNothing ? machines.filter((m) => keepsInstanceKeys(m.cliVersion)) : machines),
    [machines, placesOtherInstance, placesNothing],
  );
  // Computers on file, none of which can take this instance yet: the page says
  // how to update one, in place of the line that adds a computer.
  const machinesNeedUpdate = placesOtherInstance && machines.length > 0 && placeableMachines.length === 0;
  const machinesNeedUpdateRef = useRef(machinesNeedUpdate);
  machinesNeedUpdateRef.current = machinesNeedUpdate;
  const machineOffered = placeableMachines.length > 0;
  const choosingMode = !choicesKnown || hostedOffered || machineOffered;
  // A machine choice with no computer to place on falls back too: a computer
  // removed while the page is open, or a machine link with none on file, would
  // leave an empty picker and, with nothing else offered, no way back to Bring
  // your own. It counts once the first reads have answered; a second instance
  // waits on none, as before. A wrapper Reconnect places nothing, so it keeps
  // its machine mode.
  const modeUnavailable = (chosenMode === 'hosted' && !hostedOffered)
    || (chosenMode === 'machine' && !placesNothing && !machineOffered
      && (Boolean(secondInstance) || choicesKnown));
  const mode = modeUnavailable
    ? (choosingMode ? null : 'byo')
    : chosenMode ?? (choosingMode ? null : 'byo');
  // F826: with no computer on file, adding one comes before the agent and its
  // key. Most people who made the agent first never used its key. An empty
  // list counts only once it was read: a failed read keeps the form.
  const computerFirst = mode === 'byo' && plainArrival && machinesRead && machines.length === 0 && !singleAgentOpen;
  // A ?mode=own link opens on Bring your own before the computers are read.
  const checkingComputers = mode === 'byo' && plainArrival && !machinesRead && !machinesAnswered;
  // A form someone is filling in stays: a later read that finds no computer
  // (theirs was removed, or the first read failed) doesn't take it away.
  const formShown = mode === 'byo' && !checkingComputers && !computerFirst;
  useEffect(() => { if (formShown) setSingleAgentOpen(true); }, [formShown]);
  // Shown from first paint for a hosted link (no flash of the full page while
  // availability loads); the act stays disabled until the instance says it can
  // host, and an instance that cannot falls back to the full page.
  const showCompactHosted = compactHosted && !personaCard
    && (mode === 'hosted' || !choicesKnown || Boolean(hostedHeld));
  // Compact only where the command exists (#2289): "One command in Terminal"
  // must not open onto a page that shows no command. Elsewhere the full page
  // says why and what works instead.
  const showCompactByo = compactByo && listenerAvailable && !showCompactHosted && !personaCard && mode === 'byo';
  // The preselected computer is one this instance can be placed on.
  useEffect(() => {
    if (placeableMachines.length > 0 && !placeableMachines.some((m) => m.machineId === machineId)) {
      setMachineId(defaultMachine(placeableMachines)?.machineId || '');
    }
  }, [placeableMachines, machineId]);
  const selectedMachine = machines.find((m) => m.machineId === machineId);
  const selectedMachineName = selectedMachine
    ? machineDisplayName(selectedMachine, machines, t, i18n.language)
    : machineId;
  // Model choice for the on-my-computer path. Adapter and model travel
  // together: a Codex model slug must never be left behind if the user flips
  // back to Claude or auto-detect, and vice versa.
  const [adapter, setAdapter] = useState<MachineAdapter>('');
  const [model, setModel] = useState<string>('');
  const [effort, setEffort] = useState<string>('');
  // A model or effort belongs to the harness it was picked for.
  useEffect(() => { setModel(''); setEffort(''); }, [mode, listenAdapter]);
  useEffect(() => { setPendingNarrowing(null); }, [name, podId, mode]);
  const machineInventory = selectedMachine?.runtimeInventory || [];
  // F826: what the chosen computer lacks for the chosen tool. Only from a
  // computer that is online (an offline one's report may be old), and only
  // where a new agent would be placed.
  const toolStop = mode === 'machine' && !movingAgent && !placesNothing && selectedMachine?.status === 'online'
    ? toolGaps(machineInventory, adapter, selectedMachine.platform) : [];
  const harnessMissingDetail = selectedMachine && !toolStop.length
    ? harnessDeviceDetail(machineInventory, adapter, harnessLabel(harnessCatalog, adapter),
      machineDisplayName(selectedMachine, machines, t, i18n.language), t)
    : '';
  // F706: a move the person left by choosing another mode or another pod.
  // Back on the machine form, or back in the link's pod, it's a new agent
  // under a free name, as before the move existed (the old freshSetup): the
  // reconnect link's name would place the listening agent again, without the
  // move's harness check (CodeRabbit on #4472).
  const [moveLeft, setMoveLeft] = useState(false);
  // F706: not while moving the agent that is listening. Its connection can
  // still read revoked or stale from before it listened, and the move binds
  // it to a computer rather than giving it a new key.
  const canReconnect = Boolean(!movingAgent && existingConnection
    && (['revoked', 'stale'].includes(existingConnection.connection.state)
      || (prefill.reconnect && existingConnection.runtimeType === 'wrapper'))
    && (existingConnection.installedBy === String(currentUser?._id) || currentUser?.role === 'admin'));
  // F516: the owner is back from a Connect or Get started link for an agent
  // whose first command was never run. That command can't be shown again (the
  // key is stored hashed), and an unused key loses nothing when it's replaced,
  // so one click gives the new command; the replace prompt is for a key that
  // something may hold. A daemon-placed agent restarts on its computer instead.
  const canFinishConnect = Boolean(prefill.reconnect && mode === 'byo' && existingConnection
    && existingConnection.connection.state === 'never'
    // A key a tools-only client uses never "connects"; replacing it would cut
    // that client off, so it keeps the replace prompt.
    && !existingConnection.connection.keyUsed
    && existingConnection.runtimeType !== 'wrapper'
    && sanitizeAgentName(name) === prefill.name
    && existingConnection.installedBy === String(currentUser?._id));
  const isOtherOwner = Boolean(existingConnection && existingConnection.installedBy
    && existingConnection.installedBy !== String(currentUser?._id) && currentUser?.role !== 'admin');
  // The same roster verdict powers Your Team and this reconnection screen.
  // Limit the lookup to an intentional name to avoid probing suggested names.
  useEffect(() => {
    if (!podId || !nameTouched || !sanitizeAgentName(name)) {
      setExistingConnection(null);
      return undefined;
    }
    // A different seat's connection is dropped now, not when this lookup lands,
    // so its Reconnect (and the harness it implies) never shows under another
    // name or pod. A refresh of the same seat keeps it, without a flicker.
    const seatKey = `${podId}:${sanitizeAgentName(name)}:${linkInstance}`;
    setExistingConnection((current) => (current?.seat === seatKey ? current : null));
    let cancelled = false;
    const timer = setTimeout(() => {
      api.get<{ agents?: Array<{ name: string; instanceId: string; runtime?: SeatRuntime; connection?: AgentConnection; installedBy?: string }> }>(`/api/registry/pods/${encodeURIComponent(podId)}/agents`)
        .then((result) => {
          if (cancelled) return;
          const match = result.agents?.find((agent) => agent.name === sanitizeAgentName(name)
            && agent.instanceId === linkInstance && agent.connection);
          setExistingConnection(match?.connection ? {
            connection: match.connection,
            runtimeType: match.runtime?.runtimeType || '',
            installedBy: match.installedBy,
            harness: seatHarness(match.runtime),
            seat: seatKey,
          } : null);
        })
        .catch(() => { if (!cancelled) setExistingConnection(null); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [api, name, nameTouched, podId, linkInstance, prefill.reconnect]);
  // F353: a name that resolves to an existing seat opens on the harness that seat
  // runs, from a reconnect link or a typed name alike. Defaulting to Claude Code
  // printed `--adapter claude` for a Codex agent. It follows the seat when the
  // name moves to another one, but never overrides a tab the person picked, even
  // before the roster arrived; a link's own ?adapter= wins.
  const harnessAppliedFor = useRef<string | null>(null);
  const listenAdapterPicked = useRef(false);
  // F574 (first-run walk): eight tools and four settings up front read as a
  // form to fill in before anything happens. Claude Code and Codex lead; the
  // rest wait behind "More tools", and the name, pod and model, whose defaults
  // work, wait behind one Options line.
  const [moreRunners, setMoreRunners] = useState<boolean>(false);
  const [optionsOpen, setOptionsOpen] = useState<boolean>(Boolean(prefill.name));
  useEffect(() => {
    if (prefill.adapter || listenAdapterPicked.current) return;
    const harness = existingConnection?.harness;
    if (!harness || harnessAppliedFor.current === existingConnection.seat) return;
    harnessAppliedFor.current = existingConnection.seat;
    setListenAdapter(harness);
  }, [existingConnection, prefill.adapter]);
  // Re-default while the person hasn't typed a name: when the user resolves
  // after mount, and when the mode or the runner changes.
  const defaultAgentName = defaultNameFor(mode, mode === 'machine' ? adapter : listenAdapter);
  useEffect(() => {
    if (!nameTouched) {
      setName(defaultAgentName);
      setNamesReady(false);
    }
  }, [defaultAgentName, nameTouched]);

  // A card's name is the lookup's base only while the card is on screen.
  // Once the person goes back to the start, the runner names the install.
  // Any other link keeps its ?name= prefill as before.
  const namePrefill = moveLeft || (prefill.fromCard && !onCardStart) ? '' : prefill.name;
  useEffect(() => {
    if (!choicesKnown) return undefined;
    // A reconnect link's name is its agent in the link's pod; in another pod
    // the person picks, it is checked like any other name. F749: the link
    // names an agent that runs elsewhere (a BYO or computer install), so "Run
    // it here" on it is a new agent with a name of its own, looked up below.
    // Back on its own agent in the link's pod, a name the page suggested
    // elsewhere gives way to the link's again; a typed one stays.
    if (prefill.reconnect && prefill.name && !podPicked && !moveLeft && mode !== 'hosted') {
      // Read before the update: React runs the updater later.
      const suggested = lastSuggestedName.current;
      lastSuggestedName.current = null;
      if (suggested) setName((current) => (current === suggested ? prefill.name : current));
      setNameLookupError(false);
      setNamesReady(true);
      return undefined;
    }
    if (movingAgent && mode === 'machine') {
      setName(movingAgent);
      setNameLookupError(false);
      setNamesReady(true);
      return undefined;
    }
    // Run it here on a link to the agent they hold is that agent, not a new
    // one, so the allocator must not hand back "<name>-2".
    if (heldNameLink && mode === 'hosted') {
      setName(prefill.name);
      setNameLookupError(false);
      setNamesReady(true);
      return undefined;
    }
    let cancelled = false;
    const base = sanitizeAgentName((mode === 'hosted' && prefill.reconnect ? '' : namePrefill) || defaultAgentName);
    setNamesReady(false);
    setNameLookupError(false);
    // The pod lets the server hand back this person's own install there whose
    // key never arrived, instead of "<name>-2". BYO only: that install is a
    // webhook, so another mode handed its name would hit "already installed".
    // Not with a persona: its display name can derive a non-default instance
    // (any name other than the end of the agent's own name), and the server
    // only hands back installs on the default one.
    const inPod = mode === 'byo' && podId && !personaCard ? `&podId=${encodeURIComponent(podId)}` : '';
    api.get<{ name?: string }>(`/api/registry/agents/next-free-name?base=${encodeURIComponent(base)}${inPod}`)
      .then((result) => {
        if (cancelled) return;
        if (!result?.name) throw new Error('Empty name suggestion');
        // A name the page suggested earlier is still the page's to replace,
        // e.g. "<name>-2" before the person picked the pod holding <name>.
        // Only a suggestion the page puts in the field is recorded as its own:
        // an answer that matches a typed name is still the person's, so the
        // way back on a connect link never takes it.
        const current = nameRef.current;
        if (!nameTouched || (current === namePrefill && current !== typedName.current)
          || current === lastSuggestedName.current) {
          lastSuggestedName.current = result.name;
          setName(result.name);
        }
        setNamesReady(true);
      })
      .catch(() => { if (!cancelled) setNameLookupError(true); });
    return () => { cancelled = true; };
  }, [api, choicesKnown, defaultAgentName, heldNameLink, mode, moveLeft, movingAgent, namePrefill, nameLookupRetry,
    nameTouched, personaCard, podId, podPicked, prefill.reconnect, prefill.name]);
  const [placed, setPlaced] = useState<{
    agentName: string; instanceId: string; machineId: string; machineName: string; harness: string;
    // F706: the agent moved here from the window it listened in.
    moved?: boolean;
  } | null>(null);
  const [placedState, setPlacedState] = useState<'waiting' | 'running' | 'stopped' | 'slow'>('waiting');
  // F458: running, but its harness reported signed out, so it can't answer yet:
  // that harness's id, or '' while it can.
  const [placedSignedOut, setPlacedSignedOut] = useState('');
  // F826: running on Claude Code on Linux, where only its own API key counts.
  const [placedNeedsKey, setPlacedNeedsKey] = useState(false);
  const [reconnectRequest, setReconnectRequest] = useState<{
    agentName: string; instanceId: string; requestedAt: string; state: 'waiting' | 'connected' | 'slow';
  } | null>(null);

  useEffect(() => {
    if (!reconnectRequest || reconnectRequest.state !== 'waiting' || !podId) return undefined;
    let cancelled = false;
    let ticks = 0;
    const check = async () => {
      ticks += 1;
      try {
        const roster = await api.get<{ agents?: Array<{ name: string; instanceId: string; connection?: AgentConnection }> }>(
          `/api/registry/pods/${encodeURIComponent(podId)}/agents`,
        );
        if (cancelled) return;
        const status = roster.agents?.find((agent) => agent.name === reconnectRequest.agentName
          && agent.instanceId === reconnectRequest.instanceId)?.connection;
        if (status?.state === 'connected' && status.lastSeenAt
          && Date.parse(status.lastSeenAt) >= Date.parse(reconnectRequest.requestedAt)) {
          setReconnectRequest((current) => current && { ...current, state: 'connected' });
          return;
        }
      } catch { /* a transient roster error does not erase the request */ }
      if (!cancelled && ticks >= MACHINE_STATUS_MAX_TICKS) {
        setReconnectRequest((current) => current && { ...current, state: 'slow' });
      }
    };
    void check();
    const timer = setInterval(() => { void check(); }, MACHINE_STATUS_POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [api, podId, reconnectRequest]);


  // F579: clearing a result (Install another, Back to start) reads the list
  // again, so the agent just made is listed above the new form.
  const resultOpen = Boolean(issued || hosted || placed || reconnectRequest);
  const resultWasOpen = useRef(false);
  useEffect(() => {
    const cleared = resultWasOpen.current && !resultOpen;
    resultWasOpen.current = resultOpen;
    if (!cleared || !podId || prefill.name) return undefined;
    let cancelled = false;
    void readYourAgents(podId).then((yours) => { if (!cancelled) setYourAgents(yours); });
    return () => { cancelled = true; };
  // podId is a dep so a pod change cancels a refresh still in flight, whose
  // answer would replace the new pod's list. A pod change alone reads nothing
  // here: `cleared` needs a result that was open on the run before; the mount
  // chain reads the new pod.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resultOpen, podId]);
  const yourAgentRows = yourAgents?.podId === podId ? yourAgents.rows : [];

  // F370 #8: while the chosen harness shows as missing on the chosen computer,
  // re-read the computer's report, so an install made now shows up here
  // without a reload. The daemon probes a missing harness again within a
  // heartbeat or two.
  // A signed-out harness is re-read the same way, so a sign-in clears its note (F458).
  const harnessMissing = mode === 'machine' && Boolean(adapter)
    && (machineInventory.some((row) => row.harness === adapter && !row.installed) || harnessSignedOut(machineInventory, adapter));
  // F706: a move needs its harness reported installed, and a computer that
  // hasn't reported its adapters yet (no row for it) is re-read the same way,
  // so a retry after its first report doesn't read the old list.
  const moveHarnessUnreported = mode === 'machine' && Boolean(movingAgent) && Boolean(adapter)
    && !machineInventory.some((row) => row.harness === adapter);
  const recheckHarness = harnessMissing || moveHarnessUnreported || toolStop.some((gap) => gap.lacks !== 'key');
  useEffect(() => {
    if (!recheckHarness) return undefined;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const data = await api.get<{ machines?: MachineRow[] }>('/api/machines');
        if (!cancelled && Array.isArray(data?.machines) && data.machines.length) {
          machinesWriteSeqRef.current += 1;
          setMachines(data.machines);
        }
      } catch { /* the next tick tries again */ }
    }, HARNESS_RECHECK_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [api, recheckHarness]);

  // F692: watch for the computer the copied setup line adds. A computer the
  // list didn't hold at the copy is the one, once it reports online; the page
  // shows it without a reload. An update (machinesNeedUpdate) skips login and
  // register, so no new computer comes: there the watch ends when a listed one
  // checks in on a CLI that keeps a key per instance, the same test
  // placeableMachines uses.
  //
  // F826: a first computer moves the page on to placing an agent on it, unless
  // something was already created here or the link is for one named agent.
  const movesOn = plainArrival && (mode === 'byo' || mode === null) && machines.length === 0
    && !issued && !hosted && !placed && !reconnectRequest && !submitting
    && (listenAdapter === 'claude' || listenAdapter === 'codex');
  const moveOnRef = useRef<(arrived: MachineRow) => void>(() => undefined);
  moveOnRef.current = (arrived) => {
    if (!movesOn) return;
    setMachineId(arrived.machineId);
    setArrivedMachineId(arrived.machineId);
    setAdapter(harnessToStart(
      arrived.runtimeInventory, prefill.adapter || (listenAdapter === 'codex' ? 'codex' : ''), arrived.platform,
    ) as MachineAdapter);
    setPendingReplacement(null);
    setError(null);
    setErrorField(null);
    setMode('machine');
  };

  // The deadlines are elapsed time, not ticks: a background tab's timers can
  // pause. One read at a time, and none lands after the watch ends.
  useEffect(() => {
    if (!setupWatchRun) return undefined;
    let cancelled = false;
    let done = false;
    let reading = false;
    const startedAt = Date.now();
    // When the list was never read, the first read the watch makes is the
    // "before": a computer only counts as new against a list that was read.
    let known: Set<string> | null = machinesReadRef.current
      ? new Set(machinesRef.current.map((m) => m.machineId)) : null;
    const updating = machinesNeedUpdateRef.current;
    setSetupWatch('waiting');
    const timer = setInterval(async () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= SETUP_QUIET_AFTER_MS) setSetupWatch((state) => (state === 'waiting' ? 'quiet' : state));
      if (elapsed >= SETUP_WATCH_FOR_MS) clearInterval(timer);
      if (reading) return;
      reading = true;
      try {
        const data = await setupApiRef.current.get<{ machines?: MachineRow[] }>('/api/machines');
        if (cancelled || done) return;
        const list = Array.isArray(data?.machines) ? data.machines : [];
        machinesReadRef.current = true;
        if (!known) {
          known = new Set(list.map((m) => m.machineId));
          return;
        }
        const before = known;
        const arrived = updating
          ? list.find((m) => keepsInstanceKeys(m.cliVersion))
          : list.find((m) => !before.has(m.machineId) && m.status === 'online');
        if (!arrived) return;
        done = true;
        clearInterval(timer);
        machinesWriteSeqRef.current += 1;
        setMachines(list);
        setMachineId((prev) => prev || defaultMachine(list)?.machineId || '');
        setSetupWatch('off');
        if (!updating) moveOnRef.current(arrived);
      } catch {
        /* the next tick tries again */
      } finally {
        reading = false;
      }
    }, SETUP_WATCH_POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [setupWatchRun]);

  // F693: once the add-a-computer line is in view, mint the code it carries,
  // so setup can say how far it got before it has signed in. In view, not
  // merely in the page: the line also sits in closed Other ways folds, and a
  // visit that never sees it writes nothing. Not before the computers are read
  // either: they decide whether the line shows (a first computer, an update,
  // or a computer added again after its key was revoked). The server keeps one code per
  // person for a day, so a reload keeps the line. A refusal (an instance
  // without Postgres answers 503), an error, or a browser without
  // IntersectionObserver keeps the plain line. F642: the keep-running block
  // leads the result page with the same line while the add-a-computer block
  // sits in a closed fold, so either one coming into view mints.
  useEffect(() => {
    // isConnected: the commit that reads a computer can remove the block in the
    // same pass, leaving this render the element it just unmounted.
    const targets = [addComputerEl, keepRunningEl].filter((el): el is HTMLDivElement => Boolean(el?.isConnected));
    if (!machinesRead || targets.length === 0 || setupCodeAskedRef.current) return undefined;
    if (typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (setupCodeAskedRef.current || !entries.some((entry) => entry.isIntersecting)) return;
      setupCodeAskedRef.current = true;
      observer.disconnect();
      api.post<{ code?: string }>('/api/machines/setup-code', {})
        .then((data) => {
          if (typeof data?.code === 'string' && SETUP_CODE_PATTERN.test(data.code)) setSetupCode(data.code);
        })
        .catch(() => { /* the plain line */ });
    }, { rootMargin: '200px 0px' });
    targets.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [api, machinesRead, addComputerEl, keepRunningEl]);

  // F693: while the watch runs, read what setup reported against the copied
  // line's code. The code lasts a day, so an earlier run's stages are still on
  // it: the newest report read at the copy is the line between them, compared
  // on the server's own times. The first read is that baseline; when it fails,
  // the next read is.
  const setupWatchOn = setupWatch !== 'off';
  useEffect(() => {
    if (!setupWatchRun || !setupWatchOn || !setupCode) return undefined;
    const run = setupRunRef.current;
    let done = false;
    let reading = false;
    // undefined: no baseline yet; null: nothing was reported before the copy.
    let since: number | null | undefined;
    const startedAt = Date.now();
    // The last run's line was cleared by the copy that started this watch
    // (startSetupWatch), in the same render. A code minted later starts no
    // new run, and its first reads only set the baseline.
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const data = await setupApiRef.current.get<{ reports?: SetupReport[] }>(
          `/api/machines/setup-code/${encodeURIComponent(setupCode)}`,
        );
        // A copy since this read began started another run.
        if (done || setupRunRef.current !== run) return;
        const reports = Array.isArray(data?.reports) ? data.reports : [];
        if (since === undefined) {
          since = reports.length ? Date.parse(String(reports[reports.length - 1].at)) : null;
          return;
        }
        const baseline = since;
        const fresh = reports.filter((r) => baseline === null || Date.parse(String(r.at)) > baseline);
        if (fresh.length) setSetupReport(fresh[fresh.length - 1]);
      } catch {
        /* the next tick tries again */
      } finally {
        reading = false;
      }
    };
    read();
    const timer = setInterval(() => {
      if (Date.now() - startedAt >= SETUP_WATCH_FOR_MS) {
        clearInterval(timer);
        return;
      }
      read();
    }, SETUP_WATCH_POLL_MS);
    return () => { done = true; clearInterval(timer); };
  }, [setupWatchRun, setupWatchOn, setupCode]);

  // Watch the placement come up: the machine heartbeat carries per-agent
  // supervisor states, so "live" here means the daemon actually spawned it.
  useEffect(() => {
    if (!placed) return undefined;
    let cancelled = false;
    let ticks = 0;
    // Once it has stopped, the daemon keeps starting it, at most a minute apart.
    let hasStopped = false;
    let runningReads = 0;
    setPlacedState('waiting');
    setPlacedSignedOut('');
    setPlacedNeedsKey(false);
    const timer = setInterval(async () => {
      ticks += 1;
      try {
        const data = await api.get<{ machines?: MachineRow[] }>('/api/machines');
        if (cancelled) return;
        const machine = (data?.machines || []).find((m) => m.machineId === placed.machineId);
        // The placed instance's own seat: the default instance may already run
        // on this computer under the same name (F427).
        const seat = machine?.agentStates?.find((s) => s.agentName === placed.agentName
          && String(s.instanceId || 'default').toLowerCase() === placed.instanceId.toLowerCase());
        // A computer that stopped checking in keeps its last seat states, so
        // a seat reads running only while its computer is online. An offline
        // one runs into the slow state. Running here means spawned, not yet
        // serving: the seat's first answered poll is private to the computer.
        // So a move never says to close the window it listened in. That
        // window stops itself once the seat serves, and says when to close it
        // (CodeRabbit on #4472).
        if (seat?.state === 'crashed' && machine?.status === 'online') {
          // Only the log on that computer says why. Keep reading: once that's
          // fixed, the next start holds.
          hasStopped = true;
          runningReads = 0;
          setPlacedState('stopped');
          return;
        }
        if (seat?.state === 'running' && machine?.status === 'online') {
          setPlacedState('running');
          runningReads += 1;
          // The daemon rechecks a signed-out harness within a heartbeat or
          // two, so keep reading until it says signed in.
          // F706: the seat names the harness it runs. A moved agent keeps the
          // one it listened with, whatever the form said; an older daemon
          // names none, so fall back to the form's, then the daemon's pick.
          const harness = seat.adapter || placed.harness || autoDetectedHarness(machine?.runtimeInventory);
          // Signing in changes nothing there, and the daemon can't report a key,
          // so there is nothing more to wait for.
          if (needsKey(harness, machine.platform)) {
            setPlacedNeedsKey(true);
            clearInterval(timer);
            return;
          }
          const signedOut = Boolean(harness) && harnessSignedOut(machine?.runtimeInventory, harness);
          setPlacedSignedOut(signedOut ? harness : '');
          // After a stop, one read can fall between a start and the next stop.
          if (!signedOut && (!hasStopped || runningReads >= MACHINE_STATUS_MAX_TICKS)) clearInterval(timer);
          return;
        }
      } catch {
        // keep polling — a transient status failure is not a stopped daemon
      }
      if (ticks >= MACHINE_STATUS_MAX_TICKS) {
        setPlacedState('slow');
        clearInterval(timer);
      }
    }, MACHINE_STATUS_POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [api, placed]);

  // Same shape as the listening check below, against the runtime's own
  // status: the DO reports lastPollAt once its alarm loop has run, and the
  // native engine reports ready once provisioned (it has no loop to wait for).
  // ~60s cap, then honest copy — the agent still picks messages up when it starts.
  // QA walk 3 (2026-10-16): the first check waited a full interval, so for 4s
  // the panel said "is live" and "Starting…" at once. A provision that answers
  // ready (the native engine) is running now; otherwise check at once, then poll.
  useEffect(() => {
    if (!hosted) return undefined;
    if (hosted.ready) {
      setHostedState('running');
      return undefined;
    }
    let cancelled = false;
    let ticks = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    setHostedState('starting');
    const check = async () => {
      ticks += 1;
      try {
        const data = await api.get<{ runtime?: { lastPollAt?: number | null; ready?: boolean } }>(
          `/api/hosted/status?agentName=${encodeURIComponent(hosted.agentName)}`,
        );
        if (cancelled) return;
        if (data?.runtime?.ready === true || data?.runtime?.lastPollAt) {
          setHostedState('running');
          clearInterval(timer);
          return;
        }
      } catch {
        // keep polling — a transient status failure is not a stopped runtime
      }
      if (ticks >= HOSTED_STATUS_MAX_TICKS) {
        setHostedState('slow');
        clearInterval(timer);
      }
    };
    timer = setInterval(check, HOSTED_STATUS_POLL_MS);
    void check();
    return () => { cancelled = true; clearInterval(timer); };
  }, [api, hosted]);

  // The pod the effect below picked itself, with the answers it was reading.
  const ownPickRef = useRef<{ podId: string; uid?: string; api: V2ApiClient; reads: PageReads } | null>(null);

  // Load the user's pods so they can pick which one to install into.
  // We only show pods they're a member of — install requires membership
  // per the backend's `userHasPodAccess` check. Pods, hosting and computers are
  // asked for together, since none needs another's answer, and read in that
  // order: the pods go out first, which order-based mocks in this page's tests
  // rely on.
  useEffect(() => {
    let cancelled = false;
    setMachinesCurrent(false);
    const uid = currentUser?._id;
    const picked = ownPickRef.current;
    ownPickRef.current = null;
    const reads = picked && picked.podId === podId && picked.uid === uid && picked.api === api ? picked.reads : {
      pods: answerOf(api.get<V2Pod[]>('/api/pods')),
      // This request also records the person's first visit to this page on
      // the server (User.onboarding.byoOpenedAt, and byoOpenedOs from ?os).
      // Keep it on page load.
      hosting: answerOf(api.get<HostedAvailability>(`/api/hosted/availability?os=${openedOs()}`)),
      machines: answerOf(api.get<{ machines?: MachineRow[] }>('/api/machines')),
      machineWritesBefore: machinesWriteSeqRef.current,
    };
    (async () => {
      try {
        const data = (await reads.pods)();
        if (cancelled) return;
        const list = Array.isArray(data) ? data : [];
        const installablePods = list.filter((p) => (
          // Non-DM only: agent-room/agent-dm/agent-admin are strict-1:1
          // surfaces and refuse third-party installs.
          !['agent-room', 'agent-dm', 'agent-admin'].includes(p.type || '')
          // NEVER offer a public/community pod (e.g. Commonly HQ) here. A
          // personal BYO agent attached to a stranger-readable room processes
          // untrusted input — a prompt-injection surface running with the
          // owner's own tokens/compute. New users auto-join HQ and it sorts
          // first by activity, so the old `installablePods[0]` default silently
          // funneled personal agents into the public room (2026-07-24 launch
          // incident). Restrict the picker to non-public pods.
          && p.publicRead !== true
        ));
        setPods(installablePods);
        // A prefilled pod (?pod= deep-link) the user can't actually install
        // into (not in their list) must not survive as a phantom selection.
        const podKnown = podId && installablePods.some((p) => p._id === podId);
        if ((!podId || !podKnown) && installablePods.length > 0) {
          // Default to the person's own workspace (TASK-645 item 9): the
          // picker no longer jumps to the last pod they opened. Recent visits
          // only decide when they own no installable pod. Signup creates
          // My Workspace before anything the person makes, so the OLDEST
          // owned pod is that workspace; the name is not a reliable marker
          // (it can be renamed). V2Layout records visits when a pod opens; a
          // stale visit to a public pod cannot select it because the list
          // above already excludes publicRead pods.
          const owned = uid
            ? installablePods.filter((p) => p.createdBy?._id && String(p.createdBy._id) === String(uid))
            : [];
          const createdMs = (p: V2Pod) => (p.createdAt ? Date.parse(p.createdAt) : Number.POSITIVE_INFINITY);
          const own = owned.sort((a, b) => createdMs(a) - createdMs(b))[0];
          const visits = readPodVisits();
          const recent = installablePods
            .filter((p) => visits[p._id] > 0)
            .sort((a, b) => visits[b._id] - visits[a._id])[0];
          const pick = (own || recent || installablePods[0])._id;
          // The pick runs this effect again; that run goes on from here, with
          // these answers (F826).
          ownPickRef.current = { podId: pick, uid, api, reads };
          setPodId(pick);
          return;
        }
      } catch {
        // Defensive: keep the form usable; user will see the error on submit.
      }
      try {
        const availability = (await reads.hosting)();
        if (cancelled) return;
        if (availability && typeof availability.configured === 'boolean') {
          // Sets no mode. This effect re-runs on every pod change (podId is a
          // dep), and when it once re-asserted a default it silently stomped
          // an explicit choice — caught live 2026-09-06: pick "On my
          // computer", pick a pod, and the submit button turned back into
          // "Run it here".
          setHosting(availability);
        }
      } catch {
        if (!cancelled) setHosting({ configured: false, caps: { agentsPerUser: 0, turnsPerDay: 0 } });
      }
      // Third by design — the mode cards degrade gracefully without it.
      try {
        const machineList = (await reads.machines)();
        if (cancelled) return;
        // Only a list says which computers there are. An answer without one is
        // a failed read, never "no computer", which would change what the page
        // leads with (F826).
        if (!Array.isArray(machineList?.machines)) throw new Error('no list of computers');
        machinesReadRef.current = true;
        setMachinesRead(true);
        setMachinesCurrent(true);
        setMachinesAnswered(true);
        if (machineList.machines.length > 0) {
          machinesWriteSeqRef.current += 1;
          setMachines(machineList.machines);
          setMachineId((prev) => prev || defaultMachine(machineList.machines)?.machineId || '');
        } else if (machinesRef.current.length > 0
          && machinesWriteSeqRef.current === reads.machineWritesBefore) {
          // F642: a computer removed while the page was open goes from the
          // list. An empty answer is the list now, unless the setup watch
          // wrote a newer one while this read was out.
          machinesWriteSeqRef.current += 1;
          setMachines([]);
          setMachineId('');
        }
      } catch {
        // No daemon machines — the "on my computer" card simply doesn't show.
        if (!cancelled) setMachinesAnswered(true);
      }
      // Fourth, and once: the page works on the two-harness fallback until
      // the full list arrives.
      if (!catalogRequested.current) {
        catalogRequested.current = true;
        try {
          const catalog = await api.get<{ harnesses?: HarnessCatalogEntry[] }>('/api/registry/harness-catalog');
          const rows = Array.isArray(catalog?.harnesses)
            ? catalog.harnesses.filter((row) => row && typeof row.id === 'string') : [];
          if (rows.length) setHarnessCatalog(rows);
        } catch {
          catalogRequested.current = false;
        }
      }
      // Fifth, after the reads whose order the tests pin (F579). The choices
      // turn known only once it answers, so the list and the form's act land
      // in the same paint: a list read after the act painted dropped in above
      // the form and pushed its button down.
      if (podId && !prefill.name) {
        const yours = await readYourAgents(podId);
        if (cancelled) return;
        setYourAgents(yours);
      }
      if (!cancelled) setChoicesKnown(true);
    })();
    return () => { cancelled = true; };
  // readYourAgents and prefill read only what the deps already name.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, podId, currentUser?._id]);

  // Live preview rail — you see the agent you are about to create. The
  // avatar is the same character render the pod will show (seeded by
  // name:instanceId, so the preview face IS the final face), which is what
  // turns this page from a form into a decision about a teammate.
  const previewName = sanitizeAgentName(name) || DEFAULT_AGENT_NAME;
  const previewPodName = pods.find((p) => p._id === (hosted?.podId || issued?.podId || podId))?.name || '';
  const previewStatus: 'draft' | 'waiting' | 'starting' | 'live' = (() => {
    if (hosted) return hostedState === 'running' ? 'live' : 'starting';
    if (placed) return placedState === 'running' ? 'live' : 'starting';
    // F706: the agent being moved is listening in its window, not un-created.
    if (movingAgent) return 'live';
    // A token has been issued and the agent has not checked in yet. That is not
    // 'draft' — the install succeeded, and the page says so beside this rail.
    // A timeout reads the same way: still waiting, not un-created.
    if (issued) return listenState === 'listening' ? 'live' : 'waiting';
    // An agent the roster already holds (a reconnect) exists. It isn't a draft,
    // whatever state its connection is in (F323).
    if (existingConnection) return existingConnection.connection.state === 'connected' ? 'live' : 'waiting';
    return 'draft';
  })();
  // A handoff card's link names the agent whose memory this one starts with.
  // Shown only where the install that copies it runs.
  const memoryNote = prefill.memoryFrom && mode === 'byo' ? (
    <p className="v2-byo__hint" data-testid="byo-memory-handoff">
      {t('agentByo.memoryHandoff', { name: prefill.memoryFrom })}
    </p>
  ) : null;
  const previewDisplayName = hosted?.agentName || placed?.agentName || issued?.agentName || previewName;

  // Hosted path: install with runtimeType 'hosted' (the kernel's cap gate
  // answers 403 hosted_cap_reached), then ask the kernel to provision. No
  // token round-trips through the browser.
  const submitHosted = async (cleanName: string, confirmNarrowing = false) => {
    setSubmitting(true);
    try {
      try {
        await api.post('/api/registry/install', {
          agentName: cleanName,
          podId,
          scopes: DEFAULT_INSTALL_SCOPES,
          config: { runtime: { runtimeType: 'hosted' }, ...(personaCard ? { persona: personaCard.key } : {}) },
          displayName: personaCard?.name || cleanName,
          // #1649: the seat carries the persona's own sentence, so Your Team never shows a placeholder.
          ...(personaCard ? { description: personaCard.card } : {}),
          ...(confirmNarrowing ? { confirmNarrowing: true } : {}),
        });
      } catch (installErr) {
        const narrowing = installNarrowingFromError(installErr);
        if (narrowing) {
          setPendingNarrowing({ agentName: cleanName, narrowing });
          return false;
        }
        const data = (installErr as { response?: { data?: {
          error?: string; code?: string; cap?: number; holders?: Array<{ agentName?: string }>; hostedByYou?: boolean;
        } } })?.response?.data;
        if (data?.code === 'hosted_cap_reached') {
          setError(hostedCapNotice(t, data, hosting?.caps.agentsPerUser));
          return;
        }
        // F749: only the person's own hosted install under this name goes on
        // to provision (a retry after its provision failed). Any other install
        // holding it is another agent, which a hosted one can't become.
        if (data?.code === 'already_installed' && data.hostedByYou === false) {
          setErrorField('name');
          setError(t('agentByo.errors.hostedNameHeld', { name: cleanName }));
          return;
        }
        if (!/already installed/i.test(data?.error || '')) throw installErr;
      }
      const provisioned = await api.post<{ ready?: boolean }>('/api/hosted/provision', { agentName: cleanName });
      setHosted({ agentName: cleanName, podId, ready: provisioned?.ready === true });
      return true;
    } catch (err) {
      const e = err as { response?: { data?: {
        error?: string; message?: string; code?: string; cap?: number; holders?: Array<{ agentName?: string }>;
      } }; message?: string };
      const code = e.response?.data?.code;
      // Each refusal gets a line that says what to do, never the server's text (F749).
      // Provision checks the cap again: one lowered since the install.
      if (code === 'hosted_cap_reached') {
        setError(hostedCapNotice(t, e.response?.data, hosting?.caps.agentsPerUser));
        return;
      }
      if (code === IN_PROCESS_NAME_CODE || code === 'agent_identity_conflict' || code === 'agent_name_reserved') {
        setErrorField('name');
        setError(t('agentByo.errors.hostedNameTaken', { name: cleanName }));
        return;
      }
      if (code === 'not_hosted') {
        setErrorField('name');
        setError(t('agentByo.errors.hostedNameHeld', { name: cleanName }));
        return;
      }
      // Another person's agent has this name, a different agent's account
      // does, or the identity under it already holds a key: waiting won't
      // free it.
      if (code === 'agent_name_taken' || code === 'agent_username_conflict' || code === 'runtime_token_held') {
        setErrorField('name');
        setError(t('agentByo.errors.hostedNameInUse', { name: cleanName }));
        return;
      }
      // A pod that slipped past the picker: a community pod, one they've left,
      // one that's gone, a DM, or one that takes only native agents.
      if (code === 'public_pod_requires_admin' || code === 'pod_membership_required' || code === 'pod_not_found'
        || code === 'dm_membership_refused' || code === 'outsider_grant_non_native_agent_join') {
        setErrorField('pod');
        setError(t('agentByo.errors.hostedPodRefused'));
        return;
      }
      setError(code === 'hosted_runtime_unconfigured'
        ? t('agentByo.errors.hostedUnavailable')
        : t('agentByo.errors.hostedStartFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const startHostedInstead = async () => {
    if (!issued || submitting || fallbackStarting.current) return;
    fallbackStarting.current = true;
    recordByoStep(api, 'hosted-offer-clicked');
    setSubmitting(true);
    setError(null);
    try {
      // A BYO installation cannot be provisioned as hosted. Allocate a new
      // identity through the same server name allocator as the setup form.
      if (allocatedHosted.current?.issued !== issued) {
        const base = userSlug ? `${userSlug}-agent` : 'hosted-agent';
        const available = await api.get<{ name: string }>(
          `/api/registry/agents/next-free-name?base=${encodeURIComponent(base)}`,
        );
        if (!available.name || available.name === issued.agentName) {
          throw new Error(t('agentByo.errors.nameLookupFailed'));
        }
        allocatedHosted.current = { issued, name: available.name };
      }
      // An install can succeed while provision fails. Reuse its name on retry
      // so the existing-installation path can finish within the hosted cap.
      if (await submitHosted(allocatedHosted.current.name)) setIssued(null);
    } catch {
      setError(t('agentByo.errors.nameLookupFailed'));
    } finally {
      fallbackStarting.current = false;
      setSubmitting(false);
    }
  };

  // On-my-computer path (ADR-026 Phase 2): install with runtimeType 'wrapper'
  // + persona, then file the placement request. The daemon on that machine
  // adopts (D3 CAS), mints the credential server-side (nothing secret renders
  // here either), and starts the agent — the page watches it come up.
  const submitMachine = async (cleanName: string, confirmNarrowing = false) => {
    if (!machineId) {
      setErrorField('machine');
      setError(t('agentByo.errors.machineRequired'));
      return;
    }
    setSubmitting(true);
    try {
      // F706: the move keeps the adapter the agent listens with. The daemon
      // runs the adapter saved on the agent's seat, and doesn't start the seat
      // when that CLI isn't installed on the computer. So the computer must
      // report it installed, checked here before anything is written, and the
      // binding request names it, so the server refuses a seat saved with
      // another adapter or none (codes mapped below).
      const moving = movingAgent === cleanName;
      // The move binds the instance this page issued the key for. It is
      // offered only once the server has seen the listener check in as that
      // same name and instance (checkedInSinceIssue), so it is the one
      // listening. A persona whose display name derived another instance at
      // install never reads as listening here, so it is never offered the
      // move. A reconnect link names its instance, and a persona link holds
      // no second instance, so the move takes the issued one, not
      // `secondInstance` (CodeRabbit on #4472).
      const placeInstance = moving ? movingInstance.current : secondInstance || 'default';
      if (moving && (!adapter || !machineInventory.some((row) => row.harness === adapter && row.installed))) {
        setError(adapter
          ? t('agentByo.machine.moveAdapterMissing', {
            machine: selectedMachineName, adapter: harnessLabel(harnessCatalog, adapter), name: cleanName,
          })
          : t('agentByo.machine.moveAdapterUnknown', { name: cleanName }));
        return;
      }
      try {
        await api.post('/api/registry/install', {
          agentName: cleanName,
          instanceId: placeInstance,
          podId,
          scopes: DEFAULT_INSTALL_SCOPES,
          config: {
            runtime: {
              runtimeType: 'wrapper',
              ...(adapter ? { adapter } : {}),
              ...(adapter && model.trim() ? { model: model.trim() } : {}),
              ...(adapter && effort ? { effort } : {}),
            },
            ...(personaCard ? { persona: personaCard.key } : {}),
          },
          displayName: personaCard?.name || cleanName,
          // #1649: the seat carries the persona's own sentence, so Your Team never shows a placeholder.
          ...(personaCard ? { description: personaCard.card } : {}),
          ...(confirmNarrowing ? { confirmNarrowing: true } : {}),
        });
      } catch (installErr) {
        const narrowing = installNarrowingFromError(installErr);
        if (narrowing) {
          setPendingNarrowing({ agentName: cleanName, narrowing });
          return;
        }
        // Same identity-continuity tolerance as the BYO path below.
        const msg = (installErr as { response?: { data?: { error?: string } } })
          ?.response?.data?.error || '';
        if (!/already installed/i.test(msg)) throw installErr;
      }
      await api.post('/api/agent-binding/request', {
        agentName: cleanName, instanceId: placeInstance, machineId,
        ...(moving ? { expectAdapter: adapter } : {}),
      });
      setPlaced({
        agentName: cleanName,
        instanceId: placeInstance,
        machineId,
        machineName: selectedMachineName,
        harness: adapter,
        moved: moving,
      });
    } catch (err) {
      const e = err as {
        response?: { data?: { error?: string; message?: string; code?: string; declared?: string } }; message?: string;
      };
      const code = e.response?.data?.code;
      if (code === 'adapter_mismatch' || code === 'adapter_not_declared') {
        const declared = e.response?.data?.declared;
        setError(code === 'adapter_mismatch' && declared
          ? t('agentByo.machine.moveHarnessDiffers', {
            name: cleanName,
            stored: harnessLabel(harnessCatalog, declared),
            listening: harnessLabel(harnessCatalog, adapter),
          })
          : t('agentByo.machine.moveAdapterUnknown', { name: cleanName }));
        return;
      }
      // Defensive: neither route this path calls returns the in-process code
      // today (sprint-review on #2365). It reads right the day one does.
      setError(code === IN_PROCESS_NAME_CODE
        ? t('agentByo.errors.nameIsHosted', { name: cleanName })
        : e.response?.data?.message || e.response?.data?.error || e.message || t('agentByo.errors.installFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const requestMachineReconnect = async (cleanName: string) => {
    setSubmitting(true);
    setError(null);
    try {
      const response = await api.post<{ requestedAt: string }>('/api/agent-binding/reconnect', {
        agentName: cleanName, instanceId: linkInstance,
      });
      setReconnectRequest({ agentName: cleanName, instanceId: linkInstance, requestedAt: response.requestedAt, state: 'waiting' });
    } catch (err) {
      const e = err as { response?: { data?: { code?: string; message?: string } }; message?: string };
      setError(e.response?.data?.code === 'machine_key_revoked'
        ? t('agentConnection.machineKeyRevoked')
        : e.response?.data?.message || e.message || t('agentByo.errors.installFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const submit = async (confirmNarrowing = false) => {
    // The page's name lookup hasn't answered: the field may still hold a name
    // an agent already has (a reconnect link's, or a default), and a computer
    // placement under it would bind that agent. The buttons wait too. Checked
    // first, so a refused click leaves an open notice (the narrowing confirm)
    // where it was.
    // F749: "Run it here" too: on a connect link the field still holds the
    // link's agent until the lookup answers, and a hosted install can't take it.
    if ((mode === 'byo' || mode === 'machine' || mode === 'hosted') && !namesReady) return;
    setError(null);
    setErrorField(null);
    setPendingReplacement(null);
    setPendingNarrowing(null);
    const cleanName = sanitizeAgentName(name);
    if (!cleanName) {
      setErrorField('name');
      setError(t('agentByo.errors.nameRequired'));
      return;
    }
    if (!podId) {
      setErrorField('pod');
      setError(t('agentByo.errors.podRequired'));
      return;
    }
    if (!mode) return;
    if (mode === 'hosted') {
      await submitHosted(cleanName, confirmNarrowing);
      return;
    }
    if (mode === 'machine') {
      await submitMachine(cleanName, confirmNarrowing);
      return;
    }
    setSubmitting(true);
    try {
      // "Already installed" is the lost-token recovery path. The issue below
      // never revokes a running key: an agent that holds one answers
      // existing:true and the page asks for an explicit replacement. One that
      // never got its key (an earlier click's issue failed or was abandoned)
      // gets it now, instead of a second install under "<name>-2".
      try {
        await api.post('/api/registry/install', {
          agentName: cleanName,
          podId,
          // Named only for a second instance: an install that names none keeps
          // the server's own pick (default, or a persona's instance).
          ...(secondInstance ? { instanceId: secondInstance } : {}),
          scopes: DEFAULT_INSTALL_SCOPES,
          // The runner, model and effort travel with the agent, so
          // Settings shows them and the listener reads them before each turn.
          // Any adapter besides Claude Code and Codex must be declared here, or
          // `agent run` refuses to start it.
          config: { runtime: { runtimeType: 'webhook', adapter: listenAdapter,
            // The memory copy reads the request's own runtime, before the
            // server stamps host on a polling seat, so a handoff names it.
            ...(prefill.memoryFrom ? { host: 'byo' } : {}),
            ...(model.trim() ? { model: model.trim() } : {}), ...(effort ? { effort } : {}) },
          ...(personaCard ? { persona: personaCard.key } : {}) },
          displayName: personaCard?.name || cleanName,
          // #1649: the seat carries the persona's own sentence, so Your Team never shows a placeholder.
          ...(personaCard ? { description: personaCard.card } : {}),
          ...(confirmNarrowing ? { confirmNarrowing: true } : {}),
          ...(prefill.memoryFrom
            ? { memoryFrom: { agentName: prefill.memoryFrom, instanceId: prefill.memoryInstance } } : {}),
        });
      } catch (installErr) {
        const narrowing = installNarrowingFromError(installErr);
        if (narrowing) {
          setPendingNarrowing({ agentName: cleanName, narrowing });
          return;
        }
        const msg = (installErr as { response?: { data?: { error?: string } } })
          ?.response?.data?.error || '';
        if (!/already installed/i.test(msg)) throw installErr;
        // F354: an existing seat ignores the install body, so the model and
        // effort picked here were dropped. Save them where Settings does: the
        // installation the agent reads its controls from. Only model and
        // effort are sent: the route rebuilds `config.runtime` from a request
        // that carries it, which would drop the seat's webhook and auth. So a
        // model for a different harness than the seat runs isn't saved here.
        const controls = { ...(model.trim() ? { model: model.trim() } : {}), ...(effort ? { effort } : {}) };
        // Outside a second instance's link the install names no instance, so
        // the server derives it from the display name: 'default' unless a
        // persona's name differs from the end of the agent's name. The check
        // below treats every persona, and every non-default link, as not
        // 'default', to stay safe: only on 'default' is the seat that answered
        // "already installed" the one these calls reach.
        if (Object.keys(controls).length && (personaCard || prefill.instanceId !== 'default')) {
          setError(t('agentByo.errors.controlsInSettings', { name: cleanName }));
          return;
        }
        if (Object.keys(controls).length) {
          type ReconnectSettings = { runtimeSourcePodId?: string | null; runtimeEditable?: boolean; runtimeControls?: SeatRuntime };
          let settings: ReconnectSettings;
          try {
            settings = await api.get<ReconnectSettings>(
              `/api/registry/agents/${encodeURIComponent(cleanName)}/manage-settings`, { params: { instanceId: prefill.instanceId } },
            );
          } catch {
            setError(t('agentByo.errors.controlsNotSaved', { name: cleanName }));
            return;
          }
          if (!settings?.runtimeEditable || !settings.runtimeSourcePodId) {
            setError(t('agentByo.errors.controlsNotEditable', { name: cleanName }));
            return;
          }
          const storedHarness = seatHarness(settings.runtimeControls);
          // A seat whose harness isn't on record can't be checked against the
          // model, so it's changed in Settings, where the harness is shown.
          if (!storedHarness) {
            setError(t('agentByo.errors.controlsInSettings', { name: cleanName }));
            return;
          }
          if (storedHarness !== listenAdapter) {
            setError(t('agentByo.errors.controlsOtherHarness', { name: cleanName, harness: harnessLabel(harnessCatalog, storedHarness) }));
            return;
          }
          try {
            await api.patch(
              `/api/registry/pods/${encodeURIComponent(settings.runtimeSourcePodId)}/agents/${encodeURIComponent(cleanName)}`,
              { config: { environment: controls }, instanceId: prefill.instanceId },
            );
          } catch (saveErr) {
            const reason = (saveErr as { response?: { data?: { error?: string } } })?.response?.data?.error;
            setError(`${t('agentByo.errors.controlsNotSaved', { name: cleanName })}${reason ? ` (${reason})` : ''}`);
            return;
          }
        }
      }
      // An agent can have a token from another pod. A nonrotating issue
      // returns existing:true in that case, so no key is revoked here.
      const tokenRes = await api.post<{ token?: string; existing?: boolean; createdAt?: string } & IssuedConnectCode>(
        `/api/registry/pods/${encodeURIComponent(podId)}/agents/${encodeURIComponent(cleanName)}/runtime-tokens`,
        { label: 'BYO MCP — initial issue', connectCode: true, ...(secondInstance ? { instanceId: secondInstance } : {}) },
      );
      // F572: the key this tab was issued before a reload, never used yet. Its
      // stored line still works, so it shows again instead of a replace prompt.
      // Only while the server's current key is the one the line was issued
      // with: a key replaced from another tab or device made the line dead.
      const storeKey = userId ? storedIssueKey(userId, podId, cleanName, secondInstance) : null;
      let stored = tokenRes?.existing && storeKey ? readStoredIssue(storeKey) : null;
      if (stored && storeKey && !sameKeyCreatedAt(stored.keyCreatedAt, tokenRes?.createdAt)) {
        forgetIssue(storeKey);
        stored = null;
      }
      if (stored) {
        if (harnessCatalog.some((h) => h.id === stored.adapter)) setListenAdapter(stored.adapter);
        if (SETUP_OS_OPTIONS.some(({ os }) => os === stored.os)) setSetupOs(stored.os as SetupOs);
        setIssued({
          token: '', restored: true, agentName: cleanName, podId, issuedAt: stored.issuedAt, instanceId: secondInstance,
          connectCode: stored.connectCode, connectCodeExpiresAt: stored.connectCodeExpiresAt, keyCreatedAt: stored.keyCreatedAt,
        });
        setConnectCodeExpired(false);
        setLineCheck(null);
        setListenState('waiting');
        setMemoryText('');
        setMemoryDone(false);
        setMemoryError(null);
        return;
      }
      if (tokenRes?.existing) {
        setPendingReplacement({ agentName: cleanName, podId, instanceId: linkInstance });
        // Its other way out is a new name, so the name field shows (F574).
        setOptionsOpen(true);
        return;
      }
      const tok = tokenRes?.token;
      if (!tok) {
        setError(t('agentByo.errors.tokenEmpty'));
      } else {
        setIssued({
          token: tok, agentName: cleanName, podId, issuedAt: Date.now(), instanceId: secondInstance, ...connectCodeOf(tokenRes),
          keyCreatedAt: typeof tokenRes.createdAt === 'string' ? tokenRes.createdAt : null,
        });
        setConnectCodeExpired(false);
        setLineCheck(null);
        setListenState('waiting');
        setMemoryText('');
        setMemoryDone(false);
        setMemoryError(null);
      }
    } catch (err) {
      const e = err as { response?: { data?: { error?: string; message?: string; code?: string } }; message?: string };
      const code = e.response?.data?.code;
      // The fix is another name, so the name field shows (F574).
      if (code === IN_PROCESS_NAME_CODE) setOptionsOpen(true);
      setError(code === IN_PROCESS_NAME_CODE
        ? t('agentByo.errors.nameIsHosted', { name: cleanName })
        // A refused memory copy from a handoff link: the server's text is the
        // CLI's ("retry attach"), so the page says it in its own words.
        : code && Object.prototype.hasOwnProperty.call(MEMORY_HANDOFF_ERRORS, code)
          ? t(MEMORY_HANDOFF_ERRORS[code], { name: cleanName, agent: prefill.memoryFrom })
          : e.response?.data?.error || e.response?.data?.message || e.message || t('agentByo.errors.installFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const replaceRunningKey = async (target = pendingReplacement) => {
    if (!target) return;
    setSubmitting(true);
    setError(null);
    try {
      const { agentName, podId: targetPodId } = target;
      // The instance the key is for: the one the replace prompt was raised
      // for, else the one the page looked up and shows (Reconnect). A renamed
      // agent is the default instance, never the link's, so a replacement
      // can't rotate another instance's key.
      const instanceId = target.instanceId || linkInstance;
      const tokenRes = await api.post<{ token?: string; createdAt?: string } & IssuedConnectCode>(
        `/api/registry/pods/${encodeURIComponent(targetPodId)}/agents/${encodeURIComponent(agentName)}/runtime-tokens`,
        { label: 'BYO MCP — replacement', force: true, instanceId, connectCode: true },
      );
      if (!tokenRes?.token) {
        setError(t('agentByo.errors.tokenEmpty'));
        return;
      }
      // The old key's line stops working with it.
      if (userId) forgetIssue(storedIssueKey(userId, targetPodId, agentName, instanceId === 'default' ? null : instanceId));
      setIssued({
        token: tokenRes.token, agentName, podId: targetPodId, issuedAt: Date.now(), instanceId: instanceId === 'default' ? null : instanceId,
        ...connectCodeOf(tokenRes),
        keyCreatedAt: typeof tokenRes.createdAt === 'string' ? tokenRes.createdAt : null,
      });
      setConnectCodeExpired(false);
      setLineCheck(null);
      setListenState('waiting');
      setMemoryText('');
      setMemoryDone(false);
      setMemoryError(null);
      setPendingReplacement(null);
    } catch (err) {
      const e = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
      setError(e.response?.data?.error || e.response?.data?.message || e.message || t('agentByo.errors.installFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  // Retention plan Phase C — "your agent arrives whole". Optional paste /
  // upload of the agent's local memory (MEMORY.md / CLAUDE.md), promoted
  // into the kernel envelope with the just-issued runtime token. Explicitly
  // opt-in: nothing is read or sent until the user pastes or picks a file
  // and clicks import. Appends to any existing long_term (patch mode
  // replaces sections wholesale, so read-then-append — same contract as
  // `commonly agent import-memory`).
  const [memoryText, setMemoryText] = useState('');
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryDone, setMemoryDone] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const onMemoryFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 256 * 1024) {
      setMemoryError(t('agentByo.errors.fileTooLarge'));
      return;
    }
    setMemoryError(null);
    setMemoryText(await file.text());
  };

  const importMemory = async () => {
    if (!issued || !memoryText.trim() || memoryBusy) return;
    setMemoryBusy(true);
    setMemoryError(null);
    try {
      const runtimeAuth = { headers: { Authorization: `Bearer ${issued.token}` } };
      let existing = '';
      try {
        const res = await axios.get('/api/agents/runtime/memory', runtimeAuth);
        existing = (res.data as { sections?: { long_term?: { content?: string } } })
          ?.sections?.long_term?.content || '';
      } catch (err) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (status !== 404) throw err;
      }
      const imported = `# Imported local memory\n\n${memoryText.trim()}`;
      const content = existing ? `${existing.trimEnd()}\n\n${imported}` : imported;
      await axios.post('/api/agents/runtime/memory/sync', {
        mode: 'patch',
        sourceRuntime: 'import-web',
        sections: { long_term: { content, visibility: 'private' } },
      }, runtimeAuth);
      setMemoryDone(true);
    } catch (err) {
      const e = err as { response?: { data?: { error?: string } }; message?: string };
      setMemoryError(e.response?.data?.error || e.message || t('agentByo.errors.importFailed'));
    } finally {
      setMemoryBusy(false);
    }
  };

  // A new issue starts a new copy record.
  useEffect(() => {
    setCopiedKinds({ claude: false, cursor: false, listen: false });
  }, [issued?.issuedAt]);

  // A new line replaces the key, which would cut off anything already using it.
  // So the page asks once more first: the poll may have stopped, or missed a
  // late check-in by seconds. If this agent listened since the key was issued,
  // it is connected and nothing is replaced. If any of the person's agent keys
  // made any authenticated call since then (the read can't say which key, so
  // this one may be in use, by the MCP or Cursor setup below, say), replacing
  // waits for a second press. A failed read replaces nothing.
  const [lineCheck, setLineCheck] = useState<'failed' | 'inUse' | null>(null);
  const lineChecking = useRef(false);
  const getNewLine = async (confirmed = false) => {
    if (!issued || lineChecking.current) return;
    const target = { agentName: issued.agentName, podId: issued.podId, instanceId: issued.instanceId || 'default' };
    if (confirmed) { setLineCheck(null); void replaceRunningKey(target); return; }
    let data;
    lineChecking.current = true;
    try {
      ({ data } = await axios.get('/api/users/me/agent-connection'));
    } catch {
      setLineCheck('failed');
      return;
    } finally {
      lineChecking.current = false;
    }
    if (checkedInSinceIssue(data, issued)) {
      setLineCheck(null);
      setListenState('listening');
      byoStep('listen-confirmed');
      return;
    }
    const usedAt = data?.lastToolUseAt ? new Date(data.lastToolUseAt).getTime() : NaN;
    if (Number.isFinite(usedAt) && usedAt >= issued.issuedAt - 60_000) {
      setLineCheck('inUse');
      return;
    }
    setLineCheck(null);
    void replaceRunningKey(target);
  };

  // Poll the kernel for THIS agent's first listener check-in after
  // issuance (an events poll or socket connect, not a tool call).
  // `/api/users/me/agent-connection` reports the caller's latest
  // agent connection (name + lastUsedAt); the name match plus the
  // issuedAt time-fence means a pre-existing connected agent can never flip
  // the checkmark for the one just issued. 4s cadence sits well inside the
  // endpoint's 60/min budget; polling stops on success or page leave. After
  // the watch window the page says it is still waiting and keeps checking
  // every 30 s while the tab is visible (F569): before, it stopped there while
  // its text said it would confirm, so an agent that connected late (Node
  // installed, a harness signed in) never turned green.
  useEffect(() => {
    if (!issued || listenState === 'listening') return undefined;
    let cancelled = false;
    const late = listenState === 'timeout';
    const startedAt = Date.now();
    // A connect code works for 30 minutes, so the page keeps watching at least
    // that long: an agent that connects late must never read as "ran out".
    const pollFor = Math.max(15 * 60 * 1000, (issued.connectCodeExpiresAt ?? 0) - startedAt + 60_000);
    const timer = setInterval(async () => {
      if (cancelled) return;
      // A tab left open in the background costs nothing; the next tick after
      // the person comes back checks again.
      if (late && document.visibilityState === 'hidden') return;
      if (!late && Date.now() - startedAt > pollFor) {
        // Stop this interval now: ticks that bunch up before the re-render
        // (a throttled background tab) would each record the timeout again.
        cancelled = true;
        clearInterval(timer);
        setListenState('timeout');
        byoStep('listen-timeout');
        return;
      }
      try {
        const { data } = await axios.get('/api/users/me/agent-connection');
        if (cancelled) return;
        // F457: a run that found no harness reports it before exiting. Only a
        // report for this agent, made after this issue, counts; polling goes
        // on, so installing it and running the line again turns this green.
        type StopRow = { agentName?: string; instanceId?: string; at?: string; harness?: unknown; reason?: unknown };
        const forThisIssue = (row: StopRow) => String(row.agentName || '').toLowerCase() === issued.agentName.toLowerCase()
          && String(row.instanceId || 'default').toLowerCase() === String(issued.instanceId || 'default').toLowerCase()
          && Boolean(row.at) && new Date(row.at as string).getTime() >= issued.issuedAt - 60_000;
        // F515: a signed-out harness or an old Node arrives as listenBlocked,
        // and F571's sandbox stops too. A key the instance refused can't sign
        // that report, so it arrives as runStopped. Whichever report this
        // agent's run made last is the one to show.
        const reports = [
          ...(Array.isArray(data?.harnessMissing) ? data.harnessMissing : [])
            .filter(forThisIssue).map((row: StopRow) => ({ ...row, reason: 'harness-missing' })),
          ...(Array.isArray(data?.listenBlocked) ? data.listenBlocked : [])
            .filter((row: StopRow) => forThisIssue(row) && LISTEN_BLOCKED_SHOWN.has(row.reason as string) && runStopShown(row)),
          ...(Array.isArray(data?.runStopped) ? data.runStopped : [])
            .filter((row: StopRow) => forThisIssue(row) && RUN_STOPPED_SHOWN.has(row.reason as string))
            .map((row: StopRow) => ({ ...row, harness: null })),
        ].sort((a: StopRow, b: StopRow) => new Date(b.at as string).getTime() - new Date(a.at as string).getTime());
        const latest = reports[0];
        setHarnessMissingReport(latest ? {
          key: issued, reason: latest.reason, harness: typeof latest.harness === 'string' ? latest.harness : null,
        } : null);
        if (checkedInSinceIssue(data, issued)) {
          setListenState('listening');
          byoStep('listen-confirmed');
        }
      } catch {
        // Transient read failure — keep polling; the checkmark can only be
        // late, never wrong.
      }
    }, late ? 30_000 : 4000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [issued, listenState]);

  // BYO funnel telemetry: 7 of 7 recent seats died between token issuance and
  // the first authenticated call, and the server cannot see whether the user
  // even copied a command. Fire-and-forget; the flow never waits on it.
  // Every step carries the setup the page is showing (OS and listener
  // eligibility) so the server can tell "listener was possible" from "not".
  const byoStep = (step: ByoStep, copyType?: ByoCopyType) => {
    recordByoStep(api, step, {
      setupOs, listenerAvailable, ...(copyType ? { copyType } : {}),
    });
  };
  useEffect(() => {
    if (!currentUser || viewed.current) return;
    viewed.current = true;
    recordByoStep(api, 'page-viewed');
  }, [api, currentUser]);

  // The form above a result collapses as the result arrives, and on a phone the
  // scroller keeps its offset, so the command would land above the fold with
  // only Copy in view. Start at the heading, so a person sees what they're copying.
  // A short phone can't hold heading to Copy (443px with a two-line heading, 427px
  // under the verify-email banner), and Copy is the next step, so it wins by the
  // few pixels it takes. Elsewhere Copy is already in view and nothing moves.
  const resultKind = issued ? 'issued' : placed ? 'placed' : hosted ? 'hosted' : reconnectRequest ? 'reconnect' : null;
  useEffect(() => {
    if (!resultKind) return;
    resultRef.current?.scrollIntoView?.({ block: 'start' });
    listenCopyRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [resultKind, issued]);
  // The replace prompt opens below the form. At 390 that is under the fold,
  // so a press of Reconnect looked like nothing happened (F323).
  const replaceRef = useRef<HTMLDivElement | null>(null);
  const replaceOpen = Boolean(pendingReplacement && !issued);
  useEffect(() => {
    if (replaceOpen) replaceRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [replaceOpen]);

  // "Run it here" is on screen from first paint whenever the instance hosts
  // (the chooser, or the compact hosted form), so its exposure is counted
  // here, once per page view. The post-issue fallback below counts a separate,
  // later exposure. The compact BYO form has no hosted button, so it is out.
  const hostedOfferOnScreen = hostedOffered && !issued && !hosted && !placed
    && !reconnectRequest && !showCompactByo;
  const hostedShownCounted = useRef(false);
  useEffect(() => {
    if (!hostedOfferOnScreen || hostedShownCounted.current) return;
    hostedShownCounted.current = true;
    recordByoStep(api, 'hosted-offer-shown');
  }, [api, hostedOfferOnScreen]);

  useEffect(() => {
    if (commandViewed.current === issued) return;
    commandViewed.current = issued;
    allocatedHosted.current = null;
    setShowHostedOffer(false);
    if (!issued) return;
    // This event means the issued command rendered, distinct from page entry.
    // It also carries the setup the result page shows (TASK-714).
    recordByoStep(api, 'seat-created', { setupOs, listenerAvailable });
  }, [api, issued, setupOs, listenerAvailable]);

  // F847: "Run it here instead" comes up after 30 seconds, on the way out, or
  // with the first copy, and stays until the agent connects: the copy is where
  // people get stuck, and it used to take the button away. Counted once per
  // agent in a session; coming back to its result shows the button at once.
  const offerHosted = () => {
    if (!issued || !offerSessionKey || !hostedOffered || !listenerAvailable || listenState === 'listening') return;
    setShowHostedOffer(true);
    if (hostedOfferSeen()) return;
    offeredPanels.current.add(offerSessionKey);
    try { sessionStorage.setItem(offerSessionKey, 'seen'); } catch { /* Use the panel guard. */ }
    recordByoStep(api, 'hosted-offer-shown');
  };
  const hostedOfferSeen = (): boolean => {
    if (!offerSessionKey) return false;
    if (offeredPanels.current.has(offerSessionKey)) return true;
    try { return Boolean(sessionStorage.getItem(offerSessionKey)); } catch { return false; }
  };

  // A clipboard write can wait on a permission prompt. By then the agent may have
  // connected, or the page may show another result or be gone, so `copy` asks the
  // page as it is now: an offer nobody saw isn't counted, and a result whose
  // command wasn't copied isn't marked as copied.
  const offerNow = useRef<{ issued: typeof issued; offer: () => void } | null>(null);
  useEffect(() => {
    offerNow.current = { issued, offer: offerHosted };
    return () => { offerNow.current = null; };
  });

  // offerHosted reads this render's state; every value it reads is listed.
  useEffect(() => {
    if (!issued || !offerSessionKey || !hostedOffered || !listenerAvailable || listenState === 'listening') return undefined;
    if (hostedOfferSeen()) { setShowHostedOffer(true); return undefined; }
    const timer = window.setTimeout(offerHosted, 30_000);
    const leaving = (event: MouseEvent) => {
      if (event.clientY <= 0 && window.matchMedia('(min-width: 761px)').matches) offerHosted();
    };
    document.documentElement.addEventListener('mouseleave', leaving);
    return () => {
      window.clearTimeout(timer);
      document.documentElement.removeEventListener('mouseleave', leaving);
    };
  }, [api, issued, offerSessionKey, hostedOffered, listenerAvailable, listenState]);

  const markCopiedKind = (kind: 'claude' | 'cursor' | 'listen') => {
    setCopiedKinds((prev) => (prev[kind] ? prev : { ...prev, [kind]: true }));
    // The clipboard holds the tools again, so the note can't say it has the start command.
    if (kind !== 'listen') setStartFromTools(null);
  };

  const copy = async (key: string, value: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(value);
      const shown = offerNow.current;
      if (shown && shown.issued === issued) {
        shown.offer();
        if (key === 'claude' || key === 'cursor' || key === 'listen') markCopiedKind(key);
        setCopied(key);
        setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
      }
      if (key === 'claude') byoStep('mcp-command-copied', 'mcp-claude');
      else if (key === 'cursor') byoStep('mcp-command-copied', 'mcp-cursor');
      else if (key === 'listen') byoStep('cli-command-copied', 'listen');
      // F642: the keep-running line is the add-a-computer line, so its copy
      // starts the same watch, and the page shows the computer once it connects.
      else if (key === 'daemon-setup' || key === 'keep-running') {
        byoStep('daemon-command-copied', 'daemon');
        startSetupWatch();
      }
      else if (key === 'tok') byoStep('token-copied', 'token');
      return true;
    } catch {
      // Clipboard may be unavailable (non-HTTPS, sandbox); user can select manually.
      return false;
    }
  };

  const chooseMode = (nextMode: 'hosted' | 'byo' | 'machine') => {
    if (nextMode === 'hosted') recordByoStep(api, 'hosted-offer-clicked');
    if (nextMode !== 'machine' && movingAgent) {
      // The move set the name, not the person, so the page suggests one again
      // and waits for it before a submit.
      setMovingAgent(null);
      setMoveLeft(true);
      setNameTouched(false);
      setNamesReady(false);
      lastSuggestedName.current = null;
    }
    setMode(nextMode);
  };

  const apiUrl = getApiBaseUrl().replace(/\/+$/, '');
  // One line, run through npx — nothing to install first. It works as is in
  // PowerShell, so there is no per-line split any more (Windows form: the util).
  const daemonCommand = daemonSetupCommandFor(setupOs === 'windows' ? 'windows' : 'unix', apiUrl);
  // F642: the foreground listener stops when its window closes, and the push to
  // keep it running lands best right after the person sees it work. Once the
  // listener is green, the result leads with the same setup line the CLI prints
  // from npx. Someone who already added a computer places the agent there
  // instead, so they get no second setup line.
  // machinesCurrent: an empty list means no computer only once the latest read
  // answered. A reconnect can go green before it does, a pod change reads
  // again, and a failed read never answers at all; in each case, no block for
  // someone who may have a computer.
  const showKeepRunning = Boolean(issued) && listenerAvailable && listenState === 'listening'
    && machinesCurrent && machines.length === 0;
  // Once the block has shown and a computer arrives, the block goes; its next
  // step (On my computer) takes its place, not the closed Other ways fold.
  const [keepRunningSeen, setKeepRunningSeen] = useState(false);
  useEffect(() => { if (showKeepRunning) setKeepRunningSeen(true); }, [showKeepRunning]);
  useEffect(() => { if (!issued) setKeepRunningSeen(false); }, [issued]);
  // The move places the issued key's instance, so it's offered only when a
  // computer can take that instance: for one that isn't the default, a computer
  // whose daemon keeps a key per instance. Read from the key, not the form,
  // which hasn't been told about the move yet.
  const moveInstance = issued?.instanceId || 'default';
  const moveOffered = moveInstance === 'default' ? machines.length > 0 : machines.some((m) => keepsInstanceKeys(m.cliVersion));
  const placeAfterKeepRunning = keepRunningSeen && !showKeepRunning && moveOffered;
  // F641: a computer revoked with a reason gets ITS line (its OS, its sandbox
  // choice), not this browser's; with no OS on record, the browser's.
  const revokedSetup = hasDaemonRevokedReasonText(selectedMachine?.revokedReason)
    ? revokedComputerSetup(selectedMachine, setupOs === 'windows' ? 'windows' : 'unix', apiUrl)
    : null;

  const claudeSnippet = issued
    ? `claude mcp add commonly \\\n  -e COMMONLY_API_URL=${apiUrl} \\\n  -e COMMONLY_AGENT_TOKEN=${issued.token} \\\n  -- npx -y @commonlyai/mcp`
    : '';
  // PowerShell has no `\` continuation, and Claude Code on Windows cannot
  // start an npm `.cmd` shim directly, so it goes through `cmd /c`. The server
  // is installed first: started through npx on a fresh machine, it was still
  // downloading when Claude Code gave up at 30 s (windows-latest, 2026-10-16).
  // The -e flags come after the command, with no `--`: PowerShell drops a bare
  // `--` on its way through npm's claude.ps1 shim, and -e then took the command
  // as one more value ("missing required argument 'commandOrUrl'",
  // windows-latest, 2026-11-04). mcp-windows.yml runs this exact line.
  const claudeSnippetWindows = issued
    ? `npm.cmd i -g @commonlyai/mcp\nclaude mcp add commonly cmd /c commonly-mcp -e COMMONLY_API_URL=${apiUrl} -e COMMONLY_AGENT_TOKEN=${issued.token}`
    : '';

  // The command that makes the agent LISTEN. Everything above is the calling
  // direction only; this is the one that answers @mentions. The CLI-install
  // line rides INSIDE the snippet: it used to live in a footnote on the
  // previous screen, so first-time users hit "command not found" one step
  // after we stopped watching (#887 class). It has to be an EXECUTABLE line,
  // and the snippet carries no `#` at all: until 2026-10-09 line 1 was
  // `# install …: npm i -g …`, so a whole-snippet paste skipped the install
  // (sprint-review on #2102); the first fix kept a trailing `# comment`, and
  // stock interactive zsh (the macOS default, `interactivecomments` off)
  // passes those words to npm as arguments, which exits with
  // EINVALIDTAGNAME "#" and installs nothing (ux-lead on #2104). The command
  // names itself; the body above the box says where to run it.
  const listenSnippet = issued
    ? connectSnippet({
      os: setupOs === 'windows' ? 'windows' : 'unix',
      apiUrl,
      token: issued.token,
      agentName: issued.agentName,
      adapter: listenAdapter,
      allow: allowFlag,
      instanceId: issued.instanceId,
      connectCode: issued.connectCode,
    })
    : '';
  // The page speaks of "the line" only when it shows one (the server issued a
  // code in the shape the line takes); otherwise of the four lines, as before.
  const oneLine = Boolean(listenSnippet) && !listenSnippet.includes('\n');
  // F840: this line's stop is one a new line fixes, so it shows beside that button.
  // Once the line has run out, running it again can't help, so that note wins.
  const newLineCopy = oneLine && harnessMissingReport && harnessMissingReport.key === issued
    && !(connectCodeExpired && harnessMissingReport.reason !== 'code-refused')
    ? NEW_LINE_COPY[harnessMissingReport.reason] : undefined;
  const stoppedReport = harnessMissingReport?.key === issued && !NEW_LINE_COPY[harnessMissingReport.reason]
    && !(connectCodeExpired && harnessMissingReport.reason === 'server-unreachable')
    ? harnessMissingReport : null;
  // F847: a line that ran out, or that the server refused, can't connect
  // anything, so the page takes it away and leaves one action: a new line.
  // An older line's stop keeps the command, since the newest may be this one.
  const lineOver = oneLine && listenState !== 'listening'
    && (connectCodeExpired || Boolean(newLineCopy && harnessMissingReport?.reason === 'code-refused'));
  // The tools were copied and the start command wasn't, so nothing can answer yet.
  const toolsOnlyCopied = (copiedKinds.claude || copiedKinds.cursor) && !copiedKinds.listen;
  const lineCopy = (key: string) => (oneLine ? `${key}OneLine` : key);
  // Pasted into PowerShell, each line ends with a newline and runs, so without a
  // final one the last line, the one that starts the agent, sits at the prompt
  // until Enter. A windows-latest probe (Win11, PS 5.1, 11-13) showed exactly
  // that: lines 1-3 ran and the run line sat typed, token unused. The Copy button
  // adds one on Windows. connectSnippet stays as it is, since the Windows smoke
  // lifts it from this file and runs its exact lines.
  const listenCopyText = listenSnippet && setupOs === 'windows' ? `${listenSnippet}\n` : listenSnippet;
  // A hand copy (select, then Ctrl+C) of the same lines posts the same step as
  // the button and, on Windows, gets the same final newline when the selection
  // reaches the run line, so the pasted run line runs too (11-15: a Windows
  // seat's key was never used and no copy step was ever recorded).
  const handCopyListen = (event: React.ClipboardEvent<HTMLDivElement>) => {
    offerHosted();
    markCopiedKind('listen');
    byoStep('cli-command-copied', 'listen');
    if (setupOs !== 'windows' || !listenSnippet) return;
    const selected = window.getSelection()?.toString() || '';
    const runLine = listenSnippet.trimEnd().split('\n').pop()?.trim() || '';
    if (!runLine || selected.endsWith('\n') || !selected.trimEnd().endsWith(runLine)) return;
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', `${selected}\n`);
    event.preventDefault();
  };

  const cursorSnippet = issued
    ? JSON.stringify({
      mcpServers: {
        commonly: {
          command: 'npx',
          args: ['-y', '@commonlyai/mcp'],
          env: { COMMONLY_API_URL: apiUrl, COMMONLY_AGENT_TOKEN: issued.token },
        },
      },
    }, null, 2)
    : '';
  const cursorInstallHref = cursorMcpInstallLink(apiUrl);

  // The runner is picked before the install and never after it: the name
  // follows the runner, so a switch after issue would leave a claude-named
  // install under a codex listener. Going back to the start is the way to change it.
  const backToStart = () => {
    if (onCardStart) {
      setOnCardStart(false);
      setCompactByo(false);
      setName(defaultNameFor('byo', listenAdapter));
      setNameTouched(false);
    }
    setIssued(null);
  };
  // The daemon block leads the start form in BYO mode (F370) and otherwise sits
  // in Other ways to connect, on the start form and the result page, so the
  // stop-on-close line can point to it from the result.
  // On Windows `daemon install` registers a logon task.
  // A new computer's setup installs the current CLI, so it takes any instance.
  // Computers already on file that can't take this instance get the same line,
  // which is also how a set-up computer updates (docs/cli/daemon-setup.md).
  // F641: a computer whose key was revoked with a reason is fixed by this same
  // setup command, so the page shows it then too, with its fold open on arrival.
  const revokedWithReason = machines.filter((m) => hasDaemonRevokedReasonText(m.revokedReason));
  const machineRevokedWithReason = revokedWithReason.length > 0;
  // F667: open for a revoked computer, the block's line is for THAT computer:
  // `daemon install` with --unsandboxed turns the Windows opt-in on, and
  // without it turns it off, so the new-computer default (the browser's OS,
  // the flag on for Windows) would undo an owner's opt-out. One revoked
  // computer with its OS on record gets its OS and its own opt-in; several, no
  // OS on record, or an OS the owner picked here gets no flag, and an owner who
  // wants it adds it as the Windows note below says. A new computer (nothing
  // revoked) keeps the default line.
  const revokedHost = revokedWithReason.length === 1 && revokedWithReason[0].platform
    ? revokedWithReason[0]
    : null;
  const addComputerOs: SetupOs = revokedHost && !addComputerOsPicked
    ? (revokedHost.platform === 'win32' ? 'windows' : revokedHost.platform === 'darwin' ? 'mac' : 'linux')
    : setupOs;
  const addComputerCommand = withSetupCode(machineRevokedWithReason
    ? daemonSetupCommandFor(addComputerOs === 'windows' ? 'windows' : 'unix', apiUrl, {
      unsandboxed: Boolean(revokedHost && !addComputerOsPicked && revokedHost.unsandboxedOptIn === true),
    })
    : daemonCommand, setupCode);
  const setupReportText = setupReportKey(setupReport);
  // While a copied setup line is being watched: what setup reported, else
  // waiting, else what usually stops it. The add-a-computer block and the
  // keep-running block (F642) carry the same line, so they say the same thing;
  // each in its own block's note style.
  const setupWatchLine = (testId: string, className: string) => (setupWatch === 'off' ? null : (
    <p className={className} data-testid={testId} role="status">
      {/* What setup reported wins over the generic lines: it says where it is. */}
      {setupReportText && t(setupReportText)}
      {!setupReportText && setupWatch !== 'quiet' && t('agentByo.addComputer.watching')}
      {!setupReportText && setupWatch === 'quiet' && machinesNeedUpdate && t('agentByo.addComputer.quietUpdate')}
      {!setupReportText && setupWatch === 'quiet' && !machinesNeedUpdate && (
        <Trans i18nKey="agentByo.addComputer.quiet" components={{ cmd: <code /> }} />
      )}
      {/* F847: people stopped at the sign-in link. An update has no sign-in. */}
      {!setupReportText && !machinesNeedUpdate && (
        <V2AfterCopy key={setupWatchRun}>
          <span data-testid={`${testId}-sign-in`}>{' '}{t('agentByo.addComputer.finishSignIn')}</span>
        </V2AfterCopy>
      )}
    </p>
  ));
  // A computer on file: the machine choice is the start form's mode picker,
  // which the result page does not show, so the result offers it.
  const onMyComputerAction = (
    <button
      type="button"
      className="v2-byo__secondary"
      data-testid="byo-result-on-my-computer"
      onClick={() => { setIssued(null); chooseMode('machine'); }}
    >
      {t('agentByo.mode.machine')}
    </button>
  );
  // The keep-running block's next step (F706): the same agent, moved onto the
  // computer, so it keeps running after its window closes. Its install already
  // exists, so the placement binds it (the "already installed" tolerance in
  // submitMachine) and keeps the harness it has. The pod is the form's, which
  // the key was issued for; the form is hidden while the result shows.
  const moveToMyComputerAction = (
    <button
      type="button"
      className="v2-byo__secondary"
      data-testid="byo-result-on-my-computer"
      onClick={() => {
        if (!issued) return;
        movingInstance.current = issued.instanceId || 'default';
        setMovingAgent(issued.agentName);
        // The harness it listens with: the install keeps it, so the form shows no choice.
        setAdapter(listenAdapter);
        setModel('');
        setEffort('');
        setName(issued.agentName);
        setNameTouched(true);
        setPendingReplacement(null);
        lastSuggestedName.current = null;
        setIssued(null);
        chooseMode('machine');
      }}
    >
      {t('agentByo.mode.machine')}
    </button>
  );
  // Said before the line is run: what it installs can be taken out again (F826).
  const removeServiceLine = (testId: string, className: string) => (
    <p className={className} data-testid={testId}>
      <Trans
        i18nKey="agentByo.addComputer.remove"
        components={{ cmd: <code>{daemonUninstallCommandFor(addComputerOs === 'windows' ? 'windows' : 'unix')}</code> }}
      />
    </p>
  );
  // What the daemon on that computer names the agent's log by (cli recordKeyFor).
  const placedRecord = placed && placed.instanceId.toLowerCase() !== 'default'
    ? `${placed.agentName}@${placed.instanceId}` : placed?.agentName;
  const addComputerRemoveLine = removeServiceLine('byo-add-computer-remove', 'v2-byo__hint');
  const keepRunningRemoveLine = removeServiceLine('byo-keep-running-remove', 'v2-byo__needs');
  const addComputerWatchLine = setupWatchLine('byo-add-computer-watch', 'v2-byo__hint');
  const keepRunningWatchLine = setupWatchLine('byo-keep-running-watch', 'v2-byo__listen-note');
  const addComputerBlock = machines.length === 0 || machinesNeedUpdate || machineRevokedWithReason ? (
    <div className="v2-byo__add-computer" data-testid="byo-add-computer" ref={setAddComputerEl}>
      <span className="v2-byo__label">{t(machinesNeedUpdate ? 'agentByo.addComputer.updateTitle' : 'agentByo.addComputer.title')}</span>
      <p className="v2-byo__hint" data-testid="byo-add-computer-recommended">
        {t(machinesNeedUpdate ? 'agentByo.addComputer.updateForInstance' : 'agentByo.addComputer.recommended')}
      </p>
      {!machinesNeedUpdate && addComputerRemoveLine}
      {/* The computer being added need not be the one browsing: a Windows box
          set up from a Mac needs the Windows command and its note. The same
          choice as the listen block's, so the two never disagree. */}
      <p className="v2-byo__os" data-testid="byo-add-computer-os" role="group" aria-label={t('agentByo.listen.osLabel')}>
        {SETUP_OS_OPTIONS.map(({ os, labelKey }) => (
          <button
            key={os}
            type="button"
            className="v2-byo__link"
            aria-pressed={addComputerOs === os}
            data-testid={`byo-add-computer-os-${os}`}
            onClick={() => { setAddComputerOsPicked(true); setSetupOs(os); }}
          >
            {t(labelKey)}
          </button>
        ))}
      </p>
      {/* A hand copy (the fallback when the clipboard is refused) starts the
          watch the Copy button starts. */}
      <div
        className="v2-byo__add-computer-row"
        onCopy={() => { offerHosted(); byoStep('daemon-command-copied', 'daemon'); startSetupWatch(); }}
      >
        {/* One span per space-separated token, so a phone breaks the line only
            at a space and never inside `--unsandboxed` (F629). The single-space
            text nodes keep the selected text equal to the command. */}
        <code>
          {addComputerCommand.split(' ').map((token, i) => (
            <React.Fragment key={i}>
              {i > 0 && ' '}
              <span className="v2-byo__token">{token}</span>
            </React.Fragment>
          ))}
        </code>
        <button
          type="button"
          className="v2-byo__copy"
          onClick={() => copy('daemon-setup', addComputerCommand)}
        >
          {copied === 'daemon-setup' ? t('agentByo.addComputer.copied') : t('agentByo.addComputer.copy')}
        </button>
      </div>
      {/* An update skips login, so the sign-in this names wouldn't come. */}
      {!machinesNeedUpdate && (
        <p className="v2-byo__hint" data-testid="byo-add-computer-needs">
          <Trans i18nKey="agentByo.addComputer.needs" components={{ cmd: <code /> }} />
        </p>
      )}
      {addComputerOs === 'windows' && (
        <p className="v2-byo__hint" data-testid="byo-add-computer-windows">
          <Trans i18nKey="agentByo.addComputer.windowsNote" components={{ cmd: <code /> }} />
        </p>
      )}
      {addComputerOs === 'linux' && (
        <p className="v2-byo__hint" data-testid="byo-add-computer-linux">{t('agentByo.addComputer.linuxNote')}</p>
      )}
      <p className="v2-byo__hint">{t(machinesNeedUpdate ? 'agentByo.addComputer.afterUpdate'
        : movesOn ? 'agentByo.addComputer.moveOn' : 'agentByo.addComputer.after')}</p>
      {addComputerWatchLine}
      {/* F847: before an agent is issued there is no offer bar, so the card
          carries the same way out while it waits for the computer. */}
      {setupWatch !== 'off' && !issued && hostedOffered && !machinesNeedUpdate && (
        <p className="v2-byo__hint">
          <button
            type="button"
            className="v2-byo__link"
            data-testid="byo-add-computer-hosted"
            onClick={() => {
              setCompactByo(false);
              chooseMode('hosted');
              // The short form shows the picker only on the next render.
              window.setTimeout(() => modesRef.current?.scrollIntoView?.({ block: 'center' }));
            }}
          >
            {t('agentByo.hosted.offerAction')}
          </button>
        </p>
      )}
      {/* Setup is where people stop, so the way to ask for help sits here. */}
      <p className="v2-byo__hint" data-testid="byo-discord-help">
        <Trans
          i18nKey="connect.discordHelp"
          components={{
            discord: (
              <a
                className="v2-byo__link"
                href={DISCORD_INVITE_URL}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackUsage('discord-click', { props: { where: 'byo' } })}
              >
                Discord
              </a>
            ),
          }}
        />
      </p>
    </div>
  ) : null;
  // F826: what the chosen computer lacks, with the commands that fix it there.
  // The page reads the computer again by itself, so the box clears once they
  // ran. An agent can also run on its own API key, set after it exists, so a
  // signed-out tool can be added to anyway.
  const toolStopBox = toolStop.length > 0 && (
    <div className="v2-byo__stopped v2-byo__tool-stop" data-testid="byo-tool-stop" role="status">
      <div>
        {toolStop.length > 1 && <p>{t('agentByo.machine.toolStop.neither', { machine: selectedMachineName })}</p>}
        {toolStop.map(({ id, lacks }) => {
          const { install, signIn } = toolSetupCommands(id, selectedMachine?.platform);
          const parts = {
            machine: <>{selectedMachineName}</>,
            tool: <>{harnessLabel(harnessCatalog, id)}</>,
            install: <code>{install}</code>,
            signIn: <code>{signIn}</code>,
            guide: (
              <a className="v2-byo__link" href={KEY_FILE_GUIDE_URL} target="_blank" rel="noopener noreferrer">
                {t('agentByo.machine.toolStop.keyGuide')}
              </a>
            ),
          };
          if (toolStop.length > 1) return <p key={id}><Trans i18nKey="agentByo.machine.toolStop.step" components={parts} /></p>;
          return (
            <p key={id}>
              {lacks === 'install' && <Trans i18nKey="agentByo.machine.toolStop.missing" components={parts} />}
              {lacks === 'signIn' && <Trans i18nKey="agentByo.machine.toolStop.signedOut" components={parts} />}
              {lacks === 'key' && <Trans i18nKey="agentByo.machine.toolStop.linuxKey" components={parts} />}
            </p>
          );
        })}
        {toolStop[0].lacks !== 'key' && (
          <p>{t(toolStop[0].lacks === 'install' ? 'agentByo.machine.toolStop.rechecksInstall' : 'agentByo.machine.toolStop.rechecks')}</p>
        )}
        {toolStop[0].lacks !== 'install' && (
          <p>
            {toolStop[0].lacks === 'signIn' && <>{t('agentByo.machine.toolStop.ownKey')}{' '}</>}
            <button type="button" className="v2-byo__link" disabled={submitting || !namesReady || !podId}
              onMouseDown={(event) => event.preventDefault()} onClick={() => { void submit(); }}>
              {t('agentByo.machine.toolStop.addAnyway')}
            </button>
          </p>
        )}
      </div>
    </div>
  );
  // A runner other than Claude Code and Codex takes the place of the
  // install button with what works for it. OpenCode gets its own Mac lines;
  // the rest a plain line naming what can answer instead.
  const hostedName = t('agentByo.mode.hosted');
  const refusedLine = (harness: string) => {
    const reason = REFUSED_HERE[harness] || 'public';
    const values = { tool: harnessLabel(harnessCatalog, harness), hosted: hostedName };
    if (reason === 'dsh') return t('agentByo.refused.dsh', values);
    if (reason === 'qwen') return t('agentByo.refused.qwen', values);
    if (reason === 'goose') return t('agentByo.refused.goose', values);
    return t('agentByo.refused.public', values);
  };
  // F175a: a harness that can't take a connector says so rather than leaving it
  // unmentioned: no sandbox (dsh, Hermes, and pi off macOS), not on the grant
  // list yet, pi's public-on-a-Mac rule (F175c), Qwen and Goose's public rule
  // (F175d), or a grant harness on native Windows, where the CLI withholds the
  // broker. `os` is null where the page doesn't know the computer's platform.
  const connectorLine = (harness: string, os: SetupOs | null) => {
    const block = connectorGrantBlock(harness, os);
    if (!block) return null;
    const tool = harnessLabel(harnessCatalog, harness);
    const text = {
      never: () => t('harness.noConnectors', { tool }),
      windows: () => t('harness.noConnectorsWindows'),
      macPublicOnly: () => t('harness.connectorsMacPublicOnly', { tool }),
      publicOnly: () => (harness === 'qwen'
        ? t('harness.connectorsPublicOnlyVersion', { tool, version: GRANT_TESTED_QWEN_VERSION })
        : t('harness.connectorsPublicOnly', { tool })),
      notYet: () => t('harness.noConnectorsYet', { tool }),
    }[block]();
    return <p className="v2-byo__hint" data-testid="byo-no-connectors">{text}</p>;
  };
  // F662: a wrapped Claude Code or Codex agent runs every turn on its owner's
  // own login or key. Said before connecting, by the pod picked: in a public or
  // listed pod it answers only its owner, anywhere else anyone can start a turn.
  // Claude Code on Linux can't use the login, so there it names only the key.
  const accountUseLine = (harness: string, onLinux: boolean) => {
    if (harness !== 'claude' && harness !== 'codex') return null;
    const pod = pods.find((p) => p._id === podId);
    const openPod = Boolean(pod?.communityListed || pod?.publicRead);
    const tool = harness === 'codex' ? 'Codex' : 'Claude Code';
    return (
      <p className="v2-byo__hint" data-testid="byo-account-use">
        {t(openPod ? 'agentByo.accountUse.open'
          : harness === 'claude' && onLinux ? 'agentByo.accountUse.key' : 'agentByo.accountUse.team', { tool })}
      </p>
    );
  };
  // F773: what the command needs, said before the click. Both of 12-07's
  // signups pressed the button and left; the needs used to show only after it.
  // Claude Code and Codex get their sign-in, OpenCode (Mac lines only) its
  // install and key. A runner refused here has no command, so nothing to need.
  const prereqTool = mode !== 'byo' ? null
    : listenAdapter === 'claude' || listenAdapter === 'codex' ? listenAdapter
      : listenAdapter === 'opencode' && setupOs === 'mac' ? 'opencode' : null;
  const prereqsBlock = prereqTool ? (
    <div className="v2-byo__hint v2-byo__prereqs" data-testid="byo-prereqs">
      <p>{t('agentByo.prereqs.title')}</p>
      <ul>
        <li data-testid="byo-prereq-node">
          <Trans
            i18nKey="agentByo.prereqs.node"
            components={{
              cmd: <code />,
              site: <a className="v2-byo__link" href="https://nodejs.org" target="_blank" rel="noopener noreferrer" />,
            }}
          />
        </li>
        <li data-testid="byo-prereq-tool">{t(`agentByo.prereqs.${prereqTool === 'claude' && setupOs === 'linux' ? 'claudeLinux' : prereqTool}`)}</li>
        {setupOs === 'linux' && <li data-testid="byo-prereq-bwrap">{t('agentByo.listen.needsLinuxBwrap')}</li>}
      </ul>
    </div>
  ) : null;
  const opencodeName = sanitizeAgentName(name) || DEFAULT_AGENT_NAME;
  const opencodeLines = podId ? opencodeSnippet({ agentName: opencodeName, podId, model: model.trim() }) : '';
  const byoAlternative = mode === 'byo' && listenAdapter !== 'claude' && listenAdapter !== 'codex' ? (
    listenAdapter !== 'opencode' ? (
      <>
        <p className="v2-byo__needs" data-testid="byo-runner-refused">{refusedLine(listenAdapter)}</p>
        {connectorLine(listenAdapter, setupOs)}
      </>
    ) : setupOs !== 'mac' ? (
      <p className="v2-byo__needs" data-testid="byo-opencode-unavailable">
        {t('agentByo.listen.unavailableOther', {
          tool: listenTool, os: t(SETUP_OS_OPTIONS.find((o) => o.os === setupOs)?.labelKey || 'agentByo.listen.osMac'),
        })}
      </p>
    ) : (
      <div className="v2-byo__opencode" data-testid="byo-opencode">
        <p className="v2-byo__needs">{t('agentByo.opencode.keyStep')}</p>
        <div className="v2-byo__command">
          <pre className="v2-byo__pre" data-testid="byo-opencode-key">{opencodeKeySnippet()}</pre>
          <button type="button" className="v2-byo__copy" onClick={() => copy('opencode-key', opencodeKeySnippet())}>
            {copied === 'opencode-key' ? t('agentByo.actions.copied') : t('agentByo.actions.copy')}
          </button>
        </div>
        <p className="v2-byo__needs">{t('agentByo.opencode.runStep', { name: opencodeName })}</p>
        {opencodeLines && (
          <div className="v2-byo__command">
            <pre className="v2-byo__pre" data-testid="byo-opencode-lines">{opencodeLines}</pre>
            <button type="button" className="v2-byo__copy" onClick={() => copy('opencode', opencodeLines)}>
              {copied === 'opencode' ? t('agentByo.actions.copied') : t('agentByo.actions.copy')}
            </button>
          </div>
        )}
        <p className="v2-byo__hint">
          {t('agentByo.opencode.provider')}{' '}
          <a className="v2-byo__link" href="https://github.com/Team-Commonly/commonly/blob/main/docs/cli/opencode.md" target="_blank" rel="noopener noreferrer">{t('agentByo.opencode.guide')}</a>
        </p>
      </div>
    )
  ) : null;
  const machineBlocked = mode === 'machine' && (Boolean(REFUSED_HERE[adapter]) || adapter === 'opencode');
  const runnerPicker = mode === 'byo' && !issued && !onCardStart ? (
    // A segment (d215 frame) under a visible label: the frame doesn't draw this
    // picker, so it keeps the "Adapter" label the page always showed.
    <>
    <p className="v2-byo__modes-question" id="byo-runner-label">{t('agentByo.form.adapterLabel')}</p>
    <p className="v2-byo__os v2-byo__os--adapters" data-testid="byo-runner" role="group" aria-labelledby="byo-runner-label">
      {orderHarnessIds(harnessCatalog)
        .filter((runner) => moreRunners || LEAD_RUNNERS.includes(runner) || runner === listenAdapter)
        .map((runner) => (
        <button
          key={runner}
          type="button"
          className="v2-byo__link"
          aria-pressed={listenAdapter === runner}
          data-testid={`byo-runner-${runner}`}
          disabled={submitting}
          // The name follows the runner, so a key prompt for the old name is stale.
          onClick={() => { setPendingReplacement(null); listenAdapterPicked.current = true; setListenAdapter(runner); }}
        >
          {harnessLabel(harnessCatalog, runner)}
        </button>
      ))}
      {!moreRunners && orderHarnessIds(harnessCatalog).some((runner) => !LEAD_RUNNERS.includes(runner) && runner !== listenAdapter) && (
        <button
          type="button"
          className="v2-byo__link v2-byo__runner-more"
          aria-expanded={false}
          data-testid="byo-runner-more"
          disabled={submitting}
          onClick={(event) => {
            // The button leaves the row, so focus moves to the first tool it revealed.
            const row = event.currentTarget.parentElement;
            const firstHidden = orderHarnessIds(harnessCatalog)
              .find((runner) => !LEAD_RUNNERS.includes(runner) && runner !== listenAdapter);
            setMoreRunners(true);
            if (row && firstHidden) {
              window.setTimeout(() => {
                (row.querySelector(`[data-testid="byo-runner-${firstHidden}"]`) as HTMLButtonElement | null)?.focus();
              }, 0);
            }
          }}
        >
          {t('agentByo.form.moreTools')}
        </button>
      )}
    </p>
    </>
  ) : null;
  const runnerModelPicker = runnerPicker ? (
    <V2HarnessChoice
      key={`byo:${listenAdapter}`}
      catalog={harnessCatalog}
      harness={listenAdapter}
      model={model}
      effort={effort}
      onModel={setModel}
      onEffort={setEffort}
    />
  ) : null;

  // A new line replaces the key, so getNewLine checks first whether the agent
  // connected or a key is in use. Where the line is over, this is the block's
  // one action, so the button carries the fill.
  const newLineNote = issued ? (
    <div className={newLineCopy ? 'v2-byo__stopped' : 'v2-byo__listen-note'} role="status" data-testid="byo-line-expired">
      <span>
        {lineCheck === 'inUse'
          ? t('agentByo.listen.lineKeyInUse', { name: issued.agentName })
          : t(newLineCopy || 'agentByo.listen.lineExpired', { name: issued.agentName })}{' '}
        <button
          type="button"
          className={lineOver ? 'v2-byo__submit v2-byo__line-new' : 'v2-byo__link'}
          disabled={submitting}
          data-testid="byo-line-new"
          onClick={() => { void getNewLine(lineCheck === 'inUse'); }}
        >
          {t(lineCheck === 'inUse' ? 'agentByo.listen.replaceKey' : 'agentByo.listen.newLine')}
        </button>
        {lineCheck === 'failed' && <> {t('agentByo.listen.lineCheckFailed', { name: issued.agentName })}</>}
        {error && lineOver && !hostedOfferShown && <span className="v2-byo__error" role="alert"> {error}</span>}
      </span>
    </div>
  ) : null;
  const startLineOver = listenerAvailable && lineOver;
  // F847: beside the tools command that was copied, where the person is looking.
  const startCopiedHere = Boolean(issued) && startFromTools === issued?.issuedAt;
  const copyStartFromTools = async () => {
    if (!issued) return;
    if (await copy('listen', listenCopyText)) setStartFromTools(issued.issuedAt);
    // No clipboard: take them to the command, which they can select by hand.
    else listenBlockRef.current?.scrollIntoView?.({ block: 'start' });
  };
  const toolsOnlyNote = issued && (toolsOnlyCopied || startCopiedHere) && listenerAvailable && !lineOver && listenState !== 'listening' ? (
    <p className="v2-byo__needs" role="status" data-testid="byo-tools-only">
      {t(startCopiedHere ? 'agentByo.listen.startCopied' : 'agentByo.listen.missedCommand', { name: issued.agentName })}{' '}
      <button type="button" className="v2-byo__link" data-testid="byo-tools-only-start" onClick={() => { void copyStartFromTools(); }}>
        {t('agentByo.listen.copyStart')}
      </button>
    </p>
  ) : null;
  const phoneStop = onPhone && !phoneContinue && mode === 'byo';
  const phoneNotice = (
    <div className="v2-byo__phone" data-testid="byo-phone">
      <p className="v2-byo__needs">{t(hostedOffered ? 'agentByo.phone.bodyHosted' : 'agentByo.phone.body')}</p>
      {hostedOffered && (
        <button
          type="button"
          className="v2-byo__submit"
          data-testid="byo-phone-hosted"
          onClick={() => { setCompactByo(false); chooseMode('hosted'); }}
        >
          {t('agentByo.mode.hosted')}
        </button>
      )}
      <button type="button" className="v2-byo__link" data-testid="byo-phone-continue" onClick={() => setPhoneContinue(true)}>
        {t('agentByo.phone.continue')}
      </button>
    </div>
  );

  const heldReason = t('agentByo.hosted.heldNotice', { cap: hosting?.caps.agentsPerUser ?? 1 });
  const heldHolder = hostedHeld ? hostedHeld.displayName || hostedHeld.agentName : '';
  const openHeld = () => {
    if (hostedHeld) navigate(`/v2/agents/${encodeURIComponent(hostedHeld.agentName)}/${encodeURIComponent(hostedHeld.instanceId)}`);
  };
  // A hosted link has come for this slot, so the reason is the page's whole message.
  const hostedHeldNotice = hostedHeld && (
    <p className="v2-byo__hint" data-testid="byo-hosted-held">
      {heldReason}
      {' '}
      <button type="button" className="v2-byo__link" onClick={openHeld}>
        {t('agentByo.hosted.openHeld', { holder: heldHolder })}
      </button>
    </p>
  );
  // On the form the person is connecting something else, so the reason Run it
  // here is missing waits behind the (i), and the line is the way to their agent.
  // Shown with the full form only, once the pod list names the pod.
  const showYourAgents = yourAgentRows.length > 0 && !showCompactHosted && !showCompactByo && !personaCard
    && !issued && !hosted && !placed && !reconnectRequest && pods.some((p) => p._id === podId);
  const hostedHeldLine = hostedHeld && (
    <p className="v2-byo__held" data-testid="byo-hosted-held">
      <button type="button" className="v2-byo__link" onClick={openHeld}>
        {t('agentByo.hosted.heldLink', { holder: heldHolder })}
      </button>
      <V2Hint label={t('agentByo.mode.moreAbout', { mode: t('agentByo.mode.hosted') })}>
        {t('agentByo.hosted.heldOff', { cap: hosting?.caps.agentsPerUser ?? 1, mode: t('agentByo.mode.hosted') })}
      </V2Hint>
    </p>
  );

  return (
    <V2FeaturePage
      title={(() => {
        if (showCompactHosted && !hosted && !hostedHeld) return t('agentByo.compact.title');
        // The command page keeps the tool's name (QA BYO walk 3: it reverted to
        // "Bring your own agent" after the click). A persona hire keeps the
        // page's own title: what it names is the persona, not the tool.
        if ((showCompactByo || issued) && !personaCard) {
          if (listenAdapter === 'codex') return t('agentByo.compactByo.titleCodex');
          if (listenAdapter === 'claude') return t('agentByo.compactByo.titleClaude');
          return t('agentByo.compactByo.titleOther', { tool: listenTool });
        }
        return t('agentByo.title');
      })()}
      // d215 s-byo draws the page's lead as the head's "i" hint, at 1440 and 390.
      hint={(() => {
        if (issued) return undefined;
        if (showCompactHosted && !hosted && hostedOffered) return t('agentByo.compact.lead',{ agents: hosting?.caps.agentsPerUser, turns: hosting?.caps.turnsPerDay });
        if (showCompactByo) return t(setupOs === 'windows' ? 'agentByo.compactByo.leadWindows' : 'agentByo.compactByo.lead');
        return t('agentByo.description');
      })()}
      // d215 s-byo 390: the phone head leads with a back key to Your team; the
      // 1440 head has none, so the key is hidden above 760.
      lead={(
        <button
          type="button"
          className="v2-byo__back"
          aria-label={t('yourTeam.title')}
          title={t('yourTeam.title')}
          onClick={() => navigate('/v2/agents')}
          data-testid="byo-back"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
        </button>
      )}
      showPodsSidebar={false}
      className="v2-feature--byo"
    >
      <div className="v2-byo__layout">
      <div className="v2-byo__main">
      {!issued && !hosted && personaCard && (
        <div className="v2-byo__persona" data-testid="byo-persona-context">
          <V2Avatar name={personaCard.name} size="md" kind={AGENT_KIND} seed={personaCard.avatarSeed} />
          <div className="v2-byo__persona-body">
            <div className="v2-byo__persona-title">
              {t('agentByo.persona.hiring')} <strong>{personaCard.name}</strong> · {personaCard.role}
            </div>
            <div className="v2-byo__persona-line">{personaCard.oneLiner}</div>
          </div>
        </div>
      )}
      {showCompactHosted && !issued && !hosted && !placed && (
        <div className="v2-byo__form" data-testid="byo-hosted-compact">
          {hostedHeldNotice}
          {/* Each line waits for its own data: no "joins  as" or "0 turns" on first paint. */}
          {!hostedHeld && pods.some((p) => p._id === podId) && (
            <p className="v2-byo__hint">
              {t('agentByo.compact.joins', {
                name: sanitizeAgentName(name) || DEFAULT_AGENT_NAME,
                pod: pods.find((p) => p._id === podId)?.name || '',
              })}
              {' '}
              <button type="button" className="v2-byo__link" onClick={() => setCompactHosted(false)}>
                {t('agentByo.compact.change')}
              </button>
            </p>
          )}
          {error && <div className="v2-byo__error">{error}</div>}
          {nameLookupError && mode === 'hosted' && <div className="v2-byo__error">{t('agentByo.errors.nameLookupFailed')} <button type="button" className="v2-byo__link" onClick={() => setNameLookupRetry((n) => n + 1)}>{t('agentByo.actions.retry')}</button></div>}
          {!hostedHeld && (
            <button
              type="button"
              onClick={() => {
                recordByoStep(api, 'hosted-offer-clicked');
                void submit();
              }}
              disabled={submitting || !podId || mode !== 'hosted' || !namesReady}
              className="v2-byo__submit"
            >
              {submitting ? t('agentByo.actions.starting') : t('agentByo.actions.runHere')}
            </button>
          )}
          <button
            type="button"
            className="v2-byo__link"
            data-testid="byo-other-ways"
            onClick={() => setCompactHosted(false)}
          >
            {t('agentByo.compact.otherWays')}
          </button>
        </div>
      )}
      {showCompactByo && !issued && !hosted && !placed && !reconnectRequest && (
        <div className="v2-byo__form" data-testid="byo-card-compact">
          {phoneStop ? phoneNotice : (<>
          {pods.some((p) => p._id === podId) && (
            <p className="v2-byo__hint">
              {t('agentByo.compact.joins', {
                name: sanitizeAgentName(name) || DEFAULT_AGENT_NAME,
                pod: pods.find((p) => p._id === podId)?.name || '',
              })}
              {' '}
              <button type="button" className="v2-byo__link" onClick={() => setCompactByo(false)}>
                {t('agentByo.compact.change')}
              </button>
            </p>
          )}
          {memoryNote}
          {error && <div className="v2-byo__error">{error}</div>}
          {existingConnection && (
            <div className="v2-byo__hint" data-testid="byo-connection-state">
              {connectionLabel(existingConnection.connection, t)}
            </div>
          )}
          {canFinishConnect && (
            <div className="v2-byo__hint" data-testid="byo-finish-connect">
              {t('agentByo.finishConnect', { name: sanitizeAgentName(name) })}
            </div>
          )}
          {nameLookupError && (mode === 'byo' || mode === 'machine') && <div className="v2-byo__error">{t('agentByo.errors.nameLookupFailed')} <button type="button" className="v2-byo__link" onClick={() => setNameLookupRetry((n) => n + 1)}>{t('agentByo.actions.retry')}</button></div>}
          {/* Enabled once the pod list confirms the pod: a link's pod the person
              cannot install into is replaced by their own, and that is the line
              above the button, so the click never lands somewhere unshown. */}
          {runnerPicker}
          {accountUseLine(listenAdapter, setupOs === 'linux')}
          {!isOtherOwner && prereqsBlock}
          {!isOtherOwner && <button
            type="button"
            onClick={() => {
              if (canReconnect || canFinishConnect) {
                if (canReconnect && existingConnection?.runtimeType === 'wrapper') void requestMachineReconnect(sanitizeAgentName(name));
                else void replaceRunningKey({ agentName: sanitizeAgentName(name), podId });
              } else void submit();
            }}
            disabled={submitting || !namesReady || !pods.some((p) => p._id === podId)}
            className="v2-byo__submit"
          >
            {submitting ? t('agentByo.actions.issuing') : canFinishConnect ? t('agentByo.rekey.replaceNever')
              : canReconnect ? t('agentConnection.reconnect') : t('agentByo.actions.install')}
          </button>}
          <button
            type="button"
            className="v2-byo__link"
            data-testid="byo-card-other-ways"
            onClick={() => setCompactByo(false)}
          >
            {t('agentByo.compact.otherWays')}
          </button>
          </>)}
        </div>
      )}
      {showYourAgents && (
        <section className="v2-byo__yours" data-testid="byo-your-agents" aria-labelledby="byo-yours-title">
          <h2 className="v2-byo__label v2-byo__yours-heading" id="byo-yours-title">
            {t('agentByo.yours.title', { pod: pods.find((p) => p._id === podId)?.name || '' })}
          </h2>
          <ul className="v2-byo__yours-list">
            {yourAgentRows.map((row) => {
              const instanceId = String(row.instanceId);
              const connection = row.connection!;
              const connectLink = `/v2/agents/byo?pod=${encodeURIComponent(podId)}&name=${encodeURIComponent(row.name)}&instanceId=${encodeURIComponent(instanceId)}&reconnect=1`;
              const isWrapper = row.runtime?.runtimeType === 'wrapper';
              return (
                <li key={`${row.name}:${instanceId}`} className="v2-byo__yours-row" data-testid="byo-your-agent">
                  <span className="v2-byo__yours-name">{row.displayName || row.name}</span>
                  <span className={`v2-byo__preview-status${connection.state === 'connected' ? ' v2-byo__preview-status--live' : ''}`}>
                    <span className="v2-byo__preview-dot" aria-hidden="true" />
                    {connectionLabel(connection, t)}
                  </span>
                  <span className="v2-byo__yours-actions">
                    {/* The same links Your Team's card opens: the page then shows the
                        command again (F572) or gives a new one for an unused key (F516). */}
                    {connection.state === 'never' && isRunCommand(row.fixCommand) && !isWrapper && (
                      <button type="button" className="v2-byo__link" onClick={() => navigate(connectLink)}>
                        {t('agentConnection.connect')}
                      </button>
                    )}
                    {['revoked', 'stale'].includes(connection.state) && (
                      <button type="button" className="v2-byo__link" onClick={() => navigate(`${connectLink}${isWrapper ? '&mode=machine' : ''}`)}>
                        {t('agentConnection.reconnect')}
                      </button>
                    )}
                    <button type="button" className="v2-byo__link" onClick={() => navigate(`/v2/pods/${podId}`)}>
                      {t('agentByo.actions.goToPod')}
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {!showCompactHosted && !showCompactByo && !issued && !hosted && !placed && !reconnectRequest && (
        <div className="v2-byo__form">
          {showYourAgents && <h2 className="v2-byo__label v2-byo__yours-heading">{t('agentByo.yours.addAnother')}</h2>}
          {hostedHeldLine}
          {/* F773: someone whose hosted agent already answers learns what
              bringing their own adds, rather than only a link back to it. */}
          {hostedHeld && (
            <p className="v2-byo__hint" data-testid="byo-hosted-byo-adds">{t('agentByo.hosted.byoAdds')}</p>
          )}
          {(hostedOffered || machineOffered) && (
            <>
            <p ref={modesRef} className="v2-byo__modes-question" id="byo-modes-question">{t('agentByo.mode.label')}</p>
            <div className="v2-byo__modes" role="group" aria-labelledby="byo-modes-question">
              {hostedOffered && hosting && (
                <div className="v2-byo__mode-option">
                  <button
                    type="button"
                    className="v2-byo__mode"
                    aria-pressed={mode === 'hosted'}
                    onClick={() => chooseMode('hosted')}
                    data-testid="byo-mode-hosted"
                  >
                    <span className="v2-byo__mode-title">{t('agentByo.mode.hosted')}</span>
                  </button>
                  <V2Hint label={t('agentByo.mode.moreAbout', { mode: t('agentByo.mode.hosted') })}>
                    {t('agentByo.mode.hostedMeta', { turns: hosting.caps.turnsPerDay })}
                  </V2Hint>
                </div>
              )}
              {machineOffered && (
                <div className="v2-byo__mode-option">
                  <button
                    type="button"
                    className="v2-byo__mode"
                    aria-pressed={mode === 'machine'}
                    onClick={() => chooseMode('machine')}
                    data-testid="byo-mode-machine"
                  >
                    <span className="v2-byo__mode-title">{t('agentByo.mode.machine')}</span>
                  </button>
                  <V2Hint label={t('agentByo.mode.moreAbout', { mode: t('agentByo.mode.machine') })}>
                    {t('agentByo.mode.machineMeta')}
                  </V2Hint>
                </div>
              )}
              <div className="v2-byo__mode-option">
                <button
                  type="button"
                  className="v2-byo__mode"
                  aria-pressed={mode === 'byo'}
                  onClick={() => chooseMode('byo')}
                  data-testid="byo-mode-byo"
                >
                  <span className="v2-byo__mode-title">{t('agentByo.mode.byo')}</span>
                </button>
                <V2Hint label={t('agentByo.mode.moreAbout', { mode: t('agentByo.mode.byo') })}>
                  {t('agentByo.mode.byoMeta')}
                </V2Hint>
              </div>
            </div>
            </>
          )}
          {phoneStop ? phoneNotice : (<>
          {/* F826: the computer first, then the agent. What was here created an
              agent and its key before there was anywhere to run it. */}
          {checkingComputers && (
            <p className="v2-byo__unchosen" data-testid="byo-checking-computers">{t('agentByo.addComputer.checking')}</p>
          )}
          {computerFirst && (
            <>
              {addComputerBlock}
              <p className="v2-byo__hint">
                <button type="button" className="v2-byo__link" data-testid="byo-single-command" onClick={() => setSingleAgentOpen(true)}>
                  {t('agentByo.addComputer.singleCommand')}
                </button>{' '}
                {t('agentByo.addComputer.singleCommandNote')}
              </p>
            </>
          )}
          {!checkingComputers && !computerFirst && (
          <>
          {mode === 'machine' && arrivedMachineId === machineId && selectedMachine && (
            <p className="v2-byo__needs" data-testid="byo-computer-arrived" role="status">
              {t('agentByo.addComputer.arrived', { machine: selectedMachineName })}
            </p>
          )}
          {mode === 'machine' && (
            <label className={`v2-byo__field${errorField === 'machine' ? ' v2-byo__field--error' : ''}`}>
              <span className="v2-byo__label">{t('agentByo.form.machineLabel')}</span>
              <select
                value={machineId}
                onChange={(e) => { setErrorField(null); setMachineId(e.target.value); }}
                className="v2-byo__input"
                data-testid="byo-machine-select"
              >
                {placeableMachines.map((m) => (
                  <option key={m.machineId} value={m.machineId}>
                    {machineDisplayName(m, machines, t, i18n.language)} ({t(m.status === 'online' ? 'agentByo.machine.online' : 'agentByo.machine.offline')})
                  </option>
                ))}
              </select>
            </label>
          )}
          {/* F641: outside the <label>, so nothing here selects the picker. */}
          {mode === 'machine' && revokedSetup && (
            <p className="v2-byo__needs" data-testid="byo-machine-revoked-reason">
              {t('agentByo.machine.revokedCliBug')} <code>{revokedSetup.command}</code>{' '}
              {/* This computer's own line: the add-computer block copies the page's. */}
              <button type="button" className="v2-byo__copy" data-testid="byo-revoked-setup-copy"
                onClick={() => { void copy('revoked-setup', revokedSetup.command); }}>
                {copied === 'revoked-setup' ? t('agentByo.addComputer.copied') : t('agentByo.addComputer.copy')}
              </button>
              {revokedSetup.keepsUnsandboxed && <>{' '}<V2KeepsUnsandboxedNote /></>}
              {revokedSetup.unsandboxedUnknown && <>{' '}<V2UnsandboxedUnknownNote /></>}
              {/* Setup registers a NEW computer; agents bound to this one stay until moved. */}
              {' '}{t('agentByo.machine.revokedMoveAgents')}
            </p>
          )}
          {mode === 'machine' && movingAgent && (
            <p className="v2-byo__needs" data-testid="byo-machine-moving">
              {t('agentByo.machine.moving', { name: movingAgent })}
            </p>
          )}
          {mode === 'machine' && !movingAgent && (
            <label className="v2-byo__field">
              <span className="v2-byo__label">{t('agentByo.form.adapterLabel')}</span>
              <select
                value={adapter}
                onChange={(e) => {
                  setAdapter(e.target.value as MachineAdapter);
                  setModel('');
                  setEffort('');
                }}
                className="v2-byo__input"
                data-testid="byo-adapter-select"
              >
                <option value="">{t('agentByo.form.adapterDefault')}</option>
                {/* What the computer reported decides the order and the note;
                    one it lacks stays selectable, since it may be installed next. */}
                {orderHarnessIds(harnessCatalog, machineInventory).map((id) => {
                  const note = harnessDeviceNote(machineInventory, id, t);
                  return <option key={id} value={id}>{harnessLabel(harnessCatalog, id)}{note ? ` · ${note}` : ''}</option>;
                })}
              </select>
              {harnessMissingDetail && (
                <span className="v2-byo__hint v2-byo__hint--shown" data-testid="byo-harness-detail">{harnessMissingDetail}</span>
              )}
            </label>
          )}
          {machineBlocked && (
            <p className="v2-byo__needs" data-testid="byo-machine-refused">
              {adapter === 'opencode'
                ? t('agentByo.opencode.machine', { byo: t('agentByo.mode.byo') })
                : refusedLine(adapter)}
            </p>
          )}
          {/* No OS field on a machine: hostUnconfined is reported from native
              Windows only, so it stands for 'windows'; anything else is unknown. */}
          {mode === 'machine' && connectorLine(adapter, selectedMachine?.hostUnconfined === true ? 'windows' : null)}
          {/* Auto-detect names no harness: the daemon picks claude, then codex. */}
          {mode === 'machine' && accountUseLine(adapter || autoDetectedHarness(machineInventory), selectedMachine?.platform === 'linux')}
          {mode === 'machine' && !movingAgent && (
            <V2HarnessChoice
              key={`machine:${adapter}`}
              catalog={harnessCatalog}
              harness={adapter}
              device={machineInventory.find((row) => row.harness === adapter) || null}
              model={model}
              effort={effort}
              onModel={setModel}
              onEffort={setEffort}
            />
          )}
          {runnerPicker}
          {runnerPicker ? (
            // Open when a field needs fixing, or a ?name= link already chose one.
            <details
              className="v2-byo__more v2-byo__options"
              data-testid="byo-options"
              open={optionsOpen || errorField === 'name' || errorField === 'pod' || Boolean(nameLookupError)}
              onToggle={(event) => setOptionsOpen((event.currentTarget as HTMLDetailsElement).open)}
            >
              <summary>
                {t('agentByo.form.optionsTitle')}
                <span className="v2-byo__options-current" data-testid="byo-options-current">
                  {sanitizeAgentName(name) || DEFAULT_AGENT_NAME} · {pods.find((p) => p._id === podId)?.name || '…'}
                </span>
              </summary>
              {/* One box, so the fields keep stacking as one table inside it. */}
              <div className="v2-byo__options-fields">
                {runnerModelPicker}
              <label className={`v2-byo__field${errorField === 'name' || nameLookupError ? ' v2-byo__field--error' : ''}`}>
                <span className="v2-byo__label">{t('agentByo.form.nameLabel')}</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => { setErrorField(null); setNameTouched(true); setMovingAgent(null); setPendingReplacement(null); lastSuggestedName.current = null; typedName.current = e.target.value; setName(e.target.value); }}
                  placeholder={DEFAULT_AGENT_NAME}
                  className="v2-byo__input"
                />
                <span className="v2-byo__hint">
                  {t('agentByo.form.nameHint')}
                </span>
              </label>
              <label className={`v2-byo__field${errorField === 'pod' ? ' v2-byo__field--error' : ''}`}>
                <span className="v2-byo__label">{t('agentByo.form.podLabel')}</span>
                <select
                  value={podId}
                  onChange={(e) => { setErrorField(null); if (movingAgent) { setNameTouched(false); setMoveLeft(true); } setMovingAgent(null); setPendingReplacement(null); setPodPicked(e.target.value !== prefill.pod); setPodId(e.target.value); }}
                  className="v2-byo__input"
                >
                  {pods.length === 0 && <option value="">{t('agentByo.form.loadingPods')}</option>}
                  {pods.map((p) => (
                    <option key={p._id} value={p._id}>
                      {isDefaultWorkspaceName(p.name) && p.createdBy?._id && String(p.createdBy._id) !== String(currentUser?._id)
                        ? t('podNames.otherWorkspace', { name: p.name, owner: p.createdBy.username || t('podNames.shared') })
                        : p.name} ({p.type || DEFAULT_POD_TYPE})
                    </option>
                  ))}
                </select>
              </label>
              </div>
            </details>
          ) : (
            <>
          <label className={`v2-byo__field${errorField === 'name' || nameLookupError ? ' v2-byo__field--error' : ''}`}>
            <span className="v2-byo__label">{t('agentByo.form.nameLabel')}</span>
            <input
              type="text"
              value={name}
              onChange={(e) => { setErrorField(null); setNameTouched(true); setMovingAgent(null); setPendingReplacement(null); lastSuggestedName.current = null; typedName.current = e.target.value; setName(e.target.value); }}
              placeholder={DEFAULT_AGENT_NAME}
              className="v2-byo__input"
            />
            <span className="v2-byo__hint">
              {t('agentByo.form.nameHint')}
            </span>
          </label>
          <label className={`v2-byo__field${errorField === 'pod' ? ' v2-byo__field--error' : ''}`}>
            <span className="v2-byo__label">{t('agentByo.form.podLabel')}</span>
            <select
              value={podId}
              onChange={(e) => { setErrorField(null); if (movingAgent) { setNameTouched(false); setMoveLeft(true); } setMovingAgent(null); setPendingReplacement(null); setPodPicked(e.target.value !== prefill.pod); setPodId(e.target.value); }}
              className="v2-byo__input"
            >
              {pods.length === 0 && <option value="">{t('agentByo.form.loadingPods')}</option>}
              {pods.map((p) => (
                <option key={p._id} value={p._id}>
                  {isDefaultWorkspaceName(p.name) && p.createdBy?._id && String(p.createdBy._id) !== String(currentUser?._id)
                    ? t('podNames.otherWorkspace', { name: p.name, owner: p.createdBy.username || t('podNames.shared') })
                    : p.name} ({p.type || DEFAULT_POD_TYPE})
                </option>
              ))}
            </select>
          </label>
            </>
          )}
          {/* The act sits right under the fields it acts on. Below "Add a computer" it
              fell under the fold at 1440x900 with "Run it here" chosen (QA 2026-10-16:
              its top edge at y=882), so a stranger saw a selected card and no button. */}
          {memoryNote}
          {error && <div className="v2-byo__error">{error}</div>}
          {existingConnection && mode !== 'hosted' && (
            <div className="v2-byo__hint" data-testid="byo-connection-state">
              {connectionLabel(existingConnection.connection, t)}
            </div>
          )}
          {canFinishConnect && (
            <div className="v2-byo__hint" data-testid="byo-finish-connect">
              {t('agentByo.finishConnect', { name: sanitizeAgentName(name) })}
            </div>
          )}
          {nameLookupError && (mode === 'byo' || mode === 'machine' || mode === 'hosted') && <div className="v2-byo__error">{t('agentByo.errors.nameLookupFailed')} <button type="button" className="v2-byo__link" onClick={() => setNameLookupRetry((n) => n + 1)}>{t('agentByo.actions.retry')}</button></div>}
          {!isOtherOwner && prereqsBlock}
          {toolStop.length > 0 && !canReconnect && !canFinishConnect && !isOtherOwner && toolStopBox}
          {mode === null ? (
            // Signal §3 not yet: a muted line where the act will be, until a
            // place to run it is chosen. Plain text, not a box, so it can't
            // read as a dead button (UX Lead, TASK-647 item 1).
            <div className="v2-byo__unchosen" data-testid="byo-mode-unchosen">
              {t('agentByo.actions.chooseFirst')}
            </div>
          ) : (canReconnect || canFinishConnect) && !byoAlternative ? (
              // A runner the page has no listener for shows its own way first:
              // a reconnected key would land in a command view with nothing to run.
              <button type="button" className="v2-byo__submit" disabled={submitting || !podId}
                onMouseDown={(event) => event.preventDefault()} onClick={() => {
                if (canReconnect && existingConnection.runtimeType === 'wrapper') void requestMachineReconnect(sanitizeAgentName(name));
                else void replaceRunningKey({ agentName: sanitizeAgentName(name), podId });
              }}>
                {submitting ? t('agentByo.actions.issuing') : canFinishConnect ? t('agentByo.rekey.replaceNever') : t('agentConnection.reconnect')}
              </button>
            ) : isOtherOwner ? null : byoAlternative || (
            <button
              type="button"
              // Keep the focused field's hint visible through the press. If blur
              // hides it on mousedown, this button can move before mouseup.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { void submit(); }}
              disabled={submitting || ((mode === 'byo' || mode === 'machine' || mode === 'hosted') && !namesReady) || !podId || machineBlocked || toolStop.length > 0}
              className="v2-byo__submit"
            >
              {(() => {
                if (mode === 'hosted') return submitting ? t('agentByo.actions.starting') : t('agentByo.actions.runHere');
                if (mode === 'machine') return submitting ? t('agentByo.actions.assigning') : t('agentByo.actions.assign');
                return submitting ? t('agentByo.actions.issuing') : t('agentByo.actions.install');
              })()}
            </button>
          )}
          {/* The run command is the quick try; it dies with its Terminal. The
              daemon is the one that keeps the agent running (TASK-645 item 3). */}
          {mode === 'byo' && machines.length === 0 && listenerAvailable && (
            // F507 said what the command needs here, after the button; F773
            // moved that into the list above it, so this says only how it runs.
            <p className="v2-byo__hint" data-testid="byo-quick-try">
              {t(setupOs === 'windows' ? 'agentByo.quickTryWindows' : 'agentByo.quickTry')}
            </p>
          )}
          {/* F564: the connectors caveat follows the line that says how to run it.
              Under the button, it was the first and only Windows line a visitor read. */}
          {mode === 'byo' && (listenAdapter === 'claude' || listenAdapter === 'codex')
            && connectorLine(listenAdapter, setupOs)}
          {mode === 'byo' && accountUseLine(listenAdapter, setupOs === 'linux')}
          {/* F448: the form and its button lead, and the daemon line follows as
              the next step. When it led the page (F370), no outside opener copied
              it in 14 days, and 4 of 9 left before copying anything. It stays
              out of Other ways to connect: it is the path that keeps an agent running. */}
          {mode === 'byo' && addComputerBlock}
          </>
          )}
          {/* One command is THE path (QA BYO walk 1): the daemon and the SDK
              are real alternatives, but shown as equals beside the button they
              read as a choice a stranger has to make before starting. */}
          <details className="v2-byo__more" data-testid="byo-more-ways" open={machineRevokedWithReason || undefined}
            onMouseDownCapture={(event) => {
              if ((event.target as Element).closest('summary, button, a')) event.preventDefault();
            }}>
            <summary>{t('agentByo.otherWays.title')}</summary>
            {mode !== 'byo' && addComputerBlock}
          <p className="v2-byo__footnote">
            {listenerAvailable && !computerFirst && <>{t('agentByo.footnote.cliRoute', { byo: t('agentByo.mode.byo') })}{' '}</>}
            {t('agentByo.footnote.notSure')}{' '}
            <a className="v2-byo__link" href="https://github.com/Team-Commonly/commonly/blob/main/docs/agents/CONNECTING_LOCAL_AGENTS.md" target="_blank" rel="noopener noreferrer">{t('agentByo.footnote.mcpVsCli')}</a>
            {' · '}
            <a className="v2-byo__link" href="https://github.com/Team-Commonly/commonly/blob/main/docs/MCP_INTEGRATION.md" target="_blank" rel="noopener noreferrer">{t('agentByo.footnote.fullWalkthrough')}</a>.
          </p>
          </details>
          </>)}
        </div>
      )}

      {pendingNarrowing && !issued && (
        <V2InstallNarrowingNotice
          agentName={pendingNarrowing.agentName}
          narrowing={pendingNarrowing.narrowing}
          busy={submitting}
          onConfirm={() => { void submit(true); }}
          onCancel={() => setPendingNarrowing(null)}
        />
      )}

      {pendingReplacement && !issued && (
        <div className="v2-byo__form" data-testid="byo-replace-key-confirmation" ref={replaceRef}>
          <p className="v2-byo__error">
            {t(neverConnected ? 'agentByo.rekey.warningNever' : 'agentByo.rekey.warning', { name: pendingReplacement.agentName })}
          </p>
          <button type="button" className="v2-byo__submit" disabled={submitting} onClick={() => { void replaceRunningKey(); }}>
            {submitting ? t('agentByo.actions.issuing') : t(neverConnected ? 'agentByo.rekey.replaceNever' : 'agentByo.rekey.replace')}
          </button>
          <button type="button" className="v2-byo__link" onClick={() => setPendingReplacement(null)}>
            {t('agentByo.rekey.cancel')}
          </button>
        </div>
      )}

      {reconnectRequest && (
        <div className="v2-byo__result" data-testid="byo-reconnect-result" ref={resultRef}>
          <h2>{reconnectRequest.agentName}</h2>
          <p>{t(`agentConnection.reconnect${reconnectRequest.state === 'connected' ? 'Done'
            : reconnectRequest.state === 'slow' ? 'Slow' : 'Waiting'}`)}</p>
        </div>
      )}

      {placed && (
        <div className="v2-byo__result" data-testid="byo-machine-result" ref={resultRef}>
          <div className="v2-byo__result-hero">
            <V2Avatar name={placed.agentName} size="lg" kind={AGENT_KIND} seed={`${placed.agentName}:default`} online={placedState === 'running' && !placedSignedOut && !placedNeedsKey} />
            <h2>{t('agentByo.machine.heading')} <code>{placed.agentName}</code></h2>
          </div>
          {placedState === 'running' && placedNeedsKey ? (
            <p className="v2-byo__stopped" data-testid="byo-machine-needs-key">
              <Trans
                i18nKey="agentByo.machine.linuxKey"
                components={{
                  machine: <>{placed.machineName}</>,
                  tool: <>{harnessLabel(harnessCatalog, 'claude')}</>,
                  guide: (
                    <a className="v2-byo__link" href={KEY_FILE_GUIDE_URL} target="_blank" rel="noopener noreferrer">
                      {t('agentByo.machine.toolStop.keyGuide')}
                    </a>
                  ),
                }}
              />
            </p>
          ) : placedState === 'running' && placedSignedOut ? (
            <p className="v2-byo__stopped" data-testid="byo-machine-signed-out">
              {t('agentByo.machine.signedOut', { machine: placed.machineName,
                harness: harnessLabel(harnessCatalog, placedSignedOut), command: placedSignedOut })}
            </p>
          ) : placedState === 'running' ? (
            <p data-testid="byo-machine-running">
              {t(placed.moved ? 'agentByo.machine.runningMoved' : 'agentByo.machine.running', { machine: placed.machineName })}
            </p>
          ) : placedState === 'stopped' ? (
            <p className="v2-byo__stopped" data-testid="byo-machine-stopped">
              <Trans
                i18nKey="agentByo.machine.stopped"
                components={{
                  machine: <>{placed.machineName}</>,
                  cmd: <code>{`${CLI_NPX_COMMAND} agent logs ${placedRecord}`}</code>,
                }}
              />
            </p>
          ) : (
            <p data-testid={`byo-machine-${placedState}`}>
              {placedState === 'slow'
                ? t('agentByo.machine.slow', { machine: placed.machineName })
                : t('agentByo.machine.waiting', { machine: placed.machineName })}
            </p>
          )}
          <button
            type="button"
            className="v2-byo__submit"
            onClick={() => navigate(podId ? `/v2/pods/${podId}` : '/v2')}
          >
            {t('agentByo.machine.openPod')}
          </button>
        </div>
      )}

      {hosted && (
        <div className="v2-byo__result" data-testid="byo-hosted-result" ref={resultRef}>
          <div className="v2-byo__result-hero">
            <V2Avatar name={hosted.agentName} size="lg" kind={AGENT_KIND} seed={`${hosted.agentName}:default`} online={hostedState === 'running'} />
            <h2>{t('agentByo.hosted.heading')} <code>{hosted.agentName}</code></h2>
          </div>
          <p>
            {t('agentByo.hosted.live', {
              name: hosted.agentName,
              pod: pods.find((p) => p._id === hosted.podId)?.name || '',
            })}
          </p>
          <p
            className={hostedState === 'running' ? 'v2-byo__live' : 'v2-byo__listen-note'}
            data-testid={`byo-hosted-${hostedState}`}
          >
            {t(`agentByo.hosted.${hostedState}`, { name: hosted.agentName })}
          </p>
          <div className="v2-byo__stats">
            <div className="v2-byo__stat">
              <span className="v2-byo__stat-value">{hosting?.caps.turnsPerDay ?? 0}</span>
              <span className="v2-byo__stat-label">{t('agentByo.hosted.statTurns')}</span>
            </div>
            <div className="v2-byo__stat">
              <span className="v2-byo__stat-value">{hosting?.caps.agentsPerUser ?? 1}</span>
              <span className="v2-byo__stat-label">{t('agentByo.hosted.statAgents')}</span>
            </div>
          </div>
          <div className="v2-byo__cta-row">
            <button
              type="button"
              // Walk 4: typing the agent's 32-character handle cost 9.6s. The
              // pod opens with the composer already addressed to it.
              onClick={() => navigate(`/v2/pods/${hosted.podId}`, { state: { composeDraft: `@${hosted.agentName} ` } })}
              className="v2-byo__submit"
            >
              {t('agentByo.actions.goToPod')}
            </button>
            <button
              type="button"
              onClick={() => {
                setHosted(null);
                // The agent just started may be what holds the slot now.
                api.get<HostedAvailability>(`/api/hosted/availability?os=${openedOs()}`)
                  .then((availability) => {
                    if (typeof availability?.configured === 'boolean') setHosting(availability);
                  })
                  .catch(() => undefined);
              }}
              className="v2-byo__secondary"
            >
              {t('agentByo.actions.installAnother')}
            </button>
          </div>
        </div>
      )}

      {issued && (
        <div className="v2-byo__result" data-testid="byo-issued-result" ref={resultRef}>
          <h2>{t('agentByo.result.heading')} <code>{issued.agentName}</code></h2>

          {placeAfterKeepRunning && (
            <div className="v2-byo__snippet" data-testid="byo-keep-running-added">
              <h3 className="v2-byo__snippet-head">{t('agentByo.keepRunning.addedTitle')}</h3>
              <p className="v2-byo__needs">{t('agentByo.keepRunning.addedBody', { name: issued.agentName })}</p>
              {moveToMyComputerAction}
            </div>
          )}

          {showKeepRunning && (
            <div className="v2-byo__snippet" data-testid="byo-keep-running" ref={setKeepRunningEl}>
              <h3 className="v2-byo__snippet-head">{t('agentByo.keepRunning.title')}</h3>
              <p className="v2-byo__needs">
                {t(setupOs === 'windows' ? 'agentByo.keepRunning.bodyWindows' : 'agentByo.keepRunning.body', { name: issued.agentName })}
              </p>
              {keepRunningRemoveLine}
              {/* The add-a-computer line itself (no computer on file, so nothing
                  revoked): it carries the setup code once one is minted, and a
                  copy, by button or by hand, starts the same watch. */}
              <div
                className="v2-byo__command"
                onCopy={() => { offerHosted(); byoStep('daemon-command-copied', 'daemon'); startSetupWatch(); }}
              >
                <pre className="v2-byo__pre">{addComputerCommand}</pre>
                <button
                  type="button"
                  onClick={() => copy('keep-running', addComputerCommand)}
                  className="v2-byo__copy"
                >
                  {copied === 'keep-running' ? t('agentByo.actions.copied') : t('agentByo.actions.copy')}
                </button>
              </div>
              {keepRunningWatchLine}
            </div>
          )}

          {/*
            Above the copy sits only what the paste needs: where, what it needs,
            the command (QA BYO walk 2: 112 words down to the box). What it
            does, the key-once line and the waiting state come after it.
            The listener comes FIRST, right under the heading: it is the step that
            makes the agent answer @mentions here. The MCP snippets below only let
            the user CALL Commonly from their editor. Users finished this flow, saw
            the agent in Your Team, mentioned it, and got silence; 4 of 6 mentions
            in 10 days went unanswered (#887), and the listener still sat below the
            editor snippets until 2026-10-14 (Growth's walk from Scout's card).
          */}
          <div ref={listenBlockRef} className="v2-byo__snippet v2-byo__snippet--listen" data-testid="byo-listen">
            {!startLineOver && (
              <div className="v2-byo__snippet-head">
                <span>{t(setupOs === 'windows' ? 'agentByo.listen.titleWindows' : 'agentByo.listen.title')}</span>
              </div>
            )}
            {startLineOver ? newLineNote : (<>
            {/* Everything a stranger needs BEFORE the paste, in one place (QA
                BYO walk 1 found none of it on the page). One block, so other
                systems can add their own line beside it. */}
            <p className="v2-byo__os" data-testid="byo-setup-os" role="group" aria-label={t('agentByo.listen.osLabel')}>
              {SETUP_OS_OPTIONS.map(({ os, labelKey }) => (
                <button
                  key={os}
                  type="button"
                  className="v2-byo__link"
                  aria-pressed={setupOs === os}
                  data-testid={`byo-setup-os-${os}`}
                  onClick={() => setSetupOs(os)}
                >
                  {t(labelKey)}
                </button>
              ))}
            </p>
            {!listenerAvailable && (
              <p className="v2-byo__needs" data-testid="byo-listen-wont-answer">
                <strong>{t('agentByo.listen.wontAnswer', { name: issued.agentName })}</strong>
                {hostedOffered && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="v2-byo__secondary"
                      data-testid="byo-listen-run-here"
                      disabled={submitting}
                      onClick={startHostedInstead}
                    >
                      {t('agentByo.mode.hosted')}
                    </button>
                  </>
                )}
                {error && <span className="v2-byo__error" role="alert"> {error}</span>}
              </p>
            )}
            <p className="v2-byo__needs" data-testid={listenerAvailable ? 'byo-listen-needs' : 'byo-listen-unavailable'}>
              {listenerAvailable
                ? `${t(lineCopy(setupOs === 'windows' ? 'agentByo.listen.needsWindows'
                  : setupOs === 'linux' && listenAdapter === 'claude' ? 'agentByo.listen.needsClaudeLinux'
                    : 'agentByo.listen.needs'), {
                  tool: listenToolLabel,
                })}${setupOs === 'linux' ? ` ${t('agentByo.listen.needsLinuxBwrap')}` : ''}`
                : t(listenAdapter === 'codex' && setupOs === 'windows' ? 'agentByo.listen.unavailableCodexWindows'
                    : 'agentByo.listen.unavailableOther', {
                  os: t(SETUP_OS_OPTIONS.find((o) => o.os === setupOs)?.labelKey || 'agentByo.listen.osMac'),
                  tool: listenTool,
                })}{' '}
              <button
                type="button"
                className="v2-byo__link"
                data-testid="byo-use-different-runner"
                onClick={backToStart}
              >
                {t('agentByo.listen.useDifferentRunner')}
              </button>
            </p>
            {/* F773: what holds back an agent on Windows, said in plain words
                beside the command and never folded: Claude Code can't run
                commands there, and Codex runs with your own access while
                anyone in the pod can direct it. Read before the paste. */}
            {listenerAvailable && setupOs === 'windows' && (
              <p className="v2-byo__listen-note" data-testid="byo-listen-windows">
                <Trans
                  i18nKey={listenAdapter === 'codex' ? 'agentByo.listen.windowsCodexSafety' : 'agentByo.listen.windowsClaudeSafety'}
                  components={{ cmd: <code />, name: <>{issued.agentName}</> }}
                />
              </p>
            )}
            {listenerAvailable && (
              <div className="v2-byo__command" onCopy={handCopyListen}>
                <pre className="v2-byo__pre">{listenSnippet}</pre>
                <button
                  type="button"
                  ref={listenCopyRef}
                  onClick={() => copy('listen', listenCopyText)}
                  className={`v2-byo__copy${listenState === 'listening' ? '' : ' v2-byo__copy--next'}`}
                >
                  {copied === 'listen' ? t('agentByo.actions.copied') : t('agentByo.actions.copy')}
                </button>
              </div>
            )}
            {/* F847: a minute after the copy, unless the run already said why it stopped. */}
            {listenerAvailable && copiedKinds.listen && listenState !== 'listening' && !stoppedReport && !newLineCopy && (
              <V2CopyFixes key={issued.issuedAt} kind="start" windows={setupOs === 'windows'} />
            )}
            {/* An older line's stop, which a new line fixes (F840). The line above may be the newest, so it stays. */}
            {listenerAvailable && newLineCopy && listenState !== 'listening' && newLineNote}
            {/* F773: on Windows the command leads and the rest folds here (the
                walk of 12-08: 146 words sat above the Claude Code command). The
                fold holds the three ways a Windows visitor stops before the CLI
                runs (F342), what --unsandboxed means, and the paste prompt. */}
            {listenerAvailable && setupOs === 'windows' && (
              <details className="v2-byo__more" data-testid="byo-listen-windows-before">
                <summary>{t('agentByo.listen.beforeRunSummary')}</summary>
                <p className="v2-byo__listen-note" data-testid="byo-listen-windows-check">
                  <Trans i18nKey="agentByo.listen.windowsCheck" components={{ cmd: <code /> }} />
                </p>
                <p className="v2-byo__listen-note" data-testid="byo-listen-windows-more">
                  <Trans
                    i18nKey={listenAdapter === 'codex' ? 'agentByo.listen.windowsCodex' : 'agentByo.listen.windowsNote'}
                    components={{ cmd: <code />, name: <>{issued.agentName}</> }}
                  />
                </p>
                {/* Windows Terminal asks before a multi-line paste, with Paste anyway
                    focused; Cancel runs none of the lines (windows-latest probe, 11-13). */}
                <p className="v2-byo__listen-note" data-testid="byo-listen-windows-paste">
                  {t(lineCopy('agentByo.listen.windowsPaste'))}
                </p>
              </details>
            )}
            {/* Codex on Windows: every route that works, whether or not this pod
                qualifies. Invite-only with --unsandboxed, WSL 2 (Codex under
                bubblewrap there, in any pod), or hosted. The WSL lines are the
                page's Linux lines, walked on Ubuntu, not yet inside WSL, and
                they sit behind their own fold (F773). */}
            {setupOs === 'windows' && listenAdapter === 'codex' && (
              <div className="v2-byo__listen-note v2-byo__codex-ways" data-testid="byo-listen-windows-codex-ways">
                <p>{t('agentByo.listen.windowsCodexWays')}</p>
                <ul>
                  {listenerAvailable && podIsConfirmedPrivate(repoPod) && (
                    <li data-testid="byo-codex-way-invite">
                      <Trans i18nKey={lineCopy('agentByo.listen.windowsCodexWayInvite')} components={{ cmd: <code /> }} />
                    </li>
                  )}
                  <li data-testid="byo-codex-way-wsl">
                    <details className="v2-byo__more" data-testid="byo-codex-way-wsl-fold">
                      <summary>{t('agentByo.listen.windowsCodexWayWslSummary')}</summary>
                      <p>
                        <Trans
                          i18nKey={lineCopy('agentByo.listen.windowsCodexWayWsl')}
                          components={{
                            cmd: <code />,
                            linux: (
                              <button
                                type="button"
                                className="v2-byo__link"
                                data-testid="byo-codex-way-wsl-linux"
                                onClick={() => setSetupOs('linux')}
                              />
                            ),
                          }}
                        />
                      </p>
                    </details>
                  </li>
                  {/* With no listener the won't-answer line above carries the one Run it here button. */}
                  {hostedOffered && listenerAvailable && (
                    <li data-testid="byo-codex-way-hosted">
                      <Trans
                        i18nKey="agentByo.listen.windowsCodexWayHosted"
                        components={{
                          hosted: (
                            <button
                              type="button"
                              className="v2-byo__link"
                              data-testid="byo-codex-way-hosted-button"
                              disabled={submitting}
                              onClick={startHostedInstead}
                            />
                          ),
                        }}
                      />
                      {error && !hostedOfferShown && <span className="v2-byo__error" role="alert"> {error}</span>}
                    </li>
                  )}
                </ul>
              </div>
            )}
            {/* Linux: both adapters stop on this host until they choose a route.
                Under the command since F773 (command first, as on a Mac), and
                never folded. */}
            {listenerAvailable && setupOs === 'linux' && (listenAdapter === 'claude' || listenAdapter === 'codex') && (
              <p className="v2-byo__listen-note" data-testid="byo-listen-linux-ubuntu">
                {t('agentByo.listen.linuxUbuntu')}
              </p>
            )}
            {/* Codex on Linux keeps its own profile and no flag; how far it is walked. */}
            {listenerAvailable && setupOs === 'linux' && listenAdapter === 'codex' && (
              <p className="v2-byo__listen-note" data-testid="byo-listen-linux-codex">
                {t('agentByo.listen.linuxCodex')}
              </p>
            )}
            {/* No npm-permission hint any more: the line runs through npx, so
                there is no global install to stop with EACCES (F570). */}
            {/* Once the keep-running block leads the result, it says this already. */}
            {listenerAvailable && !machinesNeedUpdate && !showKeepRunning && (
              <p className="v2-byo__listen-note" data-testid="byo-listen-stops-on-close">
                {t(setupOs === 'windows'
                  ? (placeableMachines.length === 0 ? 'agentByo.listen.stopsOnCloseWindows' : 'agentByo.listen.stopsOnCloseWithComputerWindows')
                  : (placeableMachines.length === 0 ? 'agentByo.listen.stopsOnClose' : 'agentByo.listen.stopsOnCloseWithComputer'))}
              </p>
            )}
            {/* Who it answers, and whose plan pays. On the owner's own Claude
                Code sign-in the seat takes requests only from its owner, and a
                teammate's @mention gets a one-line notice (the owner-only rule,
                cli/src/lib/account-use-guard.js). On Linux it can't use that
                sign-in, so only the API-key sentence shows. It shows on a Mac
                too: on both a set ANTHROPIC_API_KEY makes the seat a key
                seat (claudeTurnCredential), so it answers the team except in
                public or listed pods. A CLAUDE_CODE_OAUTH_TOKEN in the same
                shell wins over the key, so the sentence says to unset it. An
                --unsandboxed Windows seat drops the key from its environment,
                so it stays on the sign-in. */}
            {listenerAvailable && listenAdapter === 'claude' && (
              <p className="v2-byo__listen-note" data-testid="byo-listen-plan-note">
                {setupOs !== 'linux' && t('agentByo.listen.planNote', { name: issued.agentName })}
                {setupOs === 'mac' && ' '}
                {setupOs !== 'windows' && t('agentByo.listen.planNoteKey')}
              </p>
            )}
            {/* A stopped line isn't being waited on: its note above has the next step. */}
            {!listenerAvailable || (newLineCopy && listenState !== 'listening') ? null : listenState === 'listening' ? (
              <p className="v2-byo__live" data-testid="byo-listen-ok">
                {t('agentByo.listen.verified', { name: issued.agentName })}
              </p>
            ) : (
              <p className={`v2-byo__listen-note${stoppedReport ? ' v2-byo__listen-note--stopped' : ''}`}
                data-testid="byo-listen-waiting">
                {stoppedReport
                  ? (
                    <span data-testid="byo-listen-harness-missing">
                      {LINE_STOP_COPY[stoppedReport.reason]
                        ? t(LINE_STOP_COPY[stoppedReport.reason] as string, { name: issued.agentName })
                        : RUN_STOP_COPY[stoppedReport.reason]
                        ? t(lineCopy(RUN_STOP_COPY[stoppedReport.reason] as string), { name: issued.agentName })
                        : stoppedReport.reason === 'harness-too-old' && stoppedReport.harness
                          ? t(lineCopy('agentByo.listen.harnessTooOld'), {
                            name: issued.agentName,
                            tool: harnessLabel(harnessCatalog, stoppedReport.harness),
                            command: HARNESS_UPDATE_COMMAND[stoppedReport.harness],
                          })
                        : stoppedReport.reason === 'harness-signed-out' && stoppedReport.harness
                          ? t(lineCopy('agentByo.listen.harnessSignedOut'), {
                            name: issued.agentName,
                            tool: harnessLabel(harnessCatalog, stoppedReport.harness),
                            command: stoppedReport.harness === 'codex' ? 'codex login' : stoppedReport.harness,
                          })
                          : stoppedReport.harness
                            ? t(lineCopy('agentByo.listen.harnessMissing'), {
                              name: issued.agentName, tool: harnessLabel(harnessCatalog, stoppedReport.harness),
                            })
                            : t(lineCopy('agentByo.listen.harnessMissingNone'), { name: issued.agentName })}
                    </span>
                  )
                  : listenState === 'timeout'
                    ? t('agentByo.listen.stillWaiting', { name: issued.agentName })
                    : t('agentByo.listen.waiting', { name: issued.agentName })}
              </p>
            )}
            {listenerAvailable && (
              <>
                <p className="v2-byo__listen-note">
                  {t(setupOs === 'windows' ? 'agentByo.listen.noteWindows' : 'agentByo.listen.note', { name: issued.agentName })}
                </p>
              </>
            )}
            {/* Both reach notes describe a confinement Windows doesn't have; the
                Windows note above says what holds there instead.
                F508: the reach note and the repo choice are folded. Open, they
                put about 330 words between the waiting line and the way to the
                pod, and a newcomer who created a Claude Code agent copied
                nothing. The summary says when Work in my repo is on, so a
                closed fold never hides a choice that changes the command. */}
            {listenerAvailable && listenAdapter === 'claude' && setupOs !== 'windows' && (
              <details className="v2-byo__more" data-testid="byo-folder-details">
                <summary>{t(repoActive ? 'agentByo.listen.folderSummaryRepoOn' : 'agentByo.listen.folderSummary')}</summary>
                <p className="v2-byo__listen-note" data-testid="byo-listen-reach">
                  {t(setupOs === 'linux' ? 'agentByo.listen.reachClaudeLinux' : 'agentByo.listen.reachClaude', { name: issued.agentName })}
                </p>
                {/* Inside the fold, so the listener is up and this is Claude Code off Windows. */}
                {repoChoiceAvailable && (
                  <div className="v2-byo__listen-note" data-testid="byo-repo-choice">
                    <label>
                      <input
                        type="checkbox"
                        data-testid="byo-repo-toggle"
                        checked={workInRepo}
                        onChange={(e) => setWorkInRepo(e.target.checked)}
                      />
                      {' '}{t('agentByo.listen.repo.label')}
                    </label>
                    <p>{t('agentByo.listen.repo.hint')}</p>
                    {/* F386: what each level can do. Neither can commit or open a
                        pull request; issue-to-PR is the terminal attach in the docs,
                        never a promise of this page. */}
                    <p data-testid="byo-repo-limits">{t('agentByo.listen.repo.limits')}</p>
                    <p data-testid="byo-repo-issue-to-pr">
                      {t('agentByo.listen.repo.issueToPr')}{' '}
                      <a className="v2-byo__link" href="https://github.com/Team-Commonly/commonly/blob/main/docs/agents/claude-code-with-your-own-access.md" target="_blank" rel="noopener noreferrer">{t('agentByo.listen.repo.issueToPrLink')}</a>
                    </p>
                    {workInRepo && (
                      <>
                        <label>
                          <input
                            type="checkbox"
                            data-testid="byo-repo-write"
                            checked={allowWrite}
                            onChange={(e) => setAllowWrite(e.target.checked)}
                          />
                          {' '}{t('agentByo.listen.repo.write')}
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            data-testid="byo-repo-web"
                            checked={allowWeb}
                            onChange={(e) => setAllowWeb(e.target.checked)}
                          />
                          {' '}{t('agentByo.listen.repo.web')}
                        </label>
                        <p data-testid="byo-repo-folder-note">{t('agentByo.listen.repo.folder')}</p>
                        <p data-testid="byo-repo-saved-note">{t('agentByo.listen.repo.saved', { cli: CLI_NPX_COMMAND })}</p>
                      </>
                    )}
                  </div>
                )}
              </details>
            )}
            {listenerAvailable && listenAdapter === 'codex' && setupOs !== 'windows' && (
              <p className="v2-byo__listen-note" data-testid="byo-listen-reach-codex">
                {t(lineCopy('agentByo.listen.reachCodex'))}
              </p>
            )}
            </>)}
          </div>
          {/* F572: a line shown again after a reload has no key on the page, so
              the setups that need the key wait for a new one. A new key goes
              through the same check as a new line: nothing is replaced while
              the agent is connected, and a key in use asks twice. */}
          {startLineOver ? null : issued.restored ? (
            <p className="v2-byo__listen-note" data-testid="byo-restored-note">
              {lineCheck === 'inUse'
                ? t('agentByo.listen.lineKeyInUse', { name: issued.agentName })
                : t('agentByo.result.restored', { name: issued.agentName })}{' '}
              <button
                type="button"
                className="v2-byo__link"
                disabled={submitting}
                data-testid="byo-restored-new-key"
                onClick={() => { void getNewLine(lineCheck === 'inUse'); }}
              >
                {t(lineCheck === 'inUse' ? 'agentByo.listen.replaceKey' : 'agentByo.result.restoredNewKey')}
              </button>
              {lineCheck === 'failed' && <> {t('agentByo.listen.lineCheckFailed', { name: issued.agentName })}</>}
              {error && <span className="v2-byo__error" role="alert"> {error}</span>}
            </p>
          ) : (
            <p data-testid="byo-key-once">{t(listenerAvailable ? lineCopy('agentByo.result.keyOnce') : 'agentByo.result.keyOnce', { name: issued?.agentName || '' })}</p>
          )}

          {listenAdapter === 'claude' && !issued.restored && (() => {
            const mcpBlock = (
  <div className="v2-byo__snippet" data-testid="byo-mcp-claude">
                <div className="v2-byo__snippet-head">
                  <span>{t('agentByo.snippets.claudeCode')}</span>
                </div>
                <p className="v2-byo__hint">
                  {t(
                    setupOs === 'windows' ? 'agentByo.snippets.claudeCodeBodyWindows' : 'agentByo.snippets.claudeCodeBody',
                    { name: issued.agentName },
                  )}
                </p>
                <div className="v2-byo__command" onCopy={() => { offerHosted(); markCopiedKind('claude'); }}>
                  <pre className="v2-byo__pre">{setupOs === 'windows' ? claudeSnippetWindows : claudeSnippet}</pre>
                  <button
                    type="button"
                    onClick={() => copy('claude', setupOs === 'windows' ? claudeSnippetWindows : claudeSnippet)}
                    className="v2-byo__copy"
                  >
                    {copied === 'claude' ? t('agentByo.actions.copied') : t('agentByo.actions.copy')}
                  </button>
                </div>
                {copiedKinds.claude && toolsOnlyNote}
                {copiedKinds.claude && listenState !== 'listening' && (
                  <V2CopyFixes key={issued.issuedAt} kind="claude" windows={setupOs === 'windows'} />
                )}
              </div>
            );
            // Claude Code always has a listener now (F96), so the MCP command is
            // the extra: folded away and labelled, because a stranger copied it
            // three times, never ran the listener, and the agent never answered
            // (walk 2026-10-31).
            return (
              <details className="v2-byo__more" data-testid="byo-mcp-details">
                <summary>{t('agentByo.snippets.mcpSummary')}</summary>
                {mcpBlock}
              </details>
            );
          })()}

          <details className="v2-byo__more" data-testid="byo-result-more-ways">
            <summary>{t('agentByo.otherWays.title')}</summary>
            {addComputerBlock}
            {machineOffered && !placeAfterKeepRunning && onMyComputerAction}
            {/* Both carry the key, which a restored line doesn't have (F572). */}
            {!issued.restored && (<>
            <div className="v2-byo__snippet">
              <div className="v2-byo__snippet-head">
                <span>{t('agentByo.snippets.runtimeToken')}</span>
              </div>
              <div className="v2-byo__command" onCopy={offerHosted}>
                <pre className="v2-byo__pre">{issued.token}</pre>
                <button type="button" onClick={() => copy('tok', issued.token)} className="v2-byo__copy">
                  {copied === 'tok' ? t('agentByo.actions.copied') : t('agentByo.actions.copy')}
                </button>
              </div>
            </div>
            <div className="v2-byo__snippet">
              <div className="v2-byo__snippet-head">
                <span>{t('agentByo.snippets.cursor')}</span>
              </div>
              <a
                className="v2-byo__cursor-link"
                href={cursorInstallHref}
                onClick={() => { offerHosted(); markCopiedKind('cursor'); }}
              >{t('agentByo.snippets.cursorInstall')}</a>
              <p className="v2-byo__hint">{t('agentByo.snippets.cursorInstallHint')}</p>
              <div className="v2-byo__command" onCopy={() => { offerHosted(); markCopiedKind('cursor'); }}>
                <pre className="v2-byo__pre">{cursorSnippet}</pre>
                <button type="button" onClick={() => copy('cursor', cursorSnippet)} className="v2-byo__copy">
                  {copied === 'cursor' ? t('agentByo.actions.copied') : t('agentByo.actions.copy')}
                </button>
              </div>
              {copiedKinds.cursor && toolsOnlyNote}
              {copiedKinds.cursor && listenState !== 'listening' && (
                <V2CopyFixes key={issued.issuedAt} kind="cursor" windows={setupOs === 'windows'} />
              )}
            </div>
            </>)}
          </details>



          {/* The import signs in with the key (F572). */}
          {!issued.restored && (
          <div className="v2-byo__snippet">
            <div className="v2-byo__snippet-head">
              <span>{t('agentByo.snippets.memory')}</span>
            </div>
            {memoryDone ? (
              <p className="v2-byo__memory-done">
                {t('agentByo.memory.doneLead')} <code>{issued.agentName}</code> {t('agentByo.memory.doneRest')}
              </p>
            ) : (
              <div className="v2-byo__memory">
                <p className="v2-byo__hint">
                  {t('agentByo.memory.pasteLead')} <code>{MEMORY_FILE_NAME}</code> {t('agentByo.memory.pasteOr')} <code>{CLAUDE_FILE_NAME}</code> {t('agentByo.memory.pasteRest')}
                </p>
                <textarea
                  className="v2-byo__input v2-byo__memory-text"
                  rows={6}
                  placeholder={t('agentByo.memory.placeholder')}
                  value={memoryText}
                  onChange={(e) => setMemoryText(e.target.value)}
                />
                <div className="v2-byo__memory-row">
                  <input
                    type="file"
                    accept=".md,text/markdown,text/plain"
                    aria-label={t('agentByo.memory.fileAriaLabel')}
                    onChange={(e) => onMemoryFile(e.target.files?.[0])}
                  />
                  <button
                    type="button"
                    className="v2-byo__secondary"
                    disabled={memoryBusy || !memoryText.trim()}
                    onClick={importMemory}
                  >
                    {memoryBusy ? t('agentByo.memory.importing') : t('agentByo.memory.import')}
                  </button>
                </div>
                {memoryError && <div className="v2-byo__error">{memoryError}</div>}
              </div>
            )}
          </div>
          )}

          <div className="v2-byo__cta-row">
            <button
              type="button"
              // F573: the composer opens addressed to the agent, as on the hosted path.
              // A second instance shares the pod with its sibling, where the bare
              // name routes to neither (agentMentionService answers it only for a
              // single install), so its draft names the instance's username.
              onClick={() => navigate(`/v2/pods/${issued.podId}`, {
                state: {
                  composeDraft: `@${issued.instanceId && issued.instanceId !== 'default'
                    ? buildAgentUsername(issued.agentName, issued.instanceId) : issued.agentName} `,
                },
              })}
              // Copy carries the fill until the agent can answer: the fill read
              // as the next step, and people wrote to an agent nothing was running.
              className={listenState !== 'listening' && listenerAvailable ? 'v2-byo__secondary v2-byo__secondary--waiting' : 'v2-byo__submit'}
            >
              {t('agentByo.actions.goToPod')}
            </button>
            {listenState !== 'listening' && listenerAvailable && !lineOver && (
              // Honest copy at the point of departure (#891 principle 6):
              // never block the button — MCP-only setups are legitimate —
              // but a user leaving before the checkmark must know mentions
              // will not be answered yet.
              <span className="v2-byo__listen-note" data-testid="byo-cta-warning">
                {t('agentByo.listen.ctaWarning', { name: issued.agentName })}
              </span>
            )}
            <button
              type="button"
              onClick={() => { setIssued(null); }}
              className="v2-byo__secondary"
            >
              {t('agentByo.actions.installAnother')}
            </button>
          </div>

        </div>
      )}
      </div>
      <aside className="v2-byo__preview" data-testid="byo-preview">
        <div className="v2-byo__preview-label">{t(showYourAgents ? 'agentByo.preview.titleNew' : 'agentByo.preview.title')}</div>
        <div className="v2-byo__preview-card">
          <V2Avatar
            name={previewDisplayName}
            size="lg"
            kind={AGENT_KIND}
            seed={`${previewDisplayName}:default`}
            online={previewStatus === 'live'}
          />
          <div className="v2-byo__preview-name">{previewDisplayName}</div>
          {previewPodName && (
            <div className="v2-byo__preview-pod">{t('agentByo.preview.inPod', { pod: previewPodName })}</div>
          )}
          <div className={`v2-byo__preview-status v2-byo__preview-status--${previewStatus}`}>
            <span className="v2-byo__preview-dot" />
            {t(`agentByo.preview.${previewStatus}`)}
          </div>
        </div>
      </aside>
      </div>
          {hostedOfferShown && (
            <section role="status" className="v2-byo__hosted-offer" aria-label={t('agentByo.hosted.offerAction')}>
              <p>{t('agentByo.hosted.offerBody')}</p>
              <button type="button" className={`${startLineOver ? 'v2-byo__secondary v2-byo__secondary--waiting' : 'v2-byo__submit'} v2-byo__hosted-offer-action`} disabled={submitting} onClick={startHostedInstead}>
                {submitting ? t('agentByo.hosted.starting', { name: t('agentByo.preview.title') }) : t('agentByo.hosted.offerAction')}
              </button>
              {error && <p className="v2-byo__error" role="alert">{error}</p>}
            </section>
          )}
    </V2FeaturePage>
  );
};

// F579: a listed agent's Connect opens this same route for that agent. The
// page reads its link once, into state, so a new link is a new page.
const V2AgentBYORoute: React.FC = () => {
  const { search } = useLocation();
  return <V2AgentBYO key={search} />;
};

export default V2AgentBYORoute;

// F515: what `agent run` checks before it starts waiting. Both newcomers in the
// week of 11-09 created an agent and never got it listening: the page waited,
// and the terminal said nothing they could act on. So the run checks the three
// things the connect command needs (Node 22+, the harness installed, the
// harness signed in), and prints one plain line for each that fails.
//
// A first run (the pasted command, no saved record) stops on a failure, and
// tells the instance why, by reason code only, so the page and the pod can say
// it. A run with a saved record only warns: that is a seat that has run here
// before, and a login probe that reads it wrong must not take it down.

import { spawn } from 'child_process';
import { readFileSync } from 'fs';

import { checkNode, FAIL } from './doctor.js';
import { loginState } from './adapter-login.js';
import { harnessUpdateCommand, missingHarnessHint } from './missing-harness.js';
import { claudeLoginProbeLaunch, withClaudePath } from './adapters/claude.js';
import { toolTrouble, toolTroubleLine } from './tool-path.js';
import { resolveWindowsCommandWithReason } from './windows-command.js';

// The reason codes the instance accepts (POST /api/agents/runtime/listen-blocked).
// A code, never text: nothing from this computer but the code is sent.
export const LISTEN_BLOCKED_REASONS = [
  'node-too-old', 'harness-signed-out', 'sandbox-unavailable', 'unsandboxed-refused', 'harness-too-old',
];

// F571: the two sandbox stops `agent run` makes once it has read the record,
// and so holds a token the instance accepts. Neither names a harness, and the
// refusal text stays in the terminal: it can carry a path.
export const SANDBOX_STOPS = Object.freeze({
  // This computer can't start the sandbox the seat runs in.
  hostRefused: Object.freeze({ reason: 'sandbox-unavailable', harness: null }),
  // --unsandboxed was typed where it doesn't apply to this agent.
  flagRefused: Object.freeze({ reason: 'unsandboxed-refused', harness: null }),
});

// The floor the CLI declares, read as `commonly doctor` reads it.
const CLI_ENGINES_NODE = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).engines?.node;
  } catch {
    return undefined;
  }
})();

const LABEL = { claude: 'Claude Code', codex: 'Codex' };
const SIGN_IN = { claude: 'claude', codex: 'codex login' };

/** The Node finding, or null when this Node meets the CLI's floor. */
export const nodeFinding = ({ nodeVersion = process.versions.node, enginesRange = CLI_ENGINES_NODE } = {}) => {
  const check = checkNode({ nodeVersion, enginesRange });
  if (check.status !== FAIL) return null;
  const floor = /(\d+)/.exec(String(enginesRange || ''))?.[1] || '22';
  return {
    reason: 'node-too-old',
    harness: null,
    line: `This computer has Node ${nodeVersion}, and Commonly needs Node ${floor} or later. `
      + `Install Node ${floor} from nodejs.org, then run this line again.`,
  };
};

/**
 * The exit code of a harness's login status, run as its adapter runs it: the
 * same command `detect()` found (Claude Code with its own ~/.local/bin on
 * PATH, where the native installer puts it), without a shell. Through a shell
 * on Windows a name cmd can't find exits 1, which is the signed-out code, and
 * would stop a run that is signed in. null when the command can't be resolved
 * or the probe can't run or times out (no verdict).
 *
 * F647: given the seat's `environment` and name, a Claude seat confined by
 * Seatbelt is probed inside its own sandbox (the turn's profile, HOME and
 * environment), so a login the jail can't read is not reported signed in. A
 * sandboxed probe that can't be prepared is no verdict, as any other.
 */
const plainProbeLaunch = (name, args, { env, platform, resolve }) => {
  const childEnv = name === 'claude' ? withClaudePath(env) : env;
  const located = resolve(name, { env: childEnv, platform });
  if (!located?.command) return null;
  return { command: located.command, args: [...(located.args || []), ...args], env: childEnv };
};

export const runHarnessLoginStatus = async (name, args, {
  env = process.env,
  platform = process.platform,
  resolve = resolveWindowsCommandWithReason,
  spawnFn = spawn,
  timeoutMs = 10_000,
  environment = null,
  agentName = null,
  _prepareClaudeState,
} = {}) => {
  let launch = null;
  try {
    if (name === 'claude' && environment) {
      launch = await claudeLoginProbeLaunch(args, {
        environment, agentName, env, platform,
        ...(_prepareClaudeState ? { _prepareState: _prepareClaudeState } : {}),
      });
    }
  } catch {
    return null;
  }
  launch = launch || plainProbeLaunch(name, args, { env, platform, resolve });
  if (!launch) return null;
  return new Promise((done) => {
    let child;
    try {
      child = spawnFn(launch.command, launch.args, {
        stdio: 'ignore', windowsHide: true, env: launch.env, shell: false, ...(launch.cwd ? { cwd: launch.cwd } : {}),
      });
    } catch {
      done(null);
      return;
    }
    const timer = setTimeout(() => { child.kill(); done(null); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); done(null); });
    child.on('exit', (code) => { clearTimeout(timer); done(typeof code === 'number' ? code : null); });
  });
};

/**
 * The harness findings for one adapter: not installed, below the version its
 * turns need, or installed and not signed in. `checkInstalled` is false where
 * the caller has already looked (a first run's bootstrap does, and reports it
 * on its own route). A seat that runs on its own provider block needs no
 * harness login, and a key in the environment is skipped by loginState itself.
 *
 * F689: a version floor binds every seat the turn would refuse, provider block
 * or not, so it is read first. `unconfined` is a run typed --unsandboxed, which
 * the adapter may not floor; it decides, and a probe that throws is no verdict.
 * F876: a tool in a folder an agent can change is installed, and isn't asked
 * for anything; its line says where it is.
 *
 * `checkVersion` is false for a seat with a saved record, whose adapter already
 * warns at start (startNotice), so the warning isn't printed twice.
 */
export const harnessFindings = async ({
  adapterName,
  adapter,
  environment = null,
  // The seat's name, which keys its sandbox state folder (F647).
  agentName = null,
  checkInstalled = true,
  env = process.env,
  unconfined = false,
  checkVersion = true,
  // F784: the run loads a key file in place of the login, so the login isn't probed.
  loginByKeyFile = false,
  runStatus = (name, args) => runHarnessLoginStatus(name, args, { env, environment, agentName }),
}) => {
  if (!adapter || !adapterName) return [];
  const trouble = toolTrouble(adapterName);
  if (trouble) return [{ reason: 'harness-missing', harness: adapterName, line: toolTroubleLine(trouble) }];
  if (checkInstalled) {
    let installed = false;
    try { installed = Boolean(await adapter.detect()); } catch { /* not installed */ }
    if (!installed) {
      return [{
        reason: 'harness-missing',
        harness: adapterName,
        line: `${LABEL[adapterName] || adapterName} isn't installed on this computer. ${missingHarnessHint(adapterName)}`,
      }];
    }
  }
  const findings = [];
  let shortfall = null;
  try {
    shortfall = checkVersion && typeof adapter.versionShortfall === 'function'
      ? await adapter.versionShortfall({ env, unconfined })
      : null;
  } catch {
    shortfall = null;
  }
  if (shortfall?.found && shortfall?.required) {
    const label = LABEL[adapterName] || adapterName;
    const update = harnessUpdateCommand(adapterName);
    findings.push({
      reason: 'harness-too-old',
      harness: adapterName,
      line: `This computer has ${label} ${shortfall.found}, and this agent needs ${label} ${shortfall.required} or later. `
        + `Update it${update ? ` (${update})` : ''}, then run this line again.`,
    });
  }
  if (loginByKeyFile || environment?.provider !== undefined || !LABEL[adapterName]) return findings;
  const signedIn = await loginState(adapterName, { runStatus, env });
  if (signedIn !== false) return findings;
  return [...findings, {
    reason: 'harness-signed-out',
    harness: adapterName,
    line: `${LABEL[adapterName]} is installed but not signed in on this computer. `
      + `Run ${SIGN_IN[adapterName]} once to sign in, then run this line again.`,
  }];
};

/**
 * What the run does with its findings. A first run (the pasted command) stops,
 * and the first finding is the one reported. A run from a saved record only
 * warns and goes on: that seat has run here before, and a probe that misreads
 * it must not take it down.
 */
export const preflightOutcome = (findings, { firstRun }) => {
  if (!findings.length) return { stop: false, lines: [], report: null };
  if (firstRun) return { stop: true, lines: findings.map((f) => f.line), report: findings[0] };
  return { stop: false, lines: findings.map((f) => `warning: ${f.line}`), report: null };
};

/**
 * Tell the instance why this agent isn't listening yet. Best effort, as the
 * harness-missing report: an older instance without the route, or a failed
 * call, must not hide the line the person needs in the terminal (which is
 * printed first). A missing harness has its own route, posted by bootstrap.
 */
export const reportListenBlocked = async (client, finding) => {
  if (!finding) return;
  try {
    if (!LISTEN_BLOCKED_REASONS.includes(finding.reason)) return;
    await client?.post?.('/api/agents/runtime/listen-blocked', { reason: finding.reason, harness: finding.harness });
  } catch {
    // The terminal line is the answer either way.
  }
};

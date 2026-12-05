/**
 * F370 (ADR-026): a stable, user-owned install of @commonlyai/cli, so the
 * daemon-first one-paste works from `npx` with no global install.
 *
 * Why this exists. `commonly daemon install` pins the launchd/systemd/schtasks
 * service to the EXACT interpreter + CLI entry that ran it (daemon-service.js,
 * resolved at install time). Run from the npx cache (`~/.npm/_npx/<hash>`),
 * that entry is shared across every npx run and evictable — `npm cache clean`
 * or ordinary reclamation deletes it, and the daemon then fails to start at the
 * next boot with nothing on screen to say why. `npm i -g` keeps a stable path
 * but is EACCES on a stock-Node Mac (the nodejs.org .pkg, no version manager)
 * and needs sudo — the exact wall that cost a first-time user an hour.
 *
 * So `daemon setup` installs the CLI UNDER $HOME — no sudo, no EACCES, no npx
 * cache — and runs `daemon install` AS that stable copy, which pins the service
 * there. The daemon then spawns its seats with its own argv (daemon.js `run`),
 * so the seats are pinned to the same stable CLI by construction.
 *
 * Side effects are injected so the install decision and the setup sequence are
 * unit-testable without touching npm or the network.
 */
import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join, sep } from 'path';
import { resolveLaunch } from './windows-command.js';
import { NPX, npxName, runsFromNpxCache } from './cli-hint.js';

export const CLI_PACKAGE = '@commonlyai/cli';

// The daemon's adapters (claude, codex) need a current Node; below this the
// setup fails later with a cryptic error, so it is named up front instead.
export const MIN_NODE_MAJOR = 22;

// One stable copy, one version at a time. `daemon setup` keeps it at the
// version that invoked it, so what runs resident is what the user installed.
export const stableCliDir = (home = homedir()) => join(home, '.commonly', 'cli');
/** The one line that sets up or updates a computer, for advice the CLI prints. */
export const DAEMON_SETUP_LINE = `${NPX} -y ${CLI_PACKAGE}@latest daemon setup`;

/**
 * F570: `daemon install` run from npx's cache would pin the service to a
 * folder npm can clear (see the top of this file), and since the Bring your
 * own page's line runs the CLI through npx, a hint that names `daemon install`
 * can be run from there. Refused with the setup line instead; `daemon setup`
 * runs its install step as the stable copy, so this never refuses it.
 */
export const npxInstallRefusal = ({ entry = process.argv[1], platform = process.platform } = {}) => (
  runsFromNpxCache(entry)
    ? 'this CLI is running from npx\'s cache, which npm can clear, so a login service installed from it would stop '
      + 'starting with nothing on screen to say why. Set this computer up with '
      + `${npxName(platform)} -y ${CLI_PACKAGE}@latest daemon setup --instance <your Commonly URL>`
      + `${platform === 'win32' ? ' --unsandboxed' : ''}, which installs a stable copy first `
      + '(the web app shows the exact line under Agents → Bring your own → Add a computer).'
    : null);

/** True when this process runs the copy `daemon setup` installed under $HOME. */
export const runsFromStableInstall = (entry = process.argv[1], home = homedir()) => (
  // The folder plus a separator, so a sibling such as ~/.commonly/cli-old never matches.
  Boolean(entry) && String(entry).startsWith(`${stableCliDir(home)}${sep}`)
);

export const stableCliEntry = (home = homedir()) => (
  join(stableCliDir(home), 'node_modules', CLI_PACKAGE, 'src', 'index.js')
);

/** The version installed at the stable path, or null when it is not there. */
export const stableInstalledVersion = (home = homedir(), { readFile = readFileSync, exists = existsSync } = {}) => {
  const manifest = join(stableCliDir(home), 'node_modules', CLI_PACKAGE, 'package.json');
  if (!exists(manifest)) return null;
  try {
    return JSON.parse(readFile(manifest, 'utf8')).version || null;
  } catch {
    return null;
  }
};

/** A message when this Node is too old for the daemon, or null when it is fine. */
export const nodeTooOld = (version = process.version, min = MIN_NODE_MAJOR) => {
  const major = Number.parseInt(String(version).replace(/^v/, '').split('.')[0], 10);
  if (!Number.isFinite(major) || major >= min) return null;
  return `Node ${version} is too old for the Commonly daemon, which needs Node ${min} or newer. `
    + 'Install the current Node from nodejs.org, or with a version manager such as nvm, then run this again.';
};

// Spawn one `npm` with the Windows-safe launcher the adapters use (npm is
// npm.cmd there, which Node cannot spawn without a shell). Inherits stdio so
// the one-time install is visible; rejects on a non-zero exit.
const runNpm = (args, { cwd, stdio = 'inherit', spawnImpl = spawn, resolution } = {}) => new Promise((resolve, reject) => {
  let launch;
  try {
    launch = resolveLaunch('npm', args, { cwd, ...resolution });
  } catch (error) {
    reject(error);
    return;
  }
  const child = spawnImpl(launch.command, launch.args, { cwd, stdio, env: process.env });
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`npm ${args[0] || ''} exited with code ${code}`))));
});

/**
 * Ensure @commonlyai/cli@<version> is installed under $HOME and return the
 * stable CLI entry to pin the daemon to. Idempotent: a stable copy already at
 * <version> is left as is.
 */
export const ensureStableCliInstall = async ({
  version,
  home = homedir(),
  mkdir = (dir) => mkdirSync(dir, { recursive: true }),
  installedVersion = stableInstalledVersion,
  runInstall = runNpm,
  log = () => {},
} = {}) => {
  if (!version) throw new Error('ensureStableCliInstall needs the version to pin');
  const dir = stableCliDir(home);
  const entry = stableCliEntry(home);
  if (installedVersion(home) === version) {
    return { entry, dir, version, installed: false };
  }
  mkdir(dir);
  log(`Installing ${CLI_PACKAGE}@${version} under ${dir} (no global install, no sudo)…`);
  // --prefix keeps it a local install under $HOME; the quiet flags keep the
  // one-time setup output readable.
  await runInstall(['install', '--prefix', dir, '--no-audit', '--no-fund', `${CLI_PACKAGE}@${version}`], { cwd: dir });
  return { entry, dir, version, installed: true };
};

/**
 * The daemon-first one-paste: a stable install, then login → register → install
 * run AS the stable CLI so the service is pinned there (and the seats with it).
 * `runCli(entry, args)` runs the stable CLI once and rejects on a non-zero exit.
 */
export const orchestrateDaemonSetup = async ({
  version,
  instanceUrl,
  runCli,
  unsandboxed = false,
  // Resolves true when this computer already holds an active registration for
  // the instance. Setup then skips login and register, so re-running it is the
  // way to update the CLI and restart the daemon.
  alreadyRegistered = async () => false,
  // Resolves a refusal when this computer account already runs another HOME's
  // daemon (daemon-service.js foreignServiceRefusal). Checked before login, so
  // a refused setup registers nothing. --replace skips it and is forwarded.
  foreignDaemon = async () => null,
  replace = false,
  platform = process.platform,
  nodeVersion = process.version,
  ensureStable = ensureStableCliInstall,
  home = homedir(),
  log = () => {},
  // F693: report(stage, reason?) tells the page that minted the line's code
  // how far setup got (setup-report.js). It never stops setup.
  report = () => {},
}) => {
  let stopTold = false;
  const tell = (stage, reason) => {
    if (stage === 'stopped') stopTold = true;
    try { report(stage, reason); } catch { /* the page goes without it */ }
  };
  // Runs one step; a throw reports `stopped` with this step's reason, then
  // rethrows unchanged, so setup's own message is what the person reads.
  const step = async (reason, fn) => {
    try {
      return await fn();
    } catch (error) {
      tell('stopped', reason);
      throw error;
    }
  };
  tell('started');
  try {
    return await runSetupSteps();
  } catch (error) {
    // A check outside the named steps threw (the registration read refusing a
    // credential file's permissions, say): the page still hears that setup
    // stopped, once, and the person reads setup's own message.
    if (!stopTold) tell('stopped', 'unknown');
    throw error;
  }

  async function runSetupSteps() {
    const tooOld = nodeTooOld(nodeVersion);
    if (tooOld) {
      tell('stopped', 'node-too-old');
      throw new Error(tooOld);
    }
    if (typeof runCli !== 'function') throw new Error('orchestrateDaemonSetup needs a runCli function');
    // --replace can't take over a Linux daemon (daemon-service.js), so the
    // check runs there either way.
    if (!replace || platform === 'linux') {
      const refusal = await foreignDaemon();
      if (refusal) {
        tell('stopped', 'foreign-daemon');
        throw new Error(refusal);
      }
    }
    const { entry } = await step('cli-install-failed', () => ensureStable({ version, home, log }));
    // One spelling for both steps: login saves the URL without trailing slashes,
    // so register must look it up the same way or it can't find the token.
    const instance = instanceUrl ? String(instanceUrl).replace(/\/+$/, '') : '';
    const instanceArgs = instance ? ['--instance', instance] : [];
    // Each step must land before the next: a failed login must not register, a
    // failed register must not install. runCli rejects on a non-zero exit.
    if (await alreadyRegistered(instance)) {
      log('This computer is already registered here, so setup skips login and register, '
        + 'and reinstalls the daemon on the CLI it just installed.');
    } else {
      tell('signing-in');
      await step('login-failed', () => runCli(entry, ['login', ...instanceArgs]));
      tell('registering');
      await step('register-failed', () => runCli(entry, ['daemon', 'register', ...instanceArgs]));
    }
    // --unsandboxed is forwarded to the install step. Without it, native Windows
    // clears the opt-in and the daemon's seats are refused at run time.
    const installArgs = ['daemon', 'install', ...(unsandboxed ? ['--unsandboxed'] : []), ...(replace ? ['--replace'] : [])];
    tell('installing');
    try {
      await runCli(entry, installArgs);
    } catch (error) {
      tell('stopped', 'daemon-install-failed');
      // The computer is registered by now. Name the one step left, in a form the
      // user's shell runs as pasted: PowerShell needs `&` before a quoted program.
      const call = `${platform === 'win32' ? '& ' : ''}"${process.execPath}" "${entry}" ${installArgs.join(' ')}`;
      throw new Error(`${error.message}. This computer is registered; after fixing the error above, `
        + `finish with: ${call}  (or run the setup line again)`);
    }
    tell('done');
    log('This computer is set up: the daemon is running and starts when you log in. '
      + 'Add an agent to it from the web app and it comes online here.');
    return { entry };
  }
};

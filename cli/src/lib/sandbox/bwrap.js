/**
 * bubblewrap sandbox adapter — ADR-008 Phase 1.
 *
 * Wraps an inner adapter argv (e.g. claude -p ...) in a bwrap invocation that
 * pins the spawn into a workspace, isolates the network namespace, and
 * read-only-binds a small allowlist of host paths the adapter needs to start
 * (TLS certs, libc, the binary itself).
 *
 * Linux-only by design: bwrap is a setuid Linux helper. macOS callers get a
 * loud, specific error at attach time so the failure shape never reaches run.
 *
 * Detection idiom mirrors `claude.js#detect`: spawnSync with --version, treat
 * non-zero or spawn error as "not available."
 */

import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { isAbsolute, join } from 'path';
import { homedir } from 'os';

import { effectiveSandboxTrust } from '../environment.js';
import { HOST_READ_DOT_ALLOW, resolveHostReadDirectories } from './seatbelt.js';

// Tilde-expansion lives here (and not in environment.js's expandHome) because
// bwrap reads OS-level paths verbatim — `~` is a shell construct, not a
// kernel one, so any `~/foo` entry in `read-outside` / `write-outside` would
// be passed literally to `--ro-bind-try` and silently skipped (the `-try`
// variant tolerates missing paths). Surfaced live during the 2026-04-17
// demo validation: `~/.local/bin` was declared but `claude` still wasn't
// reachable inside the sandbox.
const expandHome = (p) => {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
};

// Never advise `sandbox.mode: none` here: a public seat refuses it, and the
// mechanisms that do exist are named instead.
const MACOS_MESSAGE = 'bwrap is Linux-only. On macOS a public seat runs under Seatbelt '
  + '(sandbox.mode workspace or read-only).';
// Native Windows has no sandbox for agents. WSL runs the Linux one,
// Claude Code included since F96, and host-check.js offers it; this message
// names the native path, which is the user's own opt-in
// (sandbox/windows-unsandboxed.js).
const WINDOWS_MESSAGE = 'bwrap is Linux-only, and native Windows has no sandbox for agents yet. '
  + 'To run this agent without one, with your own access to files and commands, add --unsandboxed.';
const nonLinuxMessage = (platform) => (platform === 'win32' ? WINDOWS_MESSAGE : MACOS_MESSAGE);

const DEFAULT_RO_BINDS = [
  '/etc/ssl/certs',
  '/etc/resolv.conf',
  '/usr/lib',
  '/usr/lib64',
  '/usr/bin',
  '/bin',
  '/lib',
  '/lib64',
];

/**
 * What a bwrap sandbox binds for reading, as roots (F453): the default binds
 * plus the seat's declared read-outside and write-outside, tilde-expanded the
 * way wrapArgvWithBwrap expands them. A caller keeping a secret out of the
 * sandbox (a public seat's provider key file) checks against this rather than
 * a copy of the bind list. Per-turn paths (workspace, state, adapter inputs)
 * are the caller's.
 */
export const bwrapReadRoots = (env) => {
  const declared = (key) => (Array.isArray(env?.sandbox?.filesystem?.[key])
    ? env.sandbox.filesystem[key].map(expandHome) : []);
  return {
    subpaths: [...new Set([...DEFAULT_RO_BINDS, ...declared('read-outside'), ...declared('write-outside')])],
    literals: [],
  };
};

// `bwrap --version` only proves the binary is there. On Ubuntu 24.04 and later
// AppArmor restricts unprivileged user namespaces, so bwrap is installed and
// every sandbox it starts fails (`setting up uid map: Permission denied`,
// ubuntu run 38982219348). Starting one empty namespace is the real check.
const NAMESPACE_PROBE = ['--unshare-all', '--ro-bind', '/', '/', 'true'];

// F211: `--bind-fd`/`--ro-bind-fd` arrived in bubblewrap 0.10.0 and were
// backported to 0.6.3, so the version number does not settle it. An older
// bwrap dies on the unknown option, so it is read from the usage text.
// Debian 12 ships 0.8.0 and Ubuntu 24.04 0.9.0: both keep the path binds.
const bindFdSupported = (spawn) => {
  try {
    const res = spawn('bwrap', ['--help'], { encoding: 'utf8', timeout: 10_000 });
    return !res.error && res.status === 0 && /--bind-fd\b/.test(String(res.stdout || ''));
  } catch {
    return false;
  }
};

const APPARMOR_USERNS_SYSCTL = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';

// Inside a container the sysctl reports the host, and what blocks bwrap is the
// container's own policy, so the host's AppArmor is not the person's way out.
// Docker leaves /.dockerenv, Podman /run/.containerenv, and systemd writes
// /run/systemd/container inside a container (nspawn, LXC), never on a host.
// The filesystem is injectable for the tests.
const CONTAINER_MARKERS = ['/.dockerenv', '/run/.containerenv', '/run/systemd/container'];
export const readApparmorRestriction = ({ read = readFileSync, exists = existsSync } = {}) => {
  if (CONTAINER_MARKERS.some((marker) => exists(marker))) return false;
  try {
    return read(APPARMOR_USERNS_SYSCTL, 'utf8').trim() === '1';
  } catch {
    return false;
  }
};

// os-release values may be quoted, so `ID="ubuntu"` reads the same as `ID=ubuntu`.
// /etc/os-release wins; /usr/lib/os-release is the file it normally links to,
// read only when the first is missing.
const readOsRelease = (read) => {
  try {
    return read('/etc/os-release', 'utf8');
  } catch {
    return read('/usr/lib/os-release', 'utf8');
  }
};
export const readUbuntuRelease = ({ read = readFileSync } = {}) => {
  try {
    const release = readOsRelease(read);
    if (!/^ID=(["']?)ubuntu\1$/m.test(release)) return null;
    // The last assignment wins, as it does when a shell sources the file.
    const versions = [...release.matchAll(/^VERSION_ID=(["']?)([\d.]+)\1$/gm)];
    return versions.at(-1)?.[2] ?? null;
  } catch {
    return null;
  }
};

export const detectBwrap = ({
  spawn = spawnSync,
  platform = process.platform,
  readRestriction = readApparmorRestriction,
  readRelease = readUbuntuRelease,
} = {}) => {
  if (platform !== 'linux') {
    return { available: false, error: nonLinuxMessage(platform) };
  }
  try {
    const res = spawn('bwrap', ['--version'], { encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      return {
        available: false,
        error: 'bwrap not found on PATH. Install bubblewrap: `sudo apt install bubblewrap` (Debian/Ubuntu, WSL), '
          + '`sudo dnf install bubblewrap` (Fedora) or `sudo pacman -S bubblewrap` (Arch).',
      };
    }
    const probe = spawn('bwrap', NAMESPACE_PROBE, { encoding: 'utf8', timeout: 10_000 });
    if (probe.error || probe.status !== 0) {
      const reason = (probe.stderr || probe.error?.message || `exit ${probe.status}`).trim().split('\n').pop();
      return {
        available: false,
        // Only when bwrap ran and exited refusing: a probe that timed out or
        // couldn't spawn says nothing about this host.
        namespaceRefused: !probe.error && typeof probe.status === 'number',
        reason,
        apparmorRestricted: readRestriction(),
        ubuntuRelease: readRelease(),
        error: `bubblewrap is installed but cannot start a sandbox on this machine (${reason}). `
          + 'On Ubuntu 24.04 and later, AppArmor restricts the unprivileged user namespaces it needs.',
      };
    }
    return { available: true, path: 'bwrap', bindFd: bindFdSupported(spawn) };
  } catch (err) {
    return { available: false, error: `bwrap detection failed: ${err.message}` };
  }
};

// OpenCode's private network: inside its own network namespace the loopback
// bridge (opencode-loopback.mjs) raises `lo` with CAP_NET_ADMIN, then drops
// both capabilities before the model process starts. wrapArgvWithBwrap and
// detectBwrapLoopback share these flags so the probe asks for what the
// sandbox will.
export const LOOPBACK_ISOLATION_FLAGS = Object.freeze([
  '--uid', '0', '--gid', '0',
  '--cap-add', 'CAP_NET_ADMIN', '--cap-add', 'CAP_SETPCAP',
]);

// Where the bridge looks for iproute2's `ip`. The bridge keeps its own copy
// (only its file is bound into the sandbox); a test holds the two equal.
export const IP_CANDIDATES = Object.freeze(['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip', '/bin/ip']);

/**
 * F540: can this host give OpenCode's sandbox its private network? detectBwrap
 * proves bubblewrap can start a namespace; a host can do that and still refuse
 * the capability the loopback needs. Ubuntu 26.04 does ("RTNETLINK answers:
 * Operation not permitted", GitHub run 43770297952), and so does Ubuntu's
 * bwrap-userns-restrict AppArmor profile, under which what bubblewrap starts
 * gets no capabilities. So this starts the same namespace with the same flags
 * and raises its loopback. Call it only once detectBwrap reports available.
 */
export const detectBwrapLoopback = ({
  spawn = spawnSync,
  platform = process.platform,
  exists = existsSync,
  readRestriction = readApparmorRestriction,
  readRelease = readUbuntuRelease,
} = {}) => {
  if (platform !== 'linux') {
    return { available: false, error: nonLinuxMessage(platform) };
  }
  const ip = IP_CANDIDATES.find((candidate) => exists(candidate));
  if (!ip) {
    return {
      available: false,
      missingIp: true,
      error: 'It needs the ip command, which is not installed here. Install iproute2: '
        + '`sudo apt install iproute2` (Debian/Ubuntu, WSL), `sudo dnf install iproute` (Fedora) '
        + 'or `sudo pacman -S iproute2` (Arch).',
    };
  }
  try {
    const probe = spawn('bwrap', [
      '--unshare-all', '--unshare-net', ...LOOPBACK_ISOLATION_FLAGS,
      '--ro-bind', '/', '/', '--die-with-parent',
      ip, 'link', 'set', 'lo', 'up',
    ], { encoding: 'utf8', timeout: 10_000 });
    if (probe.error || probe.status !== 0) {
      const reason = (probe.stderr || probe.error?.message || `exit ${probe.status}`).trim().split('\n').pop();
      return {
        available: false,
        // As with the namespace probe: only a bwrap that ran and exited
        // refusing says something about this host.
        loopbackRefused: !probe.error && typeof probe.status === 'number',
        reason,
        apparmorRestricted: readRestriction(),
        ubuntuRelease: readRelease(),
        error: `bubblewrap starts a sandbox here, but not the private network OpenCode needs inside it (${reason}).`,
      };
    }
    return { available: true };
  } catch (err) {
    return { available: false, error: `bwrap loopback detection failed: ${err.message}` };
  }
};

/**
 * Build the bwrap-wrapped argv. Caller spawns argv[0] with argv.slice(1).
 *
 * Network policy honesty (ADR-008 §invariant #4 informs this):
 *   - unrestricted → --share-net (host networking inside the namespace)
 *   - restricted   → --unshare-net (no external network). OpenCode may opt
 *     into a private loopback bridge to its per-spawn Unix-socket proxy.
 *     Host-allowlist filtering is not supplied by bwrap itself.
 *
 * The expansion order matches `bwrap`'s left-to-right argument application:
 * isolation flags first, then binds (later binds win on collision), then the
 * isolated HOME, then `--` and the inner argv. The caller passes the filtered
 * child environment as the bwrap process environment; values must not be
 * serialized into argv, where they would be visible in the process list.
 */
export const wrapArgvWithBwrap = (innerArgv, env, opts = {}) => {
  if (process.platform !== 'linux') {
    throw new Error(nonLinuxMessage(process.platform));
  }
  if (!Array.isArray(innerArgv) || innerArgv.length === 0) {
    throw new Error('wrapArgvWithBwrap requires a non-empty innerArgv');
  }
  if (!opts.workspacePath || !isAbsolute(opts.workspacePath)) {
    throw new Error('wrapArgvWithBwrap requires opts.workspacePath as an absolute path');
  }

  const policy = env?.sandbox?.network?.policy || 'unrestricted';
  const networkFlags = policy === 'restricted'
    ? ['--unshare-net']
    : ['--share-net'];
  if (opts.enableLoopback && policy !== 'restricted') {
    throw new Error('bwrap loopback bridge requires an isolated network namespace');
  }

  const flags = [
    '--unshare-all',
    ...networkFlags,
    ...(opts.enableLoopback ? LOOPBACK_ISOLATION_FLAGS : []),
    '--die-with-parent',
    '--new-session',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
  ];

  // F493: the spec's binds are the server's to write, so a confined seat's are
  // held to what the jail can keep safe.
  //   - public: neither list. Strangers drive the seat; an adapter's own
  //     folders come through opts (writablePaths), never the spec.
  //   - workspace: read-outside only inside HOST_READ_DOT_ALLOW (bwrap cannot
  //     hide the .env files beneath a wider bind, as Seatbelt's denies do),
  //     resolved once and bound at the resolved path; write-outside refused, as
  //     on macOS (a writable project lets a seat plant a git hook the host runs).
  //   - none (a seat of your own): as declared. It is not confined, and names
  //     folders such as ~/.local/bin on purpose.
  const trust = effectiveSandboxTrust(env?.sandbox?.trust);
  const declaredBinds = (key) => (Array.isArray(env?.sandbox?.filesystem?.[key])
    ? env.sandbox.filesystem[key].map(expandHome) : []);
  for (const key of ['read-outside', 'write-outside']) {
    if (trust === 'public' && declaredBinds(key).length) {
      throw new Error(`refusing sandbox.filesystem.${key}: a public seat binds nothing outside its own folders`);
    }
  }
  if (trust === 'workspace' && declaredBinds('write-outside').length) {
    throw new Error('refusing sandbox.filesystem.write-outside: a workspace seat writes only its project, '
      + 'as on macOS');
  }
  const userReadOutside = trust === 'workspace'
    ? resolveHostReadDirectories(declaredBinds('read-outside'), opts.hostReadHome || homedir(), {
      fold: false, only: HOST_READ_DOT_ALLOW,
    })
    : declaredBinds('read-outside');
  const roBinds = [...new Set([...DEFAULT_RO_BINDS, ...userReadOutside])];
  for (const p of roBinds) {
    flags.push('--ro-bind-try', p, p);
  }

  const userWriteOutside = declaredBinds('write-outside');
  for (const p of userWriteOutside) {
    flags.push('--bind-try', p, p);
  }
  // A public adapter's own home (F493: it used to ride in the spec's
  // write-outside). bwrap stacks later binds on top, so it binds here, before
  // the read-only inputs below: an input inside the home stays read-only.
  for (const p of opts.homeWritablePaths || []) {
    if (!p || !isAbsolute(p)) {
      throw new Error('wrapArgvWithBwrap opts.homeWritablePaths entries must be absolute paths');
    }
    flags.push('--bind-try', p, p);
  }

  // Adapter-owned transient inputs (for example Claude's per-spawn MCP
  // config) live outside the workspace so model-visible Read(./**) cannot
  // reach them. Bind only the exact directories the adapter prepared; they
  // remain read-only inside the namespace and disappear after the spawn.
  for (const p of opts.readOnlyPaths || []) {
    if (!p || !isAbsolute(p)) {
      throw new Error('wrapArgvWithBwrap opts.readOnlyPaths entries must be absolute paths');
    }
    flags.push('--ro-bind', p, p);
  }
  // F793: a read-only input the caller checked, mounted at `path` from the
  // descriptor it holds (`fd`, a child descriptor), or else from the checked
  // `source`, so the mount is the folder that was checked, not whatever the
  // path resolves to when the jail starts.
  for (const bind of opts.readOnlyBinds || []) {
    const source = bind?.source ?? bind?.path;
    if (!bind?.path || !isAbsolute(bind.path) || !source || !isAbsolute(source)) {
      throw new Error('wrapArgvWithBwrap opts.readOnlyBinds entries need an absolute path and source');
    }
    if (bind.fd !== undefined && bind.fd !== null) {
      if (!Number.isInteger(bind.fd) || bind.fd < 3) {
        throw new Error('wrapArgvWithBwrap opts.readOnlyBinds descriptors must be child descriptors of 3 or more');
      }
      flags.push('--ro-bind-fd', String(bind.fd), bind.path);
    } else {
      flags.push('--ro-bind', source, bind.path);
    }
  }
  for (const p of opts.optionalReadOnlyPaths || []) {
    if (!p || !isAbsolute(p)) {
      throw new Error('wrapArgvWithBwrap opts.optionalReadOnlyPaths entries must be absolute paths');
    }
    flags.push('--ro-bind-try', p, p);
  }

  // A HOME the adapter keeps outside the workspace (a workspace seat's state)
  // is bound writable on its own, so the child's transcripts and login stay
  // out of the person's project.
  for (const p of opts.writablePaths || []) {
    if (!p || !isAbsolute(p)) {
      throw new Error('wrapArgvWithBwrap opts.writablePaths entries must be absolute paths');
    }
    flags.push('--bind', p, p);
  }

  // The folder mounted at workspacePath: workspaceSource when the caller has
  // already resolved and checked it, so the mount cannot follow a link that
  // replaced the folder after that check.
  const workspaceSource = opts.workspaceSource || opts.workspacePath;
  if (!isAbsolute(workspaceSource)) {
    throw new Error('wrapArgvWithBwrap opts.workspaceSource must be an absolute path');
  }
  // F211: with descriptors (the caller opened and checked the source, and
  // passes it at this child fd), bwrap mounts the open folder, so a swap of
  // the path after the check cannot move the mount.
  const fds = opts.bindFds || {};
  const childFd = (value) => {
    if (value === undefined || value === null) return null;
    if (!Number.isInteger(value) || value < 3) {
      throw new Error('wrapArgvWithBwrap opts.bindFds entries must be child descriptors of 3 or more');
    }
    return String(value);
  };
  const workspaceFd = childFd(fds.workspace);
  if (workspaceFd) {
    flags.push(opts.workspaceReadOnly ? '--ro-bind-fd' : '--bind-fd', workspaceFd, opts.workspacePath);
  } else {
    flags.push(opts.workspaceReadOnly ? '--ro-bind' : '--bind', workspaceSource, opts.workspacePath);
  }
  // Entries held read-only inside a writable workspace (its .git). Bound after
  // the workspace so they land on top of it. In a writable workspace a missing
  // entry cannot be protected — the child could create it, and a planted
  // .git/hooks runs on the person's next git command — so the bind is strict
  // there and bwrap fails rather than starts.
  for (const entry of opts.readOnlyWorkspaceEntries || []) {
    if (!entry || isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) {
      throw new Error('wrapArgvWithBwrap opts.readOnlyWorkspaceEntries entries must be relative names inside the workspace');
    }
    const entryFd = childFd(fds.entries?.[entry]);
    if (entryFd) {
      flags.push('--ro-bind-fd', entryFd, join(opts.workspacePath, entry));
    } else {
      flags.push(opts.workspaceReadOnly ? '--ro-bind-try' : '--ro-bind',
        join(workspaceSource, entry), join(opts.workspacePath, entry));
    }
  }
  flags.push('--chdir', opts.workspacePath);
  flags.push('--setenv', 'HOME', opts.homePath || opts.workspacePath);

  return ['bwrap', ...flags, '--', ...innerArgv];
};

export const BWRAP_MACOS_MESSAGE = MACOS_MESSAGE;

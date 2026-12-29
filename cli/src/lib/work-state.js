/**
 * ADR-038 phase 1, the wrapper half: after a turn, a seat whose owner turned on
 * work sharing for the turn's pod reads which repo, branch and files its
 * workspace has changed, and reports that to the server. Nothing here locks,
 * refuses or wakes anything; the server decides who sees the record.
 *
 * What is read (ADR-038 §2):
 * 1. `status -z --porcelain=v2 --branch --ignore-submodules=all`, through
 *    runReadonlyGit: branch, head and the uncommitted paths.
 * 2. `config --local --no-includes --get remote.origin.url` (readOriginUrl),
 *    kept to `host/owner/name` by an allowlist.
 * 3. `diff --name-only --no-renames --ignore-submodules=none -z <base>...HEAD` through runReadonlyGit:
 *    what the branch has committed and not merged, against the first local
 *    base that exists. Both sides of a committed rename, as status gives both
 *    sides of an uncommitted one. The base is first resolved to one commit
 *    (`rev-parse --verify --quiet`, readRefCommit), which every later call
 *    uses, so a ref that moves meanwhile can't split them. Then
 *    `log --full-history --cc --name-only --no-renames --ignore-submodules=none -z --format= <base>..HEAD`
 *    adds each unmerged commit's paths, a merge's own changes included: the
 *    net diff leaves out a path one commit changed and a later one changed back.
 * 4. `merge-base --is-ancestor HEAD <base>` (readIsAncestor), against that same
 *    base: whether the head is already merged into it. Only a head that isn't,
 *    with the log answered and no earlier base unreadable, sends
 *    `committedRead: true`, saying the paths hold every committed change.
 *
 * Where it runs:
 * - A confined seat on macOS wraps every git call in a Seatbelt of its own:
 *   the workspace read-only, no network, nothing writable but an empty folder.
 *   A clean filter the repository defines still runs, and runs in there.
 * - Outside a sandbox, `.git` at the workspace root must be a plain folder,
 *   and the code-running-config check (workspace-git-config.js) runs before
 *   every read, never cached: any program-naming key or hook sends nothing.
 *
 * The whole read fits a 5 s budget and never throws. A refusal, a timeout or
 * any error sends nothing; only a folder that is plainly not a repository
 * sends a clear (`work: null`), so a stale record doesn't outlive its repo.
 */
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'fs';
import { realpath } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import {
  delimiter, isAbsolute, join, resolve,
} from 'path';
import { effectiveSandboxTrust } from './environment.js';

// The git and sandbox modules load on the first read, not when agent.js or the
// supervisor imports this file: they reach child_process, which many suites
// mock with only the functions they use.
let gitModules = null;
const loadGitModules = () => {
  gitModules = gitModules || Promise.all([
    import('./git-readonly.js'),
    import('./sandbox/seatbelt.js'),
    import('./sandbox/workspace-git-config.js'),
  ]).then(([gitReadonly, seatbelt, gitConfig]) => ({
    readBranchHead: gitReadonly.readBranchHead,
    readIsAncestor: gitReadonly.readIsAncestor,
    readOriginUrl: gitReadonly.readOriginUrl,
    readRefCommit: gitReadonly.readRefCommit,
    readonlyGitEnv: gitReadonly.readonlyGitEnv,
    runReadonlyGit: gitReadonly.runReadonlyGit,
    wrapArgvWithSeatbelt: seatbelt.wrapArgvWithSeatbelt,
    codeRunningGitSetupAsync: gitConfig.codeRunningGitSetupAsync,
    execFileRun: gitConfig.execFileRun,
  })).catch((error) => {
    // Not kept, so the next read tries the import again.
    gitModules = null;
    throw error;
  });
  return gitModules;
};

// The git binary itself, as an absolute path: `git --exec-path` holds the real
// one. Outside a sandbox a bare `git` would be looked up on PATH with the
// workspace as cwd; inside one, macOS's /usr/bin/git shim fails. Resolved once
// per process, without blocking, and only after a successful answer. The
// lookup itself runs from the home folder, never from wherever the daemon
// was started.
let realGit = null;
// git is looked up by name once, along the absolute PATH entries only: a
// relative entry such as `.` would resolve against the current folder. With
// none left there is no lookup at all, since an empty PATH sends the search to
// the current folder on Linux.
const absolutePath = (pathValue = '') => String(pathValue).split(delimiter).filter((entry) => isAbsolute(entry)).join(delimiter);
const resolveGitBinary = async (execFileRun) => {
  if (realGit) return realGit;
  const searchPath = absolutePath(process.env.PATH);
  if (!searchPath) return null;
  const result = await execFileRun('git', ['--exec-path'], {
    cwd: homedir(),
    env: { ...process.env, PATH: searchPath },
    encoding: 'utf8',
    timeout: 2000,
    windowsHide: true,
  });
  const execDir = result?.status === 0 ? String(result.stdout || '').trim() : '';
  if (!execDir) return null;
  try {
    realGit = await realpath(join(execDir, process.platform === 'win32' ? 'git.exe' : 'git'));
  } catch {
    return null;
  }
  return realGit;
};

export const WORK_HARNESSES = Object.freeze(['claude', 'codex']);
export const WORK_MODES = Object.freeze(['branch', 'files']);
export const MAX_WORK_PATHS = 100;
export const MAX_PATH_CHARS = 256;
export const WORK_READ_TIMEOUT_MS = 5000;
export const WORK_EVENT_PATH = '/api/agents/runtime/observation';
const MERGE_BASES = Object.freeze(['refs/remotes/origin/HEAD', 'origin/main', 'origin/master']);
const TRUNCATION_TRAILER = /\n\[output truncated at \d+ characters[^\]]*\]$/;

// ── The origin URL, by allowlist (§3) ───────────────────────────────────────
const REPO = /^[a-z0-9.-]+(\/[A-Za-z0-9._-]+){2,}$/;
const MAX_FIELD_CHARS = 256;
const DOTS_ONLY = /^\.+$/;
const URL_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:']);
const HELPER = /^[A-Za-z0-9+.-]*::/;
const SCP_LIKE = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/;

const repoFrom = (host, path) => {
  const name = String(path).replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  const repo = `${String(host).toLowerCase()}/${name}`;
  if (repo.length > MAX_FIELD_CHARS || !REPO.test(repo)) return null;
  if (repo.split('/').some((segment) => DOTS_ONLY.test(segment))) return null;
  return repo;
};

/**
 * `host/owner/name` from an origin URL, or null for anything off the allowlist:
 * a `<helper>::` of any kind, `file://`, a local path, or a shape the server
 * would refuse. Userinfo (which can hold a token), the port, the query, the
 * fragment and a trailing `.git` are dropped, and the host is lower-cased.
 */
export const normalizeOriginUrl = (url) => {
  if (typeof url !== 'string') return null;
  const value = url.trim();
  if (!value || HELPER.test(value)) return null;
  if (value.includes('://')) {
    let parsed;
    try { parsed = new URL(value); } catch { return null; }
    if (!URL_SCHEMES.has(parsed.protocol) || !parsed.hostname) return null;
    let path;
    try { path = decodeURIComponent(parsed.pathname); } catch { return null; }
    return repoFrom(parsed.hostname, path);
  }
  // scp-like `[user@]host:path`. A one-letter host is a Windows drive
  // (`C:/Users/…`, git's own rule), so it's a local path, not a host.
  const scp = SCP_LIKE.exec(value);
  if (!scp || value.startsWith('/') || value.startsWith('.') || value.startsWith('~')) return null;
  if (/^[A-Za-z]$/.test(scp[1])) return null;
  return repoFrom(scp[1], scp[2]);
};

// ── Paths (§3 "Never sent") ────────────────────────────────────────────────
const EXCLUDED_SEGMENT = /^(?:\.env(?:\..*)?|\.npmrc|\.yarnrc.*|\.commonly|\.codex)$/i;
const sendablePath = (path) => {
  if (!path || path.startsWith('/') || path.startsWith('..') || path.includes('\\')) return false;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  return !segments.some((segment) => EXCLUDED_SEGMENT.test(segment));
};

/** Sorted, de-duplicated, at most 100, none longer than 256; `truncated` says a cap dropped some. */
export const cleanWorkPaths = (paths, truncated = false) => {
  let cut = truncated;
  const kept = new Set();
  for (const path of paths) {
    if (typeof path !== 'string' || !sendablePath(path)) continue;
    if (path.length > MAX_PATH_CHARS) { cut = true; continue; }
    kept.add(path);
  }
  const sorted = [...kept].sort();
  if (sorted.length > MAX_WORK_PATHS) cut = true;
  return { paths: sorted.slice(0, MAX_WORK_PATHS), truncated: cut };
};

// runReadonlyGit appends a trailer when it cuts the output. The text before it
// ends in an entry the cut broke, so that one is dropped too.
const nulFields = (text) => {
  const truncated = TRUNCATION_TRAILER.test(text);
  const body = truncated ? text.replace(TRUNCATION_TRAILER, '') : text;
  const fields = body.split('\0');
  fields.pop(); // complete output ends with NUL; cut output ends mid-entry
  return { fields, truncated };
};

// The rest of `line` after `count` space-separated fields: the path, which may hold spaces.
const afterFields = (line, count) => {
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    at = line.indexOf(' ', at) + 1;
    if (at === 0) return null;
  }
  return line.slice(at);
};

/** Branch, head, changed paths and an untracked count from `status -z --porcelain=v2 --branch`. */
export const parseStatusV2 = (text) => {
  const { fields, truncated } = nulFields(String(text || ''));
  let branch = null;
  let headSha = null;
  let untrackedCount = 0;
  const paths = [];
  for (let i = 0; i < fields.length; i += 1) {
    const line = fields[i];
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length);
      headSha = oid === '(initial)' ? null : oid;
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length);
      branch = head === '(detached)' ? null : head;
    } else if (line.startsWith('1 ')) {
      const path = afterFields(line, 8);
      if (path) paths.push(path);
    } else if (line.startsWith('2 ')) {
      const path = afterFields(line, 9);
      const original = fields[i + 1];
      i += 1;
      if (path) paths.push(path);
      if (original !== undefined) paths.push(original);
    } else if (line.startsWith('u ')) {
      const path = afterFields(line, 10);
      if (path) paths.push(path);
    } else if (line.startsWith('? ')) {
      untrackedCount += 1;
    }
  }
  return {
    branch, headSha, paths, untrackedCount, truncated,
  };
};

// What the server takes as a branch (agentWorkState.ts): a git ref name, at
// most 256 characters, no control characters. Git allows a longer one, and a
// hand-written HEAD can name `@`, so such a branch is sent as null rather than
// making the server drop the report. The component rules (no `/.`, no
// `.lock/`) match the server's; git itself refuses those.
const NOT_IN_A_REF = /[\s~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$|\/\.|\.lock\/|^@$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const sendableBranch = (branch) => (typeof branch === 'string' && branch.length <= MAX_FIELD_CHARS
  && !CONTROL.test(branch) && !NOT_IN_A_REF.test(branch) ? branch : null);

const parseNameOnly = (text) => {
  const { fields, truncated } = nulFields(String(text || ''));
  return { paths: fields.filter(Boolean), truncated };
};

// ── Which turns read (§2 "sends nothing when") ──────────────────────────────
const isWorkMode = (mode) => WORK_MODES.includes(mode);

/**
 * Whether this turn reads its workspace, and how: `{ podId, mode, confined }`,
 * or `{ skip }` with the reason. `unconfined` is the seat's own answer to
 * whether it runs with no sandbox. Only Claude Code and Codex are covered, and
 * a confined seat only on macOS, where Seatbelt can wrap each git call.
 */
export const workReadPlan = ({
  adapterName, platform = process.platform, placement, unconfined, turnPodIds, workSharing,
}) => {
  if (!WORK_HARNESSES.includes(adapterName)) return { skip: `${adapterName || 'this harness'} doesn't report work yet` };
  const pods = [...new Set((turnPodIds || []).filter(Boolean).map(String))];
  if (pods.length !== 1) return { skip: pods.length ? 'the turn held events from more than one pod' : 'the turn has no pod' };
  const [podId] = pods;
  const mode = workSharing && Object.prototype.hasOwnProperty.call(workSharing, podId) ? workSharing[podId] : null;
  if (!isWorkMode(mode)) return { skip: 'work sharing is off for this pod' };
  if (placement?.reason) return { skip: 'the turn ran public' };
  const trust = effectiveSandboxTrust(placement?.environment?.sandbox?.trust);
  if (trust === 'public') return { skip: 'the seat is public' };
  if (unconfined) return { podId, mode, confined: false };
  if (trust === 'workspace') {
    return platform === 'darwin'
      ? { podId, mode, confined: true }
      : { skip: 'no sandboxed git on this system yet' };
  }
  return { skip: 'the seat is neither confined to its workspace nor unconfined' };
};

// ── The read ───────────────────────────────────────────────────────────────
// What is at `<root>/.git`, without following it: `{ stat }`, `{ absent }`
// when there is nothing there, or `{ error }` when it can't be looked at. Only
// "no such file" is absence; an access or I/O error is not proof that the
// workspace has no repository, so it must never clear the record.
const lookAtDotGit = (root) => {
  try {
    return { stat: lstatSync(join(root, '.git')) };
  } catch (error) {
    return error?.code === 'ENOENT' ? { absent: true } : { error };
  }
};
const unreadableDotGit = (error) => ({ skip: `.git at the workspace root can't be looked at (${error?.code || 'error'})` });

const withTimeout = (promise, ms) => {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout({ skip: 'the read ran out of time' }), ms);
      timer.unref?.();
    }),
  ]);
};

const readWorkStateInner = async ({
  root, mode, confined, git, baseEnv, deadline, wrap: wrapOverride, checkSetup: checkOverride, platform,
}) => {
  const {
    readBranchHead, readIsAncestor, readOriginUrl, readRefCommit, readonlyGitEnv, runReadonlyGit, wrapArgvWithSeatbelt,
    codeRunningGitSetupAsync, execFileRun,
  } = await loadGitModules();
  const wrap = wrapOverride || wrapArgvWithSeatbelt;
  const checkSetup = checkOverride || codeRunningGitSetupAsync;
  const workspace = resolve(root);
  let stateDir = null;
  let wrapCall = null;
  try {
    if (confined && platform !== 'darwin') return { skip: 'no sandboxed git on this system yet' };
    const gitBinary = git || await resolveGitBinary(execFileRun);
    if (!gitBinary) return { skip: 'git is not installed' };
    if (confined) {
      stateDir = mkdtempSync(join(tmpdir(), 'commonly-work-state-'));
      wrapCall = (argv) => wrap(argv, {
        workspacePath: workspace,
        workspaceAccess: 'read',
        executablePath: gitBinary,
        statePath: stateDir,
        network: 'loopback',
        processInfo: 'self',
        denyRegistryConfig: true,
      });
      // Inside the sandbox git may follow a link or a `gitdir:` file, since it
      // can read nothing outside the workspace anyway.
      const dotGit = lookAtDotGit(workspace);
      if (dotGit.absent) return { work: null };
      if (dotGit.error) return unreadableDotGit(dotGit.error);
    } else {
      // Outside a sandbox, git must open the repository at the workspace root
      // through a plain `.git` folder: a link or a `gitdir:` file could point
      // it anywhere.
      const dotGit = lookAtDotGit(workspace);
      if (dotGit.absent) return { work: null };
      if (dotGit.error) return unreadableDotGit(dotGit.error);
      if (!dotGit.stat.isDirectory() || dotGit.stat.isSymbolicLink()) {
        return { skip: '.git at the workspace root is not a plain folder' };
      }
      let findings;
      try {
        // The resolved git, never git by name: PATH can hold a relative entry
        // that finds a program inside the workspace.
        // Under `branch` git runs nothing that opens a submodule (the branch,
        // the head, the origin), so the check doesn't walk the index for
        // them, and no file name is read.
        findings = await checkSetup(workspace, {
          env: readonlyGitEnv({ root: workspace, baseEnv }), deadline, git: gitBinary, submodules: mode === 'files',
        });
      } catch (error) {
        return { skip: `the repository check failed: ${error?.message || error}` };
      }
      if (findings.length) return { skip: 'the repository is set to run programs' };
    }

    const left = () => Math.max(1, deadline - Date.now());
    // For a call the report can go without: half the time left, so a slow one
    // is given up on while there is still time to send the rest.
    const spare = () => Math.max(1, Math.floor(left() / 2));
    const run = (subcommand, args, timeout = left()) => runReadonlyGit({
      subcommand, args, root: workspace, git: gitBinary, baseEnv, timeoutMs: timeout, wrap: wrapCall,
    });
    const readOrigin = () => readOriginUrl({
      root: workspace, git: gitBinary, baseEnv, timeoutMs: left(), wrap: wrapCall,
    });

    // Under `branch`, git is asked for the branch and the head only. No status
    // and no diff run, so no file name, tracked or untracked, is read at all,
    // and the untracked count is 0. The server's report always carries the two
    // path fields, so they go empty; the server stores none either way.
    if (mode !== 'files') {
      const head = await readBranchHead({
        root: workspace, git: gitBinary, baseEnv, timeoutMs: left(), wrap: wrapCall,
      });
      if (!head.ok) return { skip: 'git did not say what the branch is' };
      const origin = await readOrigin();
      if (!origin.ok) return { skip: 'git did not say what the origin is' };
      return {
        work: {
          repo: normalizeOriginUrl(origin.url),
          branch: sendableBranch(head.branch),
          headSha: head.headSha,
          untrackedCount: 0,
          paths: [],
          pathsTruncated: false,
        },
      };
    }

    const status = await run('status', ['-z', '--porcelain=v2', '--branch', '--ignore-submodules=all']);
    if (!status.ok) return { skip: 'git status did not answer' };
    const parsed = parseStatusV2(status.text);
    const origin = await readOrigin();
    if (!origin.ok) return { skip: 'git did not say what the origin is' };
    const work = {
      repo: normalizeOriginUrl(origin.url),
      branch: sendableBranch(parsed.branch),
      headSha: parsed.headSha,
      untrackedCount: parsed.untrackedCount,
    };

    let committed = { paths: [], truncated: false };
    // True only when the diff below ran against a base the head isn't merged
    // into. With no base, or a head already merged (the diff is then empty
    // whatever the branch committed), a claimed commit's files aren't in the
    // paths, and the hand-back card must not mark them as missing.
    let committedRead = false;
    // Whether every base tried so far was read or plainly missing. After one
    // git couldn't answer for, the next base may already hold a commit that
    // one doesn't, so its paths still go but aren't certified as complete.
    let basesAnswered = true;
    if (parsed.headSha) {
      for (const base of MERGE_BASES) {
        // A base that doesn't exist is "try the next", never "no repo". It is
        // resolved to one commit first, so the diff, the log and the ancestry
        // check all read the same base even if its ref moves meanwhile. Against
        // the head the status read saw, not HEAD, which can move during the
        // read: branch, head and paths all come from one commit.
        // eslint-disable-next-line no-await-in-loop
        const pinned = await readRefCommit({
          root: workspace, ref: base, git: gitBinary, baseEnv, timeoutMs: left(), wrap: wrapCall,
        });
        let diff = { ok: false };
        if (pinned.ok && pinned.sha) {
          // eslint-disable-next-line no-await-in-loop
          diff = await run('diff', ['--name-only', '--no-renames', '--ignore-submodules=none', '-z', `${pinned.sha}...${parsed.headSha}`]);
        }
        if (diff.ok) {
          committed = parseNameOnly(diff.text);
          // The net diff leaves out a path one unmerged commit changed and a
          // later one changed back, though a claim may name that commit. So
          // each unmerged commit's paths are listed too, and without that list
          // the paths aren't certified as complete. --full-history keeps a side
          // branch that undid its own change, which the excluded paths would
          // otherwise make git leave out. --cc lists what a merge itself
          // changed, and not (as -m would) all that a merge from the base
          // brought in. A list that can't be certified either way, cut short
          // by the diff or read after a base git couldn't answer for, needs
          // no log.
          if (!basesAnswered) break;
          if (cleanWorkPaths([...parsed.paths, ...committed.paths], parsed.truncated || committed.truncated).truncated) break;
          // eslint-disable-next-line no-await-in-loop
          const each = await run('log', ['--full-history', '--cc', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', '--format=', `${pinned.sha}..${parsed.headSha}`], spare());
          if (each.ok) {
            const perCommit = parseNameOnly(each.text);
            committed = {
              paths: [...committed.paths, ...perCommit.paths],
              truncated: committed.truncated || perCommit.truncated,
            };
            // eslint-disable-next-line no-await-in-loop
            const merged = await readIsAncestor({
              root: workspace, commit: parsed.headSha, base: pinned.sha, git: gitBinary, baseEnv, timeoutMs: spare(), wrap: wrapCall,
            });
            committedRead = merged.ok && merged.ancestor === false;
          }
          break;
        }
        // A missing ref is `{ ok: true, sha: null }`. Anything else is a
        // lookup or a diff git couldn't answer.
        if (!pinned.ok || pinned.sha) basesAnswered = false;
        if (deadline - Date.now() <= 0) return { skip: 'the read ran out of time' };
      }
    }
    const cleaned = cleanWorkPaths([...parsed.paths, ...committed.paths], parsed.truncated || committed.truncated);
    return {
      work: {
        ...work, paths: cleaned.paths, pathsTruncated: cleaned.truncated, committedRead,
      },
    };
  } finally {
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  }
};

/**
 * Read the workspace for a `work` report. Resolves `{ work }` (a record to
 * send), `{ work: null }` (no repository: clear the record) or `{ skip }`
 * (send nothing). Never rejects, and never runs past `timeoutMs`.
 */
export const readWorkState = async ({
  root,
  mode,
  confined,
  git = null,
  baseEnv = process.env,
  timeoutMs = WORK_READ_TIMEOUT_MS,
  wrap = null,
  checkSetup = null,
  platform = process.platform,
}) => {
  const deadline = Date.now() + timeoutMs;
  try {
    return await withTimeout(readWorkStateInner({
      root, mode, confined, git, baseEnv, deadline, wrap, checkSetup, platform,
    }), timeoutMs);
  } catch (error) {
    return { skip: `the read failed: ${error?.message || error}` };
  }
};

// ── The reporter ───────────────────────────────────────────────────────────
// A server from before committedRead refuses a report with a key it doesn't
// know (400 invalid_work_report), and clears the stored record as it does.
// That report goes again at once without the field, and the field stays out
// for this long before it is tried again, so a seat outlives a server upgrade.
export const COMMITTED_READ_RETRY_MS = 60 * 60 * 1000;
const refusedReport = (error) => error?.status === 400 && error?.body?.code === 'invalid_work_report';
const withoutCommittedRead = (work) => {
  const rest = { ...work };
  delete rest.committedRead;
  return rest;
};

/**
 * Fire-and-forget after each turn: `afterTurn` starts the read and returns at
 * once, so a slow read never holds the turn, its acks or the next poll. One
 * read at a time; a turn that ends while one is running sends nothing of its
 * own. A refused or failed post is dropped: the server decides what lands.
 */
export const createWorkReporter = ({
  post, read = readWorkState, log = () => {}, currentMode = null, now = Date.now,
}) => {
  let inFlight = null;
  let leaveOutCommittedReadUntil = 0;
  const send = async (podId, work) => {
    const report = (body) => post(WORK_EVENT_PATH, { event: 'work', podId, work: body });
    if (!work || !Object.prototype.hasOwnProperty.call(work, 'committedRead')) {
      await report(work);
      return;
    }
    if (now() < leaveOutCommittedReadUntil) {
      await report(withoutCommittedRead(work));
      return;
    }
    try {
      await report(work);
    } catch (error) {
      if (!refusedReport(error)) throw error;
      // The owner can change sharing while the first post waits, so the mode
      // is asked again before the second: off sends nothing, and `branch`
      // sends no path and no untracked count.
      const mode = currentMode ? currentMode(podId) : 'files';
      if (!isWorkMode(mode)) {
        log('work not reported: work sharing was turned off while the report was sent');
        return;
      }
      const retry = mode === 'files'
        ? withoutCommittedRead(work)
        : {
          ...withoutCommittedRead(work), paths: [], pathsTruncated: false, untrackedCount: 0,
        };
      // The same refusal for any bad report: only one that lands without the
      // field says the field was what the server refused.
      await report(retry);
      leaveOutCommittedReadUntil = now() + COMMITTED_READ_RETRY_MS;
      log('the server does not take committedRead yet; work reports leave it out for an hour');
    }
  };
  return {
    afterTurn(plan, root, options = {}) {
      if (!plan || plan.skip || inFlight) return false;
      inFlight = (async () => {
        try {
          const result = await read({
            root, mode: plan.mode, confined: plan.confined, ...options,
          });
          if (result && Object.prototype.hasOwnProperty.call(result, 'work')) {
            // The owner can change sharing while the read runs, so the mode is
            // asked again just before the post: off sends nothing (not even a
            // clear), and `branch` sends no path and no untracked count, as a
            // branch read would.
            const mode = currentMode ? currentMode(plan.podId) : plan.mode;
            if (!isWorkMode(mode)) {
              log('work not reported: work sharing was turned off during the read');
              return;
            }
            // Widened while a branch read ran: that read holds no paths, and
            // sent as a `files` report it would say nothing changed. The next
            // turn reads the files.
            if (result.work && mode === 'files' && plan.mode !== 'files') {
              log('work not reported: work sharing widened during the read; the next turn reads the files');
              return;
            }
            const work = result.work && mode !== 'files'
              ? {
                ...withoutCommittedRead(result.work), paths: [], pathsTruncated: false, untrackedCount: 0,
              } : result.work;
            await send(plan.podId, work);
          } else if (result?.skip) {
            log(`work not reported: ${result.skip}`);
          }
        } catch { /* nothing sent; the next turn reads again */ } finally {
          inFlight = null;
        }
      })();
      return true;
    },
    pending: () => inFlight || Promise.resolve(),
  };
};

// ── The sharing list a seat reads (§4 "Delivery to the wrapper") ────────────
// The daemon writes each seat's list beside its record, never in it, so a
// consent change neither rewrites the credential record nor restarts the seat.
const SEAT_KEY = /^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/;
const workSharingDir = (home) => join(home, '.commonly', 'work-sharing');
const workSharingFile = (key, home) => {
  if (typeof key !== 'string' || !SEAT_KEY.test(key) || key.startsWith('.')) throw new Error(`'${key}' is not a seat key`);
  return join(workSharingDir(home), `${key}.json`);
};
/** A pod→mode map with anything but the two modes, or a pod id that isn't a plain id, dropped. */
export const onlyModes = (map) => Object.fromEntries(Object.entries(map && typeof map === 'object' && !Array.isArray(map) ? map : {})
  .filter(([podId, mode]) => /^[A-Za-z0-9]{1,64}$/.test(podId) && isWorkMode(mode)));

// The daemon confirms each seat's list on every poll (DEFAULT_POLL_MS, 30
// seconds), and a seat trusts a list only this long after its last
// confirmation. A save that keeps failing, or a daemon that stopped, can't
// leave an old grant readable: once the lease runs out the list reads as no
// sharing, whatever is on disk.
export const WORK_SHARING_LEASE_MS = 2 * 60_000;

// Written to a temporary name and renamed into place, so a seat reading at
// the same moment sees the old list or the new one, never half of one.
export const saveWorkSharing = (key, map, { home = homedir(), now = Date.now } = {}) => {
  const file = workSharingFile(key, home);
  mkdirSync(workSharingDir(home), { recursive: true, mode: 0o700 });
  chmodSync(workSharingDir(home), 0o700);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ savedAt: now(), modes: onlyModes(map) }), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
};

// What a seat accepts from its list's text at `at`: a list confirmed at most
// `leaseMs` ago. No confirmation, an old one, or one dated after `at` (the
// clock moved back since the save) is no sharing.
const acceptedModes = (text, at, leaseMs) => {
  try {
    const saved = JSON.parse(text);
    const age = at - Number(saved?.savedAt);
    if (typeof saved?.savedAt !== 'number' || !(age >= 0 && age <= leaseMs)) return {};
    return onlyModes(saved.modes);
  } catch {
    return {};
  }
};

export const loadWorkSharing = (key, { home = homedir(), now = Date.now, leaseMs = WORK_SHARING_LEASE_MS } = {}) => {
  try {
    return acceptedModes(readFileSync(workSharingFile(key, home), 'utf8'), now(), leaseMs);
  } catch {
    return {};
  }
};

// For the daemon: what a seat's list on disk names, whatever its date. `{}`
// when there is no list, or the file isn't one. null when it is there but
// can't be read, since a seat might still read it. When the daemon can
// neither save nor remove a list, it holds the seat on this, not on the
// lease, so no move of the clock, before the seat starts or after, can make
// a list it can't replace grant more than the owner allows.
export const listedWorkSharing = (key, { home = homedir() } = {}) => {
  let text;
  try {
    text = readFileSync(workSharingFile(key, home), 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? {} : null;
  }
  try {
    return onlyModes(JSON.parse(text)?.modes);
  } catch {
    return {};
  }
};

/** Take a seat's list away. A missing list is fine; a bad key throws. */
export const clearWorkSharing = (key, { home = homedir() } = {}) => {
  rmSync(workSharingFile(key, home), { force: true });
};

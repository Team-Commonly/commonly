/**
 * ADR-038 phase 1, the wrapper half: what a seat reads from its workspace
 * after a turn, and when it sends nothing. Real git, real repositories in a
 * temp folder; the origin URL and the merge base are set as local refs, so no
 * test touches a network.
 */
import { jest } from '@jest/globals';
import { spawnSync } from 'child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync,
  writeFileSync, chmodSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  COMMITTED_READ_RETRY_MS,
  MAX_WORK_PATHS,
  WORK_SHARING_LEASE_MS,
  clearWorkSharing,
  createWorkReporter,
  listedWorkSharing,
  loadWorkSharing,
  normalizeOriginUrl,
  parseStatusV2,
  readWorkState,
  saveWorkSharing,
  workReadPlan,
} from '../src/lib/work-state.js';
import { readIsAncestor, readRefCommit } from '../src/lib/git-readonly.js';

const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const commit = (dir, message) => git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);

let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'work-state-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ORIGIN = 'https://x-token:secret@GitHub.com/team/app.git';
// A feature branch one commit past origin/main, with every kind of local
// change: unstaged, staged, deleted, renamed, an excluded file, two untracked.
let made = 0;
const workspace = ({ origin = ORIGIN } = {}) => {
  made += 1;
  const dir = join(root, `ws-${made}`);
  mkdirSync(join(dir, 'config'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const name of ['a.ts', 'b.ts', 'old.ts', 'del.ts', '.env', 'config/.npmrc']) writeFileSync(join(dir, name), `${name}\n`);
  git(dir, 'add', '-A');
  commit(dir, 'base');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(dir, 'checkout', '-q', '-b', 'feature/login');
  writeFileSync(join(dir, 'committed.ts'), 'committed\n');
  git(dir, 'add', 'committed.ts');
  commit(dir, 'on the branch');
  writeFileSync(join(dir, 'a.ts'), 'changed\n');
  writeFileSync(join(dir, 'b.ts'), 'staged\n');
  git(dir, 'add', 'b.ts');
  rmSync(join(dir, 'del.ts'));
  git(dir, 'mv', 'old.ts', 'new.ts');
  writeFileSync(join(dir, '.env'), 'SECRET=changed\n');
  writeFileSync(join(dir, 'config/.npmrc'), '//registry/:_authToken=changed\n');
  writeFileSync(join(dir, 'u1.txt'), 'untracked\n');
  writeFileSync(join(dir, 'u2.txt'), 'untracked\n');
  return dir;
};
const read = (dir, options = {}) => readWorkState({
  root: dir, mode: 'files', confined: false, baseEnv: ENV, ...options,
});
const ALL_PATHS = ['a.ts', 'b.ts', 'committed.ts', 'del.ts', 'new.ts', 'old.ts'];
// The real git, by absolute path, and a stand-in that logs each call's
// arguments before running it, so a test can say which git calls a read made.
const REAL_GIT = join(git(root || tmpdir(), '--exec-path'), 'git');
const loggingGit = () => {
  const log = join(root, `git-calls-${made += 1}.log`);
  const file = join(root, `logging-git-${made}`);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${REAL_GIT}' "$@"\n`);
  chmodSync(file, 0o755);
  return { file, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
};

describe('the origin URL, by allowlist', () => {
  test.each([
    ['https with a token', 'https://x-token:secret@GitHub.com/team/app.git', 'github.com/team/app'],
    ['http with a port, query and fragment', 'http://host.example.com:8080/team/app?x=1#y', 'host.example.com/team/app'],
    ['ssh with a user and port', 'ssh://git@gitlab.example.com:2222/group/sub/name.git', 'gitlab.example.com/group/sub/name'],
    ['git protocol', 'git://example.org/team/app', 'example.org/team/app'],
    ['scp-like', 'git@github.com:team/app.git', 'github.com/team/app'],
    ['scp-like with no user and a trailing slash', 'bitbucket.org:team/app/', 'bitbucket.org/team/app'],
  ])('keeps %s as host/owner/name', (_label, url, repo) => {
    expect(normalizeOriginUrl(url)).toBe(repo);
  });

  test.each([
    ['ext:: helper', 'ext::sh -c touch% /tmp/pwned'],
    ['fd:: helper', 'fd::17'],
    ['commonly:: helper', 'commonly::grant_123'],
    ['a helper with a URL after it', 'remote-x::https://github.com/team/app'],
    ['a file URL', 'file:///Users/someone/app'],
    ['a scheme off the list', 'ftp://example.com/team/app'],
    ['an absolute path', '/Users/someone/app'],
    ['a relative path', '../app'],
    ['a home path', '~/app'],
    ['a Windows path', 'C:\\Users\\someone\\app'],
    ['a Windows path with forward slashes', 'C:/Users/alice/projects/app'],
    ['a lower-case drive', 'd:/work/team/app'],
    ['a malformed escape', 'https://github.com/team/app%zz'],
    ['a repo past 256 characters', `https://github.com/team/${'a'.repeat(260)}`],
    ['a host alone', 'https://github.com/team'],
    ['dot-only segments', 'https://github.com/../app'],
    ['an empty value', ''],
    ['not a string', null],
  ])('gives null for %s', (_label, url) => {
    expect(normalizeOriginUrl(url)).toBeNull();
  });
});

describe('parsing status', () => {
  const SHA = 'a'.repeat(40);
  test('reads the branch, the head and every side of a change, and counts untracked names', () => {
    const text = [
      `# branch.oid ${SHA}`, '# branch.head feature/login', '# branch.upstream origin/feature/login', '# branch.ab +1 -0',
      `1 .M N... 100644 100644 100644 ${SHA} ${SHA} src/with space.ts`,
      `2 R. N... 100644 100644 100644 ${SHA} ${SHA} R100 src/new.ts`, 'src/old.ts',
      `u UU N... 100644 100644 100644 100644 ${SHA} ${SHA} ${SHA} src/conflict.ts`,
      '? notes.md', '? scratch/', '! ignored.log', '',
    ].join('\0');
    expect(parseStatusV2(text)).toEqual({
      branch: 'feature/login', headSha: SHA,
      paths: ['src/with space.ts', 'src/new.ts', 'src/old.ts', 'src/conflict.ts'],
      untrackedCount: 2, truncated: false,
    });
  });

  test('a detached head and an initial commit give nulls', () => {
    expect(parseStatusV2(['# branch.oid (initial)', '# branch.head (detached)', ''].join('\0'))).toMatchObject({
      branch: null, headSha: null, paths: [],
    });
  });

  test('stops at the truncation trailer, and drops the entry it cut', () => {
    const text = [`# branch.oid ${SHA}`, '# branch.head main', `1 .M N... 100644 100644 100644 ${SHA} ${SHA} kept.ts`,
      `1 .M N... 100644 100644 100644 ${SHA} ${SHA} cut-hal`].join('\0')
      + '\n[output truncated at 51200 characters; narrow it with -n, a path, or a revision range]';
    expect(parseStatusV2(text)).toMatchObject({ paths: ['kept.ts'], truncated: true });
  });
});

describe('reading a workspace (outside a sandbox)', () => {
  test('reports the repo, branch, head, changed and committed paths, and an untracked count', async () => {
    const dir = workspace();
    const result = await read(dir);
    expect(result).toEqual({
      work: {
        repo: 'github.com/team/app', branch: 'feature/login', headSha: git(dir, 'rev-parse', 'HEAD'),
        paths: ALL_PATHS, pathsTruncated: false, untrackedCount: 2, committedRead: true,
      },
    });
  });

  // The server's report always has both path fields, so branch mode sends
  // them empty: a report without them would be refused, and the refusal clears.
  // Under branch mode the read asks git only for the branch and the head: no
  // status and no diff, so no file name, tracked or untracked, is read for the
  // report. (The repository check, which runs before any read outside a
  // sandbox, is stubbed here so the log holds only the read's own calls.)
  test('under branch mode, git is asked for the branch and head only, and no file name is read', async () => {
    const dir = workspace();
    const logged = loggingGit();
    const result = await read(dir, { mode: 'branch', git: logged.file, checkSetup: async () => [] });
    expect(result.work).toEqual({
      repo: 'github.com/team/app', branch: 'feature/login', headSha: git(dir, 'rev-parse', 'HEAD'),
      untrackedCount: 0, paths: [], pathsTruncated: false,
    });
    const calls = logged.calls();
    expect(calls.some((call) => /\bsymbolic-ref\b/.test(call))).toBe(true);
    expect(calls.some((call) => /\brev-parse\b/.test(call))).toBe(true);
    expect(calls.filter((call) => / (status|diff|ls-files|log|show) /.test(call))).toEqual([]);
    expect(calls).toHaveLength(3);
  });

  // The same read with the real repository check: it checks config and hooks
  // but lists nothing from the index, so no tracked file name is read either.
  test('under branch mode, the repository check lists no file names', async () => {
    const dir = workspace();
    const logged = loggingGit();
    const result = await read(dir, { mode: 'branch', git: logged.file });
    expect(result.work).toEqual(expect.objectContaining({ branch: 'feature/login', paths: [] }));
    const calls = logged.calls();
    expect(calls.some((call) => /\bconfig --list\b/.test(call))).toBe(true);
    expect(calls.filter((call) => / (status|diff|ls-files|log|show) |--show-toplevel/.test(call))).toEqual([]);
    // Control: under files the same check lists the index.
    const files = loggingGit();
    await read(dir, { mode: 'files', git: files.file });
    expect(files.calls().some((call) => / ls-files /.test(call))).toBe(true);
  });

  test('under branch mode, a detached head gives a null branch and an unborn branch a null head', async () => {
    const dir = workspace();
    git(dir, 'checkout', '-q', '--detach');
    expect((await read(dir, { mode: 'branch' })).work).toEqual(expect.objectContaining({
      branch: null, headSha: git(dir, 'rev-parse', 'HEAD'),
    }));
    const fresh = join(root, 'fresh');
    mkdirSync(fresh);
    git(fresh, 'init', '-q', '-b', 'start');
    expect((await read(fresh, { mode: 'branch' })).work).toEqual({
      repo: null, branch: 'start', headSha: null, untrackedCount: 0, paths: [], pathsTruncated: false,
    });
  });

  // git failing outright (not "detached" or "no commit yet", which exit 1) is
  // no answer, so nothing is sent rather than a report with no branch or head.
  test('under branch mode, a repository git can\'t read sends nothing', async () => {
    const dir = workspace();
    writeFileSync(join(dir, '.git/HEAD'), 'not a ref\n');
    expect(await read(dir, { mode: 'branch', checkSetup: async () => [] }))
      .toEqual({ skip: expect.stringMatching(/branch/) });
  });

  // Branch, head and the committed paths all come from the one commit the
  // status read saw, even if HEAD moves while the read runs.
  test('the committed-paths diff runs against the head the status read saw, not a moving HEAD', async () => {
    const dir = workspace();
    const logged = loggingGit();
    const { work } = await read(dir, { git: logged.file });
    const diffs = logged.calls().filter((call) => / diff .*--name-only/.test(call));
    expect(diffs.length).toBeGreaterThan(0);
    for (const call of diffs) expect(call).toMatch(new RegExp(`\\.\\.\\.${work.headSha}(\\s|$)`));
  });

  test('a branch name git allows but the server would refuse is sent as null', async () => {
    const dir = workspace();
    // Past 256 in all, with every folder name short enough for the file system.
    const long = `feature/${'x'.repeat(100)}/${'y'.repeat(100)}/${'z'.repeat(60)}`;
    git(dir, 'checkout', '-q', '-b', long);
    const { work } = await read(dir);
    expect(work.branch).toBeNull();
    expect(work.headSha).toBe(git(dir, 'rev-parse', 'HEAD'));
  });

  // `@` alone can't be a branch (`git check-ref-format --branch` refuses it),
  // but a HEAD written by hand can name it and git reads it back.
  test('a HEAD naming the branch `@` is sent with a null branch', async () => {
    const dir = workspace();
    writeFileSync(join(dir, '.git/HEAD'), 'ref: refs/heads/@\n');
    expect((await read(dir, { mode: 'branch' })).work).toEqual(expect.objectContaining({ branch: null }));
  });

  test('a missing merge base falls through to the next, and with none only local changes are sent', async () => {
    const dir = workspace();
    git(dir, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    expect((await read(dir)).work.paths).toEqual(ALL_PATHS);
    git(dir, 'update-ref', 'refs/remotes/origin/master', 'refs/remotes/origin/main');
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect((await read(dir)).work.paths).toEqual(ALL_PATHS);
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/master');
    const local = await read(dir);
    expect(local.work.paths).toEqual(ALL_PATHS.filter((path) => path !== 'committed.ts'));
    expect(local.work.branch).toBe('feature/login');
    // No base, so no committed diff ran: the paths may be missing a commit's.
    expect(local.work.committedRead).toBe(false);
  });

  // committedRead says the paths hold every committed change, so a claimed
  // file missing from them is worth a mark. It holds only when the diff ran
  // against a base the head isn't merged into.
  describe('committedRead', () => {
    // A commit on top of `parent`, made without touching the working tree or
    // the index, so the workspace keeps every local change.
    const commitOn = (dir, parent) => git(
      dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit-tree', `${parent}^{tree}`, '-p', parent, '-m', 'next',
    );

    test('a head already merged into its base sends false: the diff is empty whatever the branch committed', async () => {
      const dir = workspace();
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      const { work } = await read(dir);
      expect(work.paths).toEqual(ALL_PATHS.filter((path) => path !== 'committed.ts'));
      expect(work.committedRead).toBe(false);
      // Merged further on: the base moved past the head, which it holds.
      git(dir, 'update-ref', 'refs/remotes/origin/main', commitOn(dir, 'HEAD'));
      expect((await read(dir)).work.committedRead).toBe(false);
    });

    test('a base that moved on without the branch still sends true, with the branch\'s commits listed', async () => {
      const dir = workspace();
      git(dir, 'update-ref', 'refs/remotes/origin/main', commitOn(dir, 'refs/remotes/origin/main'));
      const { work } = await read(dir);
      expect(work.committedRead).toBe(true);
      expect(work.paths).toEqual(ALL_PATHS);
    });

    test('an unborn branch sends false', async () => {
      const fresh = join(root, 'fresh-files');
      mkdirSync(fresh);
      git(fresh, 'init', '-q', '-b', 'start');
      expect((await read(fresh)).work).toEqual(expect.objectContaining({ headSha: null, committedRead: false }));
    });

    test('the check asks about the head the status read saw, against the base the diff used', async () => {
      const dir = workspace();
      git(dir, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
      const logged = loggingGit();
      const { work } = await read(dir, { git: logged.file });
      const base = git(dir, 'rev-parse', 'origin/main');
      const checks = logged.calls().filter((call) => / merge-base /.test(call));
      expect(checks).toEqual([expect.stringMatching(new RegExp(` merge-base --is-ancestor ${work.headSha} ${base}$`))]);
      expect(logged.calls().filter((call) => / diff /.test(call)).pop()).toContain(` ${base}...${work.headSha}`);
      expect(logged.calls().filter((call) => / log /.test(call)).pop()).toContain(` ${base}..${work.headSha}`);
      expect(logged.calls().filter((call) => / rev-parse /.test(call))).toEqual(
        expect.arrayContaining([expect.stringMatching(/ rev-parse --verify --quiet origin\/main\^\{commit\}$/)]),
      );
    });

    // The base is resolved once: a ref that moves between the diff and the
    // check can't pair an empty diff (the head was merged) with "not merged".
    test('a base ref that moves during the read leaves the report on the base it read first', async () => {
      const dir = workspace();
      const head = git(dir, 'rev-parse', 'HEAD');
      // Merged: the base holds the head, so the diff is empty.
      git(dir, 'update-ref', 'refs/remotes/origin/main', commitOn(dir, 'HEAD'));
      let moved = false;
      const wrap = (argv) => {
        if (!moved && argv.includes('merge-base')) {
          moved = true;
          // Reset to the head's parent just before the check: by name, the
          // base no longer holds the head.
          git(dir, 'update-ref', 'refs/remotes/origin/main', `${head}^`);
        }
        return argv;
      };
      const { work } = await read(dir, {
        confined: true, wrap, git: 'git', platform: 'darwin',
      });
      expect(moved).toBe(true);
      expect(work.paths).not.toContain('committed.ts');
      expect(work.committedRead).toBe(false);
    });

    // A claim may name a commit whose change a later commit undid, so each
    // unmerged commit's paths are listed, not only the net diff's.
    test('a path one unmerged commit changed and a later one changed back is still listed', async () => {
      const dir = join(root, 'restore');
      mkdirSync(dir);
      git(dir, 'init', '-q', '-b', 'main');
      writeFileSync(join(dir, 'x.ts'), 'x\n');
      git(dir, 'add', '-A');
      commit(dir, 'base');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      git(dir, 'checkout', '-q', '-b', 'feature/undo');
      writeFileSync(join(dir, 'x.ts'), 'changed\n');
      git(dir, 'add', '-A');
      commit(dir, 'change x');
      writeFileSync(join(dir, 'x.ts'), 'x\n');
      git(dir, 'add', '-A');
      commit(dir, 'change it back');
      expect(git(dir, 'diff', '--name-only', 'origin/main...HEAD')).toBe('');
      const { work } = await read(dir);
      expect(work.paths).toEqual(['x.ts']);
      expect(work.committedRead).toBe(true);
    });

    // The log leaves out a side branch that undid its own change, and says
    // nothing about what a merge itself changed, unless it is asked for both.
    const restoreRepo = (name) => {
      const dir = join(root, name);
      mkdirSync(dir);
      git(dir, 'init', '-q', '-b', 'main');
      const save = (file, text, message) => {
        writeFileSync(join(dir, file), text);
        git(dir, 'add', '-A');
        if (message) commit(dir, message);
      };
      save('x.ts', 'x\n', 'base');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      git(dir, 'checkout', '-q', '-b', 'feature/merges');
      save('own.ts', 'own\n', 'on the branch');
      // Merge `from` without committing, so the merge can carry its own change.
      const merge = (from) => git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '-q', '--no-ff', '--no-commit', from);
      return { dir, save, merge };
    };

    test('a path a merged side branch changed and changed back is still listed', async () => {
      const { dir, save, merge } = restoreRepo('side-restore');
      git(dir, 'checkout', '-q', '-b', 'side');
      save('x.ts', 'changed\n', 'change x');
      save('x.ts', 'x\n', 'change it back');
      git(dir, 'checkout', '-q', 'feature/merges');
      merge('side');
      commit(dir, 'merge the side branch');
      const { work } = await read(dir);
      expect(work.paths).toEqual(['own.ts', 'x.ts']);
      expect(work.committedRead).toBe(true);
    });

    test('a path one merge changed and a later merge changed back is still listed', async () => {
      const { dir, save, merge } = restoreRepo('merge-restore');
      for (const [side, text] of [['s1', 'changed\n'], ['s2', 'x\n']]) {
        git(dir, 'checkout', '-q', '-b', side);
        save(`${side}.ts`, 'side\n', side);
        git(dir, 'checkout', '-q', 'feature/merges');
        merge(side);
        save('x.ts', text, `merge ${side}, with a change of its own`);
      }
      expect(git(dir, 'diff', '--name-only', 'origin/main...HEAD')).not.toContain('x.ts');
      const { work } = await read(dir);
      expect(work.paths).toEqual(['own.ts', 's1.ts', 's2.ts', 'x.ts']);
      expect(work.committedRead).toBe(true);
    });

    test('a merge from the base adds none of the base\'s own paths', async () => {
      const { dir, save, merge } = restoreRepo('base-merged-in');
      git(dir, 'checkout', '-q', 'main');
      save('main-only.ts', 'main\n', 'on main');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      git(dir, 'checkout', '-q', 'feature/merges');
      merge('main');
      commit(dir, 'merge main');
      const { work } = await read(dir);
      expect(work.paths).toEqual(['own.ts']);
      expect(work.committedRead).toBe(true);
    });

    test('a submodule moved to another commit is listed, even where the repository ignores submodules', async () => {
      const { dir } = restoreRepo('gitlink');
      const link = (sha) => git(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},lib`);
      link('1'.repeat(40));
      commit(dir, 'add the submodule');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      link('2'.repeat(40));
      commit(dir, 'move the submodule');
      git(dir, 'config', 'diff.ignoreSubmodules', 'all');
      const { work } = await read(dir, {
        confined: true, wrap: (argv) => argv, git: 'git', platform: 'darwin',
      });
      expect(work.paths).toEqual(['lib']);
      expect(work.committedRead).toBe(true);
    });

    // The default base says nothing, so origin/main stands in for it. It may
    // already hold a commit the default doesn't, so the list isn't certified.
    test('a base git can\'t look up falls through to the next, and sends false', async () => {
      const wrap = (argv) => (argv.some((arg) => arg.startsWith('refs/remotes/origin/HEAD'))
        ? ['sh', '-c', 'echo "cannot read the ref" >&2; exit 128'] : argv);
      const { work } = await read(workspace(), {
        confined: true, wrap, git: 'git', platform: 'darwin',
      });
      expect(work.paths).toEqual(ALL_PATHS);
      expect(work.committedRead).toBe(false);
    });

    // What a clone keeps after its remote renames the default branch and prunes
    // the old one. Read as a failure, it would leave every report uncertified.
    test('an origin/HEAD that points at a deleted branch is a missing base, not a failure', async () => {
      const dir = workspace();
      git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone');
      const { work } = await read(dir);
      expect(work.paths).toEqual(ALL_PATHS);
      expect(work.committedRead).toBe(true);
    });

    test('a base git can\'t diff against falls through to the next, and sends false', async () => {
      const dir = workspace();
      // A default base that shares no history with the branch.
      const orphan = git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit-tree', 'HEAD^{tree}', '-m', 'elsewhere');
      git(dir, 'update-ref', 'refs/remotes/origin/other', orphan);
      git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/other');
      const { work } = await read(dir);
      expect(work.paths).toEqual(ALL_PATHS);
      expect(work.committedRead).toBe(false);
    });

    test('a per-commit log git can\'t answer sends false, and the diff\'s paths still go', async () => {
      const wrap = (argv) => (argv.includes('log') ? ['sh', '-c', 'exit 2'] : argv);
      const { work } = await read(workspace(), {
        confined: true, wrap, git: 'git', platform: 'darwin',
      });
      expect(work.paths).toEqual(ALL_PATHS);
      expect(work.committedRead).toBe(false);
    });

    // On a branch with many unmerged commits the log can take longer than the
    // whole read has. It is given up on in time to send the rest.
    test.each(['log', 'merge-base'])('a %s that never answers sends false, and the rest of the report still goes', async (slow) => {
      const wrap = (argv) => (argv.includes(slow) ? ['sh', '-c', 'exec sleep 60'] : argv);
      const { work } = await read(workspace(), {
        confined: true, wrap, git: 'git', platform: 'darwin', timeoutMs: 10000,
      });
      expect(work.paths).toEqual(ALL_PATHS);
      expect(work.committedRead).toBe(false);
    }, 30000);

    test('a list the diff already cut short runs no log', async () => {
      const dir = workspace();
      for (let i = 0; i <= MAX_WORK_PATHS; i += 1) writeFileSync(join(dir, `many-${i}.ts`), 'x\n');
      git(dir, 'add', '-A');
      commit(dir, 'many files');
      const logged = loggingGit();
      const { work } = await read(dir, { git: logged.file });
      expect(work.pathsTruncated).toBe(true);
      expect(work.committedRead).toBe(false);
      expect(logged.calls().some((call) => / diff .*--name-only/.test(call))).toBe(true);
      expect(logged.calls().some((call) => / log .*--name-only/.test(call))).toBe(false);
    });

    // git answers "not merged" with a silent exit 1. The same code with
    // something on stderr is a failure (a wrapper that couldn't start git).
    test.each([
      ['exits 2', 'exit 2'],
      ['exits 1 saying why', 'echo "sandbox-exec: cannot start" >&2; exit 1'],
    ])('a check that %s sends false, and the rest of the report still goes', async (_label, script) => {
      const wrap = (argv) => (argv.includes('merge-base') ? ['sh', '-c', script] : argv);
      const { work } = await read(workspace(), {
        confined: true, wrap, git: 'git', platform: 'darwin',
      });
      expect(work.paths).toEqual(ALL_PATHS);
      expect(work.committedRead).toBe(false);
    });

    // A claim may name either side of a rename, so both are listed, as status
    // lists both sides of an uncommitted one.
    test('a committed rename lists both sides', async () => {
      const dir = workspace();
      // Committed with the fixture's staged rename (old.ts to new.ts): after
      // this, a.ts and old.ts are in no status entry, so only the committed
      // diff can list them.
      git(dir, 'mv', 'a.ts', 'moved.ts');
      commit(dir, 'renames on the branch');
      const { work } = await read(dir);
      expect(work.paths).toEqual(expect.arrayContaining(['a.ts', 'moved.ts', 'old.ts', 'new.ts']));
      expect(work.committedRead).toBe(true);
    });

    test('a branch read sends no committedRead and runs no check', async () => {
      const logged = loggingGit();
      const { work } = await read(workspace(), { mode: 'branch', git: logged.file, checkSetup: async () => [] });
      expect(work).not.toHaveProperty('committedRead');
      expect(logged.calls().filter((call) => / merge-base /.test(call))).toEqual([]);
    });

    test('the check takes only a full commit id and a plain ref name, and runs no git for anything else', async () => {
      const dir = workspace();
      const head = git(dir, 'rev-parse', 'HEAD');
      const wrap = jest.fn((argv) => argv);
      const refused = [
        { commit: head.slice(0, 12), base: 'origin/main' },
        { commit: '--output=/tmp/x', base: 'origin/main' },
        { commit: head, base: '--output=/tmp/x' },
        { commit: head, base: '-x' },
        { commit: head, base: 'origin/main..HEAD' },
        { commit: head, base: 'HEAD@{1}' },
        { commit: head, base: null },
      ];
      for (const args of refused) {
        // eslint-disable-next-line no-await-in-loop
        expect(await readIsAncestor({ root: dir, baseEnv: ENV, wrap, ...args })).toEqual({ ok: false });
      }
      expect(wrap).not.toHaveBeenCalled();
      expect(await readIsAncestor({
        root: dir, baseEnv: ENV, wrap, commit: head, base: 'refs/remotes/origin/main',
      })).toEqual({ ok: true, ancestor: false });
      expect(await readIsAncestor({
        root: dir, baseEnv: ENV, wrap, commit: git(dir, 'rev-parse', 'refs/remotes/origin/main'), base: 'feature/login',
      })).toEqual({ ok: true, ancestor: true });
    });

    test('the base lookup takes only a plain ref name, and a missing ref is "none", not a failure', async () => {
      const dir = workspace();
      const wrap = jest.fn((argv) => argv);
      for (const ref of ['--output=/tmp/x', '-x', 'origin/main..HEAD', 'HEAD@{1}', null]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await readRefCommit({ root: dir, baseEnv: ENV, wrap, ref })).toEqual({ ok: false });
      }
      expect(wrap).not.toHaveBeenCalled();
      expect(await readRefCommit({ root: dir, baseEnv: ENV, ref: 'refs/remotes/origin/HEAD' }))
        .toEqual({ ok: true, sha: git(dir, 'rev-parse', 'origin/main') });
      expect(await readRefCommit({ root: dir, baseEnv: ENV, ref: 'origin/master' })).toEqual({ ok: true, sha: null });
      const failing = (argv) => (argv.includes('rev-parse') ? ['sh', '-c', 'echo "cannot start" >&2; exit 1'] : argv);
      // Only the warning about this very ref counts as missing.
      const other = (argv) => (argv.includes('rev-parse')
        ? ['sh', '-c', 'echo "warning: ignoring dangling symref refs/remotes/origin/elsewhere" >&2; exit 1'] : argv);
      expect(await readRefCommit({ root: dir, baseEnv: ENV, wrap: other, ref: 'origin/main' })).toEqual({ ok: false });
      expect(await readRefCommit({ root: dir, baseEnv: ENV, wrap: failing, ref: 'origin/main' })).toEqual({ ok: false });
    });
  });

  test('an origin that is not on the allowlist gives a null repo, and one that runs a program sends nothing', async () => {
    expect((await read(workspace({ origin: 'commonly::grant_123' }))).work.repo).toBeNull();
    expect((await read(workspace({ origin: null }))).work.repo).toBeNull();
    // ext:: runs a program, so the outside-sandbox check refuses the whole read.
    expect(await read(workspace({ origin: 'ext::sh -c touch% /tmp/x' }))).toEqual({ skip: expect.stringMatching(/run programs/) });
  });

  test('more than 100 changed paths are cut to 100 and marked', async () => {
    const dir = workspace();
    for (let i = 0; i < MAX_WORK_PATHS + 20; i += 1) writeFileSync(join(dir, `gen-${String(i).padStart(3, '0')}.ts`), 'x\n');
    git(dir, 'add', '.');
    const { work } = await read(dir);
    expect(work.paths).toHaveLength(MAX_WORK_PATHS);
    expect(work.pathsTruncated).toBe(true);
  });

  test('a folder that is not a repository clears the record', async () => {
    mkdirSync(join(root, 'plain'));
    expect(await read(join(root, 'plain'))).toEqual({ work: null });
  });

  // Only "no such file" means no repository. A .git that can't be looked at
  // (no permission, an I/O error) sends nothing, so the record isn't cleared
  // for a workspace that still has one.
  const asOwner = typeof process.getuid === 'function' && process.getuid() !== 0 ? test : test.skip;
  asOwner('a .git that can\'t be looked at sends nothing, not a clear', async () => {
    const dir = workspace();
    chmodSync(dir, 0o000);
    try {
      expect(await read(dir)).toEqual({ skip: expect.stringMatching(/\.git/) });
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  // A foreground daemon can inherit a PATH with a relative entry. A program
  // named git inside the workspace must never run: every git call, the
  // repository check included, uses the git resolved by absolute path.
  test('a git program inside the workspace never runs, even with a relative PATH entry', async () => {
    const dir = workspace();
    const marker = join(root, 'workspace-git-ran');
    writeFileSync(join(dir, 'git'), `#!/bin/sh\ntouch '${marker}'\nexit 0\n`);
    chmodSync(join(dir, 'git'), 0o755);
    const result = await read(dir, { baseEnv: { ...ENV, PATH: `.:${ENV.PATH}` } });
    expect(existsSync(marker)).toBe(false);
    expect(result.work).toEqual(expect.objectContaining({ repo: 'github.com/team/app', untrackedCount: 3 }));
    // Control: that PATH does pick the workspace's program when git is looked up by name.
    spawnSync('git', ['status'], { cwd: dir, env: { ...ENV, PATH: `.:${ENV.PATH}` } });
    expect(existsSync(marker)).toBe(true);
  });

  // git itself is found once, by name, from the home folder. Only absolute
  // PATH entries are searched, so a relative one can't pick a program there.
  test('git is resolved along absolute PATH entries only', () => {
    const dir = workspace();
    const home = join(root, 'home-with-git');
    mkdirSync(home);
    const marker = join(root, 'home-git-ran');
    writeFileSync(join(home, 'git'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(join(home, 'git'), 0o755);
    const script = `import { readWorkState } from ${JSON.stringify(join(process.cwd(), 'src/lib/work-state.js'))};
const result = await readWorkState({ root: ${JSON.stringify(dir)}, mode: 'branch', confined: false });
process.stdout.write(JSON.stringify(result));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: home, encoding: 'utf8', env: { ...ENV, HOME: home, PATH: `.:${ENV.PATH}` },
    });
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(child.stdout).work).toEqual(expect.objectContaining({ branch: 'feature/login' }));
  });

  // With no absolute entry, an empty PATH would send the lookup to the home
  // folder on Linux, so nothing is looked up and the read skips. On macOS an
  // empty PATH finds nothing either way; this guards Linux, where CI runs. The
  // planted git marks itself with shell builtins only: with PATH=. a `touch`
  // wouldn't be found, and the marker would never show even if git ran.
  test('with no absolute PATH entry, git is not looked up at all', () => {
    const dir = workspace();
    const home = join(root, 'home-with-git-only');
    mkdirSync(home);
    const marker = join(root, 'home-git-ran-dot-path');
    writeFileSync(join(home, 'git'), `#!/bin/sh\n: > '${marker}'\necho /tmp\nexit 0\n`);
    chmodSync(join(home, 'git'), 0o755);
    // Control: run by path with the same PATH, the planted git does leave
    // the marker, so its absence below means it never ran.
    spawnSync(join(home, 'git'), ['--exec-path'], { cwd: home, env: { PATH: '.' } });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const script = `import { readWorkState } from ${JSON.stringify(join(process.cwd(), 'src/lib/work-state.js'))};
const result = await readWorkState({ root: ${JSON.stringify(dir)}, mode: 'branch', confined: false });
process.stdout.write(JSON.stringify(result));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: home, encoding: 'utf8', env: { ...ENV, HOME: home, PATH: '.' },
    });
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(child.stdout)).toEqual({ skip: 'git is not installed' });
  });

  // Control for the test above, on Linux: the lookup the guard skips (git by
  // name, an empty PATH, the home folder as the working folder) does run the
  // planted git there, so the guard is what kept it from running.
  (process.platform === 'linux' ? test : test.skip)('on Linux, a lookup with an empty PATH runs a git in the working folder', () => {
    const home = join(root, 'home-empty-path-control');
    mkdirSync(home);
    const marker = join(root, 'home-git-ran-empty-path');
    writeFileSync(join(home, 'git'), `#!/bin/sh\n: > '${marker}'\necho /tmp\nexit 0\n`);
    chmodSync(join(home, 'git'), 0o755);
    const script = `import { execFile } from 'child_process';
execFile('git', ['--exec-path'], { cwd: ${JSON.stringify(home)}, env: { PATH: '' } }, () => {});`;
    spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: home, env: { PATH: '' } });
    expect(existsSync(marker)).toBe(true);
  });

  test('the repository check is given the resolved git', async () => {
    const checkSetup = jest.fn(async () => []);
    await read(workspace(), { checkSetup, git: REAL_GIT });
    expect(checkSetup).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ git: REAL_GIT }));
  });

  test('a .git that is a link or a gitdir file sends nothing', async () => {
    const dir = workspace();
    renameSync(join(dir, '.git'), join(root, 'elsewhere.git'));
    symlinkSync(join(root, 'elsewhere.git'), join(dir, '.git'));
    expect(await read(dir)).toEqual({ skip: expect.stringMatching(/\.git/) });
    rmSync(join(dir, '.git'));
    writeFileSync(join(dir, '.git'), `gitdir: ${join(root, 'elsewhere.git')}\n`);
    expect(await read(dir)).toEqual({ skip: expect.stringMatching(/\.git/) });
  });

  test('a hook in the repository sends nothing', async () => {
    const dir = workspace();
    writeFileSync(join(dir, '.git/hooks/post-checkout'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, '.git/hooks/post-checkout'), 0o755);
    expect(await read(dir)).toEqual({ skip: expect.stringMatching(/run programs/) });
  });

  test('the config check runs again before every read: a filter added after a clean read, with the mtime set back, sends nothing', async () => {
    const dir = workspace();
    expect((await read(dir)).work).toBeDefined();
    const config = join(dir, '.git/config');
    const before = statSync(config);
    const marker = join(root, 'filter-ran');
    git(dir, 'config', 'filter.probe.clean', `sh -c 'touch ${marker}; cat'`);
    writeFileSync(join(dir, '.gitattributes'), '*.ts filter=probe\n');
    utimesSync(config, before.atime, before.mtime);
    writeFileSync(join(dir, 'a.ts'), 'changed again\n');
    // a.ts changed size, which git takes as modified without reading it. A
    // tracked file with its size kept and a new time is one git must read, so
    // any status here runs the filter, however the index's timestamps fell.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, 'committed.ts'), later, later);

    expect(await read(dir)).toEqual({ skip: expect.stringMatching(/run programs/) });
    expect(existsSync(marker)).toBe(false);
    // Control: plain git status runs that filter, so the refusal is what kept it from running.
    git(dir, 'status', '--porcelain');
    expect(existsSync(marker)).toBe(true);
  });

  test('a throw from the config check sends nothing', async () => {
    const checkSetup = jest.fn(async () => { throw new Error('git could not say'); });
    expect(await read(workspace(), { checkSetup })).toEqual({ skip: expect.stringMatching(/could not say/) });
    expect(checkSetup).toHaveBeenCalledTimes(1);
  });

  test('a read that runs past its budget sends nothing', async () => {
    const checkSetup = () => new Promise(() => {});
    expect(await read(workspace(), { checkSetup, timeoutMs: 50 })).toEqual({ skip: expect.stringMatching(/time/) });
  });
});

describe('reading a workspace inside the sandbox', () => {
  test('each git call is wrapped read-only with no network, and the outside-sandbox check is not needed', async () => {
    const wrapped = [];
    const wrap = jest.fn((argv, options) => { wrapped.push(options); return argv; });
    const checkSetup = jest.fn(async () => []);
    const dir = workspace();
    const result = await read(dir, {
      confined: true, wrap, checkSetup, git: 'git', platform: 'darwin',
    });
    expect(result.work.paths).toEqual(ALL_PATHS);
    expect(checkSetup).not.toHaveBeenCalled();
    expect(wrap.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const [argv] of wrap.mock.calls) expect(argv[0]).toBe('git');
    for (const options of wrapped) {
      expect(options).toEqual(expect.objectContaining({
        workspacePath: dir, workspaceAccess: 'read', network: 'loopback', executablePath: 'git',
      }));
    }
  });

  test('an origin lookup git can\'t answer sends nothing, not a null repo', async () => {
    // Only the config call fails (exit 2, not "no origin" 1); the others run.
    const wrap = (argv) => (argv.includes('config') ? ['sh', '-c', 'exit 2'] : argv);
    expect(await read(workspace(), {
      confined: true, wrap, git: 'git', platform: 'darwin',
    })).toEqual({ skip: expect.stringMatching(/origin/) });
  });

  test('a folder with no .git clears the record; a .git that can\'t be looked at sends nothing', async () => {
    const wrap = (argv) => argv;
    mkdirSync(join(root, 'plain-confined'));
    expect(await read(join(root, 'plain-confined'), {
      confined: true, wrap, git: 'git', platform: 'darwin',
    })).toEqual({ work: null });
    if (typeof process.getuid !== 'function' || process.getuid() === 0) return;
    const dir = workspace();
    chmodSync(dir, 0o000);
    try {
      expect(await read(dir, {
        confined: true, wrap, git: 'git', platform: 'darwin',
      })).toEqual({ skip: expect.stringMatching(/\.git/) });
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  // Each branch-mode call on its own: git failing (exit 2, not the 1 that
  // means detached or no commit yet) sends nothing.
  test.each(['symbolic-ref', 'rev-parse'])('under branch mode, a %s git can\'t answer sends nothing', async (failing) => {
    const wrap = (argv) => (argv.includes(failing) ? ['sh', '-c', 'exit 2'] : argv);
    expect(await read(workspace(), {
      mode: 'branch', confined: true, wrap, git: 'git', platform: 'darwin',
    })).toEqual({ skip: expect.stringMatching(/branch/) });
  });

  test('with no git given, the sandbox runs git by its absolute path', async () => {
    const wrap = jest.fn((argv) => argv);
    const result = await read(workspace(), { confined: true, wrap, platform: 'darwin' });
    expect(result.work).toBeDefined();
    const [[argv, options]] = wrap.mock.calls;
    expect(argv[0]).toMatch(/^\//);
    expect(options.executablePath).toBe(argv[0]);
  });

  const onMac = process.platform === 'darwin' ? test : test.skip;
  onMac('a clean filter run by the sandboxed read cannot write the workspace', async () => {
    const dir = workspace();
    const marker = join(dir, 'written-by-filter');
    git(dir, 'config', 'filter.probe.clean', `sh -c 'touch ${marker}; cat'`);
    writeFileSync(join(dir, '.gitattributes'), '*.ts filter=probe\n');
    writeFileSync(join(dir, 'a.ts'), 'changed again\n');
    await read(dir, { confined: true });
    expect(existsSync(marker)).toBe(false);
    git(dir, 'status', '--porcelain');
    expect(existsSync(marker)).toBe(true);
  });
});

describe('which turns read at all', () => {
  const POD = '665f1f77bcf86cd799439011';
  const OTHER = '665f1f77bcf86cd799439022';
  const plan = (over = {}) => workReadPlan({
    adapterName: 'claude',
    platform: 'darwin',
    placement: { environment: { sandbox: { trust: 'workspace' } } },
    unconfined: false,
    turnPodIds: [POD],
    workSharing: { [POD]: 'files' },
    ...over,
  });

  test('a confined workspace turn on macOS reads inside the sandbox; an unconfined one reads outside it', () => {
    expect(plan()).toEqual({ podId: POD, mode: 'files', confined: true });
    expect(plan({ unconfined: true, placement: { environment: {} }, platform: 'linux' }))
      .toEqual({ podId: POD, mode: 'files', confined: false });
    expect(plan({ adapterName: 'codex', unconfined: true, workSharing: { [POD]: 'branch' } }))
      .toEqual({ podId: POD, mode: 'branch', confined: false });
  });

  test.each([
    ['a public turn', { placement: { reason: 'the pod is not private', environment: { sandbox: { trust: 'workspace' } } } }],
    ['an effective-public seat', { placement: { environment: { sandbox: { trust: 'public' } } } }],
    ['a public seat even when it runs unconfined', { placement: { environment: { sandbox: { trust: 'public' } } }, unconfined: true }],
    ['a batch from two pods', { turnPodIds: [POD, OTHER] }],
    ['a turn with no pod', { turnPodIds: [] }],
    ['sharing off for the pod', { workSharing: { [POD]: 'off' } }],
    ['sharing on only in another pod', { workSharing: { [OTHER]: 'files' } }],
    ['no sharing list at all', { workSharing: null }],
    ['a confined seat on Linux', { platform: 'linux' }],
    ['a harness phase 1 does not cover', { adapterName: 'opencode', unconfined: true }],
  ])('%s runs no git', (_label, over) => {
    expect(plan(over)).toEqual({ skip: expect.any(String) });
  });
});

describe('the reporter', () => {
  const POD = '665f1f77bcf86cd799439011';
  const PLAN = { podId: POD, mode: 'files', confined: false };

  test('posts one work event for the pod, and swallows a refusal', async () => {
    const post = jest.fn(async () => { throw Object.assign(new Error('refused'), { status: 403 }); });
    const reporter = createWorkReporter({ post, read: async () => ({ work: { repo: null } }) });
    expect(reporter.afterTurn(PLAN, '/ws')).toBe(true);
    await reporter.pending();
    expect(post).toHaveBeenCalledWith('/api/agents/runtime/observation', { event: 'work', podId: POD, work: { repo: null } });
  });

  test('sends nothing for a skip, and a clear for a folder with no repository', async () => {
    const post = jest.fn(async () => {});
    const skip = createWorkReporter({ post, read: async () => ({ skip: 'unsafe' }) });
    skip.afterTurn(PLAN, '/ws');
    await skip.pending();
    expect(post).not.toHaveBeenCalled();
    const clear = createWorkReporter({ post, read: async () => ({ work: null }) });
    clear.afterTurn(PLAN, '/ws');
    await clear.pending();
    expect(post).toHaveBeenCalledWith('/api/agents/runtime/observation', { event: 'work', podId: POD, work: null });
  });

  // The owner can change sharing while a read runs (up to five seconds). The
  // reporter asks again just before it posts.
  test('sharing turned off during the read sends nothing; narrowed to branch, the paths are dropped', async () => {
    const post = jest.fn(async () => {});
    const work = { repo: 'github.com/team/app', branch: 'main', headSha: null, paths: ['a.ts'], pathsTruncated: true, untrackedCount: 1 };
    let mode = null;
    const reporter = createWorkReporter({ post, read: async () => ({ work }), currentMode: () => mode });
    reporter.afterTurn(PLAN, '/ws');
    await reporter.pending();
    expect(post).not.toHaveBeenCalled();

    mode = 'branch';
    reporter.afterTurn(PLAN, '/ws');
    await reporter.pending();
    expect(post).toHaveBeenLastCalledWith('/api/agents/runtime/observation', {
      event: 'work', podId: POD, work: { ...work, paths: [], pathsTruncated: false, untrackedCount: 0 },
    });

    mode = 'files';
    reporter.afterTurn(PLAN, '/ws');
    await reporter.pending();
    expect(post).toHaveBeenLastCalledWith('/api/agents/runtime/observation', { event: 'work', podId: POD, work });
    expect(post).toHaveBeenCalledTimes(2);
  });

  // A branch read holds no paths; sent as a files report it would say nothing
  // changed. A clear (no repository) is true under either mode.
  test('sharing widened to files during a branch read sends nothing, but a clear still goes', async () => {
    const post = jest.fn(async () => {});
    const BRANCH_PLAN = { ...PLAN, mode: 'branch' };
    const work = { repo: 'github.com/team/app', branch: 'main', headSha: null, paths: [], pathsTruncated: false, untrackedCount: 0 };
    const widened = createWorkReporter({ post, read: async () => ({ work }), currentMode: () => 'files' });
    widened.afterTurn(BRANCH_PLAN, '/ws');
    await widened.pending();
    expect(post).not.toHaveBeenCalled();
    const clear = createWorkReporter({ post, read: async () => ({ work: null }), currentMode: () => 'files' });
    clear.afterTurn(BRANCH_PLAN, '/ws');
    await clear.pending();
    expect(post).toHaveBeenCalledWith('/api/agents/runtime/observation', { event: 'work', podId: POD, work: null });
  });

  test('a clear is not sent once sharing is off, and a throw from the check sends nothing', async () => {
    const post = jest.fn(async () => {});
    const off = createWorkReporter({ post, read: async () => ({ work: null }), currentMode: () => undefined });
    off.afterTurn(PLAN, '/ws');
    await off.pending();
    const broken = createWorkReporter({
      post, read: async () => ({ work: { paths: ['a.ts'] } }), currentMode: () => { throw new Error('unreadable'); },
    });
    broken.afterTurn(PLAN, '/ws');
    await broken.pending();
    expect(post).not.toHaveBeenCalled();
  });

  // A server from before committedRead refuses any report key it doesn't know,
  // with the code it gives every bad report, and clears the stored record.
  describe('committedRead with a server that may not take it', () => {
    const WORK = {
      repo: 'github.com/team/app', branch: 'main', headSha: null, paths: ['a.ts'], pathsTruncated: false, untrackedCount: 0,
      committedRead: true,
    };
    const { committedRead, ...WITHOUT } = WORK;
    const refusal = () => Object.assign(new Error('bad report'), { status: 400, body: { code: 'invalid_work_report' } });
    const sent = (post) => post.mock.calls.map(([, body]) => body.work);
    const turn = async (reporter) => {
      reporter.afterTurn(PLAN, '/ws');
      await reporter.pending();
    };

    test('an older server\'s refusal sends the report again without it, then leaves it out for an hour', async () => {
      expect(committedRead).toBe(true);
      let clock = 1_000_000;
      const log = jest.fn();
      const post = jest.fn(async (path, body) => {
        if ('committedRead' in body.work) throw refusal();
      });
      const reporter = createWorkReporter({
        post, read: async () => ({ work: WORK }), log, now: () => clock,
      });
      await turn(reporter);
      expect(sent(post)).toEqual([WORK, WITHOUT]);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/does not take committedRead/));

      post.mockClear();
      clock += COMMITTED_READ_RETRY_MS - 1;
      await turn(reporter);
      expect(sent(post)).toEqual([WITHOUT]);

      // An hour on, the server may have been upgraded: it is tried again.
      post.mockClear();
      clock += 1;
      await turn(reporter);
      expect(sent(post)).toEqual([WORK, WITHOUT]);
    });

    // The owner can change sharing while the first post waits for its 400.
    // The second post asks again: off sends nothing, branch sends no files.
    test.each([
      ['turned off', null, []],
      ['narrowed to branch', 'branch', [{
        ...WITHOUT, paths: [], pathsTruncated: false, untrackedCount: 0,
      }]],
    ])('sharing %s before the refusal comes back is honoured by the second post', async (_label, changedTo, second) => {
      let mode = 'files';
      const post = jest.fn(async (path, body) => {
        if ('committedRead' in body.work) {
          mode = changedTo;
          throw refusal();
        }
      });
      const reporter = createWorkReporter({ post, read: async () => ({ work: WORK }), currentMode: () => mode });
      await turn(reporter);
      expect(sent(post)).toEqual([WORK, ...second]);
    });

    test('a server that takes it gets it every time', async () => {
      const post = jest.fn(async () => {});
      const reporter = createWorkReporter({ post, read: async () => ({ work: WORK }) });
      await turn(reporter);
      await turn(reporter);
      expect(sent(post)).toEqual([WORK, WORK]);
    });

    // Refused without it too, the report itself was bad, not the field.
    test('a report refused with and without it keeps sending it', async () => {
      const post = jest.fn(async () => { throw refusal(); });
      const log = jest.fn();
      const reporter = createWorkReporter({ post, read: async () => ({ work: WORK }), log });
      await turn(reporter);
      await turn(reporter);
      expect(sent(post)).toEqual([WORK, WITHOUT, WORK, WITHOUT]);
      expect(log).not.toHaveBeenCalled();
    });

    test.each([
      ['another status', { status: 403, body: { code: 'invalid_work_report' } }],
      ['another code', { status: 400, body: { code: 'pod_mismatch' } }],
      ['no answer', { code: 'ECONNRESET' }],
    ])('%s is not retried, and the next turn still sends it', async (_label, fields) => {
      const post = jest.fn(async () => { throw Object.assign(new Error('failed'), fields); });
      const reporter = createWorkReporter({ post, read: async () => ({ work: WORK }) });
      await turn(reporter);
      await turn(reporter);
      expect(sent(post)).toEqual([WORK, WORK]);
    });

    test('narrowed to branch during the read, it is dropped with the paths', async () => {
      const post = jest.fn(async () => {});
      const reporter = createWorkReporter({ post, read: async () => ({ work: WORK }), currentMode: () => 'branch' });
      await turn(reporter);
      expect(sent(post)).toEqual([{
        ...WITHOUT, paths: [], pathsTruncated: false, untrackedCount: 0,
      }]);
    });

    test('a clear carries nothing to leave out', async () => {
      const post = jest.fn(async () => { throw refusal(); });
      const reporter = createWorkReporter({ post, read: async () => ({ work: null }) });
      await turn(reporter);
      expect(sent(post)).toEqual([null]);
    });
  });

  test('a skipped plan runs no read', () => {
    const read = jest.fn();
    expect(createWorkReporter({ post: jest.fn(), read }).afterTurn({ skip: 'off' }, '/ws')).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  test('a slow read never holds the caller, and a second turn while it runs starts no second read', async () => {
    let finish;
    const read = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
    const post = jest.fn(async () => {});
    const reporter = createWorkReporter({ post, read });
    expect(reporter.afterTurn(PLAN, '/ws')).toBe(true);
    expect(reporter.afterTurn(PLAN, '/ws')).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    finish({ work: { repo: null } });
    await reporter.pending();
    expect(reporter.afterTurn(PLAN, '/ws')).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('the sharing list a seat reads', () => {
  test('is saved per seat, owner-only, and read back with anything but the two modes dropped', () => {
    const home = join(root, 'home');
    saveWorkSharing('wren', { a: 'files', b: 'branch', c: 'off', d: 'everything' }, { home });
    const file = join(home, '.commonly', 'work-sharing', 'wren.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadWorkSharing('wren', { home })).toEqual({ a: 'files', b: 'branch' });
    writeFileSync(file, '{not json');
    expect(loadWorkSharing('wren', { home })).toEqual({});
    expect(loadWorkSharing('nobody', { home })).toEqual({});
    saveWorkSharing('wren', { a: 'branch' }, { home });
    expect(loadWorkSharing('wren', { home })).toEqual({ a: 'branch' });
    expect(readdirSync(join(home, '.commonly', 'work-sharing'))).toEqual(['wren.json']);
  });

  test('a write that can\'t be renamed into place leaves no temporary file behind', () => {
    const home = join(root, 'home-rename');
    // A folder where the list file goes, so the rename fails.
    mkdirSync(join(home, '.commonly', 'work-sharing', 'wren.json'), { recursive: true });
    expect(() => saveWorkSharing('wren', { a: 'files' }, { home })).toThrow();
    expect(readdirSync(join(home, '.commonly', 'work-sharing'))).toEqual(['wren.json']);
  });

  test('refuses a seat key that is not a plain file name', () => {
    expect(() => saveWorkSharing('../escape', { a: 'files' }, { home: join(root, 'home') })).toThrow();
  });

  // The daemon confirms the list on every poll. A list it stopped confirming
  // (a save that keeps failing, a daemon that stopped) reads as no sharing, so
  // an old grant can't stay readable after the owner changed it.
  test('a list the daemon stopped confirming reads as no sharing', () => {
    const home = join(root, 'home-lease');
    const saved = 1_000_000;
    saveWorkSharing('wren', { a: 'files' }, { home, now: () => saved });
    expect(loadWorkSharing('wren', { home, now: () => saved + WORK_SHARING_LEASE_MS })).toEqual({ a: 'files' });
    expect(loadWorkSharing('wren', { home, now: () => saved + WORK_SHARING_LEASE_MS + 1 })).toEqual({});
    // A time after the clock's is no confirmation either: the clock moved back.
    expect(loadWorkSharing('wren', { home, now: () => saved - 1 })).toEqual({});
    expect(loadWorkSharing('wren', { home, now: () => saved - WORK_SHARING_LEASE_MS - 1 })).toEqual({});
    const file = join(home, '.commonly', 'work-sharing', 'wren.json');
    writeFileSync(file, JSON.stringify({ a: 'files' }));
    expect(loadWorkSharing('wren', { home, now: () => saved })).toEqual({});
    writeFileSync(file, JSON.stringify({ savedAt: 'soon', modes: { a: 'files' } }));
    expect(loadWorkSharing('wren', { home, now: () => saved })).toEqual({});
  });

  // The daemon's view of a list it can't save or remove: what it names,
  // whatever its date, or null when it is there but unreadable.
  test('the daemon reads what a list names whatever its date, and an unreadable list as unknown', () => {
    const home = join(root, 'home-listed');
    expect(listedWorkSharing('wren', { home })).toEqual({});
    saveWorkSharing('wren', { a: 'files', 'not a pod': 'files' }, { home, now: () => 1_000_000 });
    // Dated decades ago, long past any lease: still what it names.
    expect(loadWorkSharing('wren', { home })).toEqual({});
    expect(listedWorkSharing('wren', { home })).toEqual({ a: 'files' });
    const file = join(home, '.commonly', 'work-sharing', 'wren.json');
    writeFileSync(file, 'not json');
    expect(listedWorkSharing('wren', { home })).toEqual({});
    writeFileSync(file, JSON.stringify({ modes: { a: 'branch' } }));
    expect(listedWorkSharing('wren', { home })).toEqual({ a: 'branch' });
    if (process.getuid?.() !== 0) {
      chmodSync(file, 0o000);
      try {
        expect(listedWorkSharing('wren', { home })).toBeNull();
        expect(loadWorkSharing('wren', { home })).toEqual({});
      } finally {
        chmodSync(file, 0o600);
      }
    }
  });

  test('clearing removes the list, and clearing a missing one is fine', () => {
    const home = join(root, 'home-clear');
    saveWorkSharing('wren', { a: 'files' }, { home });
    clearWorkSharing('wren', { home });
    expect(loadWorkSharing('wren', { home })).toEqual({});
    expect(() => clearWorkSharing('wren', { home })).not.toThrow();
    expect(() => clearWorkSharing('../escape', { home })).toThrow();
  });
});

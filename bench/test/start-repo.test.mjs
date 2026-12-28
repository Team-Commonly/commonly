import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../lib/start-repo.sh', import.meta.url));

// A project as a task image ships it: two commits of history, a built file that
// nobody committed, and an edit the image's build made to a file of the project.
function image() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bench-start-')));
  const home = join(root, 'home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.test' };
  delete env.GIT_CONFIG_GLOBAL;
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const app = join(root, 'app');
  execFileSync('git', ['init', '-q', app], { env });
  for (const text of ['old\n', 'base\n']) {
    writeFileSync(join(app, 'code.txt'), text);
    git(app, 'add', 'code.txt');
    git(app, 'commit', '-q', '-m', text.trim());
  }
  writeFileSync(join(app, 'version.txt'), 'unknown\n');
  git(app, 'add', 'version.txt');
  git(app, 'commit', '-q', '--amend', '--no-edit');
  writeFileSync(join(app, 'version.txt'), '1.2.3\n');
  writeFileSync(join(app, 'built.txt'), 'built\n');
  const start = (repo, ...args) => execFileSync('bash', [SCRIPT, ...args], { env: { ...env, BENCH_REPO: repo }, stdio: ['ignore', 'pipe', 'pipe'] });
  const bare = join(root, 'repo.git');
  start(app, 'remote', git(app, 'rev-parse', 'HEAD'), bare);
  const checkout = (name, ...shared) => {
    const repo = join(root, name);
    cpSync(app, repo, { recursive: true });
    start(repo, 'agent', bare, name, ...shared);
    return repo;
  };
  return { root, git, checkout };
}

for (const setting of ['separate clones', 'one shared repository']) {
  test(`${setting}: each agent starts clean, on its own branch, without the project's history`, () => {
    const { root, git, checkout } = image();
    const shared = setting === 'separate clones' ? [] : [join(root, 'shared')];
    const [one, two] = ['owner-1', 'owner-2'].map((name) => checkout(name, ...shared));

    for (const [repo, name] of [[one, 'owner-1'], [two, 'owner-2']]) {
      assert.equal(git(repo, 'status', '--porcelain'), '');
      assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD'), name);
      assert.equal(git(repo, 'rev-list', '--all', '--count'), '1');
      assert.equal(readFileSync(join(repo, 'code.txt'), 'utf8'), 'base\n');
      assert.equal(readFileSync(join(repo, 'version.txt'), 'utf8'), '1.2.3\n');
      assert.ok(existsSync(join(repo, 'built.txt')));
    }

    // What one commits and pushes, the other gets by merging, and not before.
    writeFileSync(join(one, 'new.txt'), 'new\n');
    git(one, 'add', 'new.txt');
    git(one, 'commit', '-q', '-m', 'new');
    git(one, 'push', '-q', 'origin', 'HEAD:main');
    assert.equal(git(two, 'status', '--porcelain'), '');
    git(two, 'fetch', '-q', 'origin', 'main');
    git(two, 'merge', '-q', '--ff-only', 'origin/main');
    assert.ok(existsSync(join(two, 'new.txt')));
  });
}

test('checkouts that share a repository lead back to it, and separate ones do not', () => {
  const { root, git, checkout } = image();
  const shared = join(root, 'shared');
  const common = (repo) => resolve(repo, git(repo, 'rev-parse', '--git-common-dir'));
  for (const name of ['owner-1', 'owner-2']) {
    const repo = checkout(name, shared);
    assert.equal(common(repo), join(shared, '.git'));
    // Git drops a worktree whose folder it can't find again.
    assert.equal(readFileSync(join(shared, '.git/worktrees', name, 'gitdir'), 'utf8').trim(), join(repo, '.git'));
  }
  assert.equal(common(checkout('owner-3')), join(root, 'owner-3', '.git'));
});

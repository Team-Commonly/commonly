import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../in-container/land.mjs', import.meta.url));
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.test',
};
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A remote with one commit, and two agents that each have a clone.
function setUp(testCmd = 'true', maxBlocks = 6) {
  const root = mkdtempSync(join(tmpdir(), 'bench-land-'));
  const remote = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  const agent = (name) => {
    const repo = join(root, name);
    execFileSync('git', ['clone', '-q', remote, repo], { env, stdio: 'ignore' });
    const log = join(root, `${name}.jsonl`);
    const config = join(root, `${name}.json`);
    writeFileSync(config, JSON.stringify({ repo, log, test_cmd: testCmd, test_timeout_s: 20, max_blocks: maxBlocks }));
    const finish = () => {
      const r = spawnSync(process.execPath, [HOOK], { env: { ...env, BENCH_HOOK_CONFIG: config }, input: '{}', encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout ? JSON.parse(r.stdout) : null;
    };
    const save = (file, text) => {
      writeFileSync(join(repo, file), text);
      git(repo, 'add', file);
      git(repo, 'commit', '-q', '-m', `${name}: ${file}`);
    };
    const last = () => JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));
    return { repo, finish, save, last };
  };
  const seed = agent('seed');
  git(seed.repo, 'checkout', '-q', '-B', 'main');
  seed.save('base.txt', 'base\n');
  git(seed.repo, 'push', '-q', 'origin', 'main');
  return { remote, a: agent('a'), b: agent('b') };
}

test('the first agent lands, and the second must merge its work before it can finish', () => {
  const { remote, a, b } = setUp();
  a.save('a.txt', 'a\n');
  b.save('b.txt', 'b\n');
  assert.equal(a.finish(), null);
  assert.equal(a.last().result, 'landed');

  const blocked = b.finish();
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /a: a\.txt[\s\S]*git merge origin\/main/);
  git(b.repo, 'merge', '-q', '--no-edit', 'origin/main');
  assert.equal(b.finish(), null);
  assert.equal(git(remote, 'ls-tree', '--name-only', 'main'), 'a.txt\nb.txt\nbase.txt');
});

test('two agents that both passed their tests cannot both get in unmerged', () => {
  // The other agent pushes while this one's tests run: the test command does it.
  const { a, b } = setUp();
  a.save('a.txt', 'a\n');
  b.save('b.txt', 'b\n');
  const config = join(b.repo, '..', 'b.json');
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...settings, test_cmd: `git -C '${a.repo}' push -q origin HEAD:main` }));
  assert.match(b.finish().reason, /git merge origin\/main/);
  assert.equal(b.last().why, 'behind');
});

test('failing tests and uncommitted files both hold an agent back, and say why', () => {
  const { a } = setUp('echo the reason it broke; exit 3');
  a.save('a.txt', 'a\n');
  assert.match(a.finish().reason, /tests fail:\nthe reason it broke/);
  writeFileSync(join(a.repo, 'forgotten.txt'), 'x');
  assert.match(a.finish().reason, /forgotten\.txt/);
  assert.equal(a.last().why, 'uncommitted');
});

test('an agent that never gets in is let go after the limit, and that is recorded', () => {
  const { a } = setUp('exit 1', 2);
  assert.equal(a.finish().decision, 'block');
  assert.equal(a.finish().decision, 'block');
  assert.equal(a.finish(), null);
  assert.equal(a.last().result, 'gave_up');
});

test('a remote that cannot be reached is an error in the record, not a landing', () => {
  const { a } = setUp();
  git(a.repo, 'remote', 'set-url', 'origin', '/nowhere');
  assert.equal(a.finish(), null);
  assert.equal(a.last().result, 'error');
});

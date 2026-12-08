// The migration-order check: a migration a change adds must sort after every
// migration on main as it is now, not only after those on the change's merge
// base, and the failure names the number to take.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findOutOfOrder, migrationName } from './check-migration-order.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-migration-order.mjs');

test('a migration above main\'s newest passes', () => {
  assert.deepEqual(findOutOfOrder({ mainFiles: ['0036_a.sql', '0040_b.sql'], addedFiles: ['0041_c.sql'] }),
    { newest: '0040_b.sql', renames: [] });
});

test('a migration below main\'s newest, or on its number, is renamed past it', () => {
  assert.deepEqual(findOutOfOrder({ mainFiles: ['0036_a.sql', '0040_b.sql'], addedFiles: ['0037_c.sql'] }).renames,
    [{ from: '0037_c.sql', to: '0041_c.sql' }]);
  assert.deepEqual(findOutOfOrder({ mainFiles: ['0040_b.sql'], addedFiles: ['0040_c.sql'] }).renames,
    [{ from: '0040_c.sql', to: '0041_c.sql' }]);
});

test('several added files keep their own order, and one already above stays', () => {
  assert.deepEqual(findOutOfOrder({ mainFiles: ['0040_b.sql'], addedFiles: ['0039_d.sql', '0038_c.sql'] }).renames,
    [{ from: '0038_c.sql', to: '0041_c.sql' }, { from: '0039_d.sql', to: '0042_d.sql' }]);
  assert.deepEqual(findOutOfOrder({ mainFiles: ['0040_b.sql'], addedFiles: ['0039_c.sql', '0050_d.sql'] }).renames,
    [{ from: '0039_c.sql', to: '0041_c.sql' }]);
});

test('a file main already has is not the change\'s own', () => {
  assert.deepEqual(findOutOfOrder({ mainFiles: ['0039_a.sql', '0040_b.sql'], addedFiles: ['0039_a.sql'] }).renames, []);
});

test('only migration files under the migrations directory count', () => {
  assert.equal(migrationName('backend/config/migrations/0041_hand_back.sql'), '0041_hand_back.sql');
  assert.equal(migrationName('backend/config/migrations/README.md'), null);
  assert.equal(migrationName('backend/config/schema.sql'), null);
});

// A real repository: the change branches when main's newest is 0036, then
// main takes 0040. Against its merge base the change's 0037 looks fine; against
// main as it is now it is out of order.
const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'migration-order-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const commit = (name) => {
    const file = join(dir, 'backend/config/migrations', name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'SELECT 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', name);
  };
  const check = (head) => spawnSync(process.execPath, [SCRIPT, '--main', 'main', '--head', head],
    { cwd: dir, env, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  commit('0036_a.sql');
  return { dir, git, commit, check };
};

test('fails a change that branched before a higher number merged, and names the next free one', () => {
  const { dir, git, commit, check } = repo();
  try {
    git('switch', '-q', '-c', 'late');
    commit('0037_late.sql');
    git('switch', '-q', 'main');
    commit('0040_audit.sql');

    const run = check('late');
    assert.equal(run.status, 1);
    assert.match(run.stdout, /0037_late\.sql doesn't sort after 0040_audit\.sql/);
    assert.match(run.stdout, /Rename it to 0041_late\.sql, the next free number/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes a change above main\'s newest, even one that branched early', () => {
  const { dir, git, commit, check } = repo();
  try {
    git('switch', '-q', '-c', 'early');
    commit('0041_early.sql');
    git('switch', '-q', 'main');
    commit('0040_audit.sql');
    git('switch', '-q', '-c', 'fresh');
    commit('0042_fresh.sql');

    for (const head of ['early', 'fresh']) {
      const run = check(head);
      assert.equal(run.status, 0, run.stdout);
      assert.match(run.stdout, /sorts after 0040_audit\.sql/);
    }
    const none = check('main');
    assert.equal(none.status, 0);
    assert.match(none.stdout, /adds no migration/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const NOTES = fileURLToPath(new URL('../in-container/notes.mjs', import.meta.url));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

// Two separate clones of one empty remote.
function setUp() {
  const root = mkdtempSync(join(tmpdir(), 'bench-notes-'));
  const remote = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  const agent = (name) => {
    const repo = join(root, name);
    execFileSync('git', ['clone', '-q', remote, repo], { env, stdio: 'ignore' });
    return async (...args) => (await promisify(execFile)(process.execPath, [NOTES, ...args], { env: { ...env, BENCH_REPO: repo, BENCH_AGENT: name } })).stdout;
  };
  return { remote, one: agent('owner-1'), two: agent('owner-2') };
}

test('both clones read the same notes, and main never sees them', async () => {
  const { remote, one, two } = setUp();
  assert.equal(await two('read'), 'No notes yet.\n');
  await one('add', 'the parser', 'returns a list');
  await two('add', 'using it now');
  assert.match(await one('read'), /^- \S+ owner-1: the parser returns a list\n- \S+ owner-2: using it now\n$/);
  assert.equal(execFileSync('git', ['-C', remote, 'for-each-ref', '--format=%(refname)'], { env, encoding: 'utf8' }).trim(), 'refs/heads/notes');
});

test('two agents that write at the same moment both keep their line', async () => {
  const { one, two } = setUp();
  await Promise.all([one('add', 'left'), two('add', 'right')]);
  const notes = await one('read');
  assert.match(notes, /owner-1: left/);
  assert.match(notes, /owner-2: right/);
});

test('a note stays on one line, and an empty one is refused', async () => {
  const { one } = setUp();
  await one('add', 'first\nsecond');
  assert.match(await one('read'), /owner-1: first second\n$/);
  await assert.rejects(one('add', ' '), /usage: notes read/);
});

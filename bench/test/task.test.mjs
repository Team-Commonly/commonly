import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadTask, partOrder, pickOption, taskProblems } from '../lib/task.mjs';

const check = (tests) => ({ from: 'source', tests });
export const goodTask = () => ({
  schema: 1,
  id: 'sample-1',
  source: { kind: 'deepswe', repo: 'datacurve-ai/deep-swe', commit: 'a'.repeat(40), path: 'tasks/x', licence: 'Apache-2.0' },
  image: 'example.test/image:1',
  base_commit: 'b'.repeat(40),
  grader: 'harbor',
  test_cmd: 'go test ./...',
  requests: { owner_1: 'Do the first half.', owner_2: 'Do the second half.', one_agent: 'Do it all.' },
  parts: [{ id: 'a', owner: 'owner_1', needs: [] }, { id: 'b', owner: 'owner_2', needs: ['a'] }],
  checks: { whole: check('tests'), owner_1: null, owner_2: null },
  decision: null,
  band: 'counted',
  expected_winner: 'tie',
  time_limit_min: 60,
  est_tokens: null,
  est_usd: null,
  verified: null,
});
const withDecision = () => ({
  ...goodTask(),
  decision: {
    question: 'Keep the old flag?',
    when: 'Before removing the flag.',
    options: [{ id: 'keep', answer: 'Keep it.', check: check('tests-keep') }, { id: 'drop', answer: 'Drop it.', check: check('tests-drop') }],
  },
});

test('a complete task has no problems', () => {
  assert.deepEqual(taskProblems(goodTask()), []);
  assert.deepEqual(taskProblems(withDecision()), []);
});

test('another schema number is refused outright', () => {
  assert.match(taskProblems({ ...goodTask(), schema: 2 })[0], /reads schema 1 only/);
  assert.match(taskProblems({ ...goodTask(), schema: undefined })[0], /reads schema 1 only/);
});

test('a misspelt key and a missing key are both named', () => {
  const { decision, ...rest } = goodTask();
  const problems = taskProblems({ ...rest, decison: decision });
  assert.ok(problems.includes('task.decision is missing'));
  assert.ok(problems.includes('task.decison is not a known key'));
});

test('a branch name is not a pinned commit', () => {
  const task = goodTask();
  task.source.commit = 'main';
  task.base_commit = 'HEAD';
  assert.equal(taskProblems(task).length, 2);
});

test('parts must cover both owners, exist and not loop', () => {
  const part = (id, owner, needs) => ({ id, owner, needs });
  const problems = (parts) => taskProblems({ ...goodTask(), parts });
  assert.deepEqual(problems([part('a', 'owner_1', [])]), ['no part belongs to owner_2']);
  assert.deepEqual(problems([part('a', 'owner_1', ['z']), part('b', 'owner_2', [])]), ['part a needs z, which does not exist']);
  assert.deepEqual(problems([part('a', 'owner_1', ['b']), part('b', 'owner_2', ['a'])]), ['parts.needs forms a loop']);
});

test('parts come out in an order that respects needs', () => {
  const parts = [{ id: 'c', needs: ['b'] }, { id: 'b', needs: ['a'] }, { id: 'a', needs: [] }];
  assert.deepEqual(partOrder(parts).map((p) => p.id), ['a', 'b', 'c']);
});

test('a check cannot point outside the task', () => {
  const task = goodTask();
  task.checks.whole = check('../../other/tests');
  assert.deepEqual(taskProblems(task), ['checks.whole.tests must be a folder inside the task']);
});

test('a verification needs three passes, a failing empty change and a link', () => {
  const verified = { reference_passes: 2, empty_change_fails: false, date: '2026-12-28', run_url: 'x' };
  assert.equal(taskProblems({ ...goodTask(), verified }).length, 3);
});

test('the held option depends on the seed alone and both options come up', () => {
  const task = withDecision();
  assert.equal(pickOption(goodTask(), 1), null);
  assert.equal(pickOption(task, 7).id, pickOption(task, 7).id);
  const seen = new Set(Array.from({ length: 20 }, (_, seed) => pickOption(task, seed).id));
  assert.deepEqual([...seen].sort(), ['drop', 'keep']);
});

test('loading reports every problem and hashes the bytes on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-task-'));
  const file = join(dir, 'task.json');
  writeFileSync(file, JSON.stringify(goodTask()));
  assert.match(loadTask(file).sha256, /^[0-9a-f]{64}$/);
  writeFileSync(file, JSON.stringify({ ...goodTask(), band: 'x', image: '' }));
  assert.throws(() => loadTask(file), /image must be text[\s\S]*band must be one of/);
  writeFileSync(file, '{');
  assert.throws(() => loadTask(file), /not valid JSON/);
});

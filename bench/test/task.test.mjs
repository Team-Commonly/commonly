import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadSheet, loadTask, partOrder, taskProblems, toolsFor, verifySheet } from '../lib/task.mjs';

const goodTask = () => ({
  schema: 1,
  id: 'sample-1',
  band: 'pilot',
  source: { kind: 'deepswe', repo: 'datacurve-ai/deep-swe', commit: 'a'.repeat(40), path: 'tasks/x', licence: 'Apache-2.0' },
  image: 'example.test/image:1',
  base_commit: 'b'.repeat(40),
  grader: 'harbor',
  test_cmd: 'go test ./...',
  image_setup: null,
  test_setup: null,
  requests: { owner_1: 'You own the first half.', owner_2: 'You own the second half.' },
  added_sentences: [],
  parts: [{ id: 'a', owner: 1, what: 'first', needs: [] }, { id: 'b', owner: 2, what: 'second', needs: ['a'] }],
  checks: { whole: 'tests/test.sh', owner_1: ['TestA', 'keeps the last row'], owner_2: null },
  expected_winner: 'tie',
  why: 'The halves are independent.',
  time_limit_min: 180,
  est_tokens: null,
  est_usd: null,
  verified: null,
});

test('a complete task has no problems', () => {
  assert.deepEqual(taskProblems(goodTask()), []);
});

test('another schema number is refused outright', () => {
  assert.match(taskProblems({ ...goodTask(), schema: 2 })[0], /reads schema 1 only/);
  assert.match(taskProblems({ ...goodTask(), schema: undefined })[0], /reads schema 1 only/);
});

test('a misspelt key and a missing key are both named', () => {
  const { parts, ...rest } = goodTask();
  const problems = taskProblems({ ...rest, prats: parts });
  assert.ok(problems.includes('task.parts is missing'));
  assert.ok(problems.includes('task.prats is not a known key'));
});

test('a branch name is not a pinned commit', () => {
  const task = goodTask();
  task.source.commit = 'main';
  task.base_commit = 'HEAD';
  assert.equal(taskProblems(task).length, 2);
});

test('parts must cover both owners, exist and not loop', () => {
  const part = (id, owner, needs) => ({ id, owner, what: id, needs });
  const problems = (parts) => taskProblems({ ...goodTask(), parts });
  assert.deepEqual(problems([part('a', 1, [])]), ['no part belongs to owner 2']);
  assert.deepEqual(problems([part('a', 1, ['z']), part('b', 2, [])]), ['part a needs z, which does not exist']);
  assert.deepEqual(problems([part('a', 1, ['b']), part('b', 2, ['a'])]), ['parts.needs forms a loop']);
});

test('parts come out in an order that respects needs', () => {
  const parts = [{ id: 'c', needs: ['b'] }, { id: 'b', needs: ['a'] }, { id: 'a', needs: [] }];
  assert.deepEqual(partOrder(parts).map((p) => p.id), ['a', 'b', 'c']);
});

test('checks must be something the runner can act on, not prose', () => {
  const task = goodTask();
  task.checks.owner_1 = 'TestA TestB';
  assert.deepEqual(taskProblems(task), ['checks.owner_1 must be null or a list of test names or files']);
});

test('a parallact check names fields of the upstream instance', () => {
  const task = { ...goodTask(), grader: 'parallact' };
  const fields = { test_patches: ['combined_test_patch'], fail_to_pass: ['agentA_fail_to_pass', 'agentB_fail_to_pass'] };
  task.checks = { whole: fields, owner_1: null, owner_2: null };
  assert.deepEqual(taskProblems(task), []);
  task.checks = { whole: null, owner_1: null, owner_2: null };
  assert.deepEqual(taskProblems(task), ['checks.whole must be an object']);
});

test('a verification needs three passes, a failing empty change and a link', () => {
  const verified = { reference_passes: 2, empty_change_fails: false, date: '2026-12-28', run_url: 'x' };
  assert.equal(taskProblems({ ...goodTask(), verified }).length, 3);
});

test('the two tool orders alternate, so four runs give each order twice', () => {
  assert.deepEqual([1, 2, 3, 4].map((n) => toolsFor(n).owner_1), ['claude-code', 'codex', 'claude-code', 'codex']);
  for (const n of [1, 2]) assert.notEqual(toolsFor(n).owner_1, toolsFor(n).owner_2);
  assert.throws(() => toolsFor(0), /numbered from 1/);
});

test('a verify sheet does not say who owns what or who is expected to win, and is tied to its task', () => {
  const task = goodTask();
  const sheet = verifySheet(task);
  const text = JSON.stringify(sheet);
  for (const hidden of [...Object.values(task.requests), task.why, 'expected_winner']) assert.ok(!text.includes(hidden), hidden);
  const verified = { reference_passes: 3, empty_change_fails: true, date: '2026-12-28', run_url: 'https://example.test/1' };
  assert.equal(verifySheet({ ...task, verified }).task_sha256, sheet.task_sha256);
  assert.notEqual(verifySheet({ ...task, test_cmd: 'true' }).task_sha256, sheet.task_sha256);

  const file = join(mkdtempSync(join(tmpdir(), 'bench-sheet-')), 'sheet.json');
  writeFileSync(file, text);
  assert.deepEqual(loadSheet(file), sheet);
  writeFileSync(file, JSON.stringify({ ...sheet, requests: task.requests }));
  assert.throws(() => loadSheet(file), /requests is not a known key/);
});

test('a source path cannot leave its repository', () => {
  const task = goodTask();
  task.source.path = 'tasks/../../x';
  assert.deepEqual(taskProblems(task), ['source.path must be a path inside the repository']);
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

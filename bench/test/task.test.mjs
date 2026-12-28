import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadSheet, loadTask, partOrder, runSettings, taskProblems, verifySheet } from '../lib/task.mjs';

const goodTask = () => ({
  schema: 1,
  id: 'sample-1',
  band: 'pilot',
  source: { kind: 'deepswe', repo: 'datacurve-ai/deep-swe', commit: 'a'.repeat(40), path: 'tasks/x', licence: 'Apache-2.0' },
  image: 'example.test/image:1',
  base_commit: 'b'.repeat(40),
  grader: 'harbor',
  test_cmd: 'go test ./...',
  test_setup: null,
  requests: { owner_1: 'Do the first half.', owner_2: 'Do the second half.', one_agent: 'Do it all.' },
  edits: [],
  parts: [{ id: 'a', owner: 1, what: 'first', needs: [] }, { id: 'b', owner: 2, what: 'second', needs: ['a'] }],
  checks: { whole: 'tests/test.sh', owner_1: ['TestA', 'keeps the last row'], owner_2: null },
  decision: null,
  expected_winner: 'tie',
  why: 'The halves are independent.',
  time_limit_min: 180,
  est_tokens: null,
  est_usd: null,
  verified: null,
});
const withDecision = () => ({
  ...goodTask(),
  decision: {
    question: 'Which default?',
    when: 'An agent sees two defaults.',
    options: [
      { value: 'minute', tests: 'upstream', reference: 'upstream' },
      { value: 'second', tests: { file: 't.py', within: 'test_x', find: 'a', replace: 'b' }, reference: { file: 's.py', find: 'a', replace: 'b' } },
    ],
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

test('checks and references must be something the runner can act on, not prose', () => {
  const task = withDecision();
  task.checks.owner_1 = 'TestA TestB';
  task.decision.options[1].reference = 'the upstream solution with one branch changed';
  assert.deepEqual(taskProblems(task), [
    'checks.owner_1 must be null or a list of test names or files',
    'decision.options[1].reference must be an object',
  ]);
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

test('four runs cover every pairing of tool order and owner answer once', () => {
  const seen = [1, 2, 3, 4].map((n) => runSettings(withDecision(), n)).map((s) => `${s.tools.owner_1}/${s.tools.owner_2} ${s.option.value}`);
  assert.deepEqual(seen.sort(), ['claude-code/codex minute', 'claude-code/codex second', 'codex/claude-code minute', 'codex/claude-code second']);
  assert.equal(runSettings(goodTask(), 3).option, null);
  assert.throws(() => runSettings(goodTask(), 0), /numbered from 1/);
});

test('a verify sheet carries no request text, question or prediction, and is tied to its task', () => {
  const task = withDecision();
  const sheet = verifySheet(task);
  const text = JSON.stringify(sheet);
  for (const hidden of [...Object.values(task.requests), task.decision.question, task.why, 'expected_winner']) assert.ok(!text.includes(hidden), hidden);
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

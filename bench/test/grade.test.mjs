import assert from 'node:assert/strict';
import test from 'node:test';
import { withRules } from '../lib/grade.mjs';

const ALL = ['a', 'b', 'c'];
const ran = (...failed) => ({ why: null, seconds: 1, tests: ALL.map((id) => ({ id, hidden: true, passed: !failed.includes(id), ran: true })) });
const ended = (why) => ({ why, seconds: 1, tests: [] });

// Grades with made-up results, one after the other.
async function grade(results, { leftOut = [], compiled = null } = {}) {
  const calls = [];
  const grader = withRules({
    run: async (patch, name) => { calls.push([name, patch]); return results[calls.length - 1]; },
    ...(compiled && { compile: async () => compiled }),
  }, leftOut);
  return { ...await grader.grade('the change', 'result'), calls };
}

test('a change that passes is graded once', async () => {
  const done = await grade([ran()]);
  assert.deepEqual([done.pass, done.changed, done.calls.length], [true, false, 1]);
});

test('a failed grade is graded twice more, and keeps all three', async () => {
  const unlucky = await grade([ran('a'), ran(), ran('b')]);
  assert.deepEqual([unlucky.pass, unlucky.changed], [true, true]);
  assert.deepEqual(unlucky.gradings.map((g) => g.failed), [['a'], [], ['b']]);
  assert.deepEqual(unlucky.calls.map(([name]) => name), ['result', 'result-2', 'result-3']);
  const wrong = await grade([ran('a'), ran('a'), ran()]);
  assert.deepEqual([wrong.pass, wrong.changed, wrong.failed], [false, false, ['a']]);
});

test('a failure in a test that is left out is no failure', async () => {
  const done = await grade([ran('a')], { leftOut: ['a'] });
  assert.deepEqual([done.pass, done.calls.length], [true, 1]);
});

test('a change that cannot be applied fails at once, and a broken grader decides nothing', async () => {
  const unusable = await grade([ended('apply_failed')]);
  assert.deepEqual([unusable.pass, unusable.why, unusable.calls.length], [false, 'apply_failed', 1]);
  const broken = await grade([ended('crashed'), ended('crashed'), ended('crashed')]);
  assert.deepEqual([broken.pass, broken.why, broken.calls.length], [null, 'crashed', 3]);
  assert.equal((await grade([ended('crashed'), ran()])).pass, true, 'it is started again');
});

test('the rule for Go tests with the same name comes first', async () => {
  const twice = '# m/pkg\n./mine_test.go:3:6: TestX redeclared in this block\n\t./hidden_test.go:5:6: other declaration of TestX\n';
  const patch = 'diff --git a/pkg/mine_test.go b/pkg/mine_test.go\nnew file mode 100644\n--- /dev/null\n+++ b/pkg/mine_test.go\n@@ -0,0 +1 @@\n+package pkg\n';
  const compiled = { own: [{ folder: 'pkg', tags: [], ok: true, errors: '' }], with_hidden: [{ folder: 'pkg', tags: [], ok: false, errors: twice }], hidden_files: ['pkg/hidden_test.go'] };
  const calls = [];
  const results = [ran('a', 'b', 'c'), ran('a'), ran(), ran()];
  const grader = withRules({ run: async (given, name) => { calls.push([name, given]); return results[calls.length - 1]; }, compile: async () => compiled }, []);
  const done = await grader.grade(patch, 'result');
  assert.deepEqual(calls.map(([name]) => name), ['result', 'result-again', 'result-2', 'result-3']);
  assert.deepEqual(calls.map(([, given]) => given.includes('mine_test.go')), [true, false, false, false]);
  assert.deepEqual([done.pass, done.changed, done.regraded.first.failed.length], [true, true, 3]);
});

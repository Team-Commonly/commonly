import assert from 'node:assert/strict';
import test from 'node:test';
import { clashingFiles, withoutClashingTests } from '../lib/go-clash.mjs';

const added = (path) => `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;
const changed = (path) => `diff --git a/${path} b/${path}\nindex 2222222..1111111 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+new file mode 100644\n`;
const twice = (one, other) => `# example.test/x/pkg [example.test/x/pkg.test]\n./${one}:5:6: TestA redeclared in this block\n\t./${other}:9:6: other declaration of TestA\n`;
const built = (folder, errors = '') => ({ folder, tags: [], ok: !errors, errors });

const PATCH = [changed('pkg/real.go'), added('pkg/mine_test.go'), added('pkg/more_test.go'), changed('pkg/old_test.go'), changed('pkg/other_test.go'), added('elsewhere/mine_test.go')].join('');
const regrade = (errors, own = '', hidden = ['pkg/hidden_test.go']) => withoutClashingTests(PATCH, { own: [built('pkg', own)], with_hidden: [built('pkg', errors), built('elsewhere')], hidden_files: hidden });

test('an added test file that clashes takes every added test in its package with it, and nothing else', () => {
  const again = regrade(twice('hidden_test.go', 'mine_test.go'));
  assert.deepEqual([again.removed, again.put_back], [['pkg/mine_test.go', 'pkg/more_test.go'], []]);
  assert.equal(again.patch, [changed('pkg/real.go'), changed('pkg/old_test.go'), changed('pkg/other_test.go'), added('elsewhere/mine_test.go')].join(''));
});

test('a test file that was there before goes back only if the compiler named it', () => {
  const again = regrade(twice('old_test.go', 'hidden_test.go'));
  assert.deepEqual(again.put_back, ['pkg/old_test.go']);
  assert.ok(again.patch.includes('pkg/other_test.go'));
});

test('the fail stands when the work did not compile with its own tests', () => {
  assert.equal(regrade(twice('hidden_test.go', 'mine_test.go'), twice('mine_test.go', 'more_test.go')), null);
});

test('the fail stands when the clash is with code that is not a test', () => {
  assert.equal(regrade(twice('hidden_test.go', 'real.go')), null);
});

test('a test file that the hidden tests replace is not the agent\'s side of a clash', () => {
  assert.equal(regrade(twice('old_test.go', 'real.go'), '', ['pkg/old_test.go']), null);
});

test('the fail stands when the package breaks for another reason', () => {
  assert.equal(regrade('# example.test/x/pkg\n./mine_test.go:4:2: undefined: Thing\n'), null);
});

test('nothing changes when everything compiles', () => {
  assert.equal(regrade(''), null);
});

test('both sides of a clash are found, for functions and for methods', () => {
  assert.deepEqual([...clashingFiles(twice('a_test.go', 'b_test.go'))], ['a_test.go', 'b_test.go']);
  assert.deepEqual([...clashingFiles('./b_test.go:9:13: method fake.Get already declared at ./a_test.go:5:13\n./c_test.go:1:1: undefined: x\n')], ['b_test.go', 'a_test.go']);
});

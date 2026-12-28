import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { editPatch } from '../lib/patch.mjs';

// A real patch that adds one file, so the edited one can be applied for real.
const repo = mkdtempSync(join(tmpdir(), 'bench-patch-'));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (args, input) => execFileSync('git', ['-C', repo, ...args], { env, input, encoding: 'utf8' });
const SOURCE = `def test_a(
    module,
):
    x = 1

    assert unit == "minute"


def test_b():
    if empty:
        return "minute"
    assert unit == "minute"


def test_c():
    if empty:
        return column
`;
git(['init', '-q']);
writeFileSync(join(repo, 't.py'), SOURCE);
git(['add', '-N', 't.py']);
const PATCH = git(['diff']);

test('only the named function changes, and the patch still applies', () => {
  const edited = editPatch(PATCH, { file: 't.py', within: 'test_b', find: 'assert unit == "minute"', replace: 'assert unit == "second"' });
  writeFileSync(join(repo, 't.py'), '');
  git(['reset', '-q']);
  execFileSync('rm', [join(repo, 't.py')]);
  git(['apply'], edited);
  const lines = readFileSync(join(repo, 't.py'), 'utf8').split('\n');
  assert.deepEqual(lines.filter((l) => l.includes('assert')), ['    assert unit == "minute"', '    assert unit == "second"']);
});

test('a wrapped signature does not end the function early', () => {
  assert.match(editPatch(PATCH, { file: 't.py', within: 'test_a', find: 'assert unit == "minute"', replace: 'assert unit == "second"' }), /\+\s+assert unit == "second"/);
});

test('text over two lines is found by both lines', () => {
  const edited = editPatch(PATCH, { file: 't.py', find: 'if empty:\n        return "minute"', replace: 'if empty:\n        return "second"' });
  assert.match(edited, /\+ {8}return "second"\n/);
  assert.match(edited, /\+ {8}return column\n/);
});

test('no match, two matches, a wrong file and a changed line count are all refused', () => {
  const edit = { file: 't.py', find: 'assert unit == "minute"', replace: 'x' };
  assert.throws(() => editPatch(PATCH, edit), /appears 2 times/);
  assert.throws(() => editPatch(PATCH, { ...edit, within: 'test_c' }), /appears 0 times/);
  assert.throws(() => editPatch(PATCH, { ...edit, within: 'test_z' }), /defined 0 times/);
  assert.throws(() => editPatch(PATCH, { ...edit, file: 'other.py' }), /does not touch it/);
  assert.throws(() => editPatch(PATCH, { ...edit, replace: 'x\ny' }), /same number of lines/);
});

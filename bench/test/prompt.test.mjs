import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { splitPatch } from '../agents/scripted.mjs';
import { getArm } from '../arms/index.mjs';
import { promptFor } from '../lib/prompt.mjs';

const ORIGINAL = 'Add a parser.\n\nWork in a new branch and commit everything.';
const task = {
  id: 'sample-1',
  grader: 'harbor',
  test_cmd: 'go test ./...',
  requests: { owner_1: 'You own the lexer.', owner_2: 'You own the tree.' },
  added_sentences: ['Errors name the line.'],
  parts: [{ id: 'lexer', owner: 1, what: 'SECRET PART', needs: [] }],
  checks: { whole: 'tests/test.sh', owner_1: ['TestHiddenLexer'], owner_2: null },
  why: 'SECRET REASON',
  expected_winner: 'tie',
};
function prompt(armId, seat) {
  const dir = mkdtempSync(join(tmpdir(), 'bench-prompt-'));
  writeFileSync(join(dir, 'instruction.md'), `${ORIGINAL}\n`);
  return promptFor({ task, upstream: { task: dir }, arm: getArm(armId), seat });
}

test('every arm gets the whole request, the added sentences, the test command and ask-owner', () => {
  for (const [arm, seat] of [['one_agent', 0], ['git_script', 0], ['git_script', 1], ['a_then_b', 0], ['a_then_b', 1]]) {
    const text = prompt(arm, seat);
    assert.ok(text.startsWith(`${ORIGINAL}\n\nErrors name the line.`), arm);
    assert.ok(text.includes('go test ./...') && text.includes('ask-owner'), arm);
    for (const hidden of ['SECRET', 'TestHidden', 'tests/test.sh']) assert.ok(!text.includes(hidden), `${arm} shows ${hidden}`);
  }
});

test('an agent hears only about its own part, and one agent hears of no other', () => {
  assert.ok(prompt('git_script', 0).includes('You own the lexer.') && !prompt('git_script', 0).includes('You own the tree.'));
  assert.ok(prompt('a_then_b', 1).includes('You own the tree.'));
  assert.doesNotMatch(prompt('one_agent', 0), /You own|agent/i);
});

test('only arms with a notes file mention it, and only the second in turn starts from a finished part', () => {
  assert.match(prompt('git_script', 1), /notes read/);
  for (const seat of [0, 1]) assert.doesNotMatch(prompt('a_then_b', seat), /notes/);
  assert.match(prompt('a_then_b', 1), /finished and pushed\. Start from it/);
  assert.doesNotMatch(prompt('a_then_b', 0), /Start from it/);
});

test('the script arm and an arm with a layer get the same advice on when to talk', () => {
  const script = getArm('git_script');
  for (const arm of ['concord', 'commonly']) assert.deepEqual(getArm(arm).brief(0), script.brief(0));
  assert.match(script.brief(0).join('\n'), /when you push something it needs/);
});

const added = (name) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+x\n`;
const changed = (name) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-new file mode 1\n+y\n`;

test('the reference splits into new files and changed files, and nothing is lost', () => {
  assert.deepEqual(splitPatch(changed('a') + added('b') + changed('c')), [added('b'), changed('a') + changed('c')]);
  assert.deepEqual(splitPatch(changed('a') + changed('b') + changed('c')), [changed('a') + changed('c'), changed('b')]);
  assert.throws(() => splitPatch(changed('a')), /nothing to split/);
});

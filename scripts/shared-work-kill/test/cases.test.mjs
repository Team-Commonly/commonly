// Every case, run to its verdict against the stand-in, without kills.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pace } from '../lib/api.mjs';
import { actions, heldActions } from '../lib/actions.mjs';
import { Runner } from '../lib/runner.mjs';
import { standIn } from './stand-in.mjs';

pace.factor = 0.02;
async function brokenRules(breaks, cases = actions) {
  const stack = await standIn({ breaks });
  try {
    const found = await new Runner({ stack, waitMs: 900, say() {} }).gaps(cases, { repeats: 1 });
    return { found, broken: [...new Set(found.filter((f) => f.verdict === 'broken').map((f) => f.rule))].sort() };
  } finally { stack.stop(); }
}

test('a server that keeps every rule passes every case, and each case judges something', async () => {
  const { found, broken } = await brokenRules([]);
  assert.deepEqual(broken, [], JSON.stringify(found.filter((f) => f.verdict === 'broken')));
  assert.deepEqual([...new Set(found.map((f) => f.action))].sort(), actions.map((a) => a.name).sort());
  assert.ok(found.every((f) => f.verdict === 'kept'));
});

for (const [breaks, rule, cases] of [
  ['task wake', ['saved change and its wake', 'the creator is told']],
  // The delivery cases start from such a wake, so they can't run without it.
  ['message wake', ['saved message and its wake'], actions.filter((a) => !a.keepsEvents)],
  ['chat line', ['saved change and its line in the chat']],
  ['result', ['saved whole']],
  ['told once', ['told once']],
  ['creator told', ['the creator is told']],
  ['comes back', ['an unanswered delivery comes back']],
  ['latest only', ['only the latest delivery counts']],
]) {
  test(`a server that breaks "${breaks}" is caught, and only there`, async () => {
    assert.deepEqual((await brokenRules([breaks], cases)).broken, rule);
  });
}

test('held cases are listed and never run', () => {
  assert.deepEqual(heldActions.map((a) => a.name), ['remove a person', 'uninstall an agent']);
  assert.ok(actions.every((a) => !a.held));
});

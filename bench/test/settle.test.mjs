import assert from 'node:assert/strict';
import test from 'node:test';
import { isFail, settle } from '../lib/settle.mjs';

const ALL = ['a', 'b', 'c'];
const failing = (...failed) => ({ why: null, tests: ALL.map((id) => ({ id, hidden: true, passed: !failed.includes(id), ran: true })) });
const timeout = { why: 'timeout', tests: [] };
const pass = (gradings, leftOut = []) => settle(gradings, leftOut).pass;

test('one clean grading passes, and one with a failure does not', () => {
  assert.equal(pass([failing()]), true);
  assert.deepEqual(settle([failing('b')], []), { pass: false, why: null, failed: ['b'] });
});

test('of three gradings, the same test has to fail in two', () => {
  assert.equal(pass([failing('a'), failing(), failing()]), true);
  assert.equal(pass([failing('a'), failing('b'), failing('c')]), true, 'three different tests, each once');
  assert.deepEqual(settle([failing('a', 'b'), failing('b'), failing()], []).failed, ['b']);
  assert.equal(pass([failing('a'), failing(), failing('a')]), false);
});

test('in a grading that hung, every test failed', () => {
  assert.equal(pass([timeout, failing(), failing()]), true);
  assert.deepEqual(settle([timeout, failing('c'), failing()], []).failed, ['c']);
  assert.deepEqual(settle([timeout, failing(), timeout], []), { pass: false, why: 'timeout', failed: [] });
});

test('a test that is left out decides nothing', () => {
  assert.equal(pass([failing('a')], ['a']), true);
  assert.equal(isFail(failing('a'), ['a']), false);
  assert.equal(pass([failing('a', 'b')], ['a']), false);
  assert.equal(isFail(timeout, ALL), true);
});

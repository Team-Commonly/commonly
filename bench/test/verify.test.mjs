import assert from 'node:assert/strict';
import test from 'node:test';
import { findSteadyTests } from '../lib/verify.mjs';

const ALL = ['a', 'b', 'c', 'd', 'e'];
const grading = ({ failed = [], missing = [], seconds = 20, why = null }) => ({
  why, seconds, tests: ALL.map((id) => ({ id, hidden: true, passed: !failed.includes(id) && !missing.includes(id), ran: !missing.includes(id) })),
});

// Plays back what happens in the gradings named here. All others are clean.
async function find(special) {
  const names = [];
  const found = await findSteadyTests(async (name) => { names.push(name); return grading(special[name.replace('reference-', '')] ?? {}); });
  return { ...found, gradings: names.length };
}

test('ten clean gradings are enough', async () => {
  const found = await find({});
  assert.deepEqual([found.look, found.left_out, found.gradings, found.total], [null, [], 10, 5]);
});

test('a test that fails once is left out, and ten clean gradings have to follow', async () => {
  const found = await find({ '1-4': { failed: ['b'] }, '1-9': { failed: ['b'] }, '2-10': { failed: ['c'] } });
  assert.equal(found.look, null);
  assert.deepEqual(found.left_out, [{ id: 'b', round: 1, failed: 2 }, { id: 'c', round: 2, failed: 1 }]);
  assert.equal(found.gradings, 30);
});

test('a test that is already left out may go on failing', async () => {
  const found = await find({ '1-1': { failed: ['a'] }, '2-3': { failed: ['a'] } });
  assert.deepEqual([found.look, found.left_out.length, found.gradings], [null, 1, 20]);
});

test('a person has to look when a script cannot tell which test is to blame', async () => {
  const hung = await find({ '1-2': { missing: ['d', 'e'] } });
  assert.match(hung.look, /2 tests never ran in grading 2/);
  assert.deepEqual(hung.never_ran, ['d', 'e']);
  assert.match((await find({ '1-1': { why: 'timeout' } })).look, /timeout/);
});

test('a task that loses more than half of its tests, or never settles, needs a person too', async () => {
  assert.match((await find({ '1-1': { failed: ['a', 'b', 'c'] } })).look, /more than half/);
  assert.match((await find({ '1-1': { failed: ['a'] }, '2-1': { failed: ['b'] }, '3-1': { failed: ['c'] }, '4-1': { failed: ['d'] } })).look, /round 4/);
});

test('the limit is five times the slowest grading, and ten minutes at least', async () => {
  assert.equal((await find({})).limit_s, 600);
  assert.equal((await find({ '1-7': { seconds: 349 } })).limit_s, 1800);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { report } = require('../ci-report');

const plants = { type: 'plants', names: ['one', 'fix'], rules: ['C1', 'D3'] };
const one = {
  type: 'plant', name: 'one', says: 'a | b', rules: ['C1'], ok: true, alone: true, rule: 'C1', seed: 2, step: 5,
};
const fix = {
  type: 'standIn', name: 'fix', says: 'told', rules: ['D3'], ok: true, before: 3, after: 0,
};
const runs = { type: 'runs', count: 1 };
const run = {
  type: 'run', seed: 1, loop: null, calls: 300, ok: true, broken: [{ rule: 'D3', step: 9, text: 'never told' }],
};

test('a broken promise is a result, and no problem', () => {
  const { page, problems } = report([plants, one, fix, runs, run]);
  assert.match(report([plants, one, fix, runs, { ...run, restarts: true }]).page, /\| 1, restarts \| 300 \|/);
  assert.deepEqual(problems, []);
  assert.match(page, /\| 1 \| 300 \| D3 \| 9 \| never told \|/);
  assert.match(page, /\| one \| a \\\| b \| C1, alone \| 2 \| 5 \|/);
  assert.match(page, /\| D3 \| none/);
});

test('a missed plant, a missing result and an empty run are problems', () => {
  assert.deepEqual(report([plants, { ...one, ok: false }, fix, runs, run]).problems, ['missed: one']);
  assert.deepEqual(report([plants, one, runs, run]).problems, ['no result for fix']);
  assert.deepEqual(report([plants, one, fix, runs]).problems, ['1 of 1 runs have no result']);
  assert.equal(report([plants, one, fix, runs, { ...run, ok: false }]).problems.length, 1);
  assert.equal(report([]).problems.length, 2);
});

test('a plant whose code is not here is counted apart, and never as caught or missed', () => {
  const absent = { type: 'absent', name: 'one', says: 'later', rules: ['C1'] };
  const { page, problems } = report([plants, absent, fix, runs, run]);
  assert.deepEqual(problems, []);
  assert.match(page, /1 not planted: the code isn't here yet \(one\)/);
  assert.match(page, /\| one \| later \| not planted: the code isn't here yet \|/);
  assert.match(page, /\| C1 \| none/);
});

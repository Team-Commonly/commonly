const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { report } = require('../ci-report');

const plants = { type: 'plants', names: ['one', 'fix'], rules: ['C1', 'D3'], unproven: ['D3'], every: true };
const one = {
  type: 'plant', name: 'one', says: 'a | b \\| c', rules: ['C1'], ok: true, alone: true, rule: 'C1', seed: 2, step: 5,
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
  assert.match(page, /\| one \| a \\\| b \\\\\\\| c \| C1, alone \| 2 \| 5 \|/);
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
  const { page, problems } = report([{ ...plants, unproven: ['C1', 'D3'] }, absent, fix, runs, run]);
  assert.deepEqual(problems, []);
  assert.match(page, /1 not planted: the code isn't here yet \(one\)/);
  assert.match(page, /\| one \| later \| not planted: the code isn't here yet \|/);
  assert.match(page, /\| C1 \| none.* \| one \(later\) \|/);
});

test('a plant that other promises reported too names them', () => {
  const { page } = report([{ ...plants, every: false }, { ...one, alone: false, others: ['C2', 'E3'] }, fix, runs, run]);
  assert.match(page, /\| C1, with C2, E3 \| 2 \| 5 \|/);
});

test('a promise with no plant of its own is a problem, unless it is named as one', () => {
  const problems = (more) => report([{ ...plants, ...more }, one, fix, runs, run]).problems;
  assert.deepEqual(problems({ unproven: [] }), ['no plant that only D3 reported']);
  assert.deepEqual(problems({ unproven: ['D3', 'C1'] }), []);
  // Somebody asked for a few plants only.
  assert.deepEqual(problems({ unproven: [], every: false }), []);
});

test('a shape that is counted apart is a problem once no run shows it', () => {
  const problems = (count, broken, loops = []) => report([plants, one, fix, { ...runs, count, apart: ['late'] },
    ...Array.from({ length: count }, () => ({ ...run, broken })), ...loops]).problems;
  const late = { rule: 'C3', step: 1, text: 'late' };
  assert.deepEqual(problems(150, [{ ...late, kind: 'late', apart: true }]), []);
  assert.match(problems(150, [late])[0], /^late is counted apart, yet none of 150 runs shows it/);
  assert.match(problems(150, [{ ...late, kind: 'other', apart: true }])[0], /^late is counted apart/);
  // Too few to tell.
  assert.deepEqual(problems(149, []), []);
  // The loops do too little to show it, so they don't count.
  assert.deepEqual(problems(149, [], [{ ...run, loop: 'back', broken: [] }, { ...run, loop: 'burst', broken: [] }]), []);
});

test('a plant that waits for its code is a problem once its bug is no longer seen', () => {
  const absent = {
    type: 'absent', name: 'one', says: 'later', rules: ['C1'], until: ['D3', 'told$'],
  };
  const problems = (count, text) => report([{ ...plants, unproven: ['C1', 'D3'] }, absent, fix, { ...runs, count },
    ...Array.from({ length: count }, () => ({ ...run, broken: [{ rule: 'D3', step: 1, text }] }))]).problems;
  assert.deepEqual(problems(20, 'never told'), []);
  assert.match(problems(20, 'told twice')[0], /^one is not planted, yet D3 .* under another name/);
  assert.deepEqual(problems(5, 'told twice'), []);
});

test('the command reads the results of every part, and fails when there is a problem', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-report-'));
  t.after(() => fs.rmSync(folder, { recursive: true }));
  const put = (part, lines) => {
    fs.mkdirSync(path.join(folder, part), { recursive: true });
    fs.writeFileSync(path.join(folder, part, 'results.ndjson'), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  };
  const command = () => {
    const { GITHUB_STEP_SUMMARY, ...env } = process.env;
    return spawnSync(process.execPath, [path.join(__dirname, '..', 'ci-report.js'), folder], { env, encoding: 'utf8' });
  };
  put('plants-1/deep', [plants, one, fix]);
  put('seeds', [runs, run]);
  const good = command();
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, report([plants, one, fix, runs, run]).page);
  put('plants-1/deep', [plants, { ...one, ok: false }, fix]);
  assert.equal(command().status, 1);
});

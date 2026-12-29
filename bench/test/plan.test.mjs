import assert from 'node:assert/strict';
import test from 'node:test';
import { mayStart, spendArtifact } from '../lib/budget.mjs';
import { findRun, orderOf, pickRuns, planStep, STEP_NAMES } from '../lib/plan.mjs';
import { rowOf, toCsv } from '../lib/rows.mjs';
import { makeKeys, seal, unseal } from '../lib/seal.mjs';

const TASKS = { seed: 'a', counted: Array.from({ length: 40 }, (_, i) => `task-${i + 1}`), pilot: ['p1', 'p2', 'p3', 'p4', 'p5'], repeated: 'p2' };

test('each step has the planned number of runs, and each arm gets both tool orders equally', () => {
  const sizes = Object.fromEntries(STEP_NAMES.map((step) => [step, planStep(step, TASKS).length]));
  assert.deepEqual(sizes, { pilot: 31, 1: 120, '1-extra': 60, 2: 200, '2-of-6': 300, 3: 480, 4: 120 });
  for (const step of STEP_NAMES.filter((name) => name !== 'pilot')) {
    const seen = {};
    for (const run of planStep(step, TASKS)) {
      const key = `${run.task} ${run.arm}`;
      seen[key] ??= {};
      seen[key][orderOf(run)] = (seen[key][orderOf(run)] ?? 0) + 1;
    }
    for (const orders of Object.values(seen)) {
      assert.equal(Object.keys(orders).length, 2);
      assert.equal(...Object.values(orders));
    }
  }
});

test('the pilot runs every cell once, and one task four times in two arms', () => {
  const cells = planStep('pilot', TASKS).map((r) => `${r.task} ${r.arm} ${r.n}`);
  assert.equal(new Set(cells).size, 31);
  assert.equal(cells.filter((c) => c.startsWith('p2 commonly')).length, 4);
  assert.equal(cells.filter((c) => c.startsWith('p2 git_script')).length, 4);
});

test('the same seed gives the same plan, another seed another one, and numbers follow no arm', () => {
  const plan = planStep(1, TASKS);
  assert.deepEqual(planStep(1, TASKS), plan);
  assert.notDeepEqual(planStep(1, { ...TASKS, seed: 'b' }), plan);
  const firstHalf = plan.slice(0, 60).filter((r) => r.arm === 'commonly').length;
  assert.ok(firstHalf > 15 && firstHalf < 45);
});

test('a lost run is repeated as the same run under a new id', () => {
  const planned = findRun('1-017', TASKS);
  assert.deepEqual(findRun('1-017-r1', TASKS), { ...planned, run: '1-017-r1', replaces: '1-017' });
  assert.equal(findRun('1-017-r2', TASKS).replaces, '1-017-r1');
  assert.throws(() => findRun('1-121', TASKS), /no run/);
  assert.deepEqual(pickRuns('1', '1-003..1-005, 1-017-r1', TASKS), ['1-003', '1-004', '1-005', '1-017-r1']);
  assert.throws(() => pickRuns('1', '1-005..1-003', TASKS), /not a range/);
});

const record = (more = {}) => ({
  ...findRun('1-017', TASKS), agents: [{ restart_limit_reached: 1 }, { restart_limit_reached: 0 }], restarts: 2, cap_usd: 25, minutes: 42.5, usd: 3, usd_max: 3, cap_reached: false, lost: null, result: { pass: true }, ...more,
});

test('a run becomes one line, and what nobody knows stays empty', () => {
  const [head, line] = toCsv([rowOf(record())]).split('\n');
  assert.equal(head, 'run,task,step,arm,order,extra,minutes,correct,regraded,own_broken,usd,usd_max,restarts,limit_reached,capped,cap_usd,lost,replaces');
  assert.match(line, /^1-017,task-\d+,1,\w+,(claude-codex|codex-claude),,42\.5,1,,,3,3,2,1,,25,,$/);
  const usd = (known, most) => { const row = rowOf(record({ usd: known, usd_max: most })); return [row.usd, row.usd_max]; };
  assert.deepEqual(usd(0, 5), ['', 5]);
  assert.deepEqual(usd(0, 0), [0, 0]);
  assert.deepEqual(usd(null, null), ['', '']);
});

test('a second grade and tests that never compiled are marked, and only in a Go task', () => {
  const marks = (result) => { const row = rowOf(record({ result })); return [row.correct, row.regraded, row.own_broken]; };
  assert.deepEqual(marks({ pass: true, own_tests_compile: true, regraded: { removed: [], put_back: [], first: { pass: false } } }), [1, 1, '']);
  assert.deepEqual(marks({ pass: false, own_tests_compile: false, regraded: null }), [0, '', 1]);
  assert.deepEqual(marks({ pass: false, why: 'time_limit' }), [0, '', '']);
});

test('a lost run keeps its line without a result, and a broken runner or grader gives none', () => {
  const row = rowOf(record({ lost: 'model_service_error' }));
  for (const key of ['minutes', 'correct', 'regraded', 'own_broken', 'usd', 'usd_max', 'capped']) assert.equal(row[key], '');
  assert.deepEqual([row.lost, row.cap_usd], ['model_service_error', 25]);
  assert.throws(() => rowOf(record({ error: 'docker went away' })), /broke in the runner/);
  assert.throws(() => rowOf(record({ result: { pass: null } })), /grader broke/);
  assert.throws(() => rowOf(record({ cap_usd: null })), /no dollar cap/);
});

test('what is sealed opens with the private key only, and not after a change', () => {
  const mine = makeKeys();
  const sealed = seal(mine.publicKey, Buffer.from('who won'));
  assert.equal(unseal(mine.privateKey, sealed).toString(), 'who won');
  assert.ok(!sealed.includes('who won'));
  assert.throws(() => unseal(makeKeys().privateKey, sealed));
  sealed[sealed.length - 1] ^= 1;
  assert.throws(() => unseal(mine.privateKey, sealed));
});

test('a batch counts finished runs at their dollars and everything else at the full cap', () => {
  const batch = { run: 'd', runCapUsd: 10, jobs: ['a', 'b', 'c', 'd', 'e'].map((run) => ({ run, started: run !== 'e' })), artifacts: [spendArtifact('a', 1.234), 'run-a'] };
  // a spent 1.24, b, c and d can each still spend 10, and e hasn't started.
  assert.deepEqual(mayStart({ ...batch, batchCapUsd: 31.24 }), { ok: true, usd: 31.24 });
  assert.equal(mayStart({ ...batch, batchCapUsd: 31.23 }).ok, false);
  // A job may not see itself in GitHub's list yet.
  assert.equal(mayStart({ ...batch, jobs: [], artifacts: [], batchCapUsd: 9.99 }).ok, false);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crashedRuns, readResults, sealFolder, takeSecret } from '../lib/batch.mjs';
import { packTasks, unpackTasks } from '../lib/bundle.mjs';
import { findRun } from '../lib/plan.mjs';
import { makeKeys } from '../lib/seal.mjs';
import { goodTask } from './good-task.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'bench-batch-'));

function taskFiles(folder, tasks) {
  return tasks.map((task, i) => { const file = join(folder, `${i}.json`); writeFileSync(file, JSON.stringify({ ...goodTask(), ...task })); return file; });
}

test('the packed tasks hold what a run needs and nothing about who should win', () => {
  const files = taskFiles(temp(), [{ id: 'one', band: 'counted' }, { id: 'two', band: 'counted' }, { id: 'warm-up', band: 'pilot' }]);
  const text = packTasks({ files, counted: ['two', 'one'], repeated: 'warm-up' });
  const packed = unpackTasks(text);
  assert.deepEqual(packed.counted, ['two', 'one']);
  assert.deepEqual(packed.pilot, ['warm-up']);
  assert.equal(packed.tasks.one.test_cmd, goodTask().test_cmd);
  assert.deepEqual(packed.tasks.one.requests, goodTask().requests);
  for (const key of ['expected_winner', 'why', 'parts']) assert.ok(!(key in packed.tasks.one), key);
  assert.throws(() => packTasks({ files, counted: ['one'], repeated: 'warm-up' }), /not the same/);
  assert.throws(() => packTasks({ files, counted: ['one', 'two'], repeated: 'one' }), /not a pilot task/);
});

test('a secret is gone from the environment once it is read', () => {
  process.env.BENCH_TEST_SECRET = 'x';
  assert.equal(takeSecret('BENCH_TEST_SECRET'), 'x');
  assert.ok(!('BENCH_TEST_SECRET' in process.env));
  assert.throws(() => takeSecret('BENCH_TEST_SECRET'), /not set/);
});

test('sealed runs and machines that went away become rows, and other failed jobs do not', () => {
  const tasks = { seed: 's', counted: Array.from({ length: 40 }, (_, i) => `t${i + 1}`), pilot: ['p'], repeated: 'p' };
  const { publicKey, privateKey } = makeKeys();
  const folder = temp();
  const results = temp();
  mkdirSync(join(folder, 'work'));
  writeFileSync(join(folder, 'work', 'record.json'), JSON.stringify({ ...findRun('1-002', tasks), agents: [], restarts: 0, minutes: 180, usd: 1, usd_max: 1, lost: null, result: { pass: false } }));
  sealFolder(folder, '1-002', publicKey);
  mkdirSync(join(results, 'sealed-1-002'));
  writeFileSync(join(results, 'sealed-1-002', '1-002.sealed'), readFileSync(join(folder, '1-002.sealed')));
  writeFileSync(join(results, 'batch-7.json'), JSON.stringify([
    { run: '1-001', messages: ['The hosted runner lost communication with the server.'] },
    { run: '1-002', messages: ['The runner has received a shutdown signal.'] },
    { run: '1-003', messages: ['Process completed with exit code 1.'] },
  ]));
  const rows = readResults(results, privateKey, tasks);
  assert.deepEqual(rows.map((row) => [row.run, row.lost, row.minutes]), [['1-001', 'host_crash', ''], ['1-002', '', 180]]);
});

test('only a machine that went away counts as a crash', () => {
  assert.deepEqual(crashedRuns([{ run: 'a', messages: ['The operation was canceled.'] }], []), []);
});

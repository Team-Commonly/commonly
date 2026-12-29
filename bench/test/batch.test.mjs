import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { proveCounted, readGradings, readResults, sealFolder, takeSecret } from '../lib/batch.mjs';
import { packTasks, unpackTasks } from '../lib/bundle.mjs';
import { findRun } from '../lib/plan.mjs';
import { makeKeys } from '../lib/seal.mjs';
import { goodTask } from './good-task.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'bench-batch-'));

function taskFiles(folder, tasks) {
  return tasks.map((task, i) => { const file = join(folder, `${i}.json`); writeFileSync(file, JSON.stringify({ ...goodTask(), ...task })); return file; });
}

test('the packed tasks hold what a run needs and nothing about who should win', () => {
  const files = taskFiles(temp(), [{ id: 'one', band: 'counted' }, { id: 'two', band: 'counted' }, { id: 'warm-up', band: 'pilot' }, { id: 'extra', band: 'spare' }]);
  const grading = { left_out: ['a test'], limit_s: 600 };
  const text = packTasks({ files, counted: ['two', 'one'], repeated: 'warm-up', gradings: { two: grading } });
  const packed = unpackTasks(text);
  assert.deepEqual(packed.counted, ['two', 'one']);
  assert.deepEqual([packed.pilot, packed.spare], [['warm-up'], ['extra']]);
  assert.deepEqual([packed.tasks.two.grading, packed.tasks.one.grading], [grading, null]);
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
  writeFileSync(join(folder, 'work', 'record.json'), JSON.stringify({ ...findRun('1-002', tasks), agents: [], restarts: 0, cap_usd: 25, minutes: 180, usd: 1, usd_max: 1, lost: null, result: { pass: false } }));
  sealFolder(folder, '1-002', publicKey);
  mkdirSync(join(results, 'sealed-1-002'));
  writeFileSync(join(results, 'sealed-1-002', '1-002.sealed'), readFileSync(join(folder, '1-002.sealed')));
  writeFileSync(join(results, 'batch-7.json'), JSON.stringify([
    { run: '1-001', messages: ['The hosted runner lost communication with the server.'] },
    { run: '1-002', messages: ['The runner has received a shutdown signal.'] },
    { run: '1-003', messages: ['Process completed with exit code 1.'] },
  ]));
  const rows = readResults(results, privateKey, tasks);
  assert.deepEqual(rows.map((row) => [row.run, row.lost, row.minutes, row.cap_usd]), [['1-001', 'host_crash', '', 25], ['1-002', '', 180, 25]]);
});

test('the last check of a task counts, whether it was sealed or not', () => {
  const { publicKey, privateKey } = makeKeys();
  const results = temp();
  const check = (name, at, ok, sealed) => {
    const folder = temp();
    mkdirSync(join(folder, 'work'));
    writeFileSync(join(folder, 'work', 'verify.json'), JSON.stringify({ task: name, checked_at: at, ok }));
    if (sealed) sealFolder(folder, 'task-7', publicKey);
    mkdirSync(join(results, at));
    writeFileSync(join(results, at, sealed ? 'task-7.sealed' : 'verify.json'), readFileSync(join(folder, sealed ? 'task-7.sealed' : join('work', 'verify.json'))));
  };
  check('one', '2026-12-29T02', false, true);
  check('one', '2026-12-29T01', true, true);
  check('warm-up', '2026-12-28T09', true, false);
  assert.deepEqual(readGradings(results, privateKey).map((found) => [found.task, found.ok]), [['warm-up', true], ['one', false]]);
});

test('a check that breaks tells the public log only the number', async () => {
  const [counted, extra, pilot] = [{ id: 'one', band: 'counted' }, { id: 'extra', band: 'spare' }, { id: 'warm-up', band: 'pilot' }];
  // No such repository, so it breaks before Docker is needed.
  const source = { ...goodTask().source, kind: 'own', repo: null, commit: null };
  const files = taskFiles(temp(), [{ ...counted, source }, { ...extra, source }, { ...pilot, source }]);
  process.env.BENCH_TASKS = packTasks({ files, counted: ['one'], repeated: 'warm-up' });
  const lines = [];
  assert.equal(await proveCounted(2, temp(), { log: (line) => lines.push(line) }), false);
  assert.deepEqual(lines, ['task 2: NOT proved, 0 tests left out']);
});

test('a file nobody may read does not keep the result from being sealed', { skip: process.getuid() === 0 }, () => {
  const { publicKey, privateKey } = makeKeys();
  const folder = temp();
  mkdirSync(join(folder, 'work'));
  writeFileSync(join(folder, 'work', 'verify.json'), JSON.stringify({ task: 'one', checked_at: 'now', ok: true }));
  writeFileSync(join(folder, 'work', 'locked'), 'x', { mode: 0 });
  const { CI } = process.env;
  delete process.env.CI;
  try {
    assert.equal(sealFolder(folder, 'task-7', publicKey), false);
    chmodSync(join(folder, 'work', 'locked'), 0o600);
    assert.equal(sealFolder(folder, 'task-7', publicKey), true);
  } finally {
    if (CI) process.env.CI = CI;
  }
  // Both parts lie side by side now, and the check is read once.
  assert.deepEqual(readGradings(folder, privateKey).map((found) => found.task), ['one']);
});

test('a command that holds the packed tasks never says why it stopped', () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
  const secret = Buffer.from('{"tasks": the private list').toString('base64');
  for (const args of [['prove', '1', temp()], ['plan', '1', ''], ['live', '1-001', temp()]]) {
    const { status, stdout, stderr } = spawnSync('node', [cli, ...args], { encoding: 'utf8', env: { ...process.env, BENCH_TASKS: secret } });
    assert.equal(status, 1, args[0]);
    assert.match(stdout, new RegExp(`^${args[0]} stopped: \\w+\n$`));
    assert.equal(stderr, '');
  }
});

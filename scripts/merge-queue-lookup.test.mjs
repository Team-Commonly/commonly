// After a merge, .github/workflows/tests.yml leaves out the suites the merge
// queue passed on that commit. A wrong "true" from that lookup would skip a
// suite without anything going red, so this runs the step's own script against
// a stand-in for `gh`, and then checks what each job does with the answer.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const yml = readFileSync(join(ROOT, '.github/workflows/tests.yml'), 'utf8');
const tmp = mkdtempSync(join(tmpdir(), 'merge-queue-lookup-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function stepScript(name) {
  const [, rest] = yml.split(`      - name: ${name}\n`);
  assert.ok(rest, `step "${name}" not found in tests.yml`);
  const run = rest.split(/^ {6}- /m)[0].match(/^ {8}run: \|\n((?: {10}.*\n|\n)+)/m);
  assert.ok(run, `step "${name}" has no script`);
  assert.doesNotMatch(run[1], /\$\{\{/, 'an expression in the script would not be expanded here');
  return run[1].replace(/^ {10}/gm, '');
}

// GitHub runs a step with the first set of options when it names no shell, and
// with the second when it says `shell: bash`. The answer must not depend on it.
const SHELLS = [['-e'], ['--noprofile', '--norc', '-eo', 'pipefail']];
function runScript(script, options, env) {
  const file = join(tmp, 'step.sh');
  writeFileSync(file, script);
  return spawnSync('bash', [...options, file], { encoding: 'utf8', env: { ...process.env, ...env } });
}

// Answers the two calls from $API. It applies the query and the --jq filter as
// GitHub and gh do, and prints the error body on a failed call, also as gh does.
writeFileSync(join(tmp, 'gh'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const api = JSON.parse(process.env.API);
const url = new URL(process.argv[3], 'https://api.invalid');
const query = Object.fromEntries(url.searchParams);
const page = (all) => all.slice(0, Number(query.per_page));
const jobsOf = url.pathname.match(/^\\/repos\\/o\\/r\\/actions\\/runs\\/(\\d+)\\/jobs$/);
let call, body;
if (url.pathname === '/repos/o/r/actions/workflows/tests.yml/runs') {
  call = 'runs';
  body = { workflow_runs: page(api.runs.filter((run) =>
    [['head_sha', run.head_sha], ['event', run.event], ['status', run.conclusion]]
      .every(([name, value]) => !(name in query) || query[name] === value))) };
} else if (jobsOf) {
  call = 'jobs';
  body = { jobs: page(api.runs.find((run) => run.id === Number(jobsOf[1])).jobs) };
}
if (!call || api.fails === call) { console.log('{"message":"Server Error"}'); process.exit(1); }
let text = JSON.stringify(body);
if (api.malformed === call) text = text.slice(0, -4);
if (api.garbled === call) { console.log(text.slice(0, -4)); process.exit(0); }
const jq = spawnSync('jq', ['-rc', process.argv[process.argv.indexOf('--jq') + 1]], { input: text, encoding: 'utf8' });
process.stdout.write(jq.stdout);
process.exit(jq.status);
`, { mode: 0o755 });

const PASSED = {
  'Changed packages': 'success',
  'Backend tests (1/3)': 'success',
  'Backend tests (2/3)': 'success',
  'Backend tests (3/3)': 'success',
  'Backend typecheck and lint': 'success',
  'Frontend tests': 'success',
  'Service Tests (Tier 1 — real DBs)': 'skipped',
  'Chart Lint (Tier 1.5)': 'success',
};
const jobs = (changes = {}) => Object.entries({ ...PASSED, ...changes })
  .filter(([, conclusion]) => conclusion)
  .map(([name, conclusion]) => ({ name, conclusion }));
const queueRun = (changes) => ({ id: 7, head_sha: 'abc', event: 'merge_group', conclusion: 'success', jobs: jobs(changes) });

const lookup = stepScript('Which suites the merge queue passed on this commit');
function expectQueued(api, expected) {
  for (const options of SHELLS) {
    const output = join(tmp, 'output');
    writeFileSync(output, '');
    const result = runScript(lookup, options, {
      PATH: `${tmp}:${process.env.PATH}`, API: JSON.stringify(api), GITHUB_OUTPUT: output, REPO: 'o/r', SHA: 'abc',
    });
    // A lookup that fails the step would fail the required check on main.
    assert.equal(result.status, 0, result.stderr);
    const lines = Object.entries(expected).map(([suite, passed]) => `${suite}=${passed}\n`);
    assert.equal(readFileSync(output, 'utf8'), lines.join(''));
  }
}
const ALL = { backend: true, frontend: true, chart: true };
const NONE = { backend: false, frontend: false, chart: false };

test('a suite counts as passed when all its jobs succeeded', () => {
  expectQueued({ runs: [queueRun()] }, ALL);
});

test('one job that did not succeed means its suite, and only that one, did not pass', () => {
  for (const [name, conclusion, suite] of [
    ['Backend tests (1/3)', 'failure', 'backend'],
    ['Backend tests (2/3)', 'cancelled', 'backend'],
    ['Backend tests (3/3)', 'skipped', 'backend'],
    ['Frontend tests', 'failure', 'frontend'],
    ['Chart Lint (Tier 1.5)', 'cancelled', 'chart'],
  ]) expectQueued({ runs: [queueRun({ [name]: conclusion })] }, { ...ALL, [suite]: false });
});

test('a suite with no job listed did not pass', () => {
  const none = { 'Backend tests (1/3)': null, 'Backend tests (2/3)': null, 'Backend tests (3/3)': null };
  expectQueued({ runs: [queueRun(none)] }, { ...ALL, backend: false });
  expectQueued({ runs: [{ ...queueRun(), jobs: [] }] }, NONE);
});

test('only a successful merge queue run on this commit counts', () => {
  expectQueued({ runs: [] }, NONE);
  for (const other of [{ conclusion: 'failure' }, { event: 'push' }, { head_sha: 'def' }]) {
    expectQueued({ runs: [{ ...queueRun(), ...other }] }, NONE);
  }
});

test('an API call that fails or returns broken JSON counts as not passed', () => {
  for (const call of ['runs', 'jobs']) {
    for (const how of ['fails', 'malformed', 'garbled']) expectQueued({ runs: [queueRun()], [how]: call }, NONE);
  }
});

// The jobs of tests.yml, with the keys that decide whether each one runs.
const JOBS = Object.fromEntries(yml.split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:\n)/m)
  .filter((text) => /^ {2}[\w-]+:\n/.test(text))
  .map((text) => [text.match(/^ {2}([\w-]+):/)[1], {
    name: text.match(/^ {4}name: (.+)$/m)[1],
    condition: text.match(/^ {4}if: (?:\$\{\{ )?(.+?)(?: \}\})?$/m)?.[1] ?? 'true',
    text,
  }]));
const SUITES = { backend: 'backend-tests', frontend: 'frontend-tests', chart: 'chart-lint' };

test("each name the lookup searches for belongs to that suite's job alone", () => {
  const prefixes = [...lookup.matchAll(/"(\w+):([^"]+)"/g)];
  assert.deepEqual(prefixes.map(([, suite]) => suite), Object.keys(SUITES));
  for (const [, suite, prefix] of prefixes) {
    assert.deepEqual(Object.keys(JOBS).filter((id) => JOBS[id].name.startsWith(prefix)), [SUITES[suite]]);
  }
});

// The expressions are plain && || ! == comparisons, so they evaluate as
// JavaScript once the names are bound.
function skippedJobs(event, queued) {
  const outputs = {};
  for (const [, key, step, name] of JOBS.changes.text.matchAll(/^ {6}(\w+): \$\{\{ steps\.(\w+)\.outputs\.(\w+) \}\}$/gm)) {
    outputs[key] = String({ filter: {}, queue: queued }[step][name] ?? '');
  }
  return Object.keys(JOBS).filter((id) => !Function('github', 'needs', 'cancelled', 'always', `return ${JOBS[id].condition}`)(
    { event_name: event }, { changes: { outputs } }, () => false, () => true,
  ));
}

test('after a merge, a passed suite skips its own job and no other', () => {
  assert.deepEqual(skippedJobs('push', NONE), []);
  assert.deepEqual(skippedJobs('push', {}), []);
  for (const [suite, job] of Object.entries(SUITES)) {
    assert.deepEqual(skippedJobs('push', { ...NONE, [suite]: true }), [job]);
  }
  assert.deepEqual(skippedJobs('push', ALL), Object.values(SUITES));
  // The nightly run is the one that never leaves a suite out.
  assert.deepEqual(skippedJobs('schedule', ALL), []);
});

test('the required check accepts a skipped suite and nothing worse', () => {
  const gate = stepScript('Verify every check passed');
  const legs = JOBS['test-gate'].text.match(/^ {4}needs: \[(.+)\]$/m)[1].split(', ');
  const passes = (results) => SHELLS.map((options) => runScript(gate, options, {
    NEEDS_JSON: JSON.stringify(Object.fromEntries(legs.map((leg) => [leg, { result: results[leg] ?? 'success' }]))),
  }).status === 0);
  assert.deepEqual(passes(Object.fromEntries(Object.values(SUITES).map((job) => [job, 'skipped']))), [true, true]);
  for (const leg of legs) {
    for (const result of ['failure', 'cancelled']) assert.deepEqual(passes({ [leg]: result }), [false, false], `${leg} ${result}`);
  }
  // Without the lookup's own job nobody knows what was left out, or why.
  assert.deepEqual(passes({ changes: 'skipped' }), [false, false]);
});

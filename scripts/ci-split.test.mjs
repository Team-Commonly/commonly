// On a PR the backend's test files are split over two jobs of
// .github/workflows/tests.yml: `service-test` runs the service folders against
// real databases, and `backend-tests` runs everything else. A file in neither
// set would stop running without anything going red, so this reads both patterns
// from where CI reads them and checks every test file against them.
//
// It also checks that a newer push to a PR cancels the older run of every
// workflow, so a new workflow can't leave that out unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const yml = read('.github', 'workflows', 'tests.yml');

function job(name) {
  const [, body] = yml.split(new RegExp(`^  ${name}:\\n`, 'm'));
  assert.ok(body, `job ${name} not found in tests.yml`);
  return body.split(/^  [\w-]+:\n/m)[0];
}

function pattern(text, from) {
  const found = [...text.matchAll(/--testPathPattern=(['"])(.+?)\1/g)];
  assert.equal(found.length, 1, `expected one --testPathPattern in ${from}`);
  return new RegExp(found[0][2]);
}

function testFiles(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return ['node_modules', 'dist', 'coverage'].includes(entry.name) ? [] : testFiles(path);
    return /\.(test|spec)\.[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

const service = pattern(read('scripts', 'run-service-tests.sh'), 'run-service-tests.sh');
const rest = pattern(job('backend-tests'), 'backend-tests');

test('every backend test file runs in exactly one of the two jobs on a PR', () => {
  const files = testFiles('backend');
  assert.ok(files.length > 1000, `only ${files.length} test files found`);
  // Jest matches the pattern against the absolute path.
  const wrong = files.map((file) => `/repo/${file}`).filter((file) => service.test(file) === rest.test(file));
  assert.deepEqual(wrong, []);
  assert.ok(files.some((file) => service.test(`/repo/${file}`)));
});

test('no backend test file relies on jest to check its types', () => {
  // Jest doesn't check types, and `npm run tsc:check` leaves the tests out. A
  // TypeScript test without this line would look checked and not be.
  const files = testFiles('backend').filter((file) => /\.tsx?$/.test(file));
  assert.ok(files.length > 0);
  assert.deepEqual(files.filter((file) => !/^\/\/ @ts-nocheck/m.test(read(file))), []);
});

test('the smaller set is used on a pull_request and nowhere else', () => {
  const lines = job('backend-tests').split('\n').filter((line) => line.includes('--testPathPattern'));
  assert.deepEqual(lines.map((line) => line.trim().split(' ')[0]), ['pull_request)']);
});

test('on a PR both jobs run under the same condition', () => {
  const onPr = (name) => {
    const condition = job(name).match(/^ {4}if: \$\{\{ (.+) \}\}$/m);
    assert.ok(condition, `${name} has no condition`);
    return condition[1];
  };
  // The two expressions are plain && || ! == comparisons, so they evaluate as
  // JavaScript once the names are bound.
  const run = (expression, event, backend, queued) => Function('github', 'needs', 'cancelled', `return ${expression}`)(
    { event_name: event },
    { changes: { outputs: { backend, backend_queued: queued } } },
    () => false,
  );
  for (const backend of ['true', 'false']) {
    assert.equal(run(onPr('backend-tests'), 'pull_request', backend, ''), backend === 'true');
    assert.equal(run(onPr('service-test'), 'pull_request', backend, ''), backend === 'true');
  }
  // After a merge the service tests always run, because a deploy waits for
  // them. The backend tests run unless the queue passed them on that commit.
  assert.equal(run(onPr('service-test'), 'push', 'false', 'true'), true);
  assert.equal(run(onPr('backend-tests'), 'push', 'false', 'true'), false);
  for (const unknown of ['false', '']) assert.equal(run(onPr('backend-tests'), 'push', 'false', unknown), true);
  assert.equal(run(onPr('backend-tests'), 'schedule', 'false', ''), true);
  assert.equal(run(onPr('backend-tests'), 'merge_group', 'true', ''), true);
});

// These say in their own file why an older run isn't cancelled.
const KEEPS_OLD_RUNS = ['coderabbit-threads.yml', 'smoke-test.yml'];

test('a newer push to a PR cancels the older run of every workflow', () => {
  const missing = readdirSync(join(ROOT, '.github', 'workflows'))
    .filter((file) => /\.ya?ml$/.test(file) && !KEEPS_OLD_RUNS.includes(file))
    .filter((file) => {
      const text = read('.github', 'workflows', file);
      return /^ {2}pull_request:/m.test(text) && !/^concurrency:\n(?: .*\n)*? {2}cancel-in-progress: (true|\$\{\{ github\.event_name == 'pull_request' \}\})$/m.test(text);
    });
  assert.deepEqual(missing, []);
});

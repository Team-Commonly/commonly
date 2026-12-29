// scripts/run-service-tests.sh runs the service tests as several processes in
// the background, where a lost exit code turns a red group green, and a shared
// database lets the groups delete each other's rows. This runs the script with
// stand-ins for `createdb` and `npx`, so it needs no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'run-service-tests.sh');

function run({ failing = [], createdbFails = false } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'run-service-tests-'));
  try {
    const command = (name, body) => writeFileSync(join(tmp, name), `#!/usr/bin/env bash\n${body}`, { mode: 0o755 });
    writeFileSync(join(tmp, 'created'), '');
    command('createdb', `${createdbFails ? 'exit 1' : `echo "\${@: -1}" >> "${tmp}/created"`}\n`);
    command('npx', `
for arg in "$@"; do case "$arg" in --shard=*) shard="\${arg#--shard=}" ;; esac; done
group="\${shard%/*}"
echo "$shard $PG_DATABASE $MONGO_URI" > "${tmp}/group-$group"
echo "Tests: from group $group"
case " ${failing.join(' ')} " in *" $group "*) echo "FAIL suite-$group"; exit 1 ;; esac
`);
    const { status, stdout } = spawnSync('bash', [SCRIPT, '3'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${tmp}:${process.env.PATH}`,
        TMPDIR: tmp,
        MONGO_URI: 'mongodb://db.invalid/tests',
        PG_HOST: 'db.invalid',
        PG_PORT: '5432',
        PG_USER: 'tester',
        PG_DATABASE: 'tests',
      },
    });
    const read = (file) => readFileSync(join(tmp, file), 'utf8').trim();
    return {
      status,
      stdout,
      created: read('created').split('\n'),
      groups: createdbFails ? [] : [1, 2, 3].map((group) => read(`group-${group}`)),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('every group gets one shard and its own two databases', () => {
  const { status, created, groups } = run();
  assert.equal(status, 0);
  assert.deepEqual(created, ['tests-1', 'tests-2', 'tests-3']);
  assert.deepEqual(groups, [1, 2, 3].map((n) => `${n}/3 tests-${n} mongodb://db.invalid/tests-${n}`));
});

for (const failing of [[1], [2], [3], [1, 3]]) {
  test(`the script fails and names the group when one fails: ${failing.join(' and ')} of 3`, () => {
    const { status, stdout } = run({ failing });
    assert.notEqual(status, 0);
    const named = [...stdout.matchAll(/^::error::Service tests, group (\d) of 3 failed\nFAIL suite-(\d)$/gm)];
    assert.deepEqual(named.map(([, group, suite]) => [Number(group), Number(suite)]), failing.map((n) => [n, n]));
    // The groups after a failed one still report.
    for (const n of [1, 2, 3]) assert.match(stdout, new RegExp(`^group ${n} of 3:\\nTests: from group ${n}$`, 'm'));
  });
}

test('the script fails when a database cannot be created', () => {
  assert.notEqual(run({ createdbFails: true }).status, 0);
});

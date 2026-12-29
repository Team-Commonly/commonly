// Grades a merged change with the upstream project's own grader, in a container
// no agent ever sees. One grader per dataset, both with the same three calls:
//
//   prepare()            gets what grading needs, before a run costs anything
//   reference()          the change upstream accepts
//   grade(patch, name)   what the hidden tests say about a change
//
// A grade is {pass, why, seconds, whole, owner_1, owner_2}. `why` is null when
// the tests ran. Otherwise it is apply_failed or timeout, which fail the change,
// or crashed, where the grader itself broke and `pass` is null: nobody knows.
//
// In a Go task the grade also has own_tests_compile, and regraded. That is null
// or, when the rule in go-clash.mjs applied, what was taken out and the first
// grade.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownTestsCompile, withoutClashingTests } from './go-clash.mjs';
import { must, sh, tail } from './sh.mjs';

const GRADE_DIR = fileURLToPath(new URL('../grade', import.meta.url));
const PARALLACT_SHIM = join(GRADE_DIR, 'parallact.py');
const GRADE_TIMEOUT_S = 1800;

const count = (tests) => ({ passed: tests.filter((t) => t.passed).length, total: tests.length });

// An owner's check names tests by prefix: a whole id, or the file they sit in.
export function pickTests(tests, prefixes) {
  if (prefixes === null) return null;
  for (const prefix of prefixes) if (!tests.some((t) => t.id.startsWith(prefix))) throw new Error(`no graded test starts with ${prefix}`);
  return count(tests.filter((t) => prefixes.some((prefix) => t.id.startsWith(prefix))));
}

function sameAsUpstream(task, image, base) {
  if (image !== task.image) throw new Error(`${task.id}: upstream's image is ${image}, not ${task.image}`);
  // Upstream shortens some ids. Ours are always whole.
  if (!base || base.length < 7 || !task.base_commit.startsWith(base)) throw new Error(`${task.id}: upstream's base commit is ${base}, not ${task.base_commit}`);
}

function harborGrader(task, upstream, work) {
  const toml = readFileSync(join(upstream.task, 'task.toml'), 'utf8');
  const field = (name) => toml.match(new RegExp(`^${name} = "(.*)"`, 'm'))?.[1];
  sameAsUpstream(task, field('docker_image'), field('base_commit_hash'));
  const image = `bench-verifier-${task.id}`;
  const isGo = /^diff --git .+\.go$/m.test(readFileSync(join(upstream.task, 'tests', 'test.patch'), 'utf8'));
  // Hidden tests may sit behind a build tag of their own.
  const tags = [...new Set([...readFileSync(join(upstream.task, 'tests', 'test.sh'), 'utf8').matchAll(/-tags[= ]"?([\w,]+)/g)].map(([, tag]) => tag))];

  const reference = () => must('docker', ['run', '--rm', '--network', 'none', '-e', `BASE=${task.base_commit}`,
    '-v', `${join(upstream.task, 'solution')}:/solution:ro`, '--entrypoint', 'bash', task.image, '-c',
    'bash /solution/solve.sh >&2 && cd /app && git config --global --add safe.directory /app && git diff --binary --no-renames "$BASE" HEAD'], { timeoutMs: 600_000 });

  // Runs a command in upstream's verifier image, with the change in place.
  async function inVerifier(patch, name, command, mounts = []) {
    const out = join(work, `grade-${name}`);
    mkdirSync(join(out, 'artifacts'), { recursive: true });
    mkdirSync(join(out, 'verifier'), { recursive: true });
    writeFileSync(join(out, 'artifacts', 'model.patch'), patch);
    const box = `bench-grade-${process.pid}-${name}`;
    const run = await sh('docker', ['run', '--rm', '--name', box, '--network', 'none', '--cpus', '2', '--memory', '8g',
      '-v', `${join(out, 'artifacts')}:/logs/artifacts`, '-v', `${join(out, 'verifier')}:/logs/verifier`, ...mounts.flatMap((mount) => ['-v', mount]),
      '--entrypoint', 'bash', image, '-c', command], { timeoutMs: GRADE_TIMEOUT_S * 1000 });
    if (run.timedOut) await sh('docker', ['rm', '-f', box]);
    writeFileSync(join(out, 'log.txt'), run.out + run.err);
    return { out, run };
  }

  async function runTests(patch, name) {
    const { out, run } = await inVerifier(patch, name, '/tests/test.sh; chmod -R a+rwX /logs');
    const base = { seconds: Math.round(run.ms / 1000), whole: null, owner_1: null, owner_2: null };
    if (run.timedOut) return { pass: false, why: 'timeout', ...base };
    const rewardFile = join(out, 'verifier', 'reward.json');
    if (!existsSync(rewardFile)) return { pass: null, why: 'crashed', ...base, detail: tail(run.out + run.err) };
    const reward = JSON.parse(readFileSync(rewardFile, 'utf8'));
    if (reward.apply_failed) return { pass: false, why: 'apply_failed', ...base };
    const report = JSON.parse(readFileSync(join(out, 'verifier', 'ctrf.json'), 'utf8')).results.tests;
    // The report puts "[f2p] " or "[p2p] " in front of each id.
    const tests = report.map((t) => ({ id: t.name.slice(6), passed: t.status === 'passed' }));
    return {
      pass: reward.reward === 1,
      why: null,
      ...base,
      whole: count(tests),
      owner_1: pickTests(tests, task.checks.owner_1),
      owner_2: pickTests(tests, task.checks.owner_2),
      failed: tests.filter((t) => !t.passed).map((t) => t.id).slice(0, 20),
    };
  }

  // Runs one of our own scripts in there and returns the object it prints.
  async function ask(patch, name, script, args = '') {
    const { run } = await inVerifier(patch, name, `python3 /bench/${script} ${args}; code=$?; chmod -R a+rwX /logs; exit $code`, [`${GRADE_DIR}:/bench:ro`]);
    if (run.code !== 0) throw new Error(`${script} ${run.timedOut ? 'timed out' : `exited ${run.code}`}\n${tail(run.out + run.err)}`);
    return JSON.parse(run.out.trim().split('\n').at(-1));
  }

  return {
    prepare: () => must('docker', ['build', '-q', '-t', image, join(upstream.task, 'tests')], { timeoutMs: GRADE_TIMEOUT_S * 1000 }),

    reference,

    async grade(patch, name) {
      const first = await runTests(patch, name);
      if (!isGo || first.why === 'apply_failed') return first;
      const compiled = await ask(patch, `${name}-compile`, 'go_compile.py', tags.join(' '));
      const about = { own_tests_compile: ownTestsCompile(compiled), regraded: null };
      const again = first.pass === false && first.why === null ? withoutClashingTests(patch, compiled) : null;
      if (!again) return { ...first, ...about };
      const { patch: trimmed, ...taken } = again;
      return { ...await runTests(trimmed, `${name}-again`), ...about, regraded: { ...taken, first } };
    },

    // Changes that clash on purpose, for a check of that rule. Go tasks only.
    clashes: async () => ask(await reference(), 'clashes', 'go_clash_cases.py'),
  };
}

function parallactGrader(task, upstream, work) {
  const seed = JSON.parse(readFileSync(upstream.task, 'utf8'));
  sameAsUpstream(task, seed.runtime.image_uri, seed.base_commit);
  const scratch = join(work, 'parallact');

  const run = async (patch, check) => {
    const input = JSON.stringify({ runner: join(upstream.root, 'eval', 'runner.py'), seed: upstream.task, patch, ...check, scratch, timeout_s: GRADE_TIMEOUT_S });
    return JSON.parse(await must('python3', [PARALLACT_SHIM], { input, timeoutMs: (GRADE_TIMEOUT_S + 120) * 1000 }));
  };
  const counted = (result) => count(Object.entries(result.fail_to_pass).map(([id, status]) => ({ id, passed: status === 'PASSED' })));

  return {
    // Its runner is one script, and it uses the task's own image.
    async prepare() {},

    async reference() {
      if (!seed.reconciliation_patch) throw new Error(`${task.id}: this instance has no reference for the merged result`);
      return seed.reconciliation_patch;
    },

    async grade(patch, name) {
      const started = Date.now();
      const whole = await run(patch, task.checks.whole);
      const owners = {};
      // Each owner's own tests run on the merged result, not on their part alone.
      for (const owner of ['owner_1', 'owner_2']) owners[owner] = task.checks[owner] === null ? null : counted(await run(patch, task.checks[owner]));
      const base = { seconds: Math.round((Date.now() - started) / 1000) };
      writeFileSync(join(work, `grade-${name}.json`), JSON.stringify(whole, null, 2));
      if (whole.applied === 'timeout') return { pass: false, why: 'timeout', ...base, whole: null, ...owners };
      if (patch && whole.applied !== 'ok') return { pass: false, why: 'apply_failed', ...base, whole: null, ...owners };
      const tests = counted(whole);
      return {
        pass: tests.total > 0 && tests.passed === tests.total,
        why: null,
        ...base,
        whole: tests,
        ...owners,
        failed: Object.entries(whole.fail_to_pass).filter(([, status]) => status !== 'PASSED').map(([id, status]) => `${status} ${id}`),
      };
    },
  };
}

export function makeGrader(task, upstream, work) {
  return task.grader === 'harbor' ? harborGrader(task, upstream, work) : parallactGrader(task, upstream, work);
}

// Scores a collected run. Some runs have failed before any test is run.
export async function scoreRun(record, patch, grader) {
  if (record.layer_did_not_start) return { pass: false, why: 'layer_did_not_start' };
  if (record.time_limit_reached) return { pass: false, why: 'time_limit' };
  if (record.cap_reached) return { pass: false, why: 'dollar_cap' };
  if (record.agents.some((a) => a.hand_in_conflict)) return { pass: false, why: 'conflict' };
  if (!patch.trim()) return { pass: false, why: 'nothing_handed_in' };
  return grader.grade(patch, 'result');
}

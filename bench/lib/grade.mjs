// Grades a merged change with the upstream project's own grader, in a container
// no agent ever sees. One grader per dataset, all with the same calls:
//
//   prepare()            gets what grading needs, before a run costs anything
//   reference()          the change upstream accepts
//   gradeOnce(patch, name)  one grading, as settle.mjs describes it
//   compile(patch, name)    in Go tasks only, what go_compile.py prints
//   grade(patch, name)   the grade of a run, from one grading or from three
//
// A grade is {pass, why, failed, changed, gradings}. `why` is null when the
// tests ran. Otherwise it is apply_failed or timeout, which fail the change, or
// crashed, where the grader itself broke and `pass` is null: nobody knows.
// `changed` says that the first grading failed and the next two overruled it.
//
// In a Go task the grade also has own_tests_compile, and regraded. That is null
// or, when the rule in go-clash.mjs applied, what was taken out and the first
// grading.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownTestsCompile, withoutClashingTests } from './go-clash.mjs';
import { isFail, settle } from './settle.mjs';
import { must, sh, tail } from './sh.mjs';

const GRADE_DIR = fileURLToPath(new URL('../grade', import.meta.url));
// For a task whose own limit isn't known yet, and for our own scripts.
const LIMIT_S = 1800;
// How often a grader that breaks is started for one grading.
const TRIES = 3;

function sameAsUpstream(task, image, base) {
  if (image !== task.image) throw new Error(`${task.id}: upstream's image is ${image}, not ${task.image}`);
  // Upstream shortens some ids. Ours are always whole.
  if (!base || base.length < 7 || !task.base_commit.startsWith(base)) throw new Error(`${task.id}: upstream's base commit is ${base}, not ${task.base_commit}`);
}

function harborGrader(task, upstream, work, limitS) {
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
  async function inVerifier(patch, name, command, { mounts = [], limit = LIMIT_S } = {}) {
    const out = join(work, `grade-${name}`);
    mkdirSync(join(out, 'artifacts'), { recursive: true });
    mkdirSync(join(out, 'verifier'), { recursive: true });
    writeFileSync(join(out, 'artifacts', 'model.patch'), patch);
    const box = `bench-grade-${process.pid}-${name}`;
    const run = await sh('docker', ['run', '--rm', '--name', box, '--network', 'none', '--cpus', '2', '--memory', '8g',
      '-v', `${join(out, 'artifacts')}:/logs/artifacts`, '-v', `${join(out, 'verifier')}:/logs/verifier`, ...mounts.flatMap((mount) => ['-v', mount]),
      '--entrypoint', 'bash', image, '-c', command], { timeoutMs: limit * 1000 });
    if (run.timedOut) await sh('docker', ['rm', '-f', box]);
    writeFileSync(join(out, 'log.txt'), run.out + run.err);
    return { out, run };
  }

  // Runs one of our own scripts in there and returns the object it prints.
  async function ask(patch, name, script, args = '') {
    const { run } = await inVerifier(patch, name, `python3 /bench/${script} ${args}; code=$?; chmod -R a+rwX /logs; exit $code`, { mounts: [`${GRADE_DIR}:/bench:ro`] });
    if (run.code !== 0) throw new Error(`${script} ${run.timedOut ? 'timed out' : `exited ${run.code}`}\n${tail(run.out + run.err)}`);
    return JSON.parse(run.out.trim().split('\n').at(-1));
  }

  return {
    prepare: () => must('docker', ['build', '-q', '-t', image, join(upstream.task, 'tests')], { timeoutMs: LIMIT_S * 1000 }),
    reference,

    async run(patch, name) {
      const { out, run } = await inVerifier(patch, name, '/tests/test.sh; chmod -R a+rwX /logs', { limit: limitS });
      const seconds = Math.round(run.ms / 1000);
      if (run.timedOut) return { why: 'timeout', seconds, tests: [] };
      const rewardFile = join(out, 'verifier', 'reward.json');
      if (!existsSync(rewardFile)) return { why: 'crashed', seconds, tests: [], detail: tail(run.out + run.err) };
      if (JSON.parse(readFileSync(rewardFile, 'utf8')).apply_failed) return { why: 'apply_failed', seconds, tests: [] };
      const report = JSON.parse(readFileSync(join(out, 'verifier', 'ctrf.json'), 'utf8')).results.tests;
      // The report puts "[f2p] " in front of a hidden test and "[p2p] " in front
      // of one that has to keep passing. It lists those that never ran as well.
      return { why: null, seconds, tests: report.map(({ name: id, status, message }) => ({ id: id.slice(6), hidden: id.startsWith('[f2p]'), passed: status === 'passed', ran: !message?.startsWith('missing from report') })) };
    },

    ...(isGo && { compile: (patch, name) => ask(patch, `${name}-compile`, 'go_compile.py', tags.join(' ')) }),
    // Changes that clash on purpose, for a check of that rule. Go tasks only.
    clashes: async () => ask(await reference(), 'clashes', 'go_clash_cases.py'),
  };
}

function parallactGrader(task, upstream, work, limitS) {
  const seed = JSON.parse(readFileSync(upstream.task, 'utf8'));
  sameAsUpstream(task, seed.runtime.image_uri, seed.base_commit);

  return {
    // Its runner is one script, and it uses the task's own image.
    async prepare() {},

    async reference() {
      if (!seed.reconciliation_patch) throw new Error(`${task.id}: this instance has no reference for the merged result`);
      return seed.reconciliation_patch;
    },

    async run(patch, name) {
      const started = Date.now();
      const input = JSON.stringify({ runner: join(upstream.root, 'eval', 'runner.py'), seed: upstream.task, patch, ...task.checks.whole, scratch: join(work, 'parallact'), timeout_s: limitS });
      const result = JSON.parse(await must('python3', [join(GRADE_DIR, 'parallact.py')], { input, timeoutMs: (limitS + 120) * 1000 }));
      writeFileSync(join(work, `grade-${name}.json`), JSON.stringify(result, null, 2));
      const seconds = Math.round((Date.now() - started) / 1000);
      if (result.applied === 'timeout') return { why: 'timeout', seconds, tests: [] };
      if (patch && result.applied !== 'ok') return { why: 'apply_failed', seconds, tests: [] };
      return { why: null, seconds, tests: Object.entries(result.fail_to_pass).map(([id, status]) => ({ id, hidden: true, passed: status === 'PASSED', ran: status !== 'MISSING' })) };
    },
  };
}

// Gradings as a record keeps them: the names of what failed, not of what passed.
const short = ({ tests, ...grading }) => ({ ...grading, passed: tests.filter((t) => t.passed).length, total: tests.length, failed: tests.filter((t) => !t.passed).map((t) => t.id) });

// task.grading is what the reference solution taught us about this task's
// tests: {left_out, limit_s}. Without it every test counts.
export function makeGrader(task, upstream, work) {
  const { left_out: leftOut, limit_s: limitS } = task.grading ?? { left_out: [], limit_s: LIMIT_S };
  const make = task.grader === 'harbor' ? harborGrader : parallactGrader;
  return withRules(make(task, upstream, work, limitS), leftOut);
}

// The rules that hold for every dataset, around a grader's run() and compile().
export function withRules({ run, ...rest }, leftOut) {
  async function gradeOnce(patch, name) {
    let grading;
    for (let n = 1; n <= TRIES; n += 1) {
      grading = await run(patch, n === 1 ? name : `${name}-try-${n}`);
      if (grading.why !== 'crashed') break;
    }
    return grading;
  }

  return {
    ...rest,
    gradeOnce,

    async grade(patch, name) {
      let graded = patch;
      let gradings = [await gradeOnce(patch, name)];
      const about = {};
      const stop = () => ['apply_failed', 'crashed'].includes(gradings.at(-1).why);
      if (rest.compile && !stop()) {
        const compiled = await rest.compile(patch, name);
        Object.assign(about, { own_tests_compile: ownTestsCompile(compiled), regraded: null });
        const again = gradings[0].why === null && isFail(gradings[0], leftOut) ? withoutClashingTests(patch, compiled) : null;
        if (again) {
          about.regraded = { removed: again.removed, put_back: again.put_back, first: short(gradings[0]) };
          graded = again.patch;
          gradings = [await gradeOnce(graded, `${name}-again`)];
        }
      }
      // The clash comes first. What still fails is then graded twice more.
      const failed = isFail(gradings[0], leftOut);
      for (let n = 2; failed && n <= 3 && !stop(); n += 1) gradings.push(await gradeOnce(graded, `${name}-${n}`));
      const verdict = stop() ? { pass: gradings.at(-1).why === 'crashed' ? null : false, why: gradings.at(-1).why, failed: [] } : settle(gradings, leftOut);
      return { ...verdict, ...about, changed: failed && verdict.pass === true, gradings: gradings.map(short) };
    },
  };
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

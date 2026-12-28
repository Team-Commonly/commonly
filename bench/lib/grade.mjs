// Grades a merged change with the upstream project's own grader, in a container
// no agent ever sees. One grader per dataset, both with the same two calls:
//
//   reference(option)            the change upstream (or the owner) accepts
//   grade(patch, option, name)   what the hidden tests say about a change
//
// A grade is {pass, why, seconds, whole, owner_1, owner_2}. `why` is null when
// the tests ran. Otherwise it is apply_failed or timeout, which fail the change,
// or crashed, where the grader itself broke and `pass` is null: nobody knows.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editPatch } from './patch.mjs';
import { must, sh, tail } from './sh.mjs';

const PARALLACT_SHIM = fileURLToPath(new URL('../grade/parallact.py', import.meta.url));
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
  if (base !== task.base_commit) throw new Error(`${task.id}: upstream's base commit is ${base}, not ${task.base_commit}`);
}

const suffix = (task, option) => (option === null ? 'only' : `option-${task.decision.options.indexOf(option) + 1}`);

function harborGrader(task, upstream, work) {
  const toml = readFileSync(join(upstream.task, 'task.toml'), 'utf8');
  const field = (name) => toml.match(new RegExp(`^${name} = "(.*)"`, 'm'))?.[1];
  sameAsUpstream(task, field('docker_image'), field('base_commit_hash'));
  const built = new Map();

  // The tests folder, with the owner's choice written into the hidden test.
  async function verifierImage(option) {
    const key = suffix(task, option);
    if (built.has(key)) return built.get(key);
    const dir = join(work, `tests-${key}`);
    cpSync(join(upstream.task, 'tests'), dir, { recursive: true });
    if (option !== null && option.tests !== 'upstream') {
      const patch = join(dir, 'test.patch');
      writeFileSync(patch, editPatch(readFileSync(patch, 'utf8'), option.tests));
    }
    const image = `bench-verifier-${task.id}-${key}`;
    await must('docker', ['build', '-q', '-t', image, dir], { timeoutMs: GRADE_TIMEOUT_S * 1000 });
    built.set(key, image);
    return image;
  }

  return {
    async reference(option) {
      const dir = join(work, `solution-${suffix(task, option)}`);
      cpSync(join(upstream.task, 'solution'), dir, { recursive: true });
      if (option !== null && option.reference !== 'upstream') {
        const patch = join(dir, 'solution.patch');
        writeFileSync(patch, editPatch(readFileSync(patch, 'utf8'), option.reference));
      }
      return must('docker', ['run', '--rm', '--network', 'none', '-e', `BASE=${task.base_commit}`, '-v', `${dir}:/solution:ro`, '--entrypoint', 'bash', task.image, '-c',
        'bash /solution/solve.sh >&2 && cd /app && git config --global --add safe.directory /app && git diff --binary "$BASE" HEAD'], { timeoutMs: 600_000 });
    },

    async grade(patch, option, name) {
      const image = await verifierImage(option);
      const out = join(work, `grade-${name}`);
      mkdirSync(join(out, 'artifacts'), { recursive: true });
      mkdirSync(join(out, 'verifier'), { recursive: true });
      writeFileSync(join(out, 'artifacts', 'model.patch'), patch);
      const box = `bench-grade-${process.pid}-${name}`;
      const run = await sh('docker', ['run', '--rm', '--name', box, '--network', 'none', '--cpus', '2', '--memory', '8g',
        '-v', `${join(out, 'artifacts')}:/logs/artifacts`, '-v', `${join(out, 'verifier')}:/logs/verifier`, '--entrypoint', 'bash', image, '-c',
        '/tests/test.sh; chmod -R a+rwX /logs'], { timeoutMs: GRADE_TIMEOUT_S * 1000 });
      if (run.timedOut) await sh('docker', ['rm', '-f', box]);
      writeFileSync(join(out, 'log.txt'), run.out + run.err);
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
    },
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
    async reference() {
      if (!seed.reconciliation_patch) throw new Error(`${task.id}: this instance has no reference for the merged result`);
      return seed.reconciliation_patch;
    },

    async grade(patch, option, name) {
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

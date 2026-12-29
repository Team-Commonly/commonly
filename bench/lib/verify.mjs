// Proves a task before anyone spends money on it:
//   1. its test command passes on the untouched base, in the workspace an agent gets;
//   2. the reference passes the hidden tests ten times in a row. A test that
//      fails even once is left out for every arm, and then all ten start again;
//   3. an empty change fails them.
// checkClashRule() proves the rule in go-clash.mjs on one Go task.
// No model runs.
import { join } from 'node:path';
import { gatherTools, makeDir, openNetwork, openRemote, openWorkspace, prepareImage } from './box.mjs';
import { ownTestsCompile } from './go-clash.mjs';
import { makeGrader } from './grade.mjs';
import { watchMemory } from './memory.mjs';
import { failingIn, settle } from './settle.mjs';
import { tail } from './sh.mjs';
import { fetchUpstream } from './upstream.mjs';

const REFERENCE_RUNS = 10;
const MAX_ROUNDS = 4;
// A grading of a run may take this many times as long as the slowest one here,
// and never less than ten minutes.
const PATIENCE = 5;
const SHORTEST_LIMIT_S = 600;

// Runs the task's test command the way the landing hook will, and times it: it
// runs at least once each time an agent finishes. Then once more with the
// reference in place, because a finished change can need more memory than the
// base. Only the first has to pass: the reference may want other tests changed.
export async function checkTestCommand(task, image, work, reference) {
  const id = `bench-check-${process.pid}`;
  const opened = [];
  try {
    const network = await openNetwork(id);
    opened.push(network);
    const remote = await openRemote(task, { image, network, name: `${id}-remote` });
    opened.push(remote);
    const box = await openWorkspace(task, {
      image, network, remote, name: 'owner-1', box: `${id}-owner-1`, tools: gatherTools(join(work, 'bin'), []), folder: makeDir(join(work, 'owner-1')), commands: {},
    });
    opened.push(box);
    const memory = watchMemory(box.name);
    const run = await box.exec(task.test_cmd, { timeoutMs: 3_600_000 });
    const after = (await box.mustExec('git status --porcelain')).trim();
    const applied = await box.exec('git apply --whitespace=nowarn', { input: reference });
    const finished = applied.code === 0 ? await box.exec(task.test_cmd, { timeoutMs: 3_600_000 }) : null;
    return {
      passes: run.code === 0,
      seconds: Math.round(run.ms / 1000),
      dirty_before: box.dirty.slice(0, 20),
      dirty_after: after ? after.split('\n').slice(0, 20) : [],
      ...(run.code === 0 ? {} : { exit: run.code, tail: tail(`${run.out}\n${run.err}`) }),
      with_reference: finished
        ? { passes: finished.code === 0, seconds: Math.round(finished.ms / 1000), ...(finished.code === 0 ? {} : { exit: finished.code, tail: tail(`${finished.out}\n${finished.err}`) }) }
        : { applied: false, tail: tail(applied.err) },
      memory: await memory.stop(),
    };
  } finally {
    for (const thing of opened.reverse()) await thing.close();
  }
}

// Which tests the reference passes every time. gradeOnce(name) grades it once.
// `look` says why a person has to look, or is null. A test that never ran may
// have hung and taken others with it, and then a script can't tell which. until
// is the time by which the last grading has to be over.
export async function findSteadyTests(gradeOnce, note = () => {}, until = Infinity) {
  const leftOut = [];
  let slowest = 0;
  let total = 0;
  const found = (look, neverRan = []) => ({ look, never_ran: neverRan, left_out: leftOut, total, limit_s: Math.max(SHORTEST_LIMIT_S, Math.ceil((PATIENCE * slowest) / 60) * 60) });
  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    const failedNow = new Map();
    for (let n = 1; n <= REFERENCE_RUNS; n += 1) {
      if (Date.now() + slowest * 1500 > until) return found(`out of time before grading ${n} of round ${round}`);
      const grading = await gradeOnce(`reference-${round}-${n}`);
      const failed = failingIn(grading, leftOut.map(({ id }) => id));
      const neverRan = grading.tests.filter((t) => !t.ran && failed.includes(t.id)).map((t) => t.id);
      note(`reference, round ${round}, grading ${n}: ${grading.why ?? `${failed.length} failed`}, ${neverRan.length} of them never ran, ${grading.seconds} s`);
      if (grading.why !== null) return found(`a grading ended with ${grading.why}`);
      total = grading.tests.length;
      slowest = Math.max(slowest, grading.seconds);
      if (neverRan.length > 0) return found(`${neverRan.length} tests never ran in grading ${n} of round ${round}`, neverRan);
      for (const id of failed) failedNow.set(id, (failedNow.get(id) ?? 0) + 1);
    }
    if (failedNow.size === 0) return found(leftOut.length > total / 2 ? 'more than half of the tests are left out' : null);
    for (const [id, times] of failedNow) leftOut.push({ id, round, failed: times });
  }
  return found(`tests still failed in round ${MAX_ROUNDS}`);
}

// `grading` is what graders of this task's runs have to know.
export async function verifyTask(task, work, { log = () => {}, minutes = Infinity } = {}) {
  const until = Date.now() + minutes * 60_000;
  const upstream = await fetchUpstream(task.source, makeDir(join(work, 'upstream')));
  const image = await prepareImage(task);
  const grader = makeGrader(task, upstream, work);
  await grader.prepare();

  const patch = await grader.reference();
  const testCommand = await checkTestCommand(task, image, work, patch);
  log(`test_cmd: ${JSON.stringify(testCommand)}`);
  const steady = await findSteadyTests((name) => grader.gradeOnce(patch, name), log, until);
  const leftOut = steady.left_out.map(({ id }) => id);
  const empty = await grader.gradeOnce('', 'empty');
  // A grader that broke proves nothing.
  const emptyFails = empty.why === null && settle([empty], leftOut).pass === false;
  // The rule for Go tests relies on this.
  const compiles = grader.compile ? ownTestsCompile(await grader.compile(patch, 'reference')) : null;
  const clean = testCommand.dirty_before.length === 0 && testCommand.dirty_after.length === 0;
  const ok = testCommand.passes && clean && steady.look === null && emptyFails && compiles !== false;
  return {
    ok,
    look: steady.look,
    never_ran: steady.never_ran,
    tests: steady.total,
    test_cmd: testCommand,
    empty_change_fails: emptyFails,
    reference_compiles: compiles,
    left_out: steady.left_out,
    grading: ok ? { left_out: leftOut, limit_s: steady.limit_s } : null,
  };
}

// What has to happen to the four changes that go_clash_cases.py makes.
const CLASHES = {
  added_test_file: { pass: true, own_tests_compile: true, removed: 1, put_back: 0 },
  changed_test_file: { pass: true, own_tests_compile: true, removed: 0, put_back: 1 },
  own_tests_clash: { pass: false, own_tests_compile: false, removed: null, put_back: null },
  real_code_clash: { pass: false, own_tests_compile: true, removed: null, put_back: null },
};

// Returns {ok, cases}, a case being {name, right, seen, grade}. Only the grade
// names tests.
export async function checkClashRule(task, work) {
  const upstream = await fetchUpstream(task.source, makeDir(join(work, 'upstream')));
  await prepareImage(task);
  const grader = makeGrader(task, upstream, work);
  await grader.prepare();
  const cases = [];
  for (const [name, patch] of Object.entries(await grader.clashes())) {
    const grade = await grader.grade(patch, name);
    const seen = { pass: grade.pass, own_tests_compile: grade.own_tests_compile, removed: grade.regraded?.removed.length ?? null, put_back: grade.regraded?.put_back.length ?? null };
    const right = JSON.stringify(seen) === JSON.stringify(CLASHES[name]) && (!grade.regraded || grade.regraded.first.failed.length > 0);
    cases.push({ name, right, seen, grade });
  }
  return { ok: cases.every((one) => one.right), cases };
}

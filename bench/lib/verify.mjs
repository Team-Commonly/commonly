// Proves a task before anyone spends money on it:
//   1. its test command passes on the untouched base, in the workspace an agent gets;
//   2. the reference passes the hidden tests three times;
//   3. an empty change fails them.
// checkClashRule() proves the rule in go-clash.mjs on one Go task.
// No model runs.
import { join } from 'node:path';
import { gatherTools, makeDir, openNetwork, openRemote, openWorkspace, prepareImage } from './box.mjs';
import { makeGrader } from './grade.mjs';
import { tail } from './sh.mjs';
import { fetchUpstream } from './upstream.mjs';

const REFERENCE_RUNS = 3;

// Runs the task's test command the way the landing hook will, and times it: it
// runs at least once each time an agent finishes.
export async function checkTestCommand(task, image, work) {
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
    const run = await box.exec(task.test_cmd, { timeoutMs: 3_600_000 });
    const after = (await box.mustExec('git status --porcelain')).trim();
    return {
      passes: run.code === 0,
      seconds: Math.round(run.ms / 1000),
      dirty_before: box.dirty.slice(0, 20),
      dirty_after: after ? after.split('\n').slice(0, 20) : [],
      ...(run.code === 0 ? {} : { exit: run.code, tail: tail(`${run.out}\n${run.err}`) }),
    };
  } finally {
    for (const thing of opened.reverse()) await thing.close();
  }
}

// `report` holds everything seen; `verified` is the short form a task file keeps.
export async function verifyTask(task, work, { runUrl, log = () => {} } = {}) {
  const upstream = await fetchUpstream(task.source, makeDir(join(work, 'upstream')));
  const image = await prepareImage(task);
  const grader = makeGrader(task, upstream, work);
  await grader.prepare();
  const note = (step, result) => { log(`${task.id} ${step}: ${JSON.stringify(result)}`); return result; };

  const testCommand = note('test_cmd on the base', await checkTestCommand(task, image, work));
  const patch = await grader.reference();
  const reference = [];
  for (let n = 1; n <= REFERENCE_RUNS; n += 1) reference.push(note(`reference ${n}`, await grader.grade(patch, `reference-${n}`)));
  const empty = note('empty', await grader.grade('', 'empty'));

  const passes = reference.filter((r) => r.pass === true && r.own_tests_compile !== false).length;
  // `false`, not merely "didn't pass": a crashed grader proves nothing.
  const emptyFails = empty.pass === false;
  const clean = testCommand.dirty_before.length === 0 && testCommand.dirty_after.length === 0;
  const ok = testCommand.passes && clean && passes === REFERENCE_RUNS && emptyFails;
  return {
    ok,
    verified: ok ? { reference_passes: passes, empty_change_fails: true, date: new Date().toISOString().slice(0, 10), run_url: runUrl } : null,
    report: { task: task.id, ok, reference_passes: passes, empty_change_fails: emptyFails, test_cmd: testCommand, reference, empty },
  };
}

// What has to happen to the four changes that go_clash_cases.py makes.
const CLASHES = {
  added_test_file: { pass: true, own_tests_compile: true, removed: 1, put_back: 0 },
  changed_test_file: { pass: true, own_tests_compile: true, removed: 0, put_back: 1 },
  own_tests_clash: { pass: false, own_tests_compile: false, removed: null, put_back: null },
  real_code_clash: { pass: false, own_tests_compile: true, removed: null, put_back: null },
};

export async function checkClashRule(task, work, { log = () => {} } = {}) {
  const upstream = await fetchUpstream(task.source, makeDir(join(work, 'upstream')));
  await prepareImage(task);
  const grader = makeGrader(task, upstream, work);
  await grader.prepare();
  let ok = true;
  for (const [name, patch] of Object.entries(await grader.clashes())) {
    const grade = await grader.grade(patch, name);
    const seen = { pass: grade.pass, own_tests_compile: grade.own_tests_compile, removed: grade.regraded?.removed.length ?? null, put_back: grade.regraded?.put_back.length ?? null };
    const right = JSON.stringify(seen) === JSON.stringify(CLASHES[name]) && (!grade.regraded || grade.regraded.first.pass === false);
    ok &&= right;
    log(`${name}: ${right ? 'as it should be' : 'WRONG'} ${JSON.stringify(grade)}`);
  }
  return ok;
}

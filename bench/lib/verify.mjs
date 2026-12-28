// Proves a task before anyone spends money on it:
//   1. its test command passes on the untouched base, in the workspace an agent gets;
//   2. the reference passes the hidden tests three times;
//   3. an empty change fails them;
//   4. when an owner can choose, each answer fails the other answer's tests.
// No model runs.
import { join } from 'node:path';
import { makeDir, openNetwork, openRemote, openWorkspace } from './box.mjs';
import { makeGrader } from './grade.mjs';
import { must, tail } from './sh.mjs';
import { fetchUpstream } from './upstream.mjs';

const REFERENCE_RUNS = 3;

export async function checkTestCommand(task, tag) {
  const network = await openNetwork(`bench-${tag}`);
  const open = [];
  try {
    const remote = await openRemote(task, network, `bench-${tag}-remote`);
    open.push(remote);
    const box = await openWorkspace(task, { network, remote, name: `bench-${tag}-agent`, branch: 'owner_1' });
    open.push(box);
    const run = await box.exec(task.test_cmd, { timeoutMs: 3_600_000 });
    const after = (await box.mustExec('git status --porcelain')).trim();
    return {
      passes: run.code === 0,
      seconds: Math.round(run.ms / 1000),
      dirty_before: box.dirty,
      dirty_after: after ? after.split('\n').slice(0, 20) : [],
      ...(run.code === 0 ? {} : { exit: run.code, tail: tail(`${run.out}\n${run.err}`) }),
    };
  } finally {
    for (const box of open.reverse()) await box.close();
    await network.close();
  }
}

// `report` holds everything seen; `verified` is the short form a task file keeps.
export async function verifyTask(task, work, { runUrl, log = () => {} } = {}) {
  const upstream = await fetchUpstream(task.source, makeDir(join(work, 'upstream')));
  await must('docker', ['pull', '-q', task.image], { timeoutMs: 1_800_000 });
  const grader = makeGrader(task, upstream, work);
  const note = (step, result) => { log(`${task.id} ${step}: ${JSON.stringify(result)}`); return result; };

  const testCommand = note('test_cmd on the base', await checkTestCommand(task, `verify-${process.pid}`));
  const options = task.decision === null ? [null] : task.decision.options;
  const references = [];
  for (const option of options) references.push(await grader.reference(option));

  const answers = [];
  for (const [i, option] of options.entries()) {
    const passes = [];
    for (let n = 1; n <= REFERENCE_RUNS; n += 1) passes.push(note(`reference ${i + 1}.${n}`, await grader.grade(references[i], option, `reference-${i + 1}-${n}`)));
    const empty = note(`empty ${i + 1}`, await grader.grade('', option, `empty-${i + 1}`));
    const other = options.length < 2 ? null
      : note(`answer ${2 - i} under the tests of answer ${i + 1}`, await grader.grade(references[1 - i], option, `crossed-${i + 1}`));
    answers.push({ value: option?.value ?? null, reference: passes, empty, other });
  }

  const referencePasses = Math.min(...answers.map((a) => a.reference.filter((r) => r.pass === true).length));
  // `false`, not merely "didn't pass": a crashed grader proves nothing.
  const emptyFails = answers.every((a) => a.empty.pass === false);
  const answersDiffer = answers.every((a) => a.other === null || a.other.pass === false);
  const ok = testCommand.passes && testCommand.dirty_before.length === 0 && testCommand.dirty_after.length === 0
    && referencePasses === REFERENCE_RUNS && emptyFails && answersDiffer;
  return {
    ok,
    verified: ok ? { reference_passes: referencePasses, empty_change_fails: true, date: new Date().toISOString().slice(0, 10), run_url: runUrl } : null,
    report: { task: task.id, ok, reference_passes: referencePasses, empty_change_fails: emptyFails, answers_differ: answersDiffer, test_cmd: testCommand, answers },
  };
}

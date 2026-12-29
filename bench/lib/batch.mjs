// Runs of a live batch: inside a CI job, and afterwards on the machine that
// holds the private key. A job's log is public, so it names the run and nothing
// about it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { liveAgents } from '../agents/live.mjs';
import { endRun, NotStarted, publicRecord, startRun } from './budget.mjs';
import { makeDir } from './box.mjs';
import { unpackTasks } from './bundle.mjs';
import { oneRun } from './one-run.mjs';
import { crashedRuns } from './lost.mjs';
import { findRun } from './plan.mjs';
import { mostARunCanCost } from './proxy.mjs';
import { rowOf } from './rows.mjs';
import { seal, unseal } from './seal.mjs';
import { verifyTask } from './verify.mjs';

const PUBLIC_KEY = new URL('./seal-public-key.txt', import.meta.url);
const SEALED = '.sealed';
const DECIDING = ['record.json', 'verify.json', 'runner.jsonl', 'model-calls.jsonl'];
// GitHub ends a job after six hours, and ours after 350 minutes. What has been
// found by then would be gone, so a proof stops before that.
const PROOF_MIN = 310;
// Nobody pays for a rehearsal, so nobody has to set its limits.
const REHEARSAL_CAPS = { run: 25, total: 1_000_000 };

// Reads a secret and takes it out of the environment, so that nothing started
// from here can pass it on. Commonly's compose file, for one, copies
// ANTHROPIC_API_KEY from its environment into the server.
export function takeSecret(name) {
  const value = process.env[name];
  delete process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
const dollars = (name) => {
  const value = Number(process.env[name]);
  if (!(value > 0)) throw new Error(`${name} must be an amount above 0`);
  return value;
};

// Everything in the work folder leaves sealed, in two parts: <name>.sealed with
// what decides the result, and <name>.rest.sealed with all the files, except
// what anyone can fetch again. The first part can't fail because of a file in
// the second that nobody may read.
export function sealFolder(folder, name, publicKey = readFileSync(PUBLIC_KEY, 'utf8')) {
  const work = join(folder, 'work');
  const pack = (file, what) => {
    const packed = join(mkdtempSync(join(tmpdir(), 'bench-seal-')), 'work.tgz');
    execFileSync('tar', ['-czf', packed, '-C', work, ...what], { stdio: 'ignore' });
    writeFileSync(join(folder, file), seal(publicKey, readFileSync(packed)));
  };
  pack(`${name}${SEALED}`, DECIDING.filter((file) => existsSync(join(work, file))));
  // Containers write as root, and one that was stopped halfway couldn't open
  // its files up to the runner. A CI machine lets the runner do that itself.
  if (process.env.CI) execFileSync('sudo', ['chmod', '-R', 'a+rX', work], { stdio: 'ignore' });
  try {
    pack(`${name}.rest${SEALED}`, ['--exclude=./upstream', '--exclude=./parallact', '.']);
    return true;
  } catch {
    return false;
  }
}

export function openSealed(privateKey, file, folder) {
  const packed = join(mkdtempSync(join(tmpdir(), 'bench-open-')), 'work.tgz');
  writeFileSync(packed, unseal(privateKey, readFileSync(file)), { mode: 0o600 });
  execFileSync('tar', ['-xzf', packed, '-C', folder]);
}

// standIn is set for a rehearsal: {agents(reference), close()}.
export async function runLive(id, folder, { log, standIn = null }) {
  const tasks = unpackTasks(takeSecret('BENCH_TASKS'));
  const keys = standIn ? null : { anthropic: takeSecret('BENCH_ANTHROPIC_KEY'), openai: takeSecret('BENCH_OPENAI_KEY') };
  const run = findRun(id, tasks);
  if (!standIn && !tasks.tasks[run.task].grading) throw new Error(`the tests of ${run.task} have not been checked, so its runs can't be graded`);
  const caps = standIn ? REHEARSAL_CAPS : { run: dollars('RUN_CAP_USD'), total: dollars('TOTAL_CAP_USD') };
  const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repository, GITHUB_SHA: commit } = process.env;
  const list = publicRecord({ api, repository, commit, token: takeSecret('GITHUB_TOKEN') });
  const about = { run: id, rehearsal: Boolean(standIn) };
  try {
    await startRun(list, { ...about, at: new Date().toISOString().replace(/\.\d+/, ''), mostPerRun: mostARunCanCost(caps.run), totalCapUsd: caps.total });
  } catch (error) {
    if (!(error instanceof NotStarted)) throw error;
    log(error.message);
    return false;
  }
  const work = join(folder, 'work');
  const record = await oneRun({
    task: tasks.tasks[run.task], run, work, capUsd: caps.run, makeAgents: standIn ? standIn.agents : () => liveAgents({ keys, capUsd: caps.run }), ...(standIn && { askAfterMs: 2000 }),
  });
  sealFolder(folder, id);
  // Until this is known, the run counts as the most it can have cost.
  if (Number.isFinite(record.usd_max)) await endRun(list, { ...about, usdMax: record.usd_max });
  log(`${id} ${record.error ? 'broke in the runner' : 'is over'}`);
  return !record.error;
}

// Proves a counted task without saying which one it is. The spares come after
// the last counted task.
export async function proveCounted(number, folder, { log }) {
  const { counted, spare, tasks } = unpackTasks(takeSecret('BENCH_TASKS'));
  const task = tasks[[...counted, ...spare][number - 1]];
  if (!task) throw new Error(`there is no counted task ${number}`);
  const work = makeDir(join(folder, 'work'));
  const notes = [];
  let result;
  try {
    result = await verifyTask(task, work, { log: (line) => notes.push(line), minutes: PROOF_MIN });
  } catch (error) {
    result = { task: task.id, checked_at: new Date().toISOString(), ok: false, error: error.stack, left_out: [] };
  }
  writeFileSync(join(work, 'verify.json'), JSON.stringify({ ...result, notes }, null, 2));
  const whole = sealFolder(folder, `task-${number}`);
  // More would tell which task it is: how many tests it has, or how long they take.
  log(`task ${number}: ${result.ok ? 'proved' : 'NOT proved'}, ${result.left_out.length} tests left out${whole ? '' : ', and some of its files could not be sealed'}`);
  return result.ok;
}

// What the checks of all tasks found, the last check of each task.
export function readGradings(folder, privateKey) {
  const names = readdirSync(folder, { recursive: true });
  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const sealed = names.filter((name) => /(^|\/)task-\d+\.sealed$/.test(name)).map((name) => {
    const opened = mkdtempSync(join(tmpdir(), 'bench-task-'));
    openSealed(privateKey, join(folder, name), opened);
    return read(join(opened, 'verify.json'));
  });
  const open = names.filter((name) => name.endsWith('verify.json')).map((name) => read(join(folder, name)));
  const checks = [...sealed, ...open].sort((a, b) => (a.checked_at < b.checked_at ? -1 : 1));
  return [...new Map(checks.map((check) => [check.task, check])).values()];
}

const readRecords = (folder, privateKey, wanted = () => true) => readdirSync(folder, { recursive: true }).filter((name) => name.endsWith(SEALED) && !name.endsWith(`.rest${SEALED}`) && wanted(basename(name))).map((name) => {
  const opened = mkdtempSync(join(tmpdir(), 'bench-run-'));
  openSealed(privateKey, join(folder, name), opened);
  return JSON.parse(readFileSync(join(opened, 'record.json'), 'utf8'));
});

// Failed pilot runs that took all their time, and what each agent was waiting
// for. Only the pilot, because the arms of a counted run stay hidden.
export const readStuck = (folder, privateKey) => readRecords(folder, privateKey, (name) => name.startsWith('pilot-'))
  .filter((record) => record.time_limit_reached).map(({ run, arm, task, at_the_end: open }) => ({ run, arm, task, ...open }));

// Everything collected so far, as rows. batches: [{jobs}] as `collect` saves them.
export function readResults(folder, privateKey, tasks) {
  const names = readdirSync(folder, { recursive: true });
  const records = readRecords(folder, privateKey);
  const seen = records.map((record) => record.run);
  const jobs = names.filter((name) => /^batch-\d+\.json$/.test(name)).flatMap((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
  const [cap, ...others] = new Set(records.map((record) => record.cap_usd));
  if (others.length > 0) throw new Error(`the runs had different dollar caps: ${[cap, ...others].join(', ')}`);
  // Their machines went away before they could seal anything.
  const crashed = crashedRuns(jobs, seen).map((id) => ({ ...findRun(id, tasks), cap_usd: cap, lost: 'host_crash', restarts: 0, agents: [] }));
  return [...records, ...crashed].map(rowOf).sort((a, b) => (a.run < b.run ? -1 : 1));
}

// Runs of a live batch: inside a CI job, and afterwards on the machine that
// holds the private key. A job's log is public, so it names the run and nothing
// about it.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveAgents } from '../agents/live.mjs';
import { mayStart, readBatch, spendArtifact } from './budget.mjs';
import { makeDir } from './box.mjs';
import { unpackTasks } from './bundle.mjs';
import { oneRun } from './one-run.mjs';
import { crashedRuns } from './lost.mjs';
import { findRun } from './plan.mjs';
import { rowOf } from './rows.mjs';
import { seal, unseal } from './seal.mjs';
import { verifyTask } from './verify.mjs';

const PUBLIC_KEY = new URL('./seal-public-key.txt', import.meta.url);
const SEALED = '.sealed';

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

// Leaves out what anyone can fetch again.
export function sealFolder(folder, name, publicKey = readFileSync(PUBLIC_KEY, 'utf8')) {
  const packed = join(mkdtempSync(join(tmpdir(), 'bench-seal-')), 'work.tgz');
  execFileSync('tar', ['-czf', packed, '-C', join(folder, 'work'), '--exclude=./upstream', '--exclude=./parallact', '.'], { stdio: 'ignore' });
  writeFileSync(join(folder, `${name}${SEALED}`), seal(publicKey, readFileSync(packed)));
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
  const [runCapUsd, batchCapUsd] = [dollars('RUN_CAP_USD'), dollars('BATCH_CAP_USD')];
  const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId } = process.env;
  const batch = await readBatch({ api, repository, runId, token: takeSecret('GITHUB_TOKEN') });
  if (!mayStart({ run: id, ...batch, runCapUsd, batchCapUsd }).ok) {
    log(`${id} did not start, because the batch could then pass its cap`);
    return false;
  }
  const work = join(folder, 'work');
  const record = await oneRun({
    task: tasks.tasks[run.task], run, work, capUsd: runCapUsd, makeAgents: standIn ? standIn.agents : () => liveAgents({ keys, capUsd: runCapUsd }), ...(standIn && { askAfterMs: 2000 }),
  });
  sealFolder(folder, id);
  // Until this is known, the batch counts the run at its full cap.
  if (Number.isFinite(record.usd_max)) {
    const name = spendArtifact(id, record.usd_max);
    writeFileSync(join(folder, 'spend.txt'), name);
    appendFileSync(process.env.GITHUB_OUTPUT, `spend=${name}\n`);
  }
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
    result = await verifyTask(task, work, { log: (line) => notes.push(line) });
  } catch (error) {
    result = { task: task.id, checked_at: new Date().toISOString(), ok: false, error: error.stack, left_out: [] };
  }
  writeFileSync(join(work, 'verify.json'), JSON.stringify({ ...result, notes }, null, 2));
  sealFolder(folder, `task-${number}`);
  // More would tell which task it is: how many tests it has, or how long they take.
  log(`task ${number}: ${result.ok ? 'proved' : 'NOT proved'}, ${result.left_out.length} tests left out`);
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

// Everything collected so far, as rows. batches: [{jobs}] as `collect` saves them.
export function readResults(folder, privateKey, tasks) {
  const names = readdirSync(folder, { recursive: true });
  const sealed = names.filter((name) => name.endsWith(SEALED));
  const records = sealed.map((name) => {
    const opened = mkdtempSync(join(tmpdir(), 'bench-run-'));
    openSealed(privateKey, join(folder, name), opened);
    return JSON.parse(readFileSync(join(opened, 'record.json'), 'utf8'));
  });
  const seen = records.map((record) => record.run);
  const jobs = names.filter((name) => /^batch-\d+\.json$/.test(name)).flatMap((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
  const [cap, ...others] = new Set(records.map((record) => record.cap_usd));
  if (others.length > 0) throw new Error(`the runs had different dollar caps: ${[cap, ...others].join(', ')}`);
  // Their machines went away before they could seal anything.
  const crashed = crashedRuns(jobs, seen).map((id) => ({ ...findRun(id, tasks), cap_usd: cap, lost: 'host_crash', restarts: 0, agents: [] }));
  return [...records, ...crashed].map(rowOf).sort((a, b) => (a.run < b.run ? -1 : 1));
}

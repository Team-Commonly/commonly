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
import { findRun } from './plan.mjs';
import { rowOf } from './rows.mjs';
import { seal, unseal } from './seal.mjs';
import { verifyTask } from './verify.mjs';

const PUBLIC_KEY = new URL('./seal-public-key.txt', import.meta.url);
const SEALED = '.sealed';
// What GitHub says when the machine went away under a job.
const HOST_CRASH = /lost communication with the server|received a shutdown signal/;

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
  const [runCapUsd, batchCapUsd] = [dollars('RUN_CAP_USD'), dollars('BATCH_CAP_USD')];
  const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId } = process.env;
  const batch = await readBatch({ api, repository, runId, token: takeSecret('GITHUB_TOKEN') });
  if (!mayStart({ run: id, ...batch, runCapUsd, batchCapUsd }).ok) {
    log(`${id} did not start, because the batch could then pass its cap`);
    return false;
  }
  const work = join(folder, 'work');
  const record = await oneRun({
    task: tasks.tasks[run.task], run, work, makeAgents: standIn ? standIn.agents : () => liveAgents({ keys, capUsd: runCapUsd }), ...(standIn && { askAfterMs: 2000 }),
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

// Proves a counted task without saying which one it is.
export async function proveCounted(number, folder, { log, runUrl }) {
  const { counted, tasks } = unpackTasks(takeSecret('BENCH_TASKS'));
  const task = tasks[counted[number - 1]];
  if (!task) throw new Error(`there is no counted task ${number}`);
  const work = makeDir(join(folder, 'work'));
  let ok = false;
  try {
    const result = await verifyTask(task, work, { runUrl });
    writeFileSync(join(work, 'verify.json'), JSON.stringify({ ...result.report, verified: result.verified }, null, 2));
    ok = result.ok;
  } catch (error) {
    writeFileSync(join(work, 'verify.json'), JSON.stringify({ task: task.id, ok, error: error.stack }, null, 2));
  }
  sealFolder(folder, `task-${number}`);
  log(`task ${number}: ${ok ? 'verified' : 'NOT verified'}`);
  return ok;
}

// The jobs of a batch whose machine went away before they could seal anything.
export const crashedRuns = (jobs, sealed) => jobs.filter((job) => !sealed.includes(job.run) && job.messages.some((text) => HOST_CRASH.test(text))).map((job) => job.run);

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
  const crashed = crashedRuns(jobs, seen).map((id) => ({ ...findRun(id, tasks), lost: 'host_crash', restarts: 0, agents: [] }));
  return [...records, ...crashed].map(rowOf).sort((a, b) => (a.run < b.run ? -1 : 1));
}

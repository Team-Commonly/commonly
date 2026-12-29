#!/usr/bin/env node
// node bench/cli.mjs <command> <arguments>. Without a model:
//   sheet    <task.json>                                print the task's verify sheet
//   verify   <sheet.json> <folder>                      prove the task, sealed; needs Docker
//   clashes  <sheet.json> <folder>                      try the rule for Go tests with the same name; needs Docker
//   scripted <sheet.json> <arm> <setting> <n> <folder>  one run with agents that type in the reference
//   rehearse <sheet.json> <arm> <setting> <n> <folder>  the same with the real tools, and a stand-in for the models
// Building once for many runs, on this or another machine:
//   kit      <file>                                     build what every run needs, and pack it
//   unpack   <file>                                     put it in place, before scripted, rehearse or live
// Around a batch of live runs:
//   keys     <folder>                                   make the pair of keys that seals results
//   pack     <task folder> <tasks.tsv> <gradings.json> <pilot task> <out>  put all tasks into one secret
//   plan     <step> <runs>                              the run numbers, for a job matrix
//   live     <run> <folder>                             one run with real models, sealed
//   prove    <number> <folder>                          verify a counted task by its number, sealed
//   gradings <private key> <folder> <out.json>          what all checked tasks taught us, for pack
//   collect  <workflow run> <folder>                    download a batch's sealed files
//   open     <private key> <sealed file> <folder>       unpack one of them
//   stuck    <private key> <folder>                     pilot runs that took all their time, and what each was waiting for
//   results  <private key> <packed tasks> <folder> <out.csv>  one line per run, for the analysis
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveAgents } from './agents/live.mjs';
import { scriptedAgents } from './agents/scripted.mjs';
import { openStandIn, withHalves } from './agents/stand-in.mjs';
import { openSealed, proveCounted, proveTask, readGradings, readResults, readStuck, runLive, sealedJob, takeSecret } from './lib/batch.mjs';
import { makeDir } from './lib/box.mjs';
import { packTasks, unpackTasks } from './lib/bundle.mjs';
import { packKit, unpackKit } from './lib/kit.mjs';
import { oneRun } from './lib/one-run.mjs';
import { pickRuns } from './lib/plan.mjs';
import { toCsv } from './lib/rows.mjs';
import { makeKeys } from './lib/seal.mjs';
import { loadSheet, loadTask, verifySheet } from './lib/task.mjs';
import { checkClashRule } from './lib/verify.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO = 'Team-Commonly/commonly';

const log = (line) => process.stdout.write(`${line}\n`);

// A sheet doesn't say who owns what, and agents without a model don't read it.
const NO_OWNERS = { added_sentences: [], requests: { owner_1: 'You own the new files.', owner_2: 'You own the changes to existing files.' } };

// One run without a model. Its files hold the reference solution, so they leave
// sealed as well.
async function withoutModel([file, arm, setting, n, folder], makeAgents) {
  const task = { ...loadSheet(file), ...NO_OWNERS };
  const { ok, record, error } = await sealedJob(makeDir(resolve(folder)), `${arm}-${setting}`, 'rehearsal.json', async (work, note) => {
    // Nobody is thinking here, so the owner's five minutes would only be a wait.
    const run = await oneRun({ task, run: { arm, setting, n: Number(n) }, work, makeAgents, limitMin: 60, askAfterMs: 2000, log: note });
    return { ok: run.result?.pass === true, record: run };
  });
  const how = error || record.error ? 'broke in the runner' : record.lost ?? (ok ? 'passed' : `failed${record.result.why ? `, ${record.result.why}` : ''}`);
  log(`${arm}, ${setting}: ${how}${record?.minutes === undefined ? '' : `, ${record.minutes} minutes, ${record.restarts} restarts`}`);
  if (!ok) process.exitCode = 1;
  return record;
}

async function openRehearsal(folder) {
  const { services, close } = await openStandIn({ logFile: join(makeDir(join(resolve(folder), 'work')), 'stand-in.jsonl') });
  const agents = async (reference) => withHalves(liveAgents({
    keys: { anthropic: 'none', openai: 'none' }, services, capUsd: 5,
    label: 'NO MODEL. The real tools ran, and a stand-in with fixed replies answered them. This shows that the runner works. It says nothing about success, time or cost.',
  }), await reference());
  return { agents, close };
}

const commands = {
  sheet(file) {
    process.stdout.write(`${JSON.stringify(verifySheet(loadTask(file).task), null, 2)}\n`);
  },

  async verify(file, folder) {
    const sheet = loadSheet(file);
    if (!await proveTask(sheet, sheet.id, makeDir(resolve(folder)), { log })) process.exitCode = 1;
  },

  async clashes(file, folder) {
    const { ok, cases = [], error } = await sealedJob(makeDir(resolve(folder)), 'clashes', 'clashes.json', (work) => checkClashRule(loadSheet(file), work));
    for (const { name, right, seen } of cases) log(`${name}: ${right ? 'as it should be' : 'WRONG'} ${JSON.stringify(seen)}`);
    if (error) log('it broke before the end');
    if (!ok) process.exitCode = 1;
  },

  async scripted(...args) {
    await withoutModel(args, async (reference) => scriptedAgents(await reference()));
  },

  async rehearse(file, arm, setting, n, folder) {
    const standIn = await openRehearsal(folder);
    try {
      const record = await withoutModel([file, arm, setting, n, folder], standIn.agents);
      // The real tools ran, so their transcripts must be there and readable.
      const unread = record?.at_the_end?.agents.filter((agent) => !agent.last_tool_call?.returned_at || !agent.last_model_call).map((agent) => agent.name);
      if (unread?.length !== 0) {
        log(`no tool call or model call was found for ${unread ?? 'any agent'}`);
        process.exitCode = 1;
      }
    } finally {
      standIn.close();
    }
  },

  keys(folder) {
    const { publicKey, privateKey } = makeKeys();
    // The flag refuses to write over keys that results may be sealed with.
    writeFileSync(join(makeDir(resolve(folder)), 'private.pem'), privateKey, { mode: 0o600, flag: 'wx' });
    writeFileSync(join(folder, 'public.pem'), publicKey, { flag: 'wx' });
  },

  pack(folder, list, gradingsFile, repeated, out) {
    const files = readdirSync(folder).filter((name) => name.endsWith('.json')).map((name) => join(folder, name));
    const [head, ...rows] = readFileSync(list, 'utf8').trim().split('\n').map((line) => line.split('\t'));
    const text = packTasks({ files, counted: rows.map((row) => row[head.indexOf('task')]), repeated, gradings: JSON.parse(readFileSync(gradingsFile, 'utf8')) });
    writeFileSync(out, text, { mode: 0o600, flag: 'wx' });
    log(`${rows.length} counted tasks, ${text.length} bytes`);
  },

  kit: (file) => packKit(resolve(file), ROOT),
  unpack: (file) => unpackKit(resolve(file), ROOT),

  plan(step, runs) {
    log(JSON.stringify(pickRuns(step, runs, unpackTasks(takeSecret('BENCH_TASKS')))));
  },

  async live(run, folder) {
    const at = makeDir(resolve(folder));
    const standIn = process.env.BENCH_REHEARSAL === 'true' ? await openRehearsal(at) : null;
    try {
      if (!await runLive(run, at, { log, standIn })) process.exitCode = 1;
    } finally {
      standIn?.close();
    }
  },

  async prove(number, folder) {
    if (!await proveCounted(Number(number), makeDir(resolve(folder)), { log })) process.exitCode = 1;
  },

  open(keyFile, sealed, folder) {
    openSealed(readFileSync(keyFile, 'utf8'), sealed, makeDir(resolve(folder)));
  },

  gradings(keyFile, folder, out) {
    const checks = readGradings(resolve(folder), readFileSync(keyFile, 'utf8'));
    writeFileSync(out, JSON.stringify(Object.fromEntries(checks.filter((check) => check.ok).map((check) => [check.task, check.grading])), null, 2), { mode: 0o600 });
    for (const { notes, grading, ...check } of checks) log(JSON.stringify(check));
  },

  collect(id, folder) {
    const into = makeDir(resolve(folder));
    const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 << 20 });
    gh('run', 'download', id, '-R', REPO, '-p', 'sealed-*', '-D', into);
    const jobs = JSON.parse(gh('api', '--paginate', '--slurp', `repos/${REPO}/actions/runs/${id}/jobs?per_page=100`)).flatMap((page) => page.jobs)
      .map((job) => ({ job, run: job.name.match(/^run \((.+)\)$/)?.[1] })).filter(({ run }) => run)
      .map(({ job, run }) => ({ run, messages: job.conclusion === 'success' ? [] : JSON.parse(gh('api', `repos/${REPO}/check-runs/${job.id}/annotations`)).map((note) => note.message) }));
    writeFileSync(join(into, `batch-${id}.json`), JSON.stringify(jobs));
  },

  stuck(keyFile, folder) {
    for (const run of readStuck(resolve(folder), readFileSync(keyFile, 'utf8'))) log(JSON.stringify(run));
  },

  results(keyFile, packed, folder, out) {
    const rows = readResults(resolve(folder), readFileSync(keyFile, 'utf8'), unpackTasks(readFileSync(packed, 'utf8')));
    writeFileSync(out, toCsv(rows), { mode: 0o600 });
    // Only what says nothing about any arm.
    log(`${rows.length} runs, ${rows.filter((row) => row.lost).length} of them lost`);
  },
};

const [name, ...args] = process.argv.slice(2);
const command = Object.hasOwn(commands, name ?? '') ? commands[name] : null;
const wanted = command && (command.length || 5); // scripted takes its five as a list
if (!command || args.length !== wanted) {
  const [, ...lines] = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n');
  process.stderr.write(`${lines.slice(0, lines.findIndex((line) => !line.startsWith('//'))).map((line) => line.slice(3)).join('\n')}\n`);
  process.exit(2);
}

// The log of a CI job is public. An error of one of these can name a task, a
// hidden test or an arm, or quote the packed tasks, so only what kind of error
// it was gets out.
if (['plan', 'live', 'prove', 'verify', 'clashes', 'scripted', 'rehearse'].includes(name)) {
  const quiet = (error) => { log(`${name} stopped: ${error.constructor.name}`); process.exit(1); };
  process.on('uncaughtException', quiet);
  process.on('unhandledRejection', quiet);
}
await command(...args);

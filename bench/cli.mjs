#!/usr/bin/env node
// node bench/cli.mjs sheet <task.json>            print the task's verify sheet
// node bench/cli.mjs verify <sheet.json> <folder> prove the task; needs Docker
// node bench/cli.mjs scripted <sheet.json> <arm> <n> <folder>
//                                                 run n of the arm without a model
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { scriptedAgents } from './agents/scripted.mjs';
import { getArm } from './arms/index.mjs';
import { makeDir, prepareImage } from './lib/box.mjs';
import { makeGrader, scoreRun } from './lib/grade.mjs';
import { runTask } from './lib/run.mjs';
import { loadSheet, loadTask, verifySheet } from './lib/task.mjs';
import { fetchUpstream } from './lib/upstream.mjs';
import { verifyTask } from './lib/verify.mjs';

const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_STEP_SUMMARY } = process.env;
const RUN_URL = GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : null;

const log = (line) => process.stdout.write(`${line}\n`);

const commands = {
  sheet(file) {
    process.stdout.write(`${JSON.stringify(verifySheet(loadTask(file).task), null, 2)}\n`);
  },

  async verify(file, folder) {
    const sheet = loadSheet(file);
    const work = resolve(folder);
    mkdirSync(work, { recursive: true });
    const result = await verifyTask(sheet, work, { runUrl: RUN_URL, log });
    const report = { ...result.report, task_sha256: sheet.task_sha256, verified: result.verified };
    writeFileSync(join(work, 'verify.json'), JSON.stringify(report, null, 2));
    process.stdout.write(`VERIFY ${JSON.stringify(report)}\n`);
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `### ${sheet.id}: ${result.ok ? 'verified' : 'NOT verified'}\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
    if (!result.ok) process.exitCode = 1;
  },

  async scripted(file, armId, n, folder) {
    const task = loadSheet(file);
    const arm = getArm(armId);
    const work = makeDir(resolve(folder));
    const upstream = await fetchUpstream(task.source, makeDir(join(work, 'upstream')));
    const grader = makeGrader(task, upstream, work);
    const image = await prepareImage(task);
    if (arm.layer) await arm.layer.prepare({ work });
    const agents = scriptedAgents(await grader.reference());
    // Nobody is thinking here, so the owner's five minutes would only be a wait.
    const record = await runTask({ task, image, arm, n: Number(n), agents, work, limitMin: 60, askAfterMs: 2000, log });
    record.result = await scoreRun(record, readFileSync(join(work, 'change.patch'), 'utf8'), grader);
    writeFileSync(join(work, 'record.json'), JSON.stringify(record, null, 2));
    log(`SCRIPTED ${JSON.stringify(record)}`);
    if (record.result.pass !== true) process.exitCode = 1;
  },
};

const [name, ...args] = process.argv.slice(2);
const command = commands[name];
if (!command || args.length !== command.length) {
  process.stderr.write('usage: bench/cli.mjs sheet <task.json>\n       bench/cli.mjs verify <sheet.json> <work folder>\n       bench/cli.mjs scripted <sheet.json> <arm> <n> <work folder>\n');
  process.exit(2);
}
await command(...args);

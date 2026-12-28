#!/usr/bin/env node
// node bench/cli.mjs sheet <task.json>            print the task's verify sheet
// node bench/cli.mjs verify <sheet.json> <folder> prove the task; needs Docker
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadSheet, loadTask, verifySheet } from './lib/task.mjs';
import { verifyTask } from './lib/verify.mjs';

const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_STEP_SUMMARY } = process.env;
const RUN_URL = GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : null;

const commands = {
  sheet(file) {
    process.stdout.write(`${JSON.stringify(verifySheet(loadTask(file).task), null, 2)}\n`);
  },

  async verify(file, folder) {
    const sheet = loadSheet(file);
    const work = resolve(folder);
    mkdirSync(work, { recursive: true });
    const result = await verifyTask(sheet, work, { runUrl: RUN_URL, log: (line) => process.stdout.write(`${line}\n`) });
    const report = { ...result.report, task_sha256: sheet.task_sha256, verified: result.verified };
    writeFileSync(join(work, 'verify.json'), JSON.stringify(report, null, 2));
    process.stdout.write(`VERIFY ${JSON.stringify(report)}\n`);
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `### ${sheet.id}: ${result.ok ? 'verified' : 'NOT verified'}\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
    if (!result.ok) process.exitCode = 1;
  },
};

const [name, ...args] = process.argv.slice(2);
const command = commands[name];
if (!command || args.length !== command.length) {
  process.stderr.write('usage: bench/cli.mjs sheet <task.json>\n       bench/cli.mjs verify <sheet.json> <work folder>\n');
  process.exit(2);
}
await command(...args);

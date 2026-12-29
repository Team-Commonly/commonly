#!/usr/bin/env node
// One table from the reports of all shards.  node merge.mjs <dir with report.json files> <shards expected>
import fs from 'node:fs';
import path from 'node:path';
import { merge, toMarkdown } from './lib/report.mjs';

const [dir, expected] = [process.argv[2], Number(process.argv[3])];
const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => path.basename(f) === 'report.json') : [];
const markdown = toMarkdown(merge(files.sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))), expected));
console.log(markdown);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);

#!/usr/bin/env node
// One table per mode from the reports of all parts.
//   node merge.mjs <dir with report.json files> <parts per mode> <expected modes, comma-separated>
import fs from 'node:fs';
import path from 'node:path';
import { allModes } from './lib/report.mjs';

const [dir, parts, modes = ''] = process.argv.slice(2);
const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => path.basename(f) === 'report.json') : [];
const reports = files.sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
const markdown = allModes(reports, Number(parts), modes.split(',').filter(Boolean));
console.log(markdown);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);

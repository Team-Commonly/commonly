// Throwaway: runs the command the refusal names, then reads the version of the codex it named.
import { spawnSync } from 'node:child_process';
import { publicCodexToolsError } from '../src/lib/adapters/codex-tool-probe.js';
const sh = (c) => spawnSync('sh', ['-c', c], { encoding: 'utf8', env: { ...process.env, CODEX_NON_INTERACTIVE: '1' } });
const before = sh('codex --version').stdout.trim();
const { message, workingVersion } = publicCodexToolsError({ version: '0.176.0', model: null, tools: ['x'], path: process.env.PATH });
console.log('RESULT-881 hint |', message.slice(message.indexOf('This agent starts')));
const file = /This agent starts (.+?)\. (?:Replace|Remove)/.exec(message)[1];
if (/Remove that copy/.test(message)) console.log('RESULT-881 remove |', sh(process.env.REMOVE).status);
const command = /\(((?:npm|curl) [^)]*)\)/.exec(message)[1];
const run = sh(command);
console.log('RESULT-881 ran |', command, '| exit', run.status, run.status ? run.stderr.slice(-400) : '');
const after = sh('hash -r; command -v codex; codex --version').stdout.trim().split('\n');
console.log('RESULT-881 was', before, '| now', after.join(' '), '| the named file:', sh(`'${file}' --version`).stdout.trim() || 'gone');
if (!after.at(-1).endsWith(workingVersion)) { console.log('RESULT-881 FAILED'); process.exit(1); }

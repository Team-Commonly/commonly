/**
 * F882: turns the daily reads of newest-agent-tools.mjs into one open issue.
 *
 *   node cli/scripts/newest-agent-tools-report.mjs <folder with the reads>
 *
 * The workflow runs this only when every read succeeded, and a missing one ends
 * it here too, so a run that broke neither opens nor closes the issue. The issue
 * says what was found last: a day with the same result adds nothing.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LABEL = 'newest-agent-tools';
const SYSTEMS = { darwin: 'macOS', linux: 'Linux' };
// Each product and the systems the workflow reads it on.
const READ_ON = {
  Codex: ['darwin', 'linux'],
  'Codex (OpenAI\'s installer)': ['darwin'],
  'Claude Code': ['darwin', 'linux'],
};
const TITLE = 'The newest Codex or Claude Code has tools we haven\'t checked';

// Names come from somebody else's release: nothing in them may act as markdown.
const plain = (text) => String(text).replace(/[^\w.:/-]/g, '?');

// The product's row in the issue, if it has a tool nobody has checked.
const rowOf = ([product, systems], reads) => {
  const own = systems.map((os) => {
    const read = reads.find((one) => one.product === product && one.os === os);
    if (!read) throw new Error(`no read of ${product} on ${SYSTEMS[os]}`);
    return read;
  });
  const names = [...new Set(own.flatMap((read) => read.unknown))].sort();
  if (names.length === 0) return [];
  const tools = names.map((name) => {
    const on = own.filter((read) => read.unknown.includes(name)).map((read) => SYSTEMS[read.os]);
    return `\`${plain(name)}\`${on.length === own.length ? '' : ` (${on.join(', ')} only)`}`;
  });
  return [`| ${product} ${plain(own[0].version)} | ${tools.join(', ')} |`];
};

/** What to do with the open issue (null if there is none) after these reads. */
export const nextStep = (issue, reads, runUrl) => {
  const rows = Object.entries(READ_ON).flatMap((product) => rowOf(product, reads));
  if (rows.length === 0) return issue ? { action: 'close', comment: `Nothing new left: ${runUrl}` } : { action: 'none' };
  const table = ['| Newest version | Tools not checked yet |', '|---|---|', ...rows, ''].join('\n');
  // The blank line ends the table, so a shorter one isn't found in a longer one.
  // A browser may save an edit with Windows line ends.
  if (issue?.body.replace(/\r/g, '').includes(`${table}\n`)) return { action: 'none' };
  const text = [
    table,
    ...(rows.some((row) => row.startsWith('| Codex'))
      ? ['On Codex, a public agent that is offered one of these refuses messages until we\'ve checked it.', '']
      : []),
    `Found by ${runUrl}`,
  ].join('\n');
  const body = `${text}\n\nThis issue closes by itself when a daily run finds nothing new. Closed by hand, it comes back with the next run.`;
  return issue ? { action: 'update', body, comment: text } : { action: 'open', body };
};

export const report = (reads, runUrl, gh) => {
  const [issue = null] = JSON.parse(gh('issue', 'list', '--label', LABEL, '--state', 'open', '--json', 'number,body', '--limit', '1'));
  const { action, body, comment } = nextStep(issue, reads, runUrl);
  if (action === 'open') {
    gh('label', 'create', LABEL, '--force', '--description', 'Opened and closed by the daily check of the newest Codex and Claude Code');
    gh('issue', 'create', '--label', LABEL, '--title', TITLE, '--body', body);
  } else if (action === 'update') {
    // The comment first: if it fails, the next run sees the old text and tries again.
    gh('issue', 'comment', String(issue.number), '--body', comment);
    gh('issue', 'edit', String(issue.number), '--body', body);
  } else if (action === 'close') {
    gh('issue', 'close', String(issue.number), '--comment', comment);
  }
  return action;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_SERVER_URL: server } = process.env;
  const folder = process.argv[2];
  const reads = readdirSync(folder).filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
  reads.forEach(({
    product, version, os, unknown,
  }) => console.log(`${product} ${version} on ${os}: ${unknown.map(plain).join(', ') || 'nothing new'}`));
  const gh = (...args) => execFileSync('gh', [...args, '--repo', repo], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  console.log(`issue: ${report(reads, `${server}/${repo}/actions/runs/${run}`, gh)}`);
}

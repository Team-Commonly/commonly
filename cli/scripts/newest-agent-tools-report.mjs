/**
 * F882: turns the daily reads of newest-agent-tools.mjs into one open issue.
 *
 *   node cli/scripts/newest-agent-tools-report.mjs <folder with the reads>
 *
 * The issue says what was found last, so a day with the same result adds
 * nothing. Only a product that was read on every system counts as read: after a
 * broken read its part of the issue stays as it was, and the issue can't close.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LABEL = 'newest-agent-tools';
const PRODUCTS = ['Codex', 'Claude Code'];
const SYSTEMS = { darwin: 'macOS', linux: 'Linux' };
const TITLE = 'The newest Codex or Claude Code has tools we haven\'t checked';
const STATE = /<!-- found: (\[.*\]) -->/;

// Names come from somebody else's release: nothing in them may act as markdown.
const plain = (text) => String(text).replace(/[^\w.:/-]/g, '?');

const isRead = (product, reads) => Object.keys(SYSTEMS)
  .every((os) => reads.some((read) => read.product === product && read.os === os));

const foundNow = (product, reads) => {
  const own = reads.filter((read) => read.product === product);
  const names = [...new Set(own.flatMap((read) => read.unknown))].sort();
  if (names.length === 0) return [];
  return [{
    product,
    version: plain(own[0].version),
    tools: names.map((name) => {
      const on = own.filter((read) => read.unknown.includes(name)).map((read) => SYSTEMS[read.os]);
      return on.length === own.length ? plain(name) : `${plain(name)} (${on.join(', ')} only)`;
    }),
  }];
};

const describe = (found, runUrl) => [
  '| Newest version | Tools not checked yet |',
  '|---|---|',
  ...found.map(({ product, version, tools }) => `| ${product} ${version} | ${tools.map((tool) => `\`${tool}\``).join(', ')} |`),
  '',
  ...(found.some(({ product }) => product === 'Codex')
    ? ['A public agent on this Codex version refuses messages until we\'ve checked them.', '']
    : []),
  `Found by ${runUrl}`,
].join('\n');

/** What to do with the open issue (null if there is none) after these reads. */
export const nextStep = (issue, reads, runUrl) => {
  const before = JSON.parse(STATE.exec(issue?.body || '')?.[1] || '[]');
  const found = PRODUCTS.flatMap((product) => (isRead(product, reads)
    ? foundNow(product, reads)
    : before.filter((row) => row.product === product)));
  if (found.length === 0) {
    return issue && PRODUCTS.every((product) => isRead(product, reads))
      ? { action: 'close', comment: `Nothing new left, on both systems: ${runUrl}` }
      : { action: 'none' };
  }
  const text = describe(found, runUrl);
  const body = `${text}\n\nThis issue closes by itself when a daily run finds nothing new.\n\n<!-- found: ${JSON.stringify(found)} -->`;
  if (!issue) return { action: 'open', body };
  return JSON.stringify(found) === JSON.stringify(before) ? { action: 'none' } : { action: 'update', body, comment: text };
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

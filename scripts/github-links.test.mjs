// Every link from shipped text to a file in this repository points at a file
// that exists. A rename leaves such a link on GitHub's 404 page, and nothing
// else notices: the links sit in components, in guide content and inside
// copyable command samples.
//
// Run: node --test scripts/github-links.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = ['frontend/src', 'cli/src', 'commonly-mcp/src'];

const LINK = /github\.com\/Team-Commonly\/commonly\/(?:blob|tree)\/main\/([\w./-]+)/g;

/** The repository paths `text` links to. A full stop ending the sentence is not part of one. */
const linkedPaths = (text) => [...text.matchAll(LINK)].map(([, path]) => path.replace(/[./]+$/, ''));

const links = SOURCES.flatMap((source) => readdirSync(join(ROOT, source), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .flatMap((entry) => {
    const file = join(entry.parentPath ?? entry.path, entry.name);
    return linkedPaths(readFileSync(file, 'utf8')).map((path) => ({ file: file.slice(ROOT.length + 1), path }));
  }));

test('a link is read up to its anchor, and from inside a command sample', () => {
  assert.deepEqual(linkedPaths('https://github.com/Team-Commonly/commonly/blob/main/docs/cli/dsh.md#session-data'), ['docs/cli/dsh.md']);
  assert.deepEqual(linkedPaths('# See github.com/Team-Commonly/commonly/blob/main/docs/cli/opencode.md.\\ncommonly login'), ['docs/cli/opencode.md']);
  assert.deepEqual(linkedPaths('https://github.com/someone/else/blob/main/docs/gone.md'), []);
});

test('the check sees the links it is for', () => {
  const files = new Set(links.map(({ file }) => file));
  for (const file of ['frontend/src/v2/components/V2AgentBYO.tsx', 'frontend/src/content/guides.json', 'cli/src/index.js']) {
    assert.ok(files.has(file), `no repository link found in ${file}`);
  }
});

test('every linked file exists', () => {
  const broken = links.filter(({ path }) => !existsSync(join(ROOT, path)));
  assert.deepEqual(broken, []);
});

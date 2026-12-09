#!/usr/bin/env node
// A new PostgreSQL migration must sort after every migration main has now.
//
// The boot runner (backend/config/run-pg-migrations.ts) matches the applied
// history to the sorted file list by position. A file that sorts before a
// migration an instance has already run stops that backend at start with
// "PostgreSQL migration history mismatch". A PR's own merge base can't show
// this: a PR that branched before a higher number merged is still green
// against that base. So this reads main as it is now (or, in the merge queue,
// main plus the PRs ahead) and fails until the PR takes the next free number.
//
//   node scripts/check-migration-order.mjs --main <ref> [--head <ref>]
//
// It compares the migration files the change adds since its merge base with
// <main> against the files <main> holds.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DIR = 'backend/config/migrations/';
// The shape the runner accepts; anything else it refuses at boot on its own.
const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

/** The bare file name of a migration path, or null for anything else. */
export const migrationName = (path) => {
  if (!String(path).startsWith(DIR)) return null;
  const name = path.slice(DIR.length);
  return NAME.test(name) ? name : null;
};

const version = (name) => Number(name.slice(0, 4));
const withVersion = (name, next) => `${String(next).padStart(4, '0')}${name.slice(4)}`;

/**
 * The added migrations that don't sort after main's newest, each with the
 * name it should take. The added files keep their order among themselves: each
 * moves just past main's newest, or past the added file before it.
 */
export function findOutOfOrder({ mainFiles, addedFiles }) {
  const onMain = new Set(mainFiles);
  const newest = [...mainFiles].sort().pop() || null;
  let floor = newest ? version(newest) : 0;
  const renames = [];
  for (const name of [...new Set(addedFiles)].filter((file) => !onMain.has(file)).sort()) {
    if (version(name) > floor) {
      floor = version(name);
    } else {
      floor += 1;
      renames.push({ from: name, to: withVersion(name, floor) });
    }
  }
  return { newest, renames };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const names = (text) => text.split('\n').map((line) => migrationName(line.trim())).filter(Boolean);

const main = () => {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
  const mainRef = opt('--main');
  const head = opt('--head') || 'HEAD';
  if (!mainRef) {
    console.error('usage: check-migration-order.mjs --main <ref> [--head <ref>]');
    process.exit(2);
  }
  // No fallback on a git failure: a base this check can't read must stop it, not pass it.
  const mainFiles = names(git('ls-tree', '--name-only', mainRef, '--', DIR));
  const base = git('merge-base', mainRef, head).trim();
  const addedFiles = names(git('diff', '--no-renames', '--diff-filter=A', '--name-only', base, head, '--', DIR));
  const added = addedFiles.filter((name) => !mainFiles.includes(name));
  if (!added.length) {
    console.log('· this change adds no migration');
    return;
  }
  const { newest, renames } = findOutOfOrder({ mainFiles, addedFiles });
  for (const { from, to } of renames) {
    console.log(`::error file=${DIR}${from}::${from} doesn't sort after ${newest}, the newest migration on main. `
      + 'The boot runner matches applied history to the sorted files by position, so a backend that already ran '
      + `${newest} would stop at start with "history mismatch". Rename it to ${to}, the next free number, and `
      + 'change its name everywhere it appears (the SHIPPED list in backend/__tests__/service/pgMigrations.test.js).');
  }
  if (renames.length) {
    console.log(`${renames.length} migration(s) out of order against main`);
    process.exit(1);
  }
  console.log(`✓ ${added.join(', ')} ${added.length === 1 ? 'sorts' : 'sort'} after ${newest || 'an empty directory'}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

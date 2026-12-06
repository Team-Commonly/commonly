/**
 * The boot runner (config/run-pg-migrations.ts) refuses two files with one
 * version number, so a duplicate takes down every backend that boots it. The
 * runner's own test is Tier 1, which runs after merge, not in the merge queue:
 * two open PRs that each claim the next number would both pass the queue and
 * the second to land would break staging's boot. This unit check runs in the
 * queue and fails the second one, which then takes the next free number.
 *
 * Take a number above every file on main, never a gap below one: the runner
 * also refuses a file that sorts before history it has already applied.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '../../../config/migrations');

describe('PostgreSQL migration file names', () => {
  const names = fs.readdirSync(DIR).filter((name) => name.endsWith('.sql')).sort();

  test('every file is NNNN_snake_name.sql, the shape the runner accepts', () => {
    expect(names.length).toBeGreaterThan(0);
    names.forEach((name) => expect(name).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/));
  });

  test('no two files share a version number', () => {
    const byVersion = new Map();
    names.forEach((name) => {
      const version = name.slice(0, 4);
      byVersion.set(version, [...(byVersion.get(version) || []), name]);
    });
    const duplicates = [...byVersion.values()].filter((files) => files.length > 1);
    expect(duplicates).toEqual([]);
  });
});

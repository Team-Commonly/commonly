/**
 * Every copy of these packages in the lockfile is at or above the version that
 * fixes its known high-severity advisories, so a lockfile regeneration can't
 * quietly bring a vulnerable copy back into the image.
 *
 * Only fixes inside the current major line are pinned here. Advisories fixed
 * only in a new major (most of tar's, fixed in 8.x) need that move first.
 */
const path = require('node:path');
const semver = require('semver');

const lock = require(path.join(__dirname, '../../../package-lock.json'));

const FLOORS = {
  'engine.io': '6.6.13', // CVE-2026-137200 (6.6.12), CVE-2026-144306 (6.6.13)
  'follow-redirects': '1.16.2', // CVE-2026-116689
  tar: '7.5.24', // CVE-2026-140242
  ws: '8.23.0', // CVE-2026-140009
};

const copiesOf = (name) => Object.entries(lock.packages)
  .filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
  .map(([key, entry]) => ({ key, version: entry.version }));

describe.each(Object.entries(FLOORS))('%s', (name, floor) => {
  test('is in the lockfile', () => {
    expect(copiesOf(name).length).toBeGreaterThan(0);
  });

  test(`every copy is at least ${floor}`, () => {
    const below = copiesOf(name).filter(({ version }) => semver.lt(version, floor));
    expect(below).toEqual([]);
  });
});

test('the overrides pin the fixed versions, not the vulnerable ones', () => {
  const { overrides } = require(path.join(__dirname, '../../../package.json'));
  expect(semver.gte(overrides.tar, FLOORS.tar)).toBe(true);
  expect(semver.gte(overrides.ws, FLOORS.ws)).toBe(true);
});

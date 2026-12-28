/**
 * Every copy of these packages in the lockfile is at or above the version that
 * fixes its known high-severity advisories, so a lockfile regeneration can't
 * quietly bring a vulnerable copy back into the image.
 *
 * Only fixes inside the current major line are pinned here. Advisories fixed
 * only in a new major (most of tar's, fixed in 8.x) need that move first.
 */
const path = require('node:path');

const lock = require(path.join(__dirname, '../../../package-lock.json'));

// Plain x.y.z releases only, which is all these four packages publish.
const below = (version, floor) => {
  const a = version.split('.').map(Number);
  const b = floor.split('.').map(Number);
  const i = a.findIndex((part, n) => part !== b[n]);
  return i !== -1 && a[i] < b[i];
};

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
    expect(copiesOf(name).filter(({ version }) => below(version, floor))).toEqual([]);
  });
});

test('the overrides pin the fixed versions, not the vulnerable ones', () => {
  const { overrides } = require(path.join(__dirname, '../../../package.json'));
  expect(below(overrides.tar, FLOORS.tar)).toBe(false);
  expect(below(overrides.ws, FLOORS.ws)).toBe(false);
});

test('the version comparison orders by number, not by text', () => {
  expect(below('7.5.22', '7.5.24')).toBe(true);
  expect(below('8.9.0', '8.23.0')).toBe(true);
  expect(below('8.23.2', '8.23.0')).toBe(false);
  expect(below('6.6.13', '6.6.13')).toBe(false);
  expect(below('1.16.3', '1.16.2')).toBe(false);
});

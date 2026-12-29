// @ts-nocheck
// The first real digest run (2026-10-17 06:01Z) sent one of its three emails to
// a verified operator account on `@ops.commonly.invalid`, which can never deliver.
import { isReservedEmailDomain } from '../../../utils/reservedEmailDomain';

describe('isReservedEmailDomain', () => {
  test.each([
    'connector-ops@ops.commonly.invalid',
    'a@x.test',
    'a@site.example',
    'a@localhost',
    'A@OPS.COMMONLY.INVALID',
    'a@ops.commonly.invalid.',
    // sprint-review on #2298: these failed open with a single-dot strip.
    'a@invalid..',
    'a@ops.commonly.invalid..',
    'a@ invalid',
  ])('%s is reserved', (email) => {
    expect(isReservedEmailDomain(email)).toBe(true);
  });

  test.each([
    'person@gmail.com',
    'a@invalid.com',
    'a@test-co.io',
    'a@notinvalid',
    'a@example.com',
  ])('%s is an ordinary domain', (email) => {
    expect(isReservedEmailDomain(email)).toBe(false);
  });

  test.each([
    ['a@', false],
    ['a@.', false],
    ['a@...', false],
    ['a@x..invalid', true],
    ['a@invalid. .', false],
    ['a@.invalid.co', false],
    ['a.b@c@x.test...', true],
    ['a@example. ', true],
  ])('%s: %s', (email, reserved) => {
    expect(isReservedEmailDomain(email)).toBe(reserved);
  });

  test('reads any address a row can hold', () => {
    const dots = '.'.repeat(95000);
    const start = performance.now();
    expect(isReservedEmailDomain(`a@invalid${dots}`)).toBe(true);
    expect(isReservedEmailDomain(`a@${dots}com`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test('anything that is not an address is not reserved', () => {
    expect(isReservedEmailDomain(undefined)).toBe(false);
    expect(isReservedEmailDomain('')).toBe(false);
    expect(isReservedEmailDomain('no-at-sign.invalid')).toBe(false);
  });
});

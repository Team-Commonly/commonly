import {
  captureFirstTouchRef, cleanRef, readFirstTouchRef, readFirstTouchSource,
} from './firstTouch';
import { browserSignal } from './usageEvents';

const inZone = (timeZone?: string) => jest.spyOn(Intl, 'DateTimeFormat')
  .mockReturnValue({ resolvedOptions: () => ({ timeZone }) } as unknown as Intl.DateTimeFormat);

beforeEach(() => { inZone('America/New_York'); });
afterEach(() => {
  localStorage.clear();
  jest.restoreAllMocks();
});

describe('first-touch ref', () => {
  test('keeps the first ref a browser arrives with, and only the first', () => {
    expect(captureFirstTouchRef('?ref=X')).toBe('x');
    expect(captureFirstTouchRef('?ref=hn')).toBeNull();
    expect(readFirstTouchRef()).toBe('x');
  });

  test('a ref beside other params is still read (the re-engagement deep link)', () => {
    expect(captureFirstTouchRef('?mode=hosted&ref=email')).toBe('email');
  });

  test('a link without a ref, or with a dirty one, keeps nothing', () => {
    expect(captureFirstTouchRef('?next=/v2')).toBeNull();
    expect(captureFirstTouchRef('?ref=%3Cscript%3E')).toBeNull();
    expect(readFirstTouchRef()).toBeUndefined();
    // A dirty first ref does not use up the first touch.
    expect(captureFirstTouchRef('?ref=x')).toBe('x');
  });

  test('a stored value that is not a clean code reads as no ref', () => {
    localStorage.setItem('commonly.firstTouchRef', JSON.stringify({ ref: '<b>' }));
    expect(readFirstTouchRef()).toBeUndefined();
    localStorage.setItem('commonly.firstTouchRef', 'not json');
    expect(readFirstTouchRef()).toBeUndefined();
  });

  test('storage that throws (a private window) is no ref, never an error', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(captureFirstTouchRef('?ref=x')).toBeNull();
    expect(readFirstTouchRef()).toBeUndefined();
  });

  test('with Do Not Track or Global Privacy Control on, nothing is kept or sent, an earlier touch included', () => {
    localStorage.setItem('commonly.signupSource.v1', JSON.stringify({ ref: 'x' }));
    expect(readFirstTouchSource()).toMatchObject({ ref: 'x' });
    for (const [name, value] of [['doNotTrack', '1'], ['globalPrivacyControl', true]] as const) {
      localStorage.removeItem('commonly.firstTouchRef');
      Object.defineProperty(navigator, name, { value, configurable: true });
      expect(captureFirstTouchRef('?ref=x')).toBeNull();
      expect(localStorage.getItem('commonly.firstTouchRef')).toBeNull();
      localStorage.setItem('commonly.firstTouchRef', JSON.stringify({ ref: 'x' }));
      expect(readFirstTouchRef()).toBeUndefined();
      expect(readFirstTouchSource()).toBeUndefined();
      delete (navigator as unknown as Record<string, unknown>)[name];
    }
    expect(readFirstTouchRef()).toBe('x');
  });

  test('in a European or unreadable time zone, nothing is kept or sent, an earlier touch included', () => {
    const kept = JSON.stringify({ ref: 'x' });
    for (const zone of ['Europe/Berlin', 'Atlantic/Azores', 'Atlantic/Reykjavik', 'Africa/Ceuta', 'Arctic/Longyearbyen', undefined]) {
      localStorage.clear();
      inZone(zone);
      expect(captureFirstTouchRef('?ref=x')).toBeNull();
      expect(localStorage.length).toBe(0);
      localStorage.setItem('commonly.firstTouchRef', kept);
      localStorage.setItem('commonly.signupSource.v1', kept);
      expect(readFirstTouchRef()).toBeUndefined();
      expect(readFirstTouchSource()).toBeUndefined();
    }
    inZone('America/Sao_Paulo');
    expect(readFirstTouchRef()).toBe('x');
  });

  test('a European time zone does not count as a signal for usage records', () => {
    inZone('Europe/Berlin');
    expect(browserSignal()).toBe(false);
  });

  test('a signed-in browser keeps no new ref', () => {
    localStorage.setItem('token', 't');
    expect(captureFirstTouchRef('?ref=x')).toBeNull();
    expect(localStorage.getItem('commonly.firstTouchRef')).toBeNull();
  });

  test('the same rule as the backend: short, plain, lower-cased', () => {
    expect(cleanRef(' X-Thread_2 ')).toBe('x-thread_2');
    expect(cleanRef('a'.repeat(33))).toBeNull();
    expect(cleanRef('https://evil.example')).toBeNull();
    expect(cleanRef('__proto__')).toBeNull();
    expect(cleanRef('Constructor')).toBeNull();
  });
});

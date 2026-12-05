/**
 * turn-report.test.mjs — what a seat with no machine row tells its instance
 * when a turn ends: harness, version, outcome and a fixed code, never text.
 */
import { jest } from '@jest/globals';
import { TURN_REPORT_REFRESH_MS, createTurnReporter, reportableVersion } from '../src/lib/turn-report.js';

const reporter = ({ version = '0.125.0', post = jest.fn(async () => ({ recorded: true })), clock } = {}) => {
  const detect = jest.fn(async () => (version === null ? null : { path: '/x/codex', version }));
  let now = Date.parse('2026-12-04T00:13:19Z');
  const report = createTurnReporter({ client: { post }, harness: 'codex', detect, now: clock || (() => now) });
  return { report, post, detect, advance: (ms) => { now += ms; } };
};

describe('createTurnReporter', () => {
  test('a failed turn sends its harness, version and code, and nothing else', async () => {
    const { report, post } = reporter();
    await report.settled({ outcome: 'failed', reason: 'login' });
    expect(post).toHaveBeenCalledWith('/api/agents/runtime/turn-report',
      { harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'login' });
  });

  test('a completed turn sends no reason, whatever it was given', async () => {
    const { report, post } = reporter();
    await report.settled({ outcome: 'completed', reason: 'login' });
    expect(post.mock.calls[0][1]).toEqual({ harness: 'codex', version: '0.125.0', outcome: 'completed', reason: null });
  });

  test('the same state again is not sent, but a failure is sent again after the refresh', async () => {
    const { report, post, advance } = reporter();
    await report.settled({ outcome: 'failed', reason: null });
    await report.settled({ outcome: 'failed', reason: null });
    expect(post).toHaveBeenCalledTimes(1);
    advance(TURN_REPORT_REFRESH_MS);
    await report.settled({ outcome: 'failed', reason: null });
    expect(post).toHaveBeenCalledTimes(2);
    await report.settled({ outcome: 'completed' });
    await report.settled({ outcome: 'completed' });
    advance(TURN_REPORT_REFRESH_MS);
    await report.settled({ outcome: 'completed' });
    expect(post).toHaveBeenCalledTimes(3);
  });

  test('the version is read once', async () => {
    const { report, detect } = reporter();
    await report.settled({ outcome: 'failed', reason: null });
    await report.settled({ outcome: 'completed' });
    expect(detect).toHaveBeenCalledTimes(1);
  });

  test('a refused or failed send never throws', async () => {
    const post = jest.fn(async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); });
    const { report } = reporter({ post });
    await expect(report.settled({ outcome: 'failed', reason: null })).resolves.toBe(false);
  });

  test('a harness that reports no version sends null', async () => {
    const { report, post } = reporter({ version: null });
    await report.settled({ outcome: 'completed' });
    expect(post.mock.calls[0][1].version).toBeNull();
  });
});

describe('reportableVersion', () => {
  test.each([
    ['codex-cli 0.125.0', '0.125.0'],
    ['2.1.337 (Claude Code)', '2.1.337'],
    ['0.42.0-rc.3', '0.42.0-rc.3'],
    ['1.4', '1.4'],
  ])('reads %j as %j', (raw, version) => {
    expect(reportableVersion(raw)).toBe(version);
  });

  test.each([null, undefined, '', 'unknown', 42, 'v/Users/x/bin'])('gives null for %j', (raw) => {
    expect(reportableVersion(raw)).toBeNull();
  });
});

/**
 * turn-report.test.mjs — what a seat with no machine row tells its instance
 * when a turn ends: harness, version, outcome and a fixed code, never text.
 */
import { jest } from '@jest/globals';
import {
  TURN_FAILURE_MAX_MS, TURN_REPORT_REFRESH_MS, createTurnReporter, reportableVersion, turnFailureFacts,
} from '../src/lib/turn-report.js';
import { adapterFailure } from '../src/lib/upstream-refusal.js';
import { installedCliVersion } from '../src/lib/update-check.js';

// F873: the version goes in the address, where a server from before it ignores it.
const REPORT_PATH = `/api/agents/runtime/turn-report?cli=${installedCliVersion()}`;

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
    expect(post).toHaveBeenCalledWith(REPORT_PATH,
      { harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'login' });
  });

  test("the address carries this CLI's version, as its package file has it", async () => {
    const { report, post } = reporter();
    await report.settled({ outcome: 'completed' });
    expect(post.mock.calls[0][0]).toMatch(/^\/api\/agents\/runtime\/turn-report\?cli=\d+\.\d+\.\d+$/);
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

  // Reports are fired, not awaited, and the route keeps the latest it gets.
  test('reports go one at a time, in call order', async () => {
    let releaseFirst;
    const post = jest.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValue({ recorded: true });
    const { report } = reporter({ post });
    const failed = report.settled({ outcome: 'failed', reason: null });
    const completed = report.settled({ outcome: 'completed' });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(post).toHaveBeenCalledTimes(1);
    releaseFirst({ recorded: true });
    await Promise.all([failed, completed]);
    expect(post.mock.calls.map(([, body]) => body.outcome)).toEqual(['failed', 'completed']);
  });

  test('a completed state that did not arrive is sent again by the next completed turn', async () => {
    const post = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }))
      .mockResolvedValue({ recorded: true });
    const { report } = reporter({ post });
    await expect(report.settled({ outcome: 'completed' })).resolves.toBe(false);
    await expect(report.settled({ outcome: 'completed' })).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(2);
  });

  test('a completed state the server refused is not sent again', async () => {
    const post = jest.fn().mockRejectedValue(Object.assign(new Error('Bad Request'), { status: 400 }));
    const { report } = reporter({ post });
    await report.settled({ outcome: 'completed' });
    await report.settled({ outcome: 'completed' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  // A failure is sent again at the refresh, but not one the server refused for
  // good: it would refuse the same body again. A retryable answer still is.
  test('a failed state the server refused is not sent again, even after the refresh', async () => {
    const post = jest.fn().mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
    const { report, advance } = reporter({ post });
    await report.settled({ outcome: 'failed', reason: 'login' });
    advance(TURN_REPORT_REFRESH_MS);
    await report.settled({ outcome: 'failed', reason: 'login' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('a failed state that met a rate limit is sent again at the refresh', async () => {
    const post = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Too Many Requests'), { status: 429 }))
      .mockResolvedValue({ recorded: true });
    const { report, advance } = reporter({ post });
    await report.settled({ outcome: 'failed', reason: 'login' });
    advance(TURN_REPORT_REFRESH_MS);
    await expect(report.settled({ outcome: 'failed', reason: 'login' })).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(2);
  });

  test('an instance with no such route gets no more reports', async () => {
    const post = jest.fn().mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    const { report, advance } = reporter({ post });
    await report.settled({ outcome: 'failed', reason: null });
    advance(TURN_REPORT_REFRESH_MS);
    await report.settled({ outcome: 'failed', reason: null });
    await report.settled({ outcome: 'completed' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('a harness that reports no version sends null', async () => {
    const { report, post } = reporter({ version: null });
    await report.settled({ outcome: 'completed' });
    expect(post.mock.calls[0][1].version).toBeNull();
  });
});

// F748: a failed turn's fixed facts.
describe('createTurnReporter — failure facts', () => {
  const failure = (over = {}) => ({ platform: 'darwin', exitCode: 1, status: null, providerCode: null, ms: 900, ...over });

  test('a failed turn sends its facts beside the code', async () => {
    const { report, post } = reporter();
    await report.settled({ outcome: 'failed', reason: null, failure: failure() });
    expect(post).toHaveBeenCalledWith(REPORT_PATH, {
      harness: 'codex', version: '0.125.0', outcome: 'failed', reason: null, failure: failure(),
    });
  });

  test('a completed turn never carries them', async () => {
    const { report, post } = reporter();
    await report.settled({ outcome: 'completed', failure: failure() });
    expect(post.mock.calls[0][1]).not.toHaveProperty('failure');
  });

  test('how long a turn ran does not make the same failure new', async () => {
    const { report, post, advance } = reporter();
    await report.settled({ outcome: 'failed', reason: null, failure: failure({ ms: 900 }) });
    await report.settled({ outcome: 'failed', reason: null, failure: failure({ ms: 1400 }) });
    expect(post).toHaveBeenCalledTimes(1);
    await report.settled({ outcome: 'failed', reason: null, failure: failure({ exitCode: 2 }) });
    expect(post).toHaveBeenCalledTimes(2);
    advance(TURN_REPORT_REFRESH_MS);
    await report.settled({ outcome: 'failed', reason: null, failure: failure({ exitCode: 2, ms: 3000 }) });
    expect(post).toHaveBeenCalledTimes(3);
  });

  test('an instance that refuses the field gets the body without it, then and after', async () => {
    const post = jest.fn(async (_route, body) => {
      if (body.failure) throw Object.assign(new Error('Bad Request'), { status: 400 });
      return { recorded: true };
    });
    const { report, advance } = reporter({ post });
    await expect(report.settled({ outcome: 'failed', reason: null, failure: failure() })).resolves.toBe(true);
    expect(post.mock.calls.map(([, body]) => Object.keys(body).sort().join(','))).toEqual([
      'failure,harness,outcome,reason,version', 'harness,outcome,reason,version',
    ]);
    advance(TURN_REPORT_REFRESH_MS);
    await report.settled({ outcome: 'failed', reason: 'login', failure: failure() });
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls[2][1]).not.toHaveProperty('failure');
  });

  test('a refused body without the field is still not sent again', async () => {
    const post = jest.fn().mockRejectedValue(Object.assign(new Error('Bad Request'), { status: 400 }));
    const { report, advance } = reporter({ post });
    await report.settled({ outcome: 'failed', reason: null, failure: failure() });
    expect(post).toHaveBeenCalledTimes(2);
    advance(TURN_REPORT_REFRESH_MS);
    await report.settled({ outcome: 'failed', reason: null, failure: failure() });
    expect(post).toHaveBeenCalledTimes(2);
  });

  test('a field refused while the body without it met an outage is sent again only at the refresh', async () => {
    const post = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Bad Request'), { status: 400 }))
      .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }))
      .mockResolvedValue({ recorded: true });
    const { report, advance } = reporter({ post });
    await report.settled({ outcome: 'failed', reason: null, failure: failure() });
    await report.settled({ outcome: 'failed', reason: null, failure: failure() });
    expect(post).toHaveBeenCalledTimes(2);
    advance(TURN_REPORT_REFRESH_MS);
    await expect(report.settled({ outcome: 'failed', reason: null, failure: failure() })).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls[2][1].failure).toEqual(failure());
  });

  // A 400 the body without the field gets too was about something else, such
  // as a code a server doesn't know yet, so the field stays on.
  test('a body refused with and without the field leaves the field on for the next failure', async () => {
    const post = jest.fn(async (_route, body) => {
      if (body.reason === 'login') throw Object.assign(new Error('Bad Request'), { status: 400 });
      return { recorded: true };
    });
    const { report } = reporter({ post });
    await expect(report.settled({ outcome: 'failed', reason: 'login', failure: failure() })).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(2);
    await expect(report.settled({ outcome: 'failed', reason: null, failure: failure({ exitCode: 3 }) })).resolves.toBe(true);
    expect(post.mock.calls[2][1].failure).toEqual(failure({ exitCode: 3 }));
  });
});

describe('turnFailureFacts', () => {
  test('reads the error\'s own fields, never its message', () => {
    const error = Object.assign(new Error('codex exited with code 7 (upstream 500): /Users/someone/x'), {
      exitCode: 101, status: 403, upstreamStatus: 403, providerCode: 'unsupported_country_region_territory',
    });
    expect(turnFailureFacts(error, { platform: 'darwin', ms: 1234.6 })).toEqual({
      platform: 'darwin', exitCode: 101, status: 403, providerCode: 'unsupported_country_region_territory', ms: 1235,
    });
    expect(turnFailureFacts(new Error('codex exited with code 7 (upstream 500)'), { platform: 'linux', ms: 5 }))
      .toEqual({ platform: 'linux', exitCode: null, status: null, providerCode: null, ms: 5 });
  });

  // A code is read from any JSON in a failure's tail, a tool's output included.
  test('a provider code is kept only beside an upstream status, and only when it is a known code', () => {
    expect(turnFailureFacts({ providerCode: 'model_not_found' }).providerCode).toBeNull();
    expect(turnFailureFacts({ upstreamStatus: 404, providerCode: 'model_not_found' }).providerCode).toBe('model_not_found');
    expect(turnFailureFacts({ upstreamStatus: 404, providerCode: 'someone_private_repo' }).providerCode).toBeNull();
    expect(turnFailureFacts({ upstreamStatus: 400, providerCode: 'Some.User-Name' }).providerCode).toBeNull();
  });

  test('a tool\'s JSON with a status and a code-shaped value reaches no report', () => {
    const error = adapterFailure('acp', 'tool call failed: {"status":404,"code":"someone_private_repo"}', { exitCode: 1 });
    expect(turnFailureFacts(error, { platform: 'linux', ms: 10 }).providerCode).toBeNull();
  });

  // Commonly's own API errors carry `status` too; only the provider's counts.
  test('a plain status is not read as an upstream one', () => {
    expect(turnFailureFacts({ status: 503, providerCode: 'server_is_overloaded' })).toMatchObject({ status: null, providerCode: null });
  });

  test.each([
    ['a status outside HTTP', { upstreamStatus: 99 }, 'status'],
    ['a fractional exit code', { exitCode: 1.5 }, 'exitCode'],
    ['a string exit code', { exitCode: '1' }, 'exitCode'],
  ])('drops %s', (_label, error, field) => {
    expect(turnFailureFacts(error)[field]).toBeNull();
  });

  test('takes a Windows exit code, an unknown platform is null, and the time is capped', () => {
    expect(turnFailureFacts({ exitCode: 3221225477 }).exitCode).toBe(3221225477);
    expect(turnFailureFacts({}, { platform: 'freebsd' }).platform).toBeNull();
    expect(turnFailureFacts({}, { ms: TURN_FAILURE_MAX_MS * 3 }).ms).toBe(TURN_FAILURE_MAX_MS);
    expect(turnFailureFacts({}, { ms: -1 }).ms).toBeNull();
    expect(turnFailureFacts(null, { platform: 'win32' })).toEqual({
      platform: 'win32', exitCode: null, status: null, providerCode: null, ms: null,
    });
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

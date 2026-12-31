import { describe, expect, jest, test } from '@jest/globals';

import {
  QUOTA_RESET_MAX_WAIT_MS,
  SPAWN_FAILURE_CLASS,
  SPAWN_RETRY_MAX_MS,
  classifySpawnFailure,
  quotaResetDelay,
  formatRetryDelay,
  isExternalSignal,
  isHostDeferral,
  spawnRetryJitter,
  spawnRetryPolicy,
} from '../src/lib/spawn-retry.js';
import { publicCodexVersionError } from '../src/lib/adapters/tested-version.js';
import { PUBLIC_CODEX_TOOLS_CODE, publicCodexToolsError } from '../src/lib/adapters/codex-tool-probe.js';
import { PUBLIC_TOOL_FAILED_CODE } from '../src/lib/public-tool-error.js';
import { adapterFailure, markExternalSignal, markHostDeferral } from '../src/lib/upstream-refusal.js';

const publicToolFailure = () => Object.assign(new Error('model: gpt-9'), {
  code: PUBLIC_TOOL_FAILED_CODE, status: 404, providerCode: 'model_not_found',
});

describe('spawn retry policy', () => {
  test.each([
    [new Error('insufficient_quota: credit balance exhausted'), SPAWN_FAILURE_CLASS.QUOTA],
    [Object.assign(new Error('429 insufficient_quota'), { status: 429 }), SPAWN_FAILURE_CLASS.QUOTA],
    [Object.assign(new Error('request failed'), { status: 429 }), SPAWN_FAILURE_CLASS.RATE_LIMIT],
    [new Error('credit_balance_exhausted'), SPAWN_FAILURE_CLASS.QUOTA],
    [Object.assign(new Error('429 credit_balance_exhausted'), { status: 429 }), SPAWN_FAILURE_CLASS.QUOTA],
    [Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }), SPAWN_FAILURE_CLASS.CONFIGURATION],
    [new Error('claude exited with code 1: not logged in'), SPAWN_FAILURE_CLASS.CONFIGURATION],
    [new Error('claude exited with code 1:'), SPAWN_FAILURE_CLASS.RUNTIME],
  ])('classifies %s as %s', (error, expected) => {
    expect(classifySpawnFailure(error)).toBe(expected);
  });

  test('quota and configuration failures open the long circuit immediately', () => {
    for (const error of [new Error('quota exceeded'), new Error('credit_balance_exhausted'), new Error('command not found')]) {
      const policy = spawnRetryPolicy({ error, consecutiveFailures: 1, intervalMs: 5000 });
      expect(policy).toMatchObject({ circuitOpen: true, delayMs: SPAWN_RETRY_MAX_MS });
    }
  });

  test('a named quota reset holds the first probe until after the reset', () => {
    const now = Date.parse('2026-10-23T10:57:37Z'); // 3:57:37am in Los Angeles
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const error = new Error(
        "claude exited with code 1: You've hit your session limit "
        + '· resets 4:20am (America/Los_Angeles)',
      );
      const policy = spawnRetryPolicy({ error, consecutiveFailures: 1, intervalMs: 5000 });
      expect(policy).toEqual({
        failureClass: SPAWN_FAILURE_CLASS.QUOTA,
        circuitOpen: true,
        delayMs: Date.parse('2026-10-23T11:22:00Z') - now,
      });
      expect(spawnRetryPolicy({
        error, consecutiveFailures: 2, intervalMs: 5000, jitterRatio: 0.2,
      }).delayMs).toBe(policy.delayMs + 24_000);
    } finally {
      clock.mockRestore();
    }
  });

  // CTO on #4108: the reset is the old account's. A person who switched to
  // another account with /login must be picked up within the hour.
  test('a reset six hours out probes in an hour, not at the reset', () => {
    const now = Date.parse('2026-10-23T05:20:00Z'); // 10:20pm in Los Angeles
    const error = new Error('session limit · resets 4:20am (America/Los_Angeles)');
    expect(quotaResetDelay(error, now)).toBe(6 * 60 * 60 * 1000 + 2 * 60 * 1000);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect(spawnRetryPolicy({ error, consecutiveFailures: 1, intervalMs: 5000 }))
        .toMatchObject({ circuitOpen: true, delayMs: QUOTA_RESET_MAX_WAIT_MS });
      expect(QUOTA_RESET_MAX_WAIT_MS).toBe(60 * 60 * 1000);
      expect(spawnRetryPolicy({ error, consecutiveFailures: 1, intervalMs: 5000, jitterRatio: 0.2 }).delayMs)
        .toBe(QUOTA_RESET_MAX_WAIT_MS + 24_000);
    } finally {
      clock.mockRestore();
    }
  });

  test('a reset clock across midnight still names the next local day', () => {
    const now = Date.parse('2026-10-23T06:55:00Z'); // 11:55pm in Los Angeles
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const policy = spawnRetryPolicy({
        error: new Error('session limit · resets 12:10am (America/Los_Angeles)'),
        consecutiveFailures: 1,
        intervalMs: 5000,
      });
      expect(policy.delayMs).toBe(17 * 60 * 1000);
    } finally {
      clock.mockRestore();
    }
  });

  test.each([
    ['spring forward', '2026-03-08T09:30:00Z', '2026-03-08T11:22:00Z'],
    ['fall back', '2026-11-01T07:30:00Z', '2026-11-01T12:22:00Z'],
  ])('a quota reset across the %s clock change uses the named zone', (_, nowText, probeText) => {
    const now = Date.parse(nowText);
    const error = new Error('session limit · resets 4:20am (America/Los_Angeles)');
    expect(quotaResetDelay(error, now)).toBe(Date.parse(probeText) - now);
  });

  test.each([
    ['UTC', '2026-10-23T03:00:00Z', '2026-10-23T04:22:00Z'],
    ['Etc/GMT+5', '2026-10-23T03:00:00Z', '2026-10-23T09:22:00Z'],
    ['America/Port-au-Prince', '2026-10-23T03:00:00Z', '2026-10-23T08:22:00Z'],
  ])('a reset named in %s is read', (zone, nowText, probeText) => {
    const now = Date.parse(nowText);
    expect(quotaResetDelay(new Error(`session limit · resets 4:20am (${zone})`), now))
      .toBe(Date.parse(probeText) - now);
  });

  // 2:30am does not exist in Los Angeles on 2027-03-14: the clock jumps 2:00 to 3:00.
  test('a reset at a skipped local time keeps the bounded quota fallback', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-03-14T09:00:00Z'));
    try {
      const policy = spawnRetryPolicy({
        error: new Error('session limit · resets 2:30am (America/Los_Angeles)'),
        consecutiveFailures: 1,
        intervalMs: 5000,
        jitterRatio: 0,
      });
      expect(policy.delayMs).toBe(SPAWN_RETRY_MAX_MS);
    } finally {
      clock.mockRestore();
    }
  });

  test('an invalid reset hint keeps the bounded quota fallback', () => {
    const policy = spawnRetryPolicy({
      error: new Error('session limit · resets 25:99am (America/Los_Angeles)'),
      consecutiveFailures: 1,
      intervalMs: 5000,
    });
    expect(policy.delayMs).toBe(SPAWN_RETRY_MAX_MS);
  });

  test('an unsupported reset zone keeps the bounded quota fallback', () => {
    const policy = spawnRetryPolicy({
      error: new Error('session limit · resets 4:20am (Mars/Olympus)'),
      consecutiveFailures: 1,
      intervalMs: 5000,
    });
    expect(policy).toMatchObject({ circuitOpen: true, delayMs: SPAWN_RETRY_MAX_MS });
  });

  test('a 12pm reset names local noon', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T18:30:00Z'));
    try {
      const policy = spawnRetryPolicy({
        error: new Error('session limit · resets 12pm (America/Los_Angeles)'),
        consecutiveFailures: 1,
        intervalMs: 5000,
      });
      expect(policy.delayMs).toBe(32 * 60 * 1000);
    } finally {
      clock.mockRestore();
    }
  });

  test('a just-passed reset clock does not defer the next probe for a day', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T11:21:00Z'));
    try {
      const policy = spawnRetryPolicy({
        error: new Error('session limit · resets 4:20am (America/Los_Angeles)'),
        consecutiveFailures: 1,
        intervalMs: 5000,
      });
      expect(policy.delayMs).toBe(SPAWN_RETRY_MAX_MS);
    } finally {
      clock.mockRestore();
    }
  });

  test('stable agent jitter is bounded and separates fleet probes', () => {
    const alpha = spawnRetryJitter('alpha');
    const beta = spawnRetryJitter('beta');
    expect(alpha).toBeGreaterThanOrEqual(0);
    expect(alpha).toBeLessThanOrEqual(0.2);
    expect(beta).not.toBe(alpha);
    expect(spawnRetryJitter('alpha')).toBe(alpha);

    const policy = spawnRetryPolicy({
      error: new Error('quota exceeded'),
      consecutiveFailures: 1,
      intervalMs: 5000,
      jitterRatio: 0.2,
    });
    expect(policy.delayMs).toBe(18 * 60 * 1000);
  });

  test('formats jittered delays for operator-facing logs', () => {
    expect(formatRetryDelay(5750)).toBe('5.8s');
    expect(formatRetryDelay(66000)).toBe('1.1m');
  });

  test('unknown failures get two quick retries, then exponential circuit probes', () => {
    const error = new Error('claude exited with code 1:');
    const policies = [1, 2, 3, 4, 8].map((consecutiveFailures) => (
      spawnRetryPolicy({ error, consecutiveFailures, intervalMs: 5000 })
    ));

    expect(policies.map(({ circuitOpen, delayMs }) => ({ circuitOpen, delayMs }))).toEqual([
      { circuitOpen: false, delayMs: 5000 },
      { circuitOpen: false, delayMs: 10000 },
      { circuitOpen: true, delayMs: 60000 },
      { circuitOpen: true, delayMs: 120000 },
      { circuitOpen: true, delayMs: SPAWN_RETRY_MAX_MS },
    ]);
  });

  test.each([
    'rate_limit_exceeded',
    'rate_limit_error',
    "You've hit your API limit (rate_limit_exceeded)",
    "You've hit your API limit (rate_limit_error)",
  ])('a provider throttle without an HTTP status opens the circuit: %s', (message) => {
    const error = adapterFailure('codex turn failed', message, { exitCode: 1 });
    expect(spawnRetryPolicy({ error, consecutiveFailures: 1, intervalMs: 5000 })).toMatchObject({
      failureClass: SPAWN_FAILURE_CLASS.RATE_LIMIT, circuitOpen: true, delayMs: 60000,
    });
  });

  // The same codes beside a limit that names a model: the allowance is used up,
  // so a probe a minute later can't be answered.
  const MODEL_LIMIT_BODY = 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error",'
    + '"message":"You\'ve reached your Fable 5 limit"}}';
  test.each([
    ['in the body', MODEL_LIMIT_BODY],
    ['in a body broken off before its end', MODEL_LIMIT_BODY.slice(0, -3)],
    ['in front of the sentence', "rate_limit_error: You've reached your Fable 5 limit"],
    ['after the sentence', "You've reached your Haiku 4.5 limit (rate_limit_error)"],
    ['the other code', "You've hit your gpt-5.4-mini limit (rate_limit_exceeded)"],
    ['a model with no version', "You've reached your Opus limit (rate_limit_error)"],
    ['a curly apostrophe', 'You’ve reached your Fable 5 limit (rate_limit_error)'],
    ['a reset hours away', "You've reached your Fable 5 limit. Try again in 3 hours (rate_limit_error)"],
    ['a quota code beside it', 'insufficient_quota (rate_limit_exceeded)'],
    ['a weekly limit beside it', "You've hit your weekly limit (rate_limit_error)"],
  ])('a used-up allowance waits the long cooldown with a rate-limit code beside it: %s', (_where, message) => {
    const error = adapterFailure('claude', message, { exitCode: 1 });
    expect(spawnRetryPolicy({ error, consecutiveFailures: 1, intervalMs: 5000 })).toMatchObject({
      failureClass: SPAWN_FAILURE_CLASS.QUOTA, circuitOpen: true, delayMs: SPAWN_RETRY_MAX_MS,
    });
  });

  test.each([
    "You've reached your gpt-5 TPM limit (rate_limit_exceeded)",
    "You've hit your Fable 5 requests per minute limit (rate_limit_error)",
    "You've reached your gpt-5 limit of 500 requests per minute (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Please try again in 20s (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Please try again in 1m30.5s (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Retry after 20 seconds (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Please wait 20s (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Try again in 1 minute (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Try again in 5 minutes (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Try again in a few seconds (rate_limit_exceeded)",
    "You've reached your gpt-5 limit. Retry-After: 20 (rate_limit_exceeded)",
    "You've reached your gpt-5 limit of 10 concurrent requests (rate_limit_exceeded)",
    "You've reached your gpt-5 limit of 30,000 input tokens per min (rate_limit_exceeded)",
    "You've reached your gpt-5 limit for tier 1 (rate_limit_exceeded)",
    "You've reached your gpt-5 tier 1 limit (rate_limit_exceeded)",
    "You've reached your gpt-5 token limit (rate_limit_exceeded)",
    "You've reached your gpt-5 request limit (rate_limit_exceeded)",
    "You've reached your gpt-5 concurrency limit (rate_limit_exceeded)",
    "You've hit your gpt-5 per-minute limit (rate_limit_exceeded)",
    "You've hit your Sonnet 4.5 ITPM limit (rate_limit_error)",
    "You've hit your API v2 limit (rate_limit_exceeded)",
    "You've hit your org-7f3 limit (rate_limit_exceeded)",
    "You've hit your tier 1 limit (rate_limit_exceeded)",
    "You've hit your 50 RPM limit (rate_limit_exceeded)",
    "You've hit your gpt-5 rate_limit_exceeded",
    "Too many requests: you've reached your Fable 5 limit (rate_limit_error)",
  ])('a throttle stays a throttle, a model name or number in it included: %s', (message) => {
    expect(classifySpawnFailure(new Error(message))).toBe(SPAWN_FAILURE_CLASS.RATE_LIMIT);
  });

  test('a longer identifier is not one of the codes', () => {
    expect(classifySpawnFailure(new Error('rate_limit_exceeded_x'))).toBe(SPAWN_FAILURE_CLASS.RUNTIME);
  });

  test('rate-limit probes widen instead of polling once a minute forever', () => {
    const error = Object.assign(new Error('too many requests'), { status: 429 });
    const policies = [1, 2, 3, 4, 5, 20].map((consecutiveFailures) => (
      spawnRetryPolicy({ error, consecutiveFailures, intervalMs: 5000 })
    ));

    expect(policies.map(({ circuitOpen, delayMs }) => ({ circuitOpen, delayMs }))).toEqual([
      { circuitOpen: true, delayMs: 60000 },
      { circuitOpen: true, delayMs: 120000 },
      { circuitOpen: true, delayMs: 240000 },
      { circuitOpen: true, delayMs: 480000 },
      { circuitOpen: true, delayMs: SPAWN_RETRY_MAX_MS },
      { circuitOpen: true, delayMs: SPAWN_RETRY_MAX_MS },
    ]);

    let elapsedMs = 0;
    let attempts = 0;
    while (elapsedMs < 3 * 60 * 60 * 1000) {
      attempts += 1;
      elapsedMs += spawnRetryPolicy({
        error,
        consecutiveFailures: attempts,
        intervalMs: 5000,
      }).delayMs;
    }
    expect(attempts).toBe(15);
  });
});

/**
 * Regression: the classifier is only as good as the failure strings it has
 * actually seen. Both cases below are verbatim from the 2026-08-03 fleet
 * outage, where every one of them classified as RUNTIME — the weakest class,
 * with the shortest backoff — instead of QUOTA.
 */

describe('classifies the Claude CLI session-limit string (2026-08-18 outage)', () => {
  // Verbatim from the fleet stall on 2026-08-18. `QUOTA_RE` already carried
  // "usage limit" — Claude's OTHER exhaustion wording — and missed this one by
  // a single word, so every seat took the RUNTIME ladder (5.6s, 11.2s, 1.1m)
  // against a provider that would not answer until 4am.
  const SESSION_LIMIT = "claude exited with code 1: You've hit your session limit "
    + '· resets 4am (America/Los_Angeles)';

  test("the CLI's session-limit wording is QUOTA, not RUNTIME", () => {
    expect(classifySpawnFailure(new Error(SESSION_LIMIT)))
      .toBe(SPAWN_FAILURE_CLASS.QUOTA);
  });

  test('so it opens the circuit until the stated reset on the first failure (TASK-380)', () => {
    const now = Date.parse('2026-08-18T10:30:00Z'); // 3:30am in Los Angeles
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { circuitOpen, delayMs } = spawnRetryPolicy({
        error: new Error(SESSION_LIMIT),
        consecutiveFailures: 1,
        intervalMs: 5000,
      });
      expect(circuitOpen).toBe(true);
      expect(delayMs).toBe(32 * 60 * 1000);
    } finally {
      clock.mockRestore();
    }
  });

  // Guard on the widening, not just the fix. QUOTA is tested before
  // RATE_LIMIT, so a pattern loose enough to match "limit" on its own would
  // swallow every rate-limit error into a 15-minute cooldown.
  test('a rate-limit error is still RATE_LIMIT, not captured by the new pattern', () => {
    expect(classifySpawnFailure(new Error('429 rate limit exceeded, retry shortly')))
      .toBe(SPAWN_FAILURE_CLASS.RATE_LIMIT);
    expect(classifySpawnFailure(new Error('Too many requests — slow down')))
      .toBe(SPAWN_FAILURE_CLASS.RATE_LIMIT);
  });
});
describe('classifies real provider-exhaustion strings (2026-08-03 outage)', () => {
  test("codex's exact out-of-credits wording is QUOTA, not RUNTIME", () => {
    const error = new Error(
      'codex turn failed: Your workspace is out of credits. '
      + 'Ask your workspace owner to refill in order to continue.',
    );
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.QUOTA);
  });

  test('a QUOTA verdict opens the circuit on the very first failure', () => {
    // The point of classifying it correctly: RUNTIME grants two free retries
    // before tripping, QUOTA trips immediately at the full cooldown.
    const error = new Error('Your workspace is out of credits.');
    const { circuitOpen, delayMs, failureClass } = spawnRetryPolicy({
      error,
      consecutiveFailures: 1,
      intervalMs: 5000,
    });
    expect(failureClass).toBe(SPAWN_FAILURE_CLASS.QUOTA);
    expect(circuitOpen).toBe(true);
    expect(delayMs).toBe(SPAWN_RETRY_MAX_MS);
  });

  test('a claude usage-limit message reported on stdout is QUOTA once surfaced', () => {
    // The adapter used to drop stdout on failure, so this arrived as the empty
    // string and was unclassifiable. See adapters.claude.test.mjs.
    const error = new Error(
      'claude exited with code 1: Claude usage limit reached. '
      + 'Your limit will reset at 11:40pm.',
    );
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.QUOTA);
  });

  test('an empty failure message still classifies, as RUNTIME', () => {
    // What every one of the 361 claude failures looked like before the fix.
    expect(classifySpawnFailure(new Error('claude exited with code 1: ')))
      .toBe(SPAWN_FAILURE_CLASS.RUNTIME);
  });
});

describe('classifies the possessive-exhaustion phrase (2026-08-25, third miss)', () => {
  // Verbatim from the fleet's own logs, measured 2026-08-25 across every seat
  // that had failed at all. Three wordings, one sentence shape, and the
  // allowlist carried exactly one of them:
  //
  //   283 × "You've hit your weekly limit"      <- unmatched, RUNTIME ladder
  //    55 × "You've hit your session limit"     <- matched (the 08-18 fix)
  //     6 × "You've reached your Fable 5 limit" <- unmatched, RUNTIME ladder
  //
  // Re-measured on main 54eb2abc8 before this change: all four wordings in this
  // file's QUOTA cases below still classified RUNTIME, so the gap is live.
  const WEEKLY = "claude exited with code 1: You've hit your weekly limit "
    + '· resets Aug 27 at 2pm (America/Los_Angeles)';
  const PER_MODEL = "claude exited with code 1: You've reached your Fable 5 limit";

  test.each([
    ['weekly, the wording behind 283 of 365 fleet failures', WEEKLY],
    ['per-model, whose variable part is a model name', PER_MODEL],
    // The HTTP status is a prefix here, not a throttle wording. A hold on
    // #2553: this shape classed RUNTIME_LIMIT's 60s probe.
    ['per-model behind an HTTP 429 prefix', "429: You've reached your Fable 5 limit"],
  ])('%s is QUOTA, not RUNTIME', (_label, message) => {
    expect(classifySpawnFailure(new Error(message))).toBe(SPAWN_FAILURE_CLASS.QUOTA);
  });

  test('so the circuit opens at the full cooldown on the FIRST failure', () => {
    const { circuitOpen, delayMs } = spawnRetryPolicy({
      error: new Error(WEEKLY),
      consecutiveFailures: 1,
      intervalMs: 5000,
    });
    expect(circuitOpen).toBe(true);
    expect(delayMs).toBe(SPAWN_RETRY_MAX_MS);
  });

  // This is the specific harm the misclassification caused, and it is not the
  // latency. The RUNTIME ladder is 5s / 10s / 60s, so three consecutive
  // failures land inside ~75 seconds — and the event is left unacked on each
  // (agent.js, "the kernel must retain the event for at-least-once delivery"),
  // which burns all three requeue attempts and retires it to `status: 'failed'`.
  // Under QUOTA the first failure alone opens a 15-minute circuit.
  test('the RUNTIME ladder would burn all three requeue attempts inside 90s', () => {
    const runtimeLadder = [1, 2, 3].map((n) => spawnRetryPolicy({
      error: new Error('claude exited with code 1: something transient'),
      consecutiveFailures: n,
      intervalMs: 5000,
    }).delayMs);
    expect(runtimeLadder.reduce((a, b) => a + b, 0)).toBeLessThan(90 * 1000);

    const quotaLadder = [1, 2, 3].map((n) => spawnRetryPolicy({
      error: new Error(WEEKLY),
      consecutiveFailures: n,
      intervalMs: 5000,
    }).delayMs);
    expect(quotaLadder.every((ms) => ms === SPAWN_RETRY_MAX_MS)).toBe(true);
  });

  // Guard on the widening. The phrase requires "your", so a server-side
  // throttle phrased the same way must not be swallowed into the 15-minute
  // cooldown — QUOTA is tested before RATE_LIMIT, so the ordering is load-bearing.
  test.each([
    "You've hit your rate limit, retry shortly",
    "You've reached your rate-limit for this model",
    // Capitalised, because the lookahead's `i` is load-bearing and invisible.
    "you've hit your Rate Limit",
    // The lookahead only guards the word IMMEDIATELY after "your", so these
    // two walked past it into the 15-minute circuit while main correctly gave
    // the 60-second probe — a regression this branch introduced and the
    // gate on #2491 caught. The call site now refuses the possessive shape
    // whenever a throttle wording appears anywhere in the text.
    "You've hit your API rate limit",
    "You've reached your per-model rate limit",
    "You've hit your organisation's rate limit for this model",
  ])('a possessive RATE-limit string stays RATE_LIMIT: %s', (message) => {
    expect(classifySpawnFailure(new Error(message))).toBe(SPAWN_FAILURE_CLASS.RATE_LIMIT);
  });

  // The boundary of that refusal, in the other direction: an explicit quota
  // WORD still wins, because QUOTA_RE is tested before the possessive shape.
  // Otherwise a provider sentence that names both would lose the long cooldown
  // it needs.
  test('an explicit quota word beats a rate-limit mention in the same message', () => {
    expect(classifySpawnFailure(new Error(
      'Claude usage limit reached; standard rate limits also apply.',
    ))).toBe(SPAWN_FAILURE_CLASS.QUOTA);
  });

  test('the phrase does not span a sentence boundary', () => {
    expect(classifySpawnFailure(new Error("You've hit your stride. Now describe the limit.")))
      .toBe(SPAWN_FAILURE_CLASS.RUNTIME);
  });

  describe('the dotted-model-name gap (sprint-review, 2026-08-25)', () => {
    // `[^.\n]` was chosen to keep the match inside one sentence, and silently
    // also excluded every model name we run, because they are all dotted.
    // RUNTIME is the fallthrough with the SHORTEST backoff, so the net effect
    // was to probe a quota-blocked seat hardest.
    test.each([
      ["You've reached your Haiku 4.5 limit"],
      ["you've hit your gpt-5.4-mini limit"],
      ["Error: You've reached your Claude Opus 4.8 limit for today"],
    ])('classifies %s as QUOTA', (text) => {
      expect(classifySpawnFailure(new Error(text))).toBe(SPAWN_FAILURE_CLASS.QUOTA);
    });

    test('still refuses a rate limit, which QUOTA is tested before', () => {
      expect(classifySpawnFailure(new Error("you've hit your rate limit")))
        .toBe(SPAWN_FAILURE_CLASS.RATE_LIMIT);
    });

    // RENAMED from "does not let the dot carve-out span a sentence boundary",
    // which sprint-review's gate on #1215 showed was vacuous: it passed
    // identically with and without the carve-out, because a LETTER follows the
    // period there and plain `[^.\n]` already excluded that. What the pattern
    // actually has is weaker, and this is it — the space after the period is
    // what ends the match.
    test('a period followed by a SPACE still terminates the match', () => {
      expect(classifySpawnFailure(new Error("You've reached your goal. 5 things have no limit")))
        .not.toBe(SPAWN_FAILURE_CLASS.QUOTA);
    });

    // The documented limit, asserted so it cannot drift unnoticed: a digit
    // immediately after the period IS admitted, even at a sentence boundary.
    // Kept rather than tightened — adjacent `.`+digit is rare in provider copy,
    // and the alternative predicate is harder to read than the bug is costly.
    test('a period followed immediately by a DIGIT is admitted — known and accepted', () => {
      expect(classifySpawnFailure(new Error("You've reached your goal.5 things have no limit")))
        .toBe(SPAWN_FAILURE_CLASS.QUOTA);
    });

    // The {0,40} bound counts alternation units, so a long model name falls
    // through to RUNTIME by design. Pinned because nothing else pins it.
    test('past the length bound it falls through to RUNTIME', () => {
      expect(classifySpawnFailure(new Error(
        "You've reached your extremely verbose vendor model name 4.5 preview limit",
      ))).toBe(SPAWN_FAILURE_CLASS.RUNTIME);
    });

    test('a dotted model name costs the quota ladder, not the runtime ladder', () => {
      const policy = spawnRetryPolicy({
        error: new Error("You've reached your Haiku 4.5 limit"),
        consecutiveFailures: 1,
        intervalMs: 5000,
      });
      expect(policy).toMatchObject({ circuitOpen: true, delayMs: SPAWN_RETRY_MAX_MS });
    });
  });
});

// TASK-256: a public seat's withheld turn carries the tool's own error text in
// its message, so a vendor that says "content_policy_violation", "quota" or
// "403 forbidden" must not decide the class. The code does: the event stays
// unacked and is retried, never acked as refused.
describe('a public witness failure is a runtime failure, whatever its text says', () => {
  test.each([
    ['public_tool_failed', '{"status":500,"message":"content_policy_violation"}'],
    ['public_tool_failed', 'this content was flagged'],
    ['public_tool_failed', 'insufficient_quota'],
    ['public_tool_failed', 'credit_balance_exhausted'],
    ['public_tool_failed', 'Credit balance is too low'],
    ['public_tool_failed', '403 forbidden'],
    ['public_mcp_not_ready', 'connection reset'],
  ])('%s with "%s" classes as runtime', (code, reason) => {
    const error = new Error(`public seat withheld this turn's reply: Commonly tool x failed (${reason})`);
    error.code = code;
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.RUNTIME);
  });

  // A throttle is still a throttle: it keeps the event unacked like runtime, and
  // the longer backoff is the point, since a quick retry meets the same 429.
  test.each([
    ['public_tool_failed', '{"status":429,"message":"Too Many Requests"}'],
    ['public_mcp_not_ready', 'rate limit while connecting'],
  ])('%s with "%s" keeps the rate-limit backoff', (code, reason) => {
    const error = new Error(`public seat withheld this turn's reply: Commonly tool x failed (${reason})`);
    error.code = code;
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.RATE_LIMIT);
  });

  test('positive control: the same text without the code still classes as a refusal', () => {
    expect(classifySpawnFailure(new Error('{"status":500,"message":"content_policy_violation"}')))
      .toBe(SPAWN_FAILURE_CLASS.CONTENT_REFUSED);
  });
});

describe('a model the provider will not run waits like a 403 does', () => {
  const body404 = '{"type":"error","error":{"type":"not_found_error","message":"model: claude-opus-9"}}';
  test.each([
    ['an attached 404', Object.assign(new Error('model: claude-opus-9'), { status: 404 })],
    ['a 404 written on the line', new Error('API Error: 404 The model `gpt-9` does not exist')],
    ['an Anthropic 404 body', new Error(body404)],
    ['an attached 404 with its body below a generic line', Object.assign(new Error(`provider failed:\n${body404}`), { status: 404 })],
    ['the OpenAI code on a 400', Object.assign(new Error('bad request'), { status: 400, providerCode: 'model_not_found' })],
  ])('%s opens the circuit for the long wait on the first failure', (_label, error) => {
    expect(spawnRetryPolicy({ error, consecutiveFailures: 1, intervalMs: 5000 })).toEqual({
      failureClass: SPAWN_FAILURE_CLASS.CONFIGURATION,
      circuitOpen: true,
      delayMs: SPAWN_RETRY_MAX_MS,
    });
  });

  test('a gateway 404 naming a model it has no route for waits too', () => {
    const error = new Error('{"error":{"message":"Route not registered for model: gpt-5","type":"not_found_error","code":"404"}}');
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.CONFIGURATION);
  });

  test('a plain-text body with the model below its status keeps the short retry', () => {
    const error = adapterFailure('codex turn failed', 'unexpected status 404 Not Found\nThe model `gpt-9` does not exist', { exitCode: 1 });
    expect(error.status).toBe(404);
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.RUNTIME);
  });

  test.each([
    ['a bare 404', Object.assign(new Error('not found'), { status: 404 })],
    ['a wrong route', new Error('HTTP 404: no route for /v1/messages')],
    ['a 404 with a model on a later line', Object.assign(
      new Error('HTTP 404 Not Found: POST /v1/messages\nloaded config\nmodel: sonnet'),
      { status: 404 },
    )],
    ['the model code on a server error', Object.assign(new Error('bad gateway'), { status: 503, providerCode: 'model_not_found' })],
    ['a 503 written inside the body', new Error('{"status":503,"error":{"type":"not_found_error","message":"model: gpt-9"}}')],
    ['a model 404 from a tool before the connection dropped', new Error('HTTP 404: model gpt-9 not found\nread ECONNRESET')],
    ['the model code in a public tool failure', publicToolFailure()],
  ])('%s stays a runtime failure', (_label, error) => {
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.RUNTIME);
  });
});

describe('a public seat refused for its Codex version', () => {
  test('is a configuration failure, so the seat waits instead of respawning', () => {
    const error = publicCodexVersionError({ found: '0.149.1', required: '0.159.3' });
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.CONFIGURATION);
    expect(spawnRetryPolicy({
      error, consecutiveFailures: 1, intervalMs: 5000, jitterRatio: 0,
    }).delayMs).toBe(SPAWN_RETRY_MAX_MS);
  });

  test('so is one whose version could not be read', () => {
    expect(classifySpawnFailure(publicCodexVersionError({ found: null, required: '0.159.3' })))
      .toBe(SPAWN_FAILURE_CLASS.CONFIGURATION);
  });

  // F769: only whoever runs the seat can change the Codex it offers tools from.
  test('a Codex offering an unmeasured tool waits like a wrong version', () => {
    const error = publicCodexToolsError({ version: '0.170.0', model: 'gpt-5.5', tools: ['web_fetch'] });
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.CONFIGURATION);
  });

  // The read quotes the dry turn's own error, which can read as a missing
  // CLI: the code decides, so the check runs again next turn.
  test('a tool check that could not read the tools is retried, whatever the dry turn said', () => {
    const text = 'public seat refused this turn: could not read which tools Codex 0.170.0 offers gpt-5.5 '
      + '(spawn codex ENOENT). It is checked before a public seat answers anyone.';
    const unread = Object.assign(new Error(text), { code: PUBLIC_CODEX_TOOLS_CODE, unmeasuredTools: [] });
    expect(classifySpawnFailure(unread)).toBe(SPAWN_FAILURE_CLASS.RUNTIME);
    expect(classifySpawnFailure(new Error(text))).toBe(SPAWN_FAILURE_CLASS.CONFIGURATION);
  });
});

// F293: a turn someone outside the wrapper cut short.
describe('an outside signal', () => {
  test.each([
    [{ signal: 'SIGTERM' }, 'SIGTERM'], [{ signal: 'SIGHUP' }, 'SIGHUP'], [{ signal: 'SIGINT' }, 'SIGINT'],
    [{ code: 143 }, 'SIGTERM'], [{ code: 129 }, 'SIGHUP'], [{ code: 130 }, 'SIGINT'],
  ])('%j is marked as %s', (closed, named) => {
    const error = markExternalSignal(new Error('cut off'), closed);
    expect(error).toMatchObject({ signal: named, externalSignal: true });
    expect(isExternalSignal(error)).toBe(true);
  });

  test.each([
    [{ signal: 'SIGKILL' }], [{ code: 137 }], [{ code: 1 }], [{ code: 0 }], [{}],
  ])('%j is not', (closed) => {
    expect(isExternalSignal(markExternalSignal(new Error('x'), closed))).toBe(false);
  });

  test('adapterFailure marks only when the caller passes the signal', () => {
    expect(isExternalSignal(adapterFailure('codex', '', { exitCode: 143 }))).toBe(false);
    expect(isExternalSignal(adapterFailure('codex', '', { exitCode: 143, signal: null }))).toBe(true);
    expect(isExternalSignal(adapterFailure('codex', '', { exitCode: null, signal: 'SIGTERM' }))).toBe(true);
  });

  test('a status the text named is a cause, so it is never marked', () => {
    const failure = adapterFailure('claude', 'request failed with status 429', { exitCode: 143, signal: null });
    expect(failure.status).toBe(429);
    expect(isExternalSignal(failure)).toBe(false);
  });

  test('the policy retries a graced one at the poll interval with the circuit shut', () => {
    const error = markExternalSignal(new Error('quota exceeded'), { signal: 'SIGTERM' });
    expect(spawnRetryPolicy({
      error, consecutiveFailures: 0, intervalMs: 5000, jitterRatio: 0.1, externalSignal: true,
    })).toEqual({ failureClass: SPAWN_FAILURE_CLASS.SIGNALED, circuitOpen: false, delayMs: 5500 });
  });

  test('past the grace the run loop passes no flag and the error classes as usual', () => {
    const error = markExternalSignal(new Error('claude exited with code null:'), { signal: 'SIGTERM' });
    expect(spawnRetryPolicy({ error, consecutiveFailures: 3, intervalMs: 5000 }))
      .toMatchObject({ failureClass: SPAWN_FAILURE_CLASS.RUNTIME, circuitOpen: true });
  });
});

// F491: a host-side gate exited 75 (EX_TEMPFAIL) without running the turn.
describe('a host deferral', () => {
  test('exit 75 is marked, any other code is not', () => {
    expect(isHostDeferral(markHostDeferral(new Error('held'), { code: 75 }))).toBe(true);
    for (const code of [0, 1, 74, 76, 143, null]) {
      expect(isHostDeferral(markHostDeferral(new Error('x'), { code }))).toBe(false);
    }
  });

  test('adapterFailure marks a bare exit 75, only when the caller passes the signal', () => {
    expect(isHostDeferral(adapterFailure('claude', 'keyed-seat-gate: holding turn', { exitCode: 75, signal: null })))
      .toBe(true);
    expect(isHostDeferral(adapterFailure('claude', '', { exitCode: 75 }))).toBe(false);
    expect(isHostDeferral(adapterFailure('claude', '', { exitCode: 1, signal: null }))).toBe(false);
  });

  test('a status the text named is a cause, so exit 75 is not marked', () => {
    const failure = adapterFailure('claude', 'request failed with status 429', { exitCode: 75, signal: null });
    expect(failure.status).toBe(429);
    expect(isHostDeferral(failure)).toBe(false);
  });

  test('the policy keeps the circuit shut and backs off 1, 2, 4, 8, then 15 minutes', () => {
    const error = markHostDeferral(new Error('claude exited with code 75'), { code: 75 });
    const delays = [1, 2, 3, 4, 5, 6].map((n) => spawnRetryPolicy({
      error, consecutiveFailures: 0, intervalMs: 5000, hostDeferrals: n,
    }));
    expect(delays.map((r) => [r.failureClass, r.circuitOpen, r.delayMs])).toEqual([
      [SPAWN_FAILURE_CLASS.HOST_DEFERRED, false, 60000],
      [SPAWN_FAILURE_CLASS.HOST_DEFERRED, false, 120000],
      [SPAWN_FAILURE_CLASS.HOST_DEFERRED, false, 240000],
      [SPAWN_FAILURE_CLASS.HOST_DEFERRED, false, 480000],
      [SPAWN_FAILURE_CLASS.HOST_DEFERRED, false, SPAWN_RETRY_MAX_MS],
      [SPAWN_FAILURE_CLASS.HOST_DEFERRED, false, SPAWN_RETRY_MAX_MS],
    ]);
  });

  test('past the cap the run loop passes no count and the error classes as usual', () => {
    const error = markHostDeferral(new Error('claude exited with code 75'), { code: 75 });
    expect(spawnRetryPolicy({ error, consecutiveFailures: 3, intervalMs: 5000 }))
      .toMatchObject({ failureClass: SPAWN_FAILURE_CLASS.RUNTIME, circuitOpen: true });
  });
});

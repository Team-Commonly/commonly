/**
 * Retry policy for local wrapper event-processing failures (#782).
 *
 * The kernel deliberately re-delivers an event that the wrapper does not
 * acknowledge. That preserves at-least-once handling, but a flat poll loop
 * turns a model-provider outage into repeated subprocess launches. Keep the
 * retry policy here so every adapter gets the same bounded behavior.
 */

import { PUBLIC_MCP_NOT_READY_CODE, PUBLIC_TOOL_FAILED_CODE } from './public-tool-error.js';
import { PUBLIC_CODEX_VERSION_CODE } from './adapters/tested-version.js';
import { TOOL_FOLDER_CODE } from './missing-harness.js';
import { PUBLIC_CODEX_TOOLS_CODE } from './adapters/codex-tool-probe.js';
import { modelUnavailableFailure } from './model-unavailable.js';
import { failureMessage } from './provider-text.js';

export const SPAWN_FAILURE_CLASS = Object.freeze({
  // The provider refused the request's CONTENT. Re-sending the same content
  // can only be refused again, so this class is never retried: the run loop
  // acks the event as refused instead (lib/content-refusal.js).
  CONTENT_REFUSED: 'content_refused',
  QUOTA: 'quota',
  RATE_LIMIT: 'rate_limit',
  CONFIGURATION: 'configuration',
  RUNTIME: 'runtime',
  // The spawn never started: no transcript row, stdout or stderr inside the
  // first-output window (lib/first-output-watchdog.js). A host condition such as
  // a locked console, so the circuit opens at once and the probe waits.
  STALLED: 'stalled',
  // F293: the child closed on a signal from outside the wrapper (a person, a
  // supervisor, a walk). The provider never refused anything, so the retry
  // comes at the normal poll interval and the circuit stays shut.
  SIGNALED: 'signaled',
  // F491: a host-side gate exited 75 (EX_TEMPFAIL) without running the turn,
  // e.g. the memory gate during a host hold. Not a failure: the event is kept
  // with no strike, the circuit stays shut, and the retry backs off.
  HOST_DEFERRED: 'host_deferred',
});

// How many outside signals in a row go uncounted before they count again. A
// walk that cuts three turns short is a walk; a child killed on every spawn is
// a fault, and after this many the usual schedule backs the seat off.
export const EXTERNAL_SIGNAL_GRACE = 3;

// Set by the adapter (`markExternalSignal`), only on a failure with no cause of
// its own: a stream's error or the adapter's own kill never carries it.
export const isExternalSignal = (error) => error?.externalSignal === true;

// Set by adapterFailure (`markHostDeferral`) on a bare exit 75.
export const isHostDeferral = (error) => error?.hostDeferred === true;

// A host hold can last an hour or more (the 11-13 memory hold ran 96 minutes),
// so the deferred retry starts at a minute and doubles to the usual ceiling:
// 1, 2, 4, 8, then 15 minutes, and a long hold claims rarely.
export const HOST_DEFERRAL_RETRY_BASE_MS = 60 * 1000;
// How long a run of deferrals with no good spawn goes uncounted. Past it, an
// adapter that exits 75 on every spawn is a fault (a gate stuck shut, a
// misconfigured wrapper) and backs the seat off as any failure does, so its
// events still release instead of waiting forever. A run with a gap of over
// two retry ceilings starts again (agent.js), so a released event that comes
// back later gets a new grace; the kernel's requeue attempts cap is the outer
// bound on that, and retires it after a few such rounds.
export const HOST_DEFERRAL_MAX_MS = 2 * 60 * 60 * 1000;

// A stalled probe costs one first-output window, so the wait starts short and
// doubles to the usual ceiling: 2, 4, 8, then 15 minutes.
export const SPAWN_STALL_RETRY_BASE_MS = 2 * 60 * 1000;

export const SPAWN_CIRCUIT_THRESHOLD = 3;
// Fallback ceiling when an error has no usable reset clock.
export const SPAWN_RETRY_MAX_MS = 15 * 60 * 1000;
export const SPAWN_RETRY_JITTER_MAX_RATIO = 0.2;

// This list is a per-provider allowlist, and it only ever grows after an
// outage has already been misclassified. Twice now:
//   2026-08-03  codex  "Your workspace is out of credits."   → `out of credits`
//   2026-08-18  claude "You've hit your session limit"       → `session limit`
//   2026-08-25  claude "You've hit your weekly limit"        → the phrase below
// The second one is the instructive failure: `usage limit` was already here —
// it is Claude's OTHER exhaustion wording — so the fleet stalled for an hour on
// a string one word away from a pattern we had. Both times the miss meant
// RUNTIME, the weakest class with the shortest backoff, against a provider that
// was not going to answer for hours.
//
// What a miss costs, measured against these constants (intervalMs 5000,
// jitter 0; `*` = circuit open):
//
//   quota          n=1,2,3 ->  900s*  900s*  900s*
//   configuration  n=1,2,3 ->  900s*  900s*  900s*
//   rate_limit     n=1,2,3 ->   60s*  120s*  240s*
//   runtime        n=1,2,3 ->    5s     10s    60s*
//
// So an unmatched wording is not one class off — it is 180x faster on the
// first retry than the class it belonged in, and the only class that does not
// open the circuit at n=1. That is the price of a missing string, and it is
// why the entry below is a list of exact wordings rather than a loose pattern.
//
// Note RUNTIME is also `classifySpawnFailure`'s fallthrough, so "unrecognised"
// and "transient local fault" resolve to the same, most aggressive schedule.
// That is a structural issue rather than a vocabulary one — see #996.
//
// Deliberately NOT loosened to a bare `limit`: QUOTA is tested before
// RATE_LIMIT, so that would swallow every "rate limit" error into the 15-minute
// cooldown. Add exact wordings, not looser ones.
// Measured 2026-10-16 from a codex seat (gpt-6-astra over the ChatGPT login),
// on a security-gate request carrying SSRF/exfil/ReDoS test cases: "codex turn
// failed: This content was flagged for possible cybersecurity risk. If this
// seems wrong, try rephrasing your request. If you're doing authorized security
// work … apply for Daybreak access …". Classed as `runtime`, it was re-sent on
// backoff 5 times in 52 minutes, every one refused, and the seat handled
// nothing else until the kernel retired the event. Only the refusal wordings
// themselves are matched, so an ordinary failure that mentions a flag is not.
const CONTENT_REFUSED_RE = /(?:flagged for possible cybersecurity risk|this content was flagged|content[_ ]policy[_ ]violation|cyber[_ ]policy)/i;
// pi writes its own line for a provider's content stop (pi-ai 0.84.1:
// openai-completions.js, anthropic-messages.js) as the whole errorMessage, so
// only the pi failure that IS that line matches. Anywhere else the wording is
// text someone wrote, such as a seat quoting this file, and a match is terminal.
const PI_CONTENT_STOP_RE = /^pi exited with code \d+(?: \(upstream \d+\))?: Provider (?:finish_reason: content_filter|stopped with: sensitive)$/;
// Goose's line for the same thing (Message::from_provider_error, 1.54 and 1.59)
// opens the message; what follows it is the provider's.
const GOOSE_CONTENT_STOP_RE = /^goose exited with code \d+(?: \(upstream \d+\))?: The provider refused this request\.\s/;
// The third miss is why there is now a PHRASE as well as a word list, and it is
// a different failure from the first two. Measured across the fleet's logs on
// 2026-08-25: 283 failures reading "You've hit your weekly limit", 55 reading
// "You've hit your session limit" (matched), and 6 reading "You've reached your
// Fable 5 limit" (not matched). Three wordings, one sentence shape, and the list
// had caught exactly one of them. Enumerating per-wording keeps failing because
// the variable part is a BILLING PERIOD or a MODEL NAME, both of which the
// providers keep adding, so a list is structurally one release behind.
//
// `QUOTA_POSSESSIVE_RE` matches that shape and nothing looser: the subject must
// be the caller's own allowance ("you've hit/reached YOUR ... limit"), which is
// what distinguishes exhaustion from a server-side throttle. The negative
// lookahead keeps "you've hit your rate limit" out — QUOTA is tested first, and
// without it that string would take the 15-minute cooldown instead of the
// 60-second rate-limit backoff. The length bound stops it spanning sentences.
//
// The character class admits a dot ONLY when a digit follows it, and that
// carve-out is load-bearing rather than cosmetic (sprint-review, 2026-08-25):
// a plain `[^.\n]` reads as "stay inside one sentence" and silently also means
// "no model names". Every model we run is dotted, so "you've reached your Haiku
// 4.5 limit" fell through to RUNTIME, the shortest backoff — the class excluded
// the exact variable part this paragraph says keeps changing.
//
// Known limit of `\.(?=\d)`, kept rather than papered over: a period with a
// digit immediately after it is admitted even at a sentence boundary, so
// "You've reached your goal.5 things have no limit" classes as QUOTA. The space
// in ordinary prose ("goal. 5 things") is what terminates the match, and
// adjacent `.`+digit is rare enough in provider copy to accept. The test below
// pins what the pattern ACTUALLY has — a space after the period ends the match —
// rather than the stronger property it does not have.
// The gateway's two budget refusals. A key over its budget answers 422 with this
// exact text (walked on a real key, 2026-11-06); a model group over its monthly
// pool answers 429 "crossed budget" (our gateway config). Case-sensitive, so a
// "thinking budget has been exceeded" stays out. Unmatched, the 422 is RUNTIME
// and the seat respawns every few seconds against a key that stays refused.
export const GATEWAY_BUDGET_RE = /Budget has been exceeded!|crossed budget/;
// `credit_balance_exhausted` is OpenAI's code for a prepaid balance at zero, sent
// as a 429. `credit balance` has a space, so it needs its own entry. OpenAI:
// "Retrying billing, spend, or quota errors won't restore API access."
// This reaches the code only while it's in the text, as a bare code or a body
// kept whole. A body the keep-list reduces keeps its message and moves the code
// to `error.providerCode`, which isn't read here because it can come from a
// tool's JSON. That refusal stays RATE_LIMIT and probes in 60 seconds.
const QUOTA_RE = /(?:quota|usage limit|session limit|weekly limit|credit balance|credit_balance_exhausted|out of credits|billing|insufficient[_ -]?quota|resource exhausted|spending limit)/i;
const QUOTA_POSSESSIVE_RE = /you['’]?ve (?:hit|reached) your (?!rate[ -]?limit)((?:[^.\n]|\.(?=\d)){0,40}?)limit/i;
// The status code is not a throttle wording: "429: You've reached your Fable 5
// limit" is an exhausted allowance that a provider reports as HTTP 429.
const THROTTLE_WORDING_RE = /(?:rate[ -]?limit|\brate_limit_(?:exceeded|error)\b|too many requests|overloaded|capacity)/i;
const RATE_LIMIT_RE = /(?:rate[ -]?limit|\brate_limit_(?:exceeded|error)\b|too many requests|\b429\b|overloaded|capacity)/i;
// Providers also send these two codes with an exhausted allowance: Anthropic's
// 429 body has "type":"rate_limit_error" beside "You've reached your Fable 5
// limit". A limit that names a model is that allowance, so there the code is not
// a throttle wording. "Your API limit" names none and stays a throttle. The
// models are a list, since "API v2" and an org id also look like a name with a
// version. One that isn't listed gets the short wait when a code is beside it.
const RATE_LIMIT_CODE_RE = /\brate_limit_(?:exceeded|error)\b/i;
const MODEL_NAME_RE = /\b(?:(?:opus|sonnet|haiku|fable)\b|o\d|(?:gpt|claude|codex|gemini|grok|llama|qwen|deepseek|mistral|kimi|glm)[ -]?[a-z]*[ -]?\d)/i;
// A model's limit can be a throttle too: one counted per minute, in requests or
// tokens, or set by a tier, or one the provider says is over within minutes.
const THROTTLE_LIMIT_RE = /\brate|\b(?:[io]?[rt]p[smd]|requests?|tokens?|concurren\w+|tier|level|per[ -](?:second|minute))\b/i;
const SHORT_WAIT_RE = /\bretry[- ]after:? \d{1,3}\b|\d ?(?:ms|s|secs?|m|mins?)\b|\b(?:seconds?|minutes?|moment)\b/i;
const LONG_WAIT_RE = /\d ?(?:h|hrs?|d)\b|\b(?:hours?|days?)\b/i;
const THROTTLE_AFTER_CHARS = 120;
const CONFIGURATION_RE = /(?:ENOENT|command not found|not on PATH|login required|not logged in|invalid api key|authentication failed|unauthori[sz]ed|forbidden|\b40[13]\b)/i;
// The zone is an IANA name: Area/Location (America/Port-au-Prince, Etc/GMT+5)
// or a bare UTC/GMT, as a CI box or container seat reports. An unknown name
// fails Intl below and keeps the fallback.
const QUOTA_RESET_RE = /\bresets?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\((UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)\)/i;
const QUOTA_RESET_MARGIN_MS = 2 * 60 * 1000;
// A stated reset is the old account's. A person who hits quota can switch to
// another account (`/login`), and the seat must notice that within the hour,
// not at the old account's reset hours later. So a far reset probes hourly,
// and a near one still waits for it (CTO on #4108).
export const QUOTA_RESET_MAX_WAIT_MS = 60 * 60 * 1000;

const CONNECTION_FAULT_RE = /(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|fetch failed)/;

const errorText = (error) => [
  failureMessage(error),
  error?.stderr,
  error?.body?.error,
  error?.body?.message,
]
  .filter(Boolean)
  .map(String)
  .join('\n');

// A used-up allowance of a named model, reported with a rate-limit code.
export const modelLimitBesideRateCode = (text) => {
  if (!RATE_LIMIT_CODE_RE.test(text)) return false;
  const said = QUOTA_POSSESSIVE_RE.exec(text);
  if (!said || !MODEL_NAME_RE.test(said[1]) || THROTTLE_LIMIT_RE.test(said[1])) return false;
  const end = said.index + said[0].length;
  // Without the code itself, whose "rate" would count as a throttle's.
  const after = text.slice(end).replace(new RegExp(RATE_LIMIT_CODE_RE, 'gi'), '').slice(0, THROTTLE_AFTER_CHARS);
  return !THROTTLE_LIMIT_RE.test(after) && (LONG_WAIT_RE.test(after) || !SHORT_WAIT_RE.test(after));
};

// "You've hit/reached your ... limit" as a used-up allowance, not a throttle.
const saysAllowanceUsedUp = (text) => QUOTA_POSSESSIVE_RE.test(text) && !THROTTLE_WORDING_RE.test(
  modelLimitBesideRateCode(text) ? text.replace(new RegExp(RATE_LIMIT_CODE_RE, 'gi'), '') : text,
);

export const classifySpawnFailure = (error) => {
  const text = errorText(error);
  // A public seat's withheld turn (TASK-256) quotes the tool's own error, which
  // is vendor text: the code decides, so the event stays unacked for retry and
  // is never acked as refused or parked behind a quota or configuration
  // cooldown by that text. A throttle keeps its backoff, which also retries.
  if (error?.code === PUBLIC_TOOL_FAILED_CODE || error?.code === PUBLIC_MCP_NOT_READY_CODE) {
    return error?.status === 429 || RATE_LIMIT_RE.test(text)
      ? SPAWN_FAILURE_CLASS.RATE_LIMIT
      : SPAWN_FAILURE_CLASS.RUNTIME;
  }
  // Only whoever runs the seat can change this, so it waits as a missing CLI does.
  if (error?.code === PUBLIC_CODEX_VERSION_CODE || error?.code === TOOL_FOLDER_CODE) {
    return SPAWN_FAILURE_CLASS.CONFIGURATION;
  }
  // F769: a Codex that offers a tool nobody measured waits the same way. A
  // check that couldn't read the tools at all is retried: it runs again.
  if (error?.code === PUBLIC_CODEX_TOOLS_CODE) {
    return error.unmeasuredTools?.length ? SPAWN_FAILURE_CLASS.CONFIGURATION : SPAWN_FAILURE_CLASS.RUNTIME;
  }
  // First: the refusal text carries none of the words below today, but a
  // refusal must never be read as a transient condition and retried.
  const said = String(failureMessage(error) || '').trim();
  if (CONTENT_REFUSED_RE.test(text) || PI_CONTENT_STOP_RE.test(said) || GOOSE_CONTENT_STOP_RE.test(said)) {
    return SPAWN_FAILURE_CLASS.CONTENT_REFUSED;
  }
  if (error?.code === 'spawn_stalled') return SPAWN_FAILURE_CLASS.STALLED;
  // Provider APIs commonly report an exhausted account quota as HTTP 429.
  // Prefer the more specific body/message over the generic status code so a
  // hard quota failure gets the long cooldown rather than a one-minute probe.
  if (QUOTA_RE.test(text) || GATEWAY_BUDGET_RE.test(text)) return SPAWN_FAILURE_CLASS.QUOTA;
  // The possessive shape is deliberately loose about what sits between "your"
  // and "limit", and its `(?!rate[ -]?limit)` lookahead only guards the word
  // IMMEDIATELY after "your" — so "you've hit your API rate limit" walked past
  // it into the 15-minute circuit, where main correctly gives the 60-second
  // rate-limit probe (gate on #2491; it was a regression, not a gap).
  // A throttle wording anywhere in the text therefore wins over the shape, except
  // a bare rate-limit code beside a limit that names a model.
  // QUOTA_RE is still tested first, so an explicit quota word keeps QUOTA even
  // when the same message also mentions rate limits.
  if (saysAllowanceUsedUp(text)) return SPAWN_FAILURE_CLASS.QUOTA;
  if (error?.status === 429 || RATE_LIMIT_RE.test(text)) {
    return SPAWN_FAILURE_CLASS.RATE_LIMIT;
  }
  // A model the provider won't run fails the same way until someone changes it.
  // A 403 for that reads as configuration below; a 404 has no status of its own
  // there, so without this it retried in seconds against the same answer. A
  // turn's text can hold a tool's 404 from before a dropped connection killed
  // the turn, so a connection fault keeps the quick retry.
  if (
    error?.code === 'ENOENT'
    || error?.status === 401
    || error?.status === 403
    || CONFIGURATION_RE.test(text)
    || (modelUnavailableFailure(error) && !CONNECTION_FAULT_RE.test(text))
  ) {
    return SPAWN_FAILURE_CLASS.CONFIGURATION;
  }
  return SPAWN_FAILURE_CLASS.RUNTIME;
};

// A stable per-agent offset keeps a fleet from probing a recovering provider
// in lockstep. Stability matters: random jitter makes operator logs and tests
// harder to reason about, while distinct agent names already provide entropy.
export const spawnRetryJitter = (agentName) => {
  let hash = 2166136261;
  for (const char of String(agentName || 'agent')) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 2001) / 10000;
};

const applyJitter = (delayMs, jitterRatio) => {
  const safeJitter = Number.isFinite(jitterRatio)
    ? Math.min(SPAWN_RETRY_JITTER_MAX_RATIO, Math.max(0, jitterRatio))
    : 0;
  return Math.round(delayMs * (1 + safeJitter));
};

// Claude names the local reset clock in its quota error. Waiting for that
// clock avoids repeatedly launching a seat that cannot answer before then.
// If the hint is absent or malformed, keep the ordinary bounded retry path.
export const quotaResetDelay = (error, now = Date.now()) => {
  const match = QUOTA_RESET_RE.exec(errorText(error));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const target = ((hour % 12) + (match[3].toLowerCase() === 'pm' ? 12 : 0)) * 60 + minute;
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: match[4], hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  const localMinute = (instant) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
    return Number(parts.hour) * 60 + Number(parts.minute);
  };
  const nowMinute = localMinute(now);
  const wallMinutes = (target - nowMinute + 1440) % 1440;
  // At or just after the named minute, the message may be a stale failure
  // from the old quota window. Probe on the ordinary cooldown instead of
  // assuming the next reset is nearly 24 hours away.
  if (wallMinutes === 0 || wallMinutes > 1430) return null;
  let resetAt = now - (now % 60000) + wallMinutes * 60 * 1000;
  // Crossing a daylight-saving boundary can shift the initial wall-clock
  // estimate by an hour. Reconcile against the target in the named zone.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const difference = (target - localMinute(resetAt) + 1440) % 1440;
    if (difference === 0) break;
    resetAt += (difference > 720 ? difference - 1440 : difference) * 60 * 1000;
  }
  if (resetAt <= now || localMinute(resetAt) !== target) return null;
  return resetAt - now + QUOTA_RESET_MARGIN_MS;
};

/**
 * Return the next probe delay and whether the circuit is open.
 *
 * Known non-transient failures open immediately. Unknown runtime failures get
 * two quick retries, then open the circuit on the third consecutive failure.
 * Later probes back off exponentially to the same 15-minute base ceiling.
 */
export const spawnRetryPolicy = ({
  error,
  consecutiveFailures,
  intervalMs,
  jitterRatio = 0,
  // The run loop's call: an outside signal still inside its grace (F293).
  externalSignal = false,
  // The run loop's call: the nth host deferral in a row, still inside
  // HOST_DEFERRAL_MAX_MS (F491). 0 when this failure isn't one.
  hostDeferrals = 0,
}) => {
  const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 5000;
  if (Number.isInteger(hostDeferrals) && hostDeferrals > 0) {
    return {
      failureClass: SPAWN_FAILURE_CLASS.HOST_DEFERRED,
      circuitOpen: false,
      delayMs: applyJitter(
        Math.min(SPAWN_RETRY_MAX_MS, HOST_DEFERRAL_RETRY_BASE_MS * (2 ** (hostDeferrals - 1))),
        jitterRatio,
      ),
    };
  }
  if (externalSignal) {
    return {
      failureClass: SPAWN_FAILURE_CLASS.SIGNALED,
      circuitOpen: false,
      delayMs: applyJitter(safeIntervalMs, jitterRatio),
    };
  }
  const failureClass = classifySpawnFailure(error);
  const failureCount = Number.isInteger(consecutiveFailures) && consecutiveFailures > 0
    ? consecutiveFailures
    : 1;

  if (
    failureClass === SPAWN_FAILURE_CLASS.QUOTA
    || failureClass === SPAWN_FAILURE_CLASS.CONFIGURATION
  ) {
    const resetDelay = failureClass === SPAWN_FAILURE_CLASS.QUOTA
      ? quotaResetDelay(error)
      : null;
    return {
      failureClass,
      circuitOpen: true,
      // Spread the reset probe by at most 24 seconds, not a percentage of
      // the entire wait: a six-hour hint must not add an hour of lag.
      delayMs: resetDelay === null
        ? applyJitter(SPAWN_RETRY_MAX_MS, jitterRatio)
        : Math.min(resetDelay, QUOTA_RESET_MAX_WAIT_MS)
          + applyJitter(QUOTA_RESET_MARGIN_MS, jitterRatio) - QUOTA_RESET_MARGIN_MS,
    };
  }

  if (failureClass === SPAWN_FAILURE_CLASS.STALLED) {
    return {
      failureClass,
      circuitOpen: true,
      delayMs: applyJitter(
        Math.min(SPAWN_RETRY_MAX_MS, SPAWN_STALL_RETRY_BASE_MS * (2 ** (failureCount - 1))),
        jitterRatio,
      ),
    };
  }

  if (failureClass === SPAWN_FAILURE_CLASS.RATE_LIMIT) {
    return {
      failureClass,
      circuitOpen: true,
      delayMs: applyJitter(
        Math.min(
          SPAWN_RETRY_MAX_MS,
          60 * 1000 * (2 ** (failureCount - 1)),
        ),
        jitterRatio,
      ),
    };
  }

  if (failureCount < SPAWN_CIRCUIT_THRESHOLD) {
    return {
      failureClass,
      circuitOpen: false,
      delayMs: applyJitter(
        Math.min(
          SPAWN_RETRY_MAX_MS,
          safeIntervalMs * (2 ** (failureCount - 1)),
        ),
        jitterRatio,
      ),
    };
  }

  return {
    failureClass,
    circuitOpen: true,
    delayMs: applyJitter(
      Math.min(
        SPAWN_RETRY_MAX_MS,
        60 * 1000 * (2 ** (failureCount - SPAWN_CIRCUIT_THRESHOLD)),
      ),
      jitterRatio,
    ),
  };
};

export const formatRetryDelay = (delayMs) => {
  if (delayMs >= 60000) {
    const minutes = delayMs / 60000;
    return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)}m`;
  }
  if (delayMs >= 1000) {
    const seconds = delayMs / 1000;
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
  }
  return `${delayMs}ms`;
};

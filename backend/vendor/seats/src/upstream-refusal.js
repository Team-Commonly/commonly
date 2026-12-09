/**
 * TASK-096 — name a refused model route, instead of reporting the silence it
 * causes.
 *
 * Measured 2026-09-22 against pi 0.84.1 with a route answering 429 (the shape
 * that made a seat look broken for two and a half days): pi runs its own retry
 * ladder, reports the refusal on `message_end`/`auto_retry_end` JSON events, and
 * EXITS 0 with no assistant text. `extractReply` in the pi adapter collected only
 * `type: "error"` events — of which this produces none — so the wrapper logged
 * `no wrapper-post (empty output)` and the cause sat unread in the stream.
 *
 * Two rules govern the text that reaches a seat log:
 *
 *  1. KEEP-LIST, not strip-list (Vera 70876, Wren 70877). A strip-list removes
 *     only the shapes we thought of, and a 401 can echo the key back. So a body
 *     contributes one NAMED field or nothing at all.
 *  2. Exact-match refusal for credentials. If the kept text contains a value
 *     this spawn was handed, the text is dropped — a known value, not a guessed
 *     shape (Wren 70877).
 *
 * Two limits follow from rule 2. They are the accepted cost of refusing guessed
 * shapes, named here so they are not rediscovered as defects later (Vera 71082):
 *
 *  a. The match is exact and against THIS spawn's values only, so a credential
 *     that arrives transformed — base64 inside a proxy error, percent-encoded in
 *     a URL echo — does not match and the text is kept. Matching transformed
 *     shapes instead would reintroduce the class rule 1 exists to avoid.
 *  b. The keep-list can still surface someone ELSE's secret. A third party's key
 *     relayed in an upstream error is not detectable here, because the one
 *     inventory this module has is the set of values it was itself handed.
 *
 * Scope: this reader was wired into the pi adapter only. TASK-103 extended it
 * to codex and claude, which are NOT silent the way pi was: the claude adapter
 * rejects on a non-zero exit and deliberately reports stdout with it, because a
 * `-p` run writes quota conditions there; the codex adapter rejects on
 * `turnFailedMessage` even at exit 0. Their gap was the opposite one — the text
 * they raised was the raw tail, unscrubbed by the rules above, and carried no
 * HTTP status for the run loop to classify on. `scrubAdapterFailure` below is
 * the shared reader they now both go through, so the two rules cannot drift
 * apart between three adapters.
 */

/** The kept detail is truncated, ellipsis included, to this many characters. */
export const MAX_REFUSAL_DETAIL = 256;

/**
 * The status an adapter prefixes to its error text: `"429: {…}"` -> `429`.
 * Null for anything that is not a 4xx/5xx, so a message that merely starts with
 * a number ("4040 tokens over budget") is not read as a status.
 *
 * The separator pi uses is NOT fixed — measured 2026-09-22, the same pi 0.84.1
 * emits `"429: {"message":…}"` for a JSON body and `"502 <html>…"` for an
 * HTML one. Both forms are matched here; a parser that required the colon would
 * have kept `502 <html>…` as the whole "body" and then dropped it as non-JSON,
 * reporting the status alone with no sign that the body was never read.
 */
const STATUS_PREFIX = /^\s*(\d{3})(?!\d)\s*:?\s*/;

export const statusFromError = (value) => {
  const match = STATUS_PREFIX.exec(String(value ?? ''));
  if (!match) return null;
  const status = Number(match[1]);
  return status >= 400 && status <= 599 ? status : null;
};

/**
 * The body the adapter carried after its status prefix, or the whole text when
 * there is no status to strip. `"429: {"message":"a: b"}"` -> `{"message":"a: b"}`;
 * `"502 <html>"` -> `<html>`.
 */
export const bodyFromError = (value) => {
  const text = String(value ?? '');
  if (statusFromError(text) === null) return text.trim();
  return text.replace(STATUS_PREFIX, '').trim();
};

/** The shortest value the refusal-text reader treats as a credential. */
export const MIN_CREDENTIAL_LENGTH = 8;

/**
 * Replace credential values this spawn was handed with a marker.
 *
 * This is the exact-match half, for text that is kept for its whole shape rather
 * than filtered to one field — an adapter's stderr tail, say, whose diagnostic
 * value is in the lines around the secret. Values shorter than eight characters
 * are ignored: redacting a one-character "credential" would corrupt ordinary
 * prose, and no issued credential is that short.
 *
 * The floor belongs to this reader only. The trace store scrubs every value
 * registered with it, whatever its length, and the valet refuses to grant a
 * credential shorter than this (credential_denied), so no granted value is
 * ever below the floor.
 *
 * Every occurrence of every value is found first and overlapping ones are
 * redacted as one run, so the order the values come in doesn't matter: a value
 * inside another, or two that overlap, leave no part of either beside the
 * marker. Replacing one value at a time would split the longer one around the
 * shorter's marker, and what was left of it would no longer match. `marker`
 * replaces each run (adapters that keep a tail pass their own; see acp.js).
 */
export const redactKnownCredentials = (text, credentials = [], { marker = '[redacted]' } = {}) => {
  const out = String(text ?? '');
  let kept = '';
  let at = 0;
  for (const [start, end] of credentialRuns(out, usableCredentials(credentials))) {
    kept += out.slice(at, start) + marker;
    at = end;
  }
  return kept + out.slice(at);
};

const usableCredentials = (credentials) => credentials.filter(
  (value) => typeof value === 'string' && value.length >= MIN_CREDENTIAL_LENGTH,
);

// Where the needles occur in the haystack (a string with string needles, or a
// Buffer with Buffer needles), as [start, end) runs in order, merged where they
// overlap.
const credentialRuns = (haystack, needles) => {
  const runs = [];
  for (const needle of needles) {
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
      runs.push([at, at + needle.length]);
    }
  }
  runs.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of runs) {
    const last = merged[merged.length - 1];
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
};

/**
 * `redactKnownCredentials` for the tail of a stream, kept as raw text running
 * past the last `maxChars` by the longest credential's length.
 *
 * Every value is matched in the whole of `text`, so one split across writes,
 * or two that overlap, are whole when matched: scrubbing each write as it came
 * would consume the start a later value needed. Nothing from before the last
 * `maxChars` is kept except as the marker of a value that runs into them. A
 * value the start of the kept text cut through sits wholly before them, so it
 * is dropped, and markers that shrink the text after it can't pull it back in.
 */
export const redactKnownCredentialsTail = (text, credentials = [], { maxChars, marker = '[redacted]' }) => {
  const out = String(text ?? '');
  const from = Math.max(0, out.length - maxChars);
  let kept = '';
  let at = from;
  for (const [start, end] of credentialRuns(out, usableCredentials(credentials))) {
    if (end <= from) continue;
    kept += out.slice(at, Math.max(at, start)) + marker;
    at = end;
  }
  return kept + out.slice(at);
};

/**
 * `redactKnownCredentials` for a reply that must also fit `maxBytes`, given
 * as bytes read past that cap by the longest credential's byte length.
 *
 * A value that starts before the cap is then whole in `bytes` and is matched.
 * Nothing from the cap on is kept: a value the end of the read cut through
 * isn't matched, and runs before it that shrank to a marker would otherwise
 * pull its first part inside the cap. The cap counts the markers too, since
 * one can be longer than the value it replaces, and a cut backs off to a
 * character boundary. `cut` is true when anything in `bytes` was left out.
 */
export const redactKnownCredentialsCapped = (bytes, credentials = [], { maxBytes, marker = '[redacted]' }) => {
  const mark = Buffer.from(marker);
  const runs = credentialRuns(bytes, usableCredentials(credentials).map((value) => Buffer.from(value)));
  const end = Math.min(bytes.length, maxBytes);
  const pieces = [];
  let size = 0;
  let at = 0;
  // The plain bytes from `at` to `stop` that fit; false when some didn't.
  const plainTo = (stop) => {
    const want = Math.max(0, stop - at);
    let take = Math.max(0, Math.min(want, maxBytes - size));
    // A cut inside a character backs off to its first byte. A run never
    // starts on a continuation byte, so a stop at one is never moved.
    while (take > 0 && at + take < bytes.length && (bytes[at + take] & 0xc0) === 0x80) take -= 1;
    pieces.push(bytes.subarray(at, at + take));
    size += take;
    at += take;
    return take === want;
  };
  let full = false;
  for (const [start, stop] of runs) {
    if (start >= end) break;
    if (!plainTo(start) || size + mark.length > maxBytes) {
      full = true;
      break;
    }
    pieces.push(mark);
    size += mark.length;
    at = stop;
  }
  if (!full) plainTo(end);
  return { text: Buffer.concat(pieces).toString('utf8'), cut: at < bytes.length };
};

/**
 * The keep-list. Given the raw body an adapter captured, keep at most one named
 * field of it and only when that field is a string:
 *
 *   `error.message` first (the OpenAI-shaped error), then a top-level `message`
 *   (which is the shape LiteLLM's budget refusal actually uses — the motivating
 *   case; a keep-list that kept only `error.message` would name the status and
 *   still hide the budget line that started this row).
 *
 * Everything else — HTML, a non-JSON body, a JSON body with neither field, a
 * body echoing a known credential — contributes nothing. Returns null rather
 * than a partial guess.
 */
export const keptRefusalDetail = (raw, { credentials = [] } = {}) => {
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const candidate = parsed?.error?.message ?? parsed?.message;
  if (typeof candidate !== 'string') return null;

  const text = candidate.replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const redacted = redactKnownCredentials(text, credentials);
  // `[redacted]` appearing is the signal that the body echoed something this
  // spawn was handed. The status is still worth keeping; the text is not.
  if (redacted !== text) return null;

  return text.length > MAX_REFUSAL_DETAIL
    ? `${text.slice(0, MAX_REFUSAL_DETAIL - 1)}…`
    : text;
};

/**
 * Read a pi JSON stream and return the refusal it ended on, or null.
 *
 * `auto_retry_end` is the terminal word — it names the status and the body after
 * the ladder has finished — so it wins over the per-attempt `message_end`
 * events that precede it. A run that refused on its first attempt and never
 * retried still reports through `message_end`.
 *
 * A retry that answered ends the refusal. pi prints `auto_retry_end` with
 * `success: true` once a retried call answers (agent-session.js, pi 0.84.1), so
 * a refusal before it is one pi recovered from. Kept, it would name the cause
 * of a later failure that has none of its own, such as `fetch failed` (F320).
 */
export const readUpstreamRefusal = (stdout, { credentials = [] } = {}) => {
  let status = null;
  let raw = null;

  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }

    // A compaction that continues the turn is pi recovering from an overflow,
    // so a refusal before it is one pi recovered from too. The turn's own cause
    // comes after (agent-session.js `compaction_end`, pi 0.84.1).
    if ((event?.type === 'auto_retry_end' && event.success === true)
      || (event?.type === 'compaction_end' && event.aborted === false && event.willRetry === true)) {
      status = null;
      raw = null;
      continue;
    }

    if (event?.type === 'auto_retry_end' && event.success === false) {
      const candidate = event.finalError ?? event.errorMessage;
      const attemptStatus = statusFromError(candidate);
      if (attemptStatus) {
        status = attemptStatus;
        raw = bodyFromError(candidate);
      } else if (typeof candidate === 'string' && candidate.trim()) {
        // F341: the retries ended on a failure that names no status ("fetch
        // failed"), so that is the turn's cause, not a 429 an earlier attempt
        // hit. Holding the old status named the turn refused and it went
        // unretried. An end with no error text at all says nothing, and keeps it.
        status = null;
        raw = null;
      }
      continue;
    }

    const message = event?.message;
    if (
      event?.type === 'message_end'
      && message?.role === 'assistant'
      && message.stopReason === 'error'
      && status === null
    ) {
      const attemptStatus = statusFromError(message.errorMessage);
      if (attemptStatus) {
        status = attemptStatus;
        raw = bodyFromError(message.errorMessage);
      }
    }
  }

  if (status === null) return null;
  return { status, detail: keptRefusalDetail(raw, { credentials }) };
};

/**
 * Is this text STRUCTURED upstream data — a JSON object or an array? The gate for
 * the whole-tail fallback below, deliberately NOT `kept === null`, which is true
 * for five different reasons (Vera 71350).
 *
 * An array counts, and that is a correction (Vera 71360, measured): `[{...}]` is
 * structured data with fields this code does not know, which is exactly what rule
 * 1 exists for, and treating it as prose shipped the whole body under exact-match
 * alone. A JSON *string* is the opposite case and does NOT count — `"Too many
 * requests"` is a whole-shape text with no fields to reduce, so it keeps its
 * wording like any other prose.
 */
const isStructuredBody = (raw) => {
  try {
    const parsed = JSON.parse(String(raw ?? ''));
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
};

/**
 * A 3-digit number is read as a status only when the tail NAMES it as one:
 * `status 429`, `HTTP 429`, `code: "429"` — or when it opens the tail or a ` | `
 * segment followed by a colon, which is the shape claude's `stderr | stdout`
 * join produces for a body that leads with its status.
 *
 * A bare `\b(\d{3})\b` scan is not enough, and the false positives are not
 * hypothetical: `500 tokens`, `"max_tokens": 500` and `retry in 500 seconds`
 * all read as 500, and `classifySpawnFailure` tests the status FIELD before the
 * message — so a count misread as a status stands the fleet down on a refusal
 * that never happened, which is worse than no status at all (Vera 71352).
 */
const STATUS_NAMED = /\b(?:status(?:_?code)?|code|http)\b\W{0,4}(\d{3})(?!\d)/gi;
// `HTTP/1.1 429 Too Many Requests` is the most canonical refusal shape there is,
// and the `\W{0,4}` gap above handles `HTTP 429` but cannot reach a VERSIONED
// line: the `1` in `/1.1` is a
// WORD character, so `HTTP` and `429` are not within four non-word characters of
// each other. It read as `status: null` — an unclassified runtime failure on the
// single most recognisable shape, which is the misclassification this row exists
// to remove (Vera 71359). Its own pattern, not a looser gap: widening the gap
// would start reading `/v1/models 500` as a status.
const STATUS_LINE = /\bHTTP\/\d(?:\.\d)?\s+(\d{3})(?!\d)/gi;
const STATUS_COLON = /(?:^|\|\s*)(\d{3})(?!\d)\s*:/g;

/** The first 4xx/5xx one of those shapes names, or null. */
const scanStatuses = (text, pattern) => {
  for (const match of String(text ?? '').matchAll(pattern)) {
    const value = Number(match[1]);
    if (value >= 400 && value <= 599) return value;
  }
  return null;
};

/**
 * Find the status AND the body boundary, because they are the same question.
 *
 * Anchoring the status to a ` | ` segment start is not enough on its own: the
 * body has to be taken from just past that status too, or a mid-tail read
 * isolates the status and then hands the WHOLE joined tail to the body rules,
 * which no longer look like a JSON body and so fall through to "keep it all".
 * That is the difference between dropping a credential-echoing body and shipping
 * the part of it that exact-match cannot see.
 *
 * `STATUS_COLON` is the only shape that moves the boundary, because it is the
 * same shape as the anchored prefix (`429: {body}`), just found at a segment
 * boundary — claude's `stderr | stdout` join. A status that appears inside a
 * body (`{"error":{"code":"429"}}`) or as prose (`HTTP 503`) names the status
 * (`HTTP/1.1 429`) but marks no boundary, so the whole text stays the body.
 */
const readStatusAndBody = (text) => {
  const raw = String(text ?? '');
  const prefixed = statusFromError(raw);
  if (prefixed !== null) return { status: prefixed, body: bodyFromError(raw) };
  // Only the colon shape moves the boundary — see the note above. A status LINE
  // names the status but its reason phrase is prose, so the body stays the whole
  // text and the exact-match rule protects it.
  for (const match of raw.matchAll(STATUS_COLON)) {
    const value = Number(match[1]);
    if (value >= 400 && value <= 599) {
      return { status: value, body: raw.slice(match.index + match[0].length).replace(/^\s*:?\s*/, '') };
    }
  }
  const named = scanStatuses(raw, STATUS_NAMED);
  return { status: named ?? scanStatuses(raw, STATUS_LINE), body: raw };
};

/**
 * The shared reader for an adapter's own failure tail (TASK-103).
 *
 * The two rules above are about a body an adapter captured, and they apply here
 * too — but the tail is a different shape from pi's refusal, and the difference
 * decides how each rule lands:
 *
 *  - The tail is often NOT structured. Claude's `-p` mode writes its terminal
 *    condition as prose (`Claude usage limit reached. Your limit will reset at
 *    11:40pm.`), and that line is the whole diagnostic value of reporting
 *    stdout at all — 361 consecutive failures on 2026-08-03 carried no reason
 *    because of it. So the keep-list applies only when the tail parses as a
 *    body; when it does not, the text is KEPT as a whole shape and the
 *    exact-match rule is what protects it (`redactKnownCredentials`, which
 *    substitutes rather than drops, precisely because a whole-shape text has no
 *    second field to fall back to).
 *
 *  - A body that IS structured (a JSON object or array) is reduced to one named
 *    field, and a body whose field echoed a value this spawn was handed is
 *    DROPPED WHOLE — the same trade rule 2 makes everywhere. The fallback to the
 *    whole tail is gated on the SHAPE (is it structured at all), never on
 *    "the keep-list returned null": that null has
 *    four other causes, and one of them is the credential echo this line exists
 *    to drop. Gating on `kept === null` would emit the whole body for that case,
 *    which is precisely what rule 2 forbids — and exact-match cannot see a
 *    transformed shape (limit (a) in the header), so a key that arrived
 *    base64'd or percent-encoded would ship (Vera 71350/71351).
 *
 * Returns `{ status, detail }`: `status` is the 4xx/5xx the tail named, or null.
 * The caller decides where the status goes; `classifySpawnFailure` reads it off
 * `error.status` or out of the message text, so both a leading `429: …` prefix
 * and an attached field classify the same way. `detail` is `''` when nothing of
 * the body may be shown — the status is then the whole diagnostic.
 */
export const scrubAdapterFailure = (text, { credentials = [], limit = MAX_REFUSAL_DETAIL } = {}) => {
  const raw = String(text ?? '').trim();
  const { status, body } = readStatusAndBody(raw);
  const kept = keptRefusalDetail(body, { credentials });
  const detail = kept ?? (isStructuredBody(body) ? '' : redactKnownCredentials(body, credentials));
  return { status, detail: detail.slice(0, limit) };
};

/**
 * The Error an adapter raises, built from its own failure tail.
 *
 * `status` is attached as a field, not only written into the text: the run
 * loop's classifier tests `error.status === 429` before it looks at the
 * message, and a refusal that is only readable by regex is one wording away
 * from the misclassification that cost an hour on 2026-08-18 (see
 * spawn-retry.js). The message still names the status so a human log says the
 * same thing as the classifier's decision.
 */
/**
 * The provider's own error code (`error.code`, then a top-level `code`), read
 * from the body a tail carries: the structured body after a status, else the
 * one JSON object embedded in prose (`unexpected status 404 Not Found: {…}`).
 * It is a keep-list of one more named field, and narrower than the message:
 * only a short identifier is kept, and one that echoes a credential this spawn
 * was handed is dropped. Null when there is none (F178: the keep-list reduced
 * `{"code":"model_not_found"}` to its message, so the code was lost).
 */
const PROVIDER_CODE_RE = /^[A-Za-z][\w.-]{0,63}$/;
export const providerCodeFrom = (text, { credentials = [] } = {}) => {
  const raw = String(text ?? '');
  const { body } = readStatusAndBody(raw.trim());
  const candidates = [body];
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1));
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const code = parsed.error?.code ?? parsed.code;
    if (typeof code !== 'string' || !PROVIDER_CODE_RE.test(code)) return null;
    return redactKnownCredentials(code, credentials) === code ? code : null;
  }
  return null;
};

// A child that closed on a polite signal: a person's Ctrl-C, a supervisor's
// stop, a walk harness cutting a turn short. The adapter knows which kills are
// its own (timeout, stall, overflow) and returns before it builds a failure, so
// reaching here with one of these means someone outside the wrapper sent it.
// SIGKILL stays out: the kernel's OOM killer sends it, and a child that keeps
// running out of memory should back the seat off like any other fault. A shell
// in between reports the signal as 128 + its number, so the codes count too.
const EXTERNAL_SIGNALS = new Set(['SIGTERM', 'SIGHUP', 'SIGINT']);
const EXTERNAL_SIGNAL_CODES = new Map([[143, 'SIGTERM'], [129, 'SIGHUP'], [130, 'SIGINT']]);

/**
 * Mark `error` as a turn cut off by a signal from outside the wrapper (F293),
 * so the run loop retries it without counting it as the provider failing.
 * Call it only on a path whose failure has no cause of its own: a stream that
 * named an error keeps that error's class.
 */
export const markExternalSignal = (error, { code = null, signal = null } = {}) => {
  const name = EXTERNAL_SIGNALS.has(signal) ? signal : EXTERNAL_SIGNAL_CODES.get(code);
  if (name) {
    error.signal = name;
    error.externalSignal = true;
  }
  return error;
};

// F491: EX_TEMPFAIL (sysexits.h 75). A host-side gate in front of the CLI exits
// 75 to say "not now, try again later" without running the turn: the seat's
// memory gate during a host memory hold, or a full slot pool. The provider was
// never asked, so the run loop defers the event instead of counting a failure.
export const HOST_DEFERRAL_EXIT_CODE = 75;

/**
 * Mark `error` as a host-side deferral (F491). Like markExternalSignal, call it
 * only on a bare non-zero exit, never over a cause the failure named.
 */
export const markHostDeferral = (error, { code = null } = {}) => {
  if (code === HOST_DEFERRAL_EXIT_CODE) error.hostDeferred = true;
  return error;
};

/**
 * Whether the failure text names a cause: an upstream status or a provider
 * code. Such a failure keeps its own class and is never marked as an outside
 * signal (F293), however the child then exited.
 */
export const namesFailureCause = (text, { credentials = [] } = {}) => (
  scrubAdapterFailure(text, { credentials }).status !== null || providerCodeFrom(text, { credentials }) !== null
);

export const adapterFailure = (label, text, {
  credentials = [], exitCode = null, limit, signal,
} = {}) => {
  const { status, detail } = scrubAdapterFailure(text, { credentials, limit });
  const code = exitCode === null ? '' : ` exited with code ${exitCode}`;
  const named = status === null ? '' : ` (upstream ${status})`;
  const error = new Error(`${label}${code}${named}${detail ? `: ${detail}` : ''}`);
  // A field as well as words, so a seat's turn report can carry the number
  // without reading the message (F748).
  if (Number.isSafeInteger(exitCode)) error.exitCode = exitCode;
  if (status !== null) {
    error.status = status;
    // The same number, marked as the provider's: an error from Commonly's own
    // API carries a `status` too, and a turn report names only this one (F748).
    error.upstreamStatus = status;
  }
  const providerCode = providerCodeFrom(text, { credentials });
  if (providerCode !== null) error.providerCode = providerCode;
  // Only when the caller passed `signal`, so a path that must keep its own
  // cause (a stream's error, the adapter's own kill) never gets the mark, and
  // never over a status or provider code the text named: that is a cause too.
  if (signal === undefined || status !== null || providerCode !== null) return error;
  markHostDeferral(error, { code: exitCode });
  return markExternalSignal(error, { code: exitCode, signal });
};

/**
 * The seat-log clause. The status is always present; the detail only when the
 * keep-list kept one. `grep 'upstream refused'` finds every refusal, which is
 * the property the old `no wrapper-post (empty output)` line did not have.
 */
export const describeUpstreamRefusal = (refusal) => {
  if (!refusal || typeof refusal.status !== 'number') return null;
  return refusal.detail
    ? `upstream refused ${refusal.status}: ${refusal.detail}`
    : `upstream refused ${refusal.status}`;
};

/**
 * The credential values this spawn was handed, for the exact-match check in
 * `redactKnownCredentials`. `envNames` are the adapter's own provider keys; the
 * caller supplies them because only the adapter knows which key its route uses.
 */
export const spawnCredentials = (ctx = {}, envNames = []) => {
  const env = ctx.env || process.env || {};
  return [
    ctx.runtimeToken,
    ...envNames.map((name) => env[name]),
  ].filter((value) => typeof value === 'string' && value.length >= MIN_CREDENTIAL_LENGTH);
};

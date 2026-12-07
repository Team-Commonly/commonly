/**
 * What a seat with no machine row tells its instance when a turn ends.
 *
 * A seat run by `agent attach` or a quick try has no runner observation: that
 * route takes daemon tokens only. So a turn that failed there left nothing on
 * the server. On 2026-12-04 a Codex seat died seven times in nine minutes, and
 * nobody but the person at that terminal could read why. Such a seat now reports
 * each turn's end on its own token: the harness, its version, the outcome and a
 * fixed failure code (`spawnFailureReason`). Never text: an error from a computer
 * can carry a path, an account or a tool's output, and the server refuses any
 * body with a field or value it doesn't know (POST /api/agents/runtime/turn-report).
 *
 * It sends a state once, and a failure again after TURN_REPORT_REFRESH_MS, so
 * the owner's view stays current without a post per turn. Reports are fired,
 * not awaited, and the route keeps the latest it receives, so they go one at a
 * time in call order: a slow failed report never lands after the completed one
 * that followed it. A send that doesn't arrive is dropped, and never stops a
 * turn. A completed state that didn't arrive is sent again by the next
 * completed turn, so a recovered seat doesn't keep showing its failure. An
 * instance with no such route (404, an older server) gets no more sends.
 *
 * F748: a failure no code names arrived as `reason: null` and nothing else, so
 * a Codex that died a second after it started (2026-12-04, and again 12-05)
 * still couldn't be told apart from any other failure. A failed turn now adds
 * `failure`, five fixed values read from the error's own fields
 * (`turnFailureFacts`), never its message. An instance that refuses the field
 * (400, a server from before it) gets the body without it from then on.
 */
export const TURN_REPORT_REFRESH_MS = 5 * 60 * 1000;

// The values `failure` may hold; the route checks the same ones.
const REPORTED_PLATFORMS = new Set(['darwin', 'linux', 'win32']);
// A provider's own error code, such as `model_not_found`. Narrower than the
// identifier adapterFailure keeps: lower-case words joined by underscores.
const REPORTED_PROVIDER_CODE = /^[a-z][a-z0-9_]{2,63}$/;
// Windows exit codes are unsigned 32-bit (0xC0000005 is 3221225477).
const EXIT_CODE_MIN = -(2 ** 31);
const EXIT_CODE_MAX = 2 ** 32 - 1;
export const TURN_FAILURE_MAX_MS = 60 * 60 * 1000;

const integerIn = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : null);

/**
 * What a failed turn's error says about itself, as values only: the platform,
 * the harness's exit code, the upstream status it named, the provider's code
 * (only beside a status, so it came from a provider's error body), and how long
 * after the start it failed, in ms. Each is null when the error has no such
 * field. Nothing is read from the message.
 */
export const turnFailureFacts = (error, { platform = process.platform, ms = null } = {}) => {
  const status = integerIn(error?.status, 100, 599);
  const providerCode = status !== null && typeof error?.providerCode === 'string'
    && REPORTED_PROVIDER_CODE.test(error.providerCode) ? error.providerCode : null;
  return {
    platform: REPORTED_PLATFORMS.has(platform) ? platform : null,
    exitCode: integerIn(error?.exitCode, EXIT_CODE_MIN, EXIT_CODE_MAX),
    status,
    providerCode,
    ms: Number.isFinite(ms) && ms >= 0 ? Math.min(Math.round(ms), TURN_FAILURE_MAX_MS) : null,
  };
};

const VERSION = /\d{1,5}\.\d{1,5}(?:\.\d{1,6})?(?:-[0-9A-Za-z][0-9A-Za-z.]{0,23})?/;

/** The version number in what a harness's `--version` printed, or null. */
export const reportableVersion = (raw) => (typeof raw === 'string' ? raw.match(VERSION)?.[0] || null : null);

// A refusal the same body would get again. Anything else (no answer, a 5xx, a
// rate limit) may not repeat.
const refusedForGood = (status) => status >= 400 && status < 500 && status !== 429;

export const createTurnReporter = ({ client, harness, detect, now = () => Date.now() }) => {
  let version = null;
  let last = null;
  let unsupported = false;
  // The instance refused a body with `failure` (F748), so none carries it now.
  let failureRefused = false;
  let queue = Promise.resolve();
  const readVersion = () => {
    version ||= Promise.resolve()
      .then(() => detect())
      .then((found) => reportableVersion(found?.version), () => null);
    return version;
  };
  const send = async ({ outcome, reason = null, failure = null }) => {
    if (unsupported) return false;
    const body = {
      harness,
      version: await readVersion(),
      outcome,
      reason: outcome === 'failed' && typeof reason === 'string' ? reason : null,
    };
    const facts = outcome === 'failed' && failure && !failureRefused ? failure : null;
    if (facts) body.failure = facts;
    // How long the turn ran doesn't make a failure new: the same failure is
    // still sent once, and again at the refresh.
    const key = JSON.stringify(facts ? { ...body, failure: { ...facts, ms: null } } : body);
    const at = now();
    if (last?.key === key
      && (last.refused || outcome !== 'failed' || at - last.at < TURN_REPORT_REFRESH_MS)) return false;
    const sent = { key, at, refused: false };
    last = sent;
    try {
      await client.post('/api/agents/runtime/turn-report', body);
      return true;
    } catch (error) {
      if (facts && error?.status === 400) {
        // An instance from before `failure` refuses the whole body for it.
        failureRefused = true;
        return send({ outcome, reason });
      }
      if (error?.status === 404) unsupported = true;
      // The server would refuse the same body again, so it isn't resent,
      // not even at the refresh.
      else if (refusedForGood(error?.status)) sent.refused = true;
      // A failure is sent again at the refresh anyway.
      else if (outcome !== 'failed') last = null;
      return false;
    }
  };
  return {
    /** True when a report was sent and accepted. */
    settled: (report) => {
      const sent = queue.then(() => send(report));
      queue = sent.catch(() => false);
      return sent;
    },
  };
};

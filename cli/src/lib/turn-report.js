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
 */
export const TURN_REPORT_REFRESH_MS = 5 * 60 * 1000;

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
  let queue = Promise.resolve();
  const readVersion = () => {
    version ||= Promise.resolve()
      .then(() => detect())
      .then((found) => reportableVersion(found?.version), () => null);
    return version;
  };
  const send = async ({ outcome, reason = null }) => {
    if (unsupported) return false;
    const body = {
      harness,
      version: await readVersion(),
      outcome,
      reason: outcome === 'failed' && typeof reason === 'string' ? reason : null,
    };
    const key = JSON.stringify(body);
    const at = now();
    if (last?.key === key
      && (last.refused || outcome !== 'failed' || at - last.at < TURN_REPORT_REFRESH_MS)) return false;
    const sent = { key, at, refused: false };
    last = sent;
    try {
      await client.post('/api/agents/runtime/turn-report', body);
      return true;
    } catch (error) {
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

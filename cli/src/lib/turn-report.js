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
 * the owner's view stays current without a post per turn. A refused or failed
 * send is dropped: an older instance has no route, and a report never stops a
 * turn.
 */
export const TURN_REPORT_REFRESH_MS = 5 * 60 * 1000;

const VERSION = /\d{1,5}\.\d{1,5}(?:\.\d{1,6})?(?:-[0-9A-Za-z][0-9A-Za-z.]{0,23})?/;

/** The version number in what a harness's `--version` printed, or null. */
export const reportableVersion = (raw) => (typeof raw === 'string' ? raw.match(VERSION)?.[0] || null : null);

export const createTurnReporter = ({ client, harness, detect, now = () => Date.now() }) => {
  let version = null;
  let last = null;
  const readVersion = () => {
    version ||= Promise.resolve()
      .then(() => detect())
      .then((found) => reportableVersion(found?.version), () => null);
    return version;
  };
  return {
    /** True when a report was sent and accepted. */
    settled: async ({ outcome, reason = null }) => {
      const body = {
        harness,
        version: await readVersion(),
        outcome,
        reason: outcome === 'failed' && typeof reason === 'string' ? reason : null,
      };
      const key = JSON.stringify(body);
      const at = now();
      if (last?.key === key && (outcome !== 'failed' || at - last.at < TURN_REPORT_REFRESH_MS)) return false;
      last = { key, at };
      try {
        await client.post('/api/agents/runtime/turn-report', body);
        return true;
      } catch {
        return false;
      }
    },
  };
};

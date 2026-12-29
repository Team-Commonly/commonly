/**
 * Expired events created at or after AGENT_EVENT_CLEAR_EXPIRED_TEXT_FROM lose
 * their text; older ones are only counted. Null, so none do, when it is unset
 * or not a full UTC time. Read on each call.
 */
export const clearsExpiredTextFrom = (): Date | null => {
  const from = (process.env.AGENT_EVENT_CLEAR_EXPIRED_TEXT_FROM || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(from)) return null;
  const at = new Date(from);
  // The same day back: Node turns February 31 into a day in March.
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === from.slice(0, 10) ? at : null;
};

/**
 * The pods AGENT_EVENT_KEEP_EXPIRED_TEXT_PODS names, comma-separated ids, whose
 * expired events keep their text. Null when an entry isn't a pod id: a typo
 * must not clear the pod it was meant to protect, so then none are cleared.
 */
export const keepsExpiredTextPods = (): string[] | null => {
  const ids = (process.env.AGENT_EVENT_KEEP_EXPIRED_TEXT_PODS || '').split(',').map((id) => id.trim()).filter(Boolean);
  return ids.every((id) => /^[0-9a-f]{24}$/i.test(id)) ? ids : null;
};

/** Why no expired event will lose its text; null when some will. */
export const expiredTextNotice = (): string | null => {
  if (!clearsExpiredTextFrom()) {
    return 'AGENT_EVENT_CLEAR_EXPIRED_TEXT_FROM is not set to a full UTC time '
      + '(like 2026-01-31T00:00:00Z), so expired events keep their text';
  }
  return keepsExpiredTextPods() ? null
    : 'AGENT_EVENT_KEEP_EXPIRED_TEXT_PODS has an entry that is not a pod id, so expired events keep their text';
};

/**
 * What the server says at each start. The number of pods is there because a list
 * that got lost looks like an empty one, and the text it protected goes for good.
 */
export const expiredTextAtStart = (): string => expiredTextNotice()
  || `expired events created since ${clearsExpiredTextFrom()!.toISOString()} lose their text 48 hours after they expire; `
    + `pods left alone (AGENT_EVENT_KEEP_EXPIRED_TEXT_PODS): ${new Set(keepsExpiredTextPods()!.map((id) => id.toLowerCase())).size}`;

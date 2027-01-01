/**
 * Session store — per-(agent, pod) session IDs at ~/.commonly/sessions/<agent>.json.
 *
 * Used by the local-CLI wrapper driver (ADR-005). Wrapped CLIs that support
 * conversation session IDs (claude --session-id, codex --session, …) call
 * getSession / setSession around each spawn so the next turn continues where
 * the previous one left off.
 *
 * One file per agent so two `commonly agent run` processes for different
 * agents never race on the same file (ADR-005 §Spawning semantics permits
 * parallel agents). Shape on disk:
 *   {
 *     "<podId>": { "sessionId": "abc123", "lastTurn": "2026-04-14T18:00:00Z" }
 *   }
 *
 * CLIs without sessions simply never call setSession — getSession returns null.
 *
 * Handled runtime-event IDs are intentionally persisted in a separate
 * `<agent>.events.json` file. Keeping the bounded event ring separate means
 * session-map readers retain their existing on-disk shape while a wrapper
 * restart can still suppress a re-delivered event whose ack previously failed.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, renameSync, chmodSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const sessionsDir = () => join(homedir(), '.commonly', 'sessions');
const sessionsFile = (agentName) => join(sessionsDir(), `${agentName}.json`);
const handledEventsFile = (agentName) => join(sessionsDir(), `${agentName}.events.json`);
const noticesFile = (agentName) => join(sessionsDir(), `${agentName}.notices.json`);
const MAX_HANDLED_EVENTS = 500;
const handledEventsCache = new Map();

// Everything under ~/.commonly is private. These files hold per-(agent,
// pod) session IDs and event rings; keep the dir and its files owner-only, and
// tighten an existing dir or file that a pre-0.1.309 CLI left group/world-
// readable. A mode arg applies only when the path is created, so each write
// chmods after — the same belt-and-braces config.js uses for the token file.
const ensureSessionsDir = () => {
  const dir = sessionsDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* a dir we don't own: leave it */ }
  return dir;
};

const writeSessionFile = (file, data) => {
  writeFileSync(file, data, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* best effort to tighten an existing file */ }
};

const readAgent = (agentName) => {
  const file = sessionsFile(agentName);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

const writeAgent = (agentName, state) => {
  ensureSessionsDir();
  writeSessionFile(sessionsFile(agentName), JSON.stringify(state, null, 2));
};

const readHandledEvents = (agentName) => {
  const file = handledEventsFile(agentName);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((eventId) => typeof eventId === 'string' && eventId.length > 0)
      .slice(-MAX_HANDLED_EVENTS);
  } catch {
    return [];
  }
};

const getHandledEvents = (agentName) => {
  const file = handledEventsFile(agentName);
  // Tests, detach, or an operator may remove the file while this process is
  // alive. Reset the mirror rather than retaining IDs that no longer exist on
  // disk; a fresh process likewise hydrates from the persisted ring.
  if (!existsSync(file)) {
    const empty = { ids: [], set: new Set() };
    handledEventsCache.set(agentName, empty);
    return empty;
  }
  if (!handledEventsCache.has(agentName)) {
    const ids = readHandledEvents(agentName);
    handledEventsCache.set(agentName, { ids, set: new Set(ids) });
  }
  return handledEventsCache.get(agentName);
};

const writeHandledEvents = (agentName, ids) => {
  ensureSessionsDir();
  writeSessionFile(handledEventsFile(agentName), JSON.stringify(ids, null, 2));
};

export const getSession = (agentName, podId, { binding = null } = {}) => {
  if (!agentName || !podId) return null;
  const entry = readAgent(agentName)[podId];
  if (binding !== null && entry?.binding !== binding) return null;
  return entry?.sessionId || null;
};

// The whole per-pod entry (sessionId, lastTurn, contextTokens), for the
// at-wake recycle decision. getSession stays the resume-only reader.
export const getSessionEntry = (agentName, podId, { binding = null } = {}) => {
  if (!agentName || !podId) return null;
  const entry = readAgent(agentName)[podId];
  if (!entry || (binding !== null && entry.binding !== binding)) return null;
  return entry;
};

// Read-only diagnostic projection used by the daemon operator surface. A
// wrapper may serve several pods, so return the newest completed turn.
export const getLastTurn = (agentName) => {
  if (!agentName) return null;
  const state = readAgent(agentName);
  return Object.values(state)
    .map((entry) => entry?.lastTurn)
    .filter((value) => typeof value === 'string')
    .sort()
    .at(-1) || null;
};

export const setSession = (agentName, podId, sessionId, { binding = null, contextTokens = null } = {}) => {
  if (!agentName || !podId) return;
  const state = readAgent(agentName);
  state[podId] = {
    sessionId,
    lastTurn: new Date().toISOString(),
    ...(binding !== null ? { binding } : {}),
    ...(Number.isFinite(contextTokens) ? { contextTokens } : {}),
  };
  writeAgent(agentName, state);
};

// One pod's session, for a thread that can't be resumed any more.
export const clearSession = (agentName, podId) => {
  if (!agentName || !podId) return;
  const state = readAgent(agentName);
  if (!(podId in state)) return;
  delete state[podId];
  writeAgent(agentName, state);
};

export const wasEventHandled = (agentName, eventId) => {
  if (!agentName || !eventId) return false;
  return getHandledEvents(agentName).set.has(String(eventId));
};

export const recordHandledEvent = (agentName, eventId) => {
  if (!agentName || !eventId) return;
  const normalizedId = String(eventId);
  const current = getHandledEvents(agentName);
  if (current.set.has(normalizedId)) return;

  const ids = [...current.ids, normalizedId].slice(-MAX_HANDLED_EVENTS);
  writeHandledEvents(agentName, ids);
  handledEventsCache.set(agentName, { ids, set: new Set(ids) });
};

// F178: when the wrapper last posted a rate-limited pod notice, by key, so a
// notice is not repeated every turn and a restarted seat remembers it.
// Shape on disk: { "<key>": "<ISO time>" }.
const readNotices = (agentName) => {
  const file = noticesFile(agentName);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/** True when `last` is no time within the last `windowMs`; one ahead of the clock isn't. */
export const noticeWindowPassed = (last, windowMs, now = Date.now()) => (
  !Number.isFinite(last) || now - last >= windowMs || last > now
);

/** True when no notice under `key` was recorded within the last `windowMs`. */
export const noticeDue = (agentName, key, windowMs, now = Date.now()) => {
  if (!agentName || !key) return false;
  return noticeWindowPassed(Date.parse(readNotices(agentName)[key]), windowMs, now);
};

/** When `key` was last recorded, in ms; NaN when never. */
export const noticeRecordedAt = (agentName, key) => {
  if (!agentName || !key) return NaN;
  return Date.parse(readNotices(agentName)[key]);
};

export const recordNotice = (agentName, key, now = Date.now()) => {
  if (!agentName || !key) return;
  const state = readNotices(agentName);
  state[key] = new Date(now).toISOString();
  ensureSessionsDir();
  // Temp file then rename, so a crash mid-write never leaves a torn file, and
  // 0600 because the record says which models this seat's key cannot use.
  const file = noticesFile(agentName);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
};

export const clearSessions = (agentName) => {
  const file = sessionsFile(agentName);
  if (existsSync(file)) rmSync(file);
  const eventsFile = handledEventsFile(agentName);
  if (existsSync(eventsFile)) rmSync(eventsFile);
  const notices = noticesFile(agentName);
  if (existsSync(notices)) rmSync(notices);
  handledEventsCache.delete(agentName);
};

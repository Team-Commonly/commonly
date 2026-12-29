/**
 * The two waits an install's config holds, in minutes: how often its heartbeat
 * runs (`heartbeat.everyMinutes`) and how long its digest may sit unread
 * (`digestWake.afterMinutes`). Every reader uses this, and so does each route
 * that stores a whole config from a request, so a number means the same to all.
 */

const DEFAULT_HEARTBEAT_MINUTES = 60;
const MAX_MINUTES = 1440;

/** The stored value as a number: a number or text only, else NaN. */
export const minutesFrom = (value: unknown): number => (
  typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
);

/** `config.heartbeat.everyMinutes` as it runs: whole minutes from 1 to 1440, 60 when unset or unreadable. */
export const heartbeatIntervalMinutes = (value: unknown): number => {
  const minutes = minutesFrom(value);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_HEARTBEAT_MINUTES;
  return Math.max(1, Math.min(MAX_MINUTES, Math.trunc(minutes)));
};

const isUnsetOrNumber = (value: unknown): boolean => value == null || Number.isFinite(minutesFrom(value));

/** Why a config from a request can't be stored as sent, or null. Out-of-range numbers pass: the readers clamp them. */
export const invalidMinutes = (config: unknown): { error: string; fields: string[] } | null => {
  const sent = config as { heartbeat?: { everyMinutes?: unknown }; digestWake?: { afterMinutes?: unknown } } | null | undefined;
  if (!isUnsetOrNumber(sent?.heartbeat?.everyMinutes)) {
    return { error: 'A heartbeat interval must be a number of minutes.', fields: ['config.heartbeat.everyMinutes'] };
  }
  if (!isUnsetOrNumber(sent?.digestWake?.afterMinutes)) {
    return { error: 'A digest wait must be a number of minutes.', fields: ['config.digestWake.afterMinutes'] };
  }
  return null;
};

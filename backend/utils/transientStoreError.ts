/**
 * Is this a store (Mongo or Postgres) that can't answer right now, so the same
 * request may work on a retry? Only a connection, timeout or failover error
 * counts. Anything else (a bad id, a malformed row, a bug) fails the same way
 * every time, so a caller told to retry it would retry forever.
 */
type StoreError = {
  name?: unknown; code?: unknown; message?: unknown; cause?: unknown; hasErrorLabel?: unknown;
};

const NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
]);

// Connection, pool and server-selection failures; mongoose prefixes the last with its own name.
const MONGO_NAMES = new Set([
  'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError', 'MongooseServerSelectionError',
  'MongoPoolClearedError', 'MongoWaitQueueTimeoutError', 'MongoNotConnectedError', 'MongoTopologyClosedError',
  'MongoOperationTimeoutError',
]);
// 50 MaxTimeMSExpired plus the driver's retryable read/failover codes, which
// come back on reads without a RetryableWriteError label:
// 6 HostUnreachable, 7 HostNotFound, 89 NetworkTimeout, 91 ShutdownInProgress,
// 134 ReadConcernMajorityNotAvailableYet, 189 PrimarySteppedDown,
// 262 ExceededTimeLimit, 9001 SocketException, 10107 NotWritablePrimary,
// 11600 InterruptedAtShutdown, 11602 InterruptedDueToReplStateChange,
// 13435 NotPrimaryNoSecondaryOk, 13436 NotPrimaryOrSecondary.
const MONGO_CODES = new Set([
  6, 7, 50, 89, 91, 134, 189, 262, 9001, 10107, 11600, 11602, 13435, 13436,
]);
const MONGO_LABELS = ['RetryableReadError', 'RetryableWriteError', 'TransientTransactionError'];

// SQLSTATE: class 08 (connection), 53300 (too many connections), 57014 (query
// canceled, which is how a statement timeout reads), 57P01-57P03 (shutting
// down or starting), 40001 and 40P01 (lost a race with another transaction).
const PG_STATE = /^(?:08[0-9A-Z]{3}|53300|57014|57P0[123]|40001|40P01)$/;
// node-postgres and mongoose report these as a plain error with no code.
const CODELESS = /^(?:timeout exceeded when trying to connect|Connection terminated|Query read timeout|Operation `.*` buffering timed out|MongoDB unavailable)/;

export const isTransientStoreError = (error: unknown, depth = 0): boolean => {
  if (!error || typeof error !== 'object') return false;
  const err = error as StoreError;
  const code = err.code;
  if (typeof code === 'string' && (NETWORK_CODES.has(code) || PG_STATE.test(code))) return true;
  if (typeof code === 'number' && MONGO_CODES.has(code)) return true;
  if (MONGO_NAMES.has(String(err.name ?? ''))) return true;
  if (typeof err.hasErrorLabel === 'function') {
    const hasLabel = err.hasErrorLabel as (label: string) => boolean;
    if (MONGO_LABELS.some((label) => hasLabel.call(err, label))) return true;
  }
  if (CODELESS.test(String(err.message ?? ''))) return true;
  return depth < 3 && isTransientStoreError(err.cause, depth + 1);
};

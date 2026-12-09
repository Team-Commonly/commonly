/**
 * F659: the handover record store (0042_ownership_transfers.sql). Domain
 * operations only, returning plain records; callers never see SQL.
 *
 * Every state change is one compare-and-set on status:
 * `UPDATE ownership_transfers SET ... WHERE id = $1 AND status IN (...) RETURNING *`.
 * No row back means another writer won. An accepting record also names the run
 * that holds it (`accept_lease`), and only that run ends or releases it. An open record (pending or accepting)
 * holds its target: the partial unique index refuses a second one, and
 * `create` answers that as `transfer_pending`. Without a pool (no PG_HOST)
 * there is no store: writes refuse with `ownership_store_unavailable` and reads
 * find nothing.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */
import { randomBytes } from 'crypto';

type PgQuery = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;

interface PgPool {
  query: PgQuery;
  connect: () => Promise<{ query: PgQuery; release: () => void }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export type OwnershipTransferKind = 'agent' | 'pod';
export type OwnershipTransferStatus = 'pending' | 'accepting' | 'accepted' | 'declined' | 'cancelled' | 'expired';
/** Who started it: the owner, an instance admin, or the server (a deleted creator's pod). */
export type OwnershipTransferStarter = 'owner' | 'admin' | 'system';

export const OWNERSHIP_TRANSFER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Open records hold their target. */
export const OPEN_STATUSES: OwnershipTransferStatus[] = ['pending', 'accepting'];

export interface OwnershipTransferRecord {
  id: string;
  kind: OwnershipTransferKind;
  /** `agent:<name>:<instance>` or `pod:<id>`: one open record per key. */
  targetKey: string;
  agentName: string | null;
  instanceId: string | null;
  agentUserId: string | null;
  podId: string | null;
  fromUserId: string;
  toUserId: string;
  startedBy: string | null;
  starter: OwnershipTransferStarter;
  status: OwnershipTransferStatus;
  expiresAt: Date;
  endedAt: Date | null;
  /** The pod the recipient's Activity row sits in. */
  noticePodId: string | null;
  /** When the recipient's Activity row was written; null until then. */
  noticeShownAt: Date | null;
  noticeAttemptedAt: Date | null;
  /** The run holding an accepting record; new on every claim, null once a failed run lets go. */
  acceptLease: string | null;
  /**
   * The holding run's place in line, new on every claim and higher than any
   * before it. The run stamps it on what it moves, and the move matches only its own.
   */
  acceptGeneration: number | null;
  /** When a run last took the accepting record: the sweep takes the oldest first. */
  acceptAttemptedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const agentTargetKey = (agentName: string, instanceId: string): string => (
  `agent:${agentName.toLowerCase()}:${(instanceId || 'default').toLowerCase()}`
);
export const podTargetKey = (podId: unknown): string => `pod:${String(podId)}`;

const date = (value: unknown): Date | null => (value ? new Date(value as string) : null);
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

const toRecord = (row: any): OwnershipTransferRecord => ({
  id: row.id,
  kind: row.kind,
  targetKey: row.target_key,
  agentName: text(row.agent_name),
  instanceId: text(row.instance_id),
  agentUserId: text(row.agent_user_id),
  podId: text(row.pod_id),
  fromUserId: row.from_user_id,
  toUserId: row.to_user_id,
  startedBy: text(row.started_by),
  starter: row.starter,
  status: row.status,
  expiresAt: new Date(row.expires_at),
  endedAt: date(row.ended_at),
  noticePodId: text(row.notice_pod_id),
  noticeShownAt: date(row.notice_shown_at),
  noticeAttemptedAt: date(row.notice_attempted_at),
  acceptLease: text(row.accept_lease),
  acceptGeneration: row.accept_generation === null || row.accept_generation === undefined ? null : Number(row.accept_generation),
  acceptAttemptedAt: date(row.accept_attempted_at),
  createdAt: new Date(row.created_at),
  updatedAt: new Date(row.updated_at),
});

export const isAvailable = (): boolean => Boolean(loadPool());

const requirePool = (): PgPool => {
  const pool = loadPool();
  if (!pool) {
    throw Object.assign(new Error('Handovers need PostgreSQL'), { code: 'ownership_store_unavailable', status: 503 });
  }
  return pool;
};

/** `status IN ($n, ...)` for a fixed list, numbered from `first`. */
const inList = (statuses: OwnershipTransferStatus[], first: number): string => (
  `status IN (${statuses.map((_, i) => `$${first + i}`).join(', ')})`
);

const isUniqueViolation = (error: unknown): boolean => {
  const { code, message } = (error || {}) as { code?: string; message?: string };
  return code === '23505' || /duplicate key|unique constraint/i.test(String(message || ''));
};

/** A new pending record. Answers `transfer_pending` when its target already has an open one. */
export const create = async (fields: {
  kind: OwnershipTransferKind; targetKey: string; agentName?: string | null; instanceId?: string | null;
  agentUserId?: unknown; podId?: unknown; fromUserId: unknown; toUserId: unknown; startedBy?: unknown;
  starter: OwnershipTransferStarter; noticePodId?: unknown; now?: Date;
}): Promise<OwnershipTransferRecord> => {
  const now = fields.now || new Date();
  const id = randomBytes(12).toString('hex');
  try {
    const { rows } = await requirePool().query(
      `INSERT INTO ownership_transfers (id, kind, target_key, agent_name, instance_id, agent_user_id, pod_id,
         from_user_id, to_user_id, started_by, starter, status, expires_at, notice_pod_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, $13, $14, $14)
       RETURNING *`,
      [id, fields.kind, fields.targetKey, fields.agentName ?? null, fields.instanceId ?? null,
        text(fields.agentUserId), text(fields.podId), String(fields.fromUserId), String(fields.toUserId),
        text(fields.startedBy), fields.starter, new Date(now.getTime() + OWNERSHIP_TRANSFER_TTL_MS),
        text(fields.noticePodId), now],
    );
    return toRecord(rows[0]);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw Object.assign(new Error('A handover is already waiting on someone'), { code: 'transfer_pending', status: 409 });
    }
    throw error;
  }
};

export const findById = async (id: string): Promise<OwnershipTransferRecord | null> => {
  const pool = loadPool();
  if (!pool || typeof id !== 'string' || !id) return null;
  const { rows } = await pool.query('SELECT * FROM ownership_transfers WHERE id = $1', [id]);
  return rows[0] ? toRecord(rows[0]) : null;
};

/** The target's open record (pending or accepting), if any. */
export const findOpen = async (targetKey: string): Promise<OwnershipTransferRecord | null> => {
  const pool = loadPool();
  if (!pool) return null;
  const { rows } = await pool.query(
    `SELECT * FROM ownership_transfers WHERE target_key = $1 AND ${inList(OPEN_STATUSES, 2)} LIMIT 1`,
    [targetKey, ...OPEN_STATUSES],
  );
  return rows[0] ? toRecord(rows[0]) : null;
};

/**
 * Compare-and-set: moves the record from one of `from` to `to`, stamping
 * `updated_at` (and `ended_at` for a closing status). Null when the record
 * wasn't in `from`. Not for accepting: a run claims, finishes and lets go of an
 * accepting record by its lease (below). `pastDeadline` also requires its date
 * to have passed by the database's own clock, the one `claimAccepting` reads.
 */
export const transition = async (
  id: string, from: OwnershipTransferStatus[], to: OwnershipTransferStatus, now: Date = new Date(),
  { pastDeadline = false }: { pastDeadline?: boolean } = {},
): Promise<OwnershipTransferRecord | null> => {
  if (to === 'accepting' || from.includes('accepting')) {
    throw new Error('An accepting record moves only by its lease');
  }
  const closing = !OPEN_STATUSES.includes(to);
  const { rows } = await requirePool().query(
    `UPDATE ownership_transfers SET status = $2, updated_at = $3${closing ? ', ended_at = $3' : ''}
     WHERE id = $1 AND ${inList(from, 4)}${pastDeadline ? ' AND expires_at <= clock_timestamp()' : ''} RETURNING *`,
    [id, to, now, ...from],
  );
  return rows[0] ? toRecord(rows[0]) : null;
};

const newLease = (): string => randomBytes(12).toString('hex');

/**
 * The recipient said yes: pending to accepting, held by a new run. Null when
 * the record wasn't pending, or its offer has ended by the time of this write.
 * The row is locked first, and only then is the deadline read, against the
 * database's own clock (`clock_timestamp()`), never the time the app read. A
 * claim that waited, whether before its query reached the database or behind
 * another transaction's lock on the row (one that changed nothing, so Postgres
 * re-checks nothing), can't claim an offer that ended while it waited. The
 * record's `acceptLease` names the run.
 *
 * `updated_at` is the lease's start, and a takeover (`leaseAccepting`) compares
 * it with a cutoff the app works out from its own clock. So the stamp is read
 * from the same clock, once the row is locked: a claim that waited for a
 * connection or behind the lock is stamped with when it claimed, not when it
 * was called, and its lease isn't stale before it has run its full length.
 * `now` overrides the stamp, so a test can backdate a claim.
 */
export const claimAccepting = async (id: string, now?: Date): Promise<OwnershipTransferRecord | null> => {
  const client = await requirePool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM ownership_transfers WHERE id = $1 FOR UPDATE', [id]);
    const stamp = now ?? new Date();
    const { rows } = await client.query(
      `UPDATE ownership_transfers SET status = 'accepting', updated_at = $2, accept_lease = $3,
         accept_generation = nextval('ownership_accept_generations'), accept_attempted_at = $2
       WHERE id = $1 AND status = 'pending' AND expires_at > clock_timestamp() RETURNING *`,
      [id, stamp, newLease()],
    );
    await client.query('COMMIT');
    return rows[0] ? toRecord(rows[0]) : null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

/**
 * Takes an accepting record for a new run when no run holds it: the last one
 * let go, or its stamp is older than `staleBefore`. Null when another run
 * holds it, or the record isn't accepting. The new run gets a new generation.
 * As with a claim, the row is locked first and the lease is stamped after: a
 * takeover that waited behind the lock starts its lease when it took the
 * record, so the next takeover doesn't find it stale at once. `now`
 * overrides the stamp, so a test can backdate a lease.
 */
export const leaseAccepting = async (id: string, staleBefore: Date, now?: Date): Promise<OwnershipTransferRecord | null> => {
  const client = await requirePool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM ownership_transfers WHERE id = $1 FOR UPDATE', [id]);
    const stamp = now ?? new Date();
    const { rows } = await client.query(
      `UPDATE ownership_transfers SET updated_at = $2, accept_lease = $4,
         accept_generation = nextval('ownership_accept_generations'), accept_attempted_at = $2
       WHERE id = $1 AND status = 'accepting' AND (accept_lease IS NULL OR updated_at < $3) RETURNING *`,
      [id, stamp, staleBefore, newLease()],
    );
    await client.query('COMMIT');
    return rows[0] ? toRecord(rows[0]) : null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

/**
 * A generation from the same sequence as the accepts', for a writer outside a
 * handover that must stop every accept already under way: anything it stamps
 * is above theirs.
 */
export const nextGeneration = async (): Promise<number> => {
  const { rows } = await requirePool().query("SELECT nextval('ownership_accept_generations') AS g");
  return Number(rows[0].g);
};

/** Whether this run still holds the accepting record: no other run has taken it. */
export const holdsAccepting = async (id: string, lease: string | null): Promise<boolean> => {
  if (!lease) return false;
  const { rows } = await requirePool().query(
    "SELECT 1 FROM ownership_transfers WHERE id = $1 AND status = 'accepting' AND accept_lease = $2",
    [id, lease],
  );
  return rows.length > 0;
};

/**
 * The run that holds the accepting record ends it: accepted, or cancelled on a
 * refusal. Null when the record isn't accepting or another run holds it.
 */
export const finishAccepting = async (
  id: string, lease: string | null, to: 'accepted' | 'cancelled', now: Date = new Date(),
): Promise<OwnershipTransferRecord | null> => {
  if (!lease) return null;
  const { rows } = await requirePool().query(
    `UPDATE ownership_transfers SET status = $3, updated_at = $4, ended_at = $4
     WHERE id = $1 AND status = 'accepting' AND accept_lease = $2 RETURNING *`,
    [id, lease, to, now],
  );
  return rows[0] ? toRecord(rows[0]) : null;
};

/**
 * A run that failed lets go of its accepting record at once, so the recipient
 * can press Accept again, and the sweep's next pass takes it, without waiting
 * out the lease. Only while it still holds it: a run that outlived its lease
 * never lets go of the record for the run that took it over. Says whether this
 * run held it. When it was last tried stays as it is, so a record that keeps
 * failing goes to the back of the sweep's line.
 */
export const releaseAccepting = async (id: string, lease: string | null, now: Date = new Date()): Promise<boolean> => {
  if (!lease) return false;
  const result = await requirePool().query(
    "UPDATE ownership_transfers SET accept_lease = NULL, updated_at = $3 WHERE id = $1 AND status = 'accepting' AND accept_lease = $2",
    [id, lease, now],
  );
  return (result.rowCount ?? 0) > 0;
};

/** The recipient's Activity row is written. Only a pending record. */
export const markNoticeShown = async (id: string, now: Date = new Date()): Promise<boolean> => {
  const { rowCount } = await requirePool().query(
    "UPDATE ownership_transfers SET notice_shown_at = $2 WHERE id = $1 AND status = 'pending' AND notice_shown_at IS NULL",
    [id, now],
  );
  return rowCount > 0;
};

/** Pending records past their date, oldest first. */
export const listDue = async (now: Date, limit = 500): Promise<OwnershipTransferRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    "SELECT * FROM ownership_transfers WHERE status = 'pending' AND expires_at <= $1 ORDER BY expires_at LIMIT $2",
    [now, limit],
  );
  return rows.map(toRecord);
};

/** A target's pending records past their date. */
export const listDueFor = async (targetKey: string, now: Date): Promise<OwnershipTransferRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    "SELECT * FROM ownership_transfers WHERE target_key = $1 AND status = 'pending' AND expires_at <= $2",
    [targetKey, now],
  );
  return rows.map(toRecord);
};

/**
 * Pending records whose Activity row was never written, started before
 * `before` and not yet past their date at `openAt`. The ones the sweep tried
 * longest ago, or never, come first, so offers it can't show or check never
 * keep the rest out. One past its date is the expiry's to end, never shown,
 * even when that expiry failed.
 */
export const listUnshown = async (before: Date, limit = 100, openAt: Date = new Date()): Promise<OwnershipTransferRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT * FROM ownership_transfers WHERE status = 'pending' AND notice_shown_at IS NULL AND created_at < $1
       AND expires_at > $3
     ORDER BY COALESCE(notice_attempted_at, created_at), created_at LIMIT $2`,
    [before, limit, openAt],
  );
  return rows.map(toRecord);
};

/** The sweep is trying to show this offer now: it goes behind the ones not tried since. */
export const noteNoticeAttempt = async (id: string, now: Date = new Date()): Promise<void> => {
  await requirePool().query(
    "UPDATE ownership_transfers SET notice_attempted_at = $2 WHERE id = $1 AND status = 'pending' AND notice_shown_at IS NULL",
    [id, now],
  );
};

/**
 * Accepting records no run holds: one let go after a failure, or one whose run
 * stopped partway (untouched since `before`). The ones tried longest ago come
 * first, so records that fail on every pass never keep the rest out.
 */
export const listStalledAccepting = async (before: Date, limit = 100): Promise<OwnershipTransferRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT * FROM ownership_transfers WHERE status = 'accepting' AND (accept_lease IS NULL OR updated_at < $1)
     ORDER BY accept_attempted_at NULLS FIRST, created_at LIMIT $2`,
    [before, limit],
  );
  return rows.map(toRecord);
};

/** The person's open handovers: offered to them, and offered by them (or started by them). */
export const listOpenFor = async (userId: string, now: Date): Promise<{
  incoming: OwnershipTransferRecord[]; outgoing: OwnershipTransferRecord[];
}> => {
  const pool = loadPool();
  if (!pool) return { incoming: [], outgoing: [] };
  const [incoming, outgoing] = await Promise.all([
    pool.query(
      `SELECT * FROM ownership_transfers WHERE to_user_id = $1 AND status = 'pending' AND expires_at > $2
       ORDER BY created_at DESC LIMIT 50`,
      [userId, now],
    ),
    pool.query(
      `SELECT * FROM ownership_transfers WHERE (from_user_id = $1 OR started_by = $1) AND status = 'pending'
       AND expires_at > $2 ORDER BY created_at DESC LIMIT 50`,
      [userId, now],
    ),
  ]);
  return { incoming: incoming.rows.map(toRecord), outgoing: outgoing.rows.map(toRecord) };
};

/** The people who declined a system offer of this target. */
export const declinedSystemRecipients = async (targetKey: string): Promise<Set<string>> => {
  const pool = loadPool();
  if (!pool) return new Set();
  const { rows } = await pool.query(
    "SELECT to_user_id FROM ownership_transfers WHERE target_key = $1 AND starter = 'system' AND status = 'declined'",
    [targetKey],
  );
  return new Set(rows.map((row: { to_user_id: string }) => String(row.to_user_id)));
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = {
  OWNERSHIP_TRANSFER_TTL_MS,
  OPEN_STATUSES,
  agentTargetKey,
  podTargetKey,
  isAvailable,
  create,
  findById,
  findOpen,
  transition,
  claimAccepting,
  leaseAccepting,
  nextGeneration,
  holdsAccepting,
  finishAccepting,
  releaseAccepting,
  markNoticeShown,
  listDue,
  listDueFor,
  listUnshown,
  noteNoticeAttempt,
  listStalledAccepting,
  listOpenFor,
  declinedSystemRecipients,
};

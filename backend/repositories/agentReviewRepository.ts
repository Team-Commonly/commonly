/**
 * F788: an agent's review date (0048_agent_reviews.sql). One row per agent
 * identity, keyed by the agent's User id, so it survives an uninstall and a
 * reinstall. Domain operations only, returning plain records.
 *
 * Without a pool (no PG_HOST) there is no store: reads find nothing, and a
 * write refuses with `review_store_unavailable` (the route answers 503).
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export interface AgentReviewRecord {
  agentUserId: string;
  /** YYYY-MM-DD, or null once the owner cleared it. */
  reviewBy: string | null;
  setBy: string | null;
  setAt: Date | null;
  updatedAt: Date | null;
  /** Moves on every write; a save writes only over the revision it read. */
  revision: number;
}

const pad = (value: number): string => String(value).padStart(2, '0');

// node-pg reads a DATE as the server's local midnight and pg-mem as UTC
// midnight, and neither engine casts it to text the same way. A Date at UTC
// midnight is pg-mem's, or node-pg's in a zone at UTC+0, where the two days
// agree, so its UTC day is the day. Anything else is node-pg's, and its local
// day is the day, even where the zone has no midnight that day (Asia/Beirut on
// 2027-03-28 reads as 01:00 local). The day never moves with the server's zone.
const dateOnly = (value: unknown): string | null => {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const utcMidnight = value.getUTCHours() === 0 && value.getUTCMinutes() === 0
      && value.getUTCSeconds() === 0 && value.getUTCMilliseconds() === 0;
    return utcMidnight
      ? `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`
      : `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
};

const time = (value: unknown): Date | null => (value == null ? null : new Date(value as string));

const toRecord = (row: any): AgentReviewRecord => ({
  agentUserId: String(row.agent_user_id),
  reviewBy: dateOnly(row.review_by),
  setBy: row.set_by == null ? null : String(row.set_by),
  setAt: time(row.set_at),
  updatedAt: time(row.updated_at),
  revision: Number(row.revision) || 0,
});

const COLUMNS = 'agent_user_id, review_by, set_by, set_at, updated_at, revision';

export const isAvailable = (): boolean => Boolean(loadPool());

const requirePool = (): PgPool => {
  const pool = loadPool();
  if (!pool) {
    throw Object.assign(new Error('Agent review dates need PostgreSQL'), { code: 'review_store_unavailable', status: 503 });
  }
  return pool;
};

/** The agent's review row, or null when none was ever set (or there is no store). */
export const getReview = async (agentUserId: string): Promise<AgentReviewRecord | null> => {
  const pool = loadPool();
  if (!pool || typeof agentUserId !== 'string' || !agentUserId) return null;
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM agent_reviews WHERE agent_user_id = $1`, [agentUserId]);
  return rows[0] ? toRecord(rows[0]) : null;
};

const UNIQUE_VIOLATION = '23505';

/**
 * Sets (or, with null, clears) the date, only over the row as the caller read
 * it: `expectedRevision` is the revision it read, or null when it read no row.
 * Whoever set it last is its setter. Answers null, writing nothing, when the
 * row moved since that read (another write, or an account deletion's
 * clearSetBy) or a row appeared where there was none.
 *
 * Two statements rather than one upsert: pg-mem answers an ON CONFLICT that
 * wrote nothing with the existing row, where PostgreSQL answers no row.
 */
export const setReview = async (
  agentUserId: string,
  reviewBy: string | null,
  setBy: string,
  expectedRevision: number | null,
): Promise<AgentReviewRecord | null> => {
  const pool = requirePool();
  if (expectedRevision === null) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO agent_reviews (agent_user_id, review_by, set_by, set_at, updated_at, revision)
           VALUES ($1, $2::date, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
         RETURNING ${COLUMNS}`,
        [agentUserId, reviewBy, setBy],
      );
      return rows[0] ? toRecord(rows[0]) : null;
    } catch (error) {
      if ((error as { code?: string })?.code === UNIQUE_VIOLATION) return null;
      throw error;
    }
  }
  if (!Number.isInteger(expectedRevision)) throw new TypeError('setReview needs the revision it read, or null');
  const { rows } = await pool.query(
    `UPDATE agent_reviews SET review_by = $2::date, set_by = $3, set_at = CURRENT_TIMESTAMP,
       updated_at = CURRENT_TIMESTAMP, revision = revision + 1
     WHERE agent_user_id = $1 AND revision = $4
     RETURNING ${COLUMNS}`,
    [agentUserId, reviewBy, setBy, expectedRevision],
  );
  return rows[0] ? toRecord(rows[0]) : null;
};

/**
 * Account deletion: the person's id leaves every row they set. The dates stay,
 * and read as due, since nobody who owns the agent set them any more. The
 * revision moves too, so a save that read the row before this can't put the
 * person back as its setter.
 */
export const clearSetBy = async (userId: string): Promise<number> => {
  const pool = loadPool();
  if (!pool || typeof userId !== 'string' || !userId) return 0;
  const result = await pool.query(
    'UPDATE agent_reviews SET set_by = NULL, updated_at = CURRENT_TIMESTAMP, revision = revision + 1 WHERE set_by = $1',
    [userId],
  );
  return result.rowCount || 0;
};

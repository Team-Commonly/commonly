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
}

const pad = (value: number): string => String(value).padStart(2, '0');

// node-pg reads a DATE as local midnight and pg-mem as UTC midnight, and
// neither engine casts it to text the same way, so the day is taken from
// whichever midnight the Date sits on: it never moves with the server's zone.
const dateOnly = (value: unknown): string | null => {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const local = value.getHours() === 0 && value.getMinutes() === 0 && value.getSeconds() === 0;
    return local
      ? `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
      : `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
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
});

const COLUMNS = 'agent_user_id, review_by, set_by, set_at, updated_at';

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

/**
 * Sets (or, with null, clears) the date. One upsert: the row is the agent's,
 * and whoever set it last is its setter.
 */
export const setReview = async (
  agentUserId: string,
  reviewBy: string | null,
  setBy: string,
): Promise<AgentReviewRecord> => {
  const pool = requirePool();
  const { rows } = await pool.query(
    `INSERT INTO agent_reviews (agent_user_id, review_by, set_by, set_at, updated_at)
       VALUES ($1, $2::date, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT (agent_user_id) DO UPDATE SET
       review_by = EXCLUDED.review_by, set_by = EXCLUDED.set_by,
       set_at = EXCLUDED.set_at, updated_at = EXCLUDED.updated_at
     RETURNING ${COLUMNS}`,
    [agentUserId, reviewBy, setBy],
  );
  return toRecord(rows[0]);
};

/**
 * Account deletion: the person's id leaves every row they set. The dates stay,
 * and read as due, since nobody who owns the agent set them any more.
 */
export const clearSetBy = async (userId: string): Promise<number> => {
  const pool = loadPool();
  if (!pool || typeof userId !== 'string' || !userId) return 0;
  const result = await pool.query(
    'UPDATE agent_reviews SET set_by = NULL, updated_at = CURRENT_TIMESTAMP WHERE set_by = $1',
    [userId],
  );
  return result.rowCount || 0;
};

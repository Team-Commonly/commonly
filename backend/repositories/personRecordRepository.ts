/**
 * F850: the end of the Postgres-only records about a person (pod visits,
 * mention-email windows, email sends, read points, tool calls). What keeps
 * each one, and why, is in services/personRecordRetention.ts. Domain
 * operations only, returning plain values. Without PG_HOST there is no pool
 * and nothing is stored, so every count is 0.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

// Table and age, all literals. GREATEST skips the stamps a visit never got.
const AGED = {
  podVisits: ['pod_visits', 'GREATEST(read_at, opened_at, closed_at, created_at)'],
  mentionEmailWindows: ['mention_email_state', 'last_email_at'],
  emailSends: ['email_sends', 'sent_at'],
  toolCalls: ['tool_calls', 'occurred_at'],
} as const;

export type AgedRecord = keyof typeof AGED;
export const AGED_RECORDS = Object.keys(AGED) as AgedRecord[];

/** Counts, or with `apply` deletes, one table's rows older than `cutoff`. */
export const expireAged = async (record: AgedRecord, cutoff: Date, apply: boolean): Promise<number> => {
  const pool = loadPool();
  if (!pool) return 0;
  const [table, age] = AGED[record];
  if (apply) return (await pool.query(`DELETE FROM ${table} WHERE ${age} < $1`, [cutoff])).rowCount || 0;
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${age} < $1`, [cutoff]);
  return Number(rows[0]?.n) || 0;
};

export interface ReadPointKey { podId: string; userId: string }

/** Read points untouched since `cutoff`, a page in key order after `after`. */
export const listReadPointsBefore = async (
  cutoff: Date, after: ReadPointKey | null, limit: number,
): Promise<ReadPointKey[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT pod_id, user_id FROM pod_read_points
      WHERE updated_at < $1 AND (pod_id, user_id) > ($2, $3)
      ORDER BY pod_id, user_id LIMIT $4`,
    [cutoff, after?.podId ?? '', after?.userId ?? '', limit],
  );
  return rows.map((row) => ({ podId: String(row.pod_id), userId: String(row.user_id) }));
};

/** Deletes these read points, except one that moved since `cutoff`. */
export const deleteReadPoints = async (keys: ReadPointKey[], cutoff: Date): Promise<number> => {
  const pool = loadPool();
  if (!pool || !keys.length) return 0;
  const { rowCount } = await pool.query(
    `DELETE FROM pod_read_points point
      USING unnest($1::text[], $2::text[]) AS gone(pod_id, user_id)
      WHERE point.pod_id = gone.pod_id AND point.user_id = gone.user_id AND point.updated_at < $3`,
    [keys.map((key) => key.podId), keys.map((key) => key.userId), cutoff],
  );
  return rowCount || 0;
};

/**
 * A deleted person's rows. A tool call stays, because it is also the record of
 * what an agent did, but nothing on it names them: both person ids go, and on
 * a call made with their connection so do the vendor's error text, the
 * repository (its owner may be their GitHub name) and the branch.
 */
export const clearPersonRows = async (userId: string): Promise<void> => {
  const pool = loadPool();
  if (!pool) return;
  await pool.query('DELETE FROM pod_visits WHERE user_id = $1', [userId]);
  await pool.query('DELETE FROM mention_email_state WHERE recipient_user_id = $1', [userId]);
  await pool.query('DELETE FROM email_sends WHERE recipient_user_id = $1', [userId]);
  await pool.query('DELETE FROM pod_read_points WHERE user_id = $1', [userId]);
  await pool.query('DELETE FROM thread_user_state WHERE user_id = $1', [userId]);
  await pool.query(
    `UPDATE tool_calls SET credential_owner_id = NULL, vendor_error = NULL, provider_repo = NULL, provider_ref = NULL
      WHERE credential_owner_id = $1`,
    [userId],
  );
  await pool.query('UPDATE tool_calls SET on_behalf_of_user_id = NULL WHERE on_behalf_of_user_id = $1', [userId]);
};

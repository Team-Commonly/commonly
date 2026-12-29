/**
 * F850: the end of the Postgres-only records about a person (pod visits,
 * mention-email windows, email sends, read points, tool calls, refused
 * sign-ins and file links). What keeps
 * each one, and why, is in services/personRecordRetention.ts. Domain
 * operations only, returning plain values. Without PG_HOST there is no pool
 * and nothing is stored, so every count is 0.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

/** Records older than `cutoff`, and of those the ones made in [from, to). A null end is open. */
export interface AgeSlice { cutoff: Date; from: Date | null; to: Date | null }

// Table, age and when it was made, all literals. GREATEST skips the stamps a
// visit never got. A mention-email window keeps no creation time, so its last
// use stands in, as for a read point.
const AGED = {
  podVisits: ['pod_visits', 'GREATEST(read_at, opened_at, closed_at, created_at)', 'created_at'],
  mentionEmailWindows: ['mention_email_state', 'last_email_at', 'last_email_at'],
  emailSends: ['email_sends', 'sent_at', 'sent_at'],
  toolCalls: ['tool_calls', 'occurred_at', 'occurred_at'],
  refusedAccess: ['refused_access', 'hour', 'hour'],
} as const;

/** $1 is the cutoff, $2 and $3 the slice's ends. */
const inSlice = (age: string, made: string): string => `${age} < $1
  AND ($2::timestamptz IS NULL OR ${made} >= $2::timestamptz)
  AND ($3::timestamptz IS NULL OR ${made} < $3::timestamptz)`;

export type AgedRecord = keyof typeof AGED;
export const AGED_RECORDS = Object.keys(AGED) as AgedRecord[];

/** Counts, or with `apply` deletes, one table's rows in the slice. */
export const expireAged = async (record: AgedRecord, slice: AgeSlice, apply: boolean): Promise<number> => {
  const pool = loadPool();
  if (!pool) return 0;
  const [table, age, made] = AGED[record];
  const where = inSlice(age, made);
  const values = [slice.cutoff, slice.from, slice.to];
  if (apply) return (await pool.query(`DELETE FROM ${table} WHERE ${where}`, values)).rowCount || 0;
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, values);
  return Number(rows[0]?.n) || 0;
};

export interface ReadPointKey { podId: string; userId: string }

/** Read points untouched since the cutoff, a page in key order after `after`. */
export const listOldReadPoints = async (
  slice: AgeSlice, after: ReadPointKey | null, limit: number,
): Promise<ReadPointKey[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT pod_id, user_id FROM pod_read_points
      WHERE ${inSlice('updated_at', 'updated_at')} AND (pod_id, user_id) > ($4, $5)
      ORDER BY pod_id, user_id LIMIT $6`,
    [slice.cutoff, slice.from, slice.to, after?.podId ?? '', after?.userId ?? '', limit],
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

// Table and the column that holds the person, all literals.
const PERSON_ROWS = [
  ['podVisits', 'pod_visits', 'user_id'],
  ['mentionEmailWindows', 'mention_email_state', 'recipient_user_id'],
  ['emailSends', 'email_sends', 'recipient_user_id'],
  ['readPoints', 'pod_read_points', 'user_id'],
  ['threadStates', 'thread_user_state', 'user_id'],
  ['refusedAccess', 'refused_access', 'account_id'],
] as const;

/**
 * A deleted person's rows. A tool call stays, because it is also the record of
 * what an agent did, but nothing on it names them: both person ids go, and on
 * a call made with their connection so do the vendor's error text, the
 * repository (its owner may be their GitHub name) and the branch. Each table is
 * its own attempt, so one that fails doesn't keep the others' rows; the first
 * failure is then thrown, and the caller's receipt repeats the pass.
 */
export const clearPersonRows = async (userId: string): Promise<Record<string, number>> => {
  const pool = loadPool();
  if (!pool) return {};
  const steps: Array<[string, Promise<{ rowCount?: number | null }>]> = [
    ...PERSON_ROWS.map(([name, table, column]): [string, Promise<{ rowCount?: number | null }>] => (
      [name, pool.query(`DELETE FROM ${table} WHERE ${column} = $1`, [userId])]
    )),
    // The owner id last: pg-mem assigns in order, where Postgres reads the old row.
    ['toolCalls', pool.query(
      `UPDATE tool_calls SET
          on_behalf_of_user_id = CASE WHEN on_behalf_of_user_id = $1 THEN NULL ELSE on_behalf_of_user_id END,
          vendor_error = CASE WHEN credential_owner_id = $1 THEN NULL ELSE vendor_error END,
          provider_repo = CASE WHEN credential_owner_id = $1 THEN NULL ELSE provider_repo END,
          provider_ref = CASE WHEN credential_owner_id = $1 THEN NULL ELSE provider_ref END,
          credential_owner_id = CASE WHEN credential_owner_id = $1 THEN NULL ELSE credential_owner_id END
        WHERE credential_owner_id = $1 OR on_behalf_of_user_id = $1`,
      [userId],
    )],
  ];
  const results = await Promise.allSettled(steps.map(([, step]) => step));
  return Object.fromEntries(results.map((result, i) => {
    if (result.status === 'rejected') throw result.reason;
    return [steps[i][0], result.value.rowCount || 0];
  }));
};

/** How many rows clearPersonRows would delete, or for a tool call clear. */
export const countPersonRows = async (userId: string): Promise<Record<string, number>> => {
  const found: Record<string, number> = {};
  const pool = loadPool();
  if (!pool) return found;
  for (const [name, table, column] of PERSON_ROWS) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = $1`, [userId]);
    found[name] = Number(rows[0]?.n) || 0;
  }
  const { rows } = await pool.query(
    'SELECT COUNT(*) AS n FROM tool_calls WHERE credential_owner_id = $1 OR on_behalf_of_user_id = $1',
    [userId],
  );
  found.toolCalls = Number(rows[0]?.n) || 0;
  return found;
};

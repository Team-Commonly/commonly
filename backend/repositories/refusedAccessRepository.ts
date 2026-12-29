/**
 * Refused sign-ins and file links (0052_refused_access.sql), one row per
 * account, target and hour. Without a pool (no PG_HOST) nothing is stored.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool { query: (text: string, values?: unknown[]) => Promise<unknown> }

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export type RefusedKind = 'sign_in' | 'file_link';

/** Adds to the hour's count for each target. `counts` holds each target once. */
export async function addRefusals(
  accountId: string, kind: RefusedKind, counts: Map<string, number>, hour: Date,
): Promise<void> {
  const pool = loadPool();
  if (!pool) return;
  // Sorted, so two pages refusing the same files take the row locks in one order.
  const targets = [...counts.keys()].sort();
  if (!targets.length) return;
  await pool.query(
    `INSERT INTO refused_access (account_id, kind, target, hour, refusals)
     SELECT $1, $2, refused.target, $3, refused.n FROM unnest($4::text[], $5::int[]) AS refused(target, n)
     ON CONFLICT (account_id, kind, target, hour)
     DO UPDATE SET refusals = refused_access.refusals + EXCLUDED.refusals`,
    [accountId, kind, hour, targets, targets.map((target) => counts.get(target))],
  );
}

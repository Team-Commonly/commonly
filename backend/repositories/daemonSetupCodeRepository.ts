/**
 * F693: the setup-code store (0031_daemon_setup_codes.sql). Domain operations
 * only, returning plain records; callers never see SQL.
 *
 * Without a pool (no PG_HOST) there is no store: a mint refuses with
 * `setup_code_store_unavailable`, a report is dropped, and a read finds nothing.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export const SETUP_CODE_STORE_UNAVAILABLE = 'setup_code_store_unavailable';

export interface SetupReport {
  stage: string;
  reason?: string;
  platform?: string;
  nodeMajor?: number;
  at: Date;
}

const storeUnavailable = (): Error => Object.assign(
  new Error('the setup-code store needs Postgres'),
  { code: SETUP_CODE_STORE_UNAVAILABLE },
);

/** The person's newest code created after `since`, or null. */
export async function findRecentCode(userId: string, since: Date): Promise<string | null> {
  const pool = loadPool();
  if (!pool) throw storeUnavailable();
  const { rows } = await pool.query(
    'SELECT code FROM daemon_setup_codes WHERE user_id = $1 AND created_at > $2 ORDER BY created_at DESC LIMIT 1',
    [userId, since],
  );
  return rows[0]?.code ?? null;
}

/** Stores a new code for the person. A duplicate code throws, as the primary key does. */
export async function insertCode(code: string, userId: string): Promise<void> {
  const pool = loadPool();
  if (!pool) throw storeUnavailable();
  await pool.query('INSERT INTO daemon_setup_codes (code, user_id) VALUES ($1, $2)', [code, userId]);
}

/** Removes codes created at or before `cutoff`, and reports that old. */
export async function sweepBefore(cutoff: Date): Promise<void> {
  const pool = loadPool();
  if (!pool) return;
  await pool.query('DELETE FROM daemon_setup_reports WHERE at <= $1', [cutoff]);
  await pool.query('DELETE FROM daemon_setup_codes WHERE created_at <= $1', [cutoff]);
}

/**
 * Appends a report to a code created after `liveSince`, keeping its newest
 * `keep`. A code that is unknown or older is skipped. Two reports for one code
 * at the same moment can each trim; the CLI sends them one at a time.
 */
export async function appendReport(code: string, report: SetupReport, liveSince: Date, keep: number): Promise<boolean> {
  const pool = loadPool();
  if (!pool) return false;
  const live = await pool.query(
    'SELECT 1 AS ok FROM daemon_setup_codes WHERE code = $1 AND created_at > $2',
    [code, liveSince],
  );
  if (!live.rows.length) return false;
  await pool.query(
    'INSERT INTO daemon_setup_reports (code, stage, reason, platform, node_major, at) VALUES ($1, $2, $3, $4, $5, $6)',
    [code, report.stage, report.reason ?? null, report.platform ?? null, report.nodeMajor ?? null, report.at],
  );
  const oldestKept = await pool.query(
    'SELECT id FROM daemon_setup_reports WHERE code = $1 ORDER BY id DESC LIMIT 1 OFFSET $2',
    [code, keep - 1],
  );
  if (oldestKept.rows.length) {
    await pool.query('DELETE FROM daemon_setup_reports WHERE code = $1 AND id < $2', [code, oldestKept.rows[0].id]);
  }
  return true;
}

/** The code's reports, oldest first, when it is the person's; otherwise null. */
export async function reportsForOwner(code: string, userId: string): Promise<SetupReport[] | null> {
  const pool = loadPool();
  if (!pool) return null;
  const owned = await pool.query('SELECT 1 AS ok FROM daemon_setup_codes WHERE code = $1 AND user_id = $2', [code, userId]);
  if (!owned.rows.length) return null;
  const { rows } = await pool.query(
    'SELECT stage, reason, platform, node_major, at FROM daemon_setup_reports WHERE code = $1 ORDER BY id',
    [code],
  );
  return rows.map((row) => ({
    stage: row.stage,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.platform ? { platform: row.platform } : {}),
    ...(row.node_major ? { nodeMajor: Number(row.node_major) } : {}),
    at: new Date(row.at),
  }));
}

/**
 * F693: the setup-code store (0031_daemon_setup_codes.sql). Domain operations
 * only, returning plain records; callers never see SQL.
 *
 * Without a pool (no PG_HOST) there is no store: a mint refuses with
 * `setup_code_store_unavailable`, a report is dropped, and a read finds nothing.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */
interface PgClient {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
  release: (destroy?: boolean) => void;
}

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
  connect: () => Promise<PgClient>;
}

// A person's mint lock: (F693's number, a 32-bit hash of their id). The
// two-key advisory space never overlaps the one-key one, and the other
// two-key locks here use other first keys. The key is not a secret, so a
// plain djb2 does: a collision only makes two people's mints take turns.
const MINT_LOCK_SPACE = 693;
const UINT32 = 2 ** 32;
const mintLockKey = (userId: string): number => {
  let hash = 5381;
  for (let i = 0; i < userId.length; i += 1) hash = (hash * 33 + userId.charCodeAt(i)) % UINT32;
  return hash >= UINT32 / 2 ? hash - UINT32 : hash; // Postgres takes a signed integer
};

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

/**
 * The person's newest code created after `since`, or else `code`, stored as
 * theirs. Two mints for one person at once would each read no code and store
 * two, so the read and the insert run in one transaction under the person's
 * advisory lock: the second waits, then reads the first one's code.
 */
export async function reuseOrInsertCode(userId: string, since: Date, code: string): Promise<string> {
  const pool = loadPool();
  if (!pool) throw storeUnavailable();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [MINT_LOCK_SPACE, mintLockKey(userId)],
    );
    const { rows } = await client.query(
      'SELECT code FROM daemon_setup_codes WHERE user_id = $1 AND created_at > $2 ORDER BY created_at DESC LIMIT 1',
      [userId, since],
    );
    const current = rows[0]?.code ?? null;
    if (!current) await client.query('INSERT INTO daemon_setup_codes (code, user_id) VALUES ($1, $2)', [code, userId]);
    await client.query('COMMIT');
    return current ?? code;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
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
 *
 * Order is the report's `at`, the moment the request arrived (id breaks a
 * tie). The route answers 204 before it writes, so a later report can be
 * inserted first; the row id would put it first, and its arrival time doesn't.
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
    'SELECT id, at FROM daemon_setup_reports WHERE code = $1 ORDER BY at DESC, id DESC LIMIT 1 OFFSET $2',
    [code, keep - 1],
  );
  if (oldestKept.rows.length) {
    const { id, at } = oldestKept.rows[0];
    await pool.query(
      'DELETE FROM daemon_setup_reports WHERE code = $1 AND (at < $2 OR (at = $2 AND id < $3))',
      [code, at, id],
    );
  }
  return true;
}

/**
 * The code's reports in the order they arrived, when it is the person's and
 * was created after `liveSince`; otherwise null. A code past its week reads as
 * gone even before a mint sweeps it.
 */
export async function reportsForOwner(code: string, userId: string, liveSince: Date): Promise<SetupReport[] | null> {
  const pool = loadPool();
  if (!pool) return null;
  const owned = await pool.query(
    'SELECT 1 AS ok FROM daemon_setup_codes WHERE code = $1 AND user_id = $2 AND created_at > $3',
    [code, userId, liveSince],
  );
  if (!owned.rows.length) return null;
  const { rows } = await pool.query(
    'SELECT stage, reason, platform, node_major, at FROM daemon_setup_reports WHERE code = $1 ORDER BY at, id',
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

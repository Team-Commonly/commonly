/**
 * F840 store: whose each connect code was, and what the runs that used it
 * reported (0050_agent_run_reports.sql). Domain operations only, returning
 * plain values. Without a pool (no PG_HOST) there is no store: writes are
 * dropped and reads find nothing, as the caller's flow must never depend on it.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export interface RunReport {
  stage: string;
  reason?: string;
  platform?: string;
  nodeMajor?: number;
  at: Date;
}

export async function rememberCode(
  { codeHash, agentUserId, ownerUserId }: { codeHash: string; agentUserId: string; ownerUserId: string },
): Promise<void> {
  const pool = loadPool();
  if (!pool) return;
  await pool.query(
    // Our clock, not the database's: a report's `at` is compared with it.
    `INSERT INTO agent_run_codes (code_hash, agent_user_id, owner_user_id, created_at)
     VALUES ($1, $2, $3, $4) ON CONFLICT (code_hash) DO NOTHING`,
    [codeHash, agentUserId, ownerUserId, new Date()],
  );
}

/**
 * Appends a report to a code made after `since`, keeping its newest `keep`. A
 * code nobody minted, or an older one, writes nothing. Order is `at`, when the
 * request arrived: the route answers before it writes, so a later report can
 * be inserted first.
 */
export async function appendReport(codeHash: string, report: RunReport, since: Date, keep: number): Promise<boolean> {
  const pool = loadPool();
  if (!pool) return false;
  const { rows } = await pool.query(
    'SELECT agent_user_id, owner_user_id FROM agent_run_codes WHERE code_hash = $1 AND created_at > $2',
    [codeHash, since],
  );
  if (!rows.length) return false;
  await pool.query(
    `INSERT INTO agent_run_reports (code_hash, agent_user_id, owner_user_id, stage, reason, platform, node_major, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [codeHash, rows[0].agent_user_id, rows[0].owner_user_id, report.stage, report.reason ?? null,
      report.platform ?? null, report.nodeMajor ?? null, report.at],
  );
  const oldestKept = await pool.query(
    'SELECT id, at FROM agent_run_reports WHERE code_hash = $1 ORDER BY at DESC, id DESC LIMIT 1 OFFSET $2',
    [codeHash, keep - 1],
  );
  if (oldestKept.rows.length) {
    const { id, at } = oldestKept.rows[0];
    await pool.query(
      'DELETE FROM agent_run_reports WHERE code_hash = $1 AND (at < $2 OR (at = $2 AND id < $3))',
      [codeHash, at, id],
    );
  }
  return true;
}

/** The person's own reports made after `since`, newest first. */
export async function reportsForOwner(
  ownerUserId: string, since: Date, limit: number,
): Promise<Array<RunReport & { agentUserId: string; codeHash: string }>> {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT code_hash, agent_user_id, stage, reason, at FROM agent_run_reports
     WHERE owner_user_id = $1 AND at > $2 ORDER BY at DESC, id DESC LIMIT $3`,
    [ownerUserId, since, limit],
  );
  return rows.map((row) => ({
    codeHash: row.code_hash,
    agentUserId: row.agent_user_id,
    stage: row.stage,
    ...(row.reason ? { reason: row.reason } : {}),
    at: new Date(row.at),
  }));
}

/** Each of these agents' newest code and when it was made. */
export async function newestCodes(
  ownerUserId: string, agentUserIds: string[],
): Promise<Map<string, { codeHash: string; createdAt: Date }>> {
  const pool = loadPool();
  const newest = new Map<string, { codeHash: string; createdAt: Date }>();
  if (!pool || !agentUserIds.length) return newest;
  const { rows } = await pool.query(
    `SELECT code_hash, agent_user_id, created_at FROM agent_run_codes
     WHERE owner_user_id = $1 AND agent_user_id = ANY($2) ORDER BY created_at DESC`,
    [ownerUserId, agentUserIds],
  );
  for (const row of rows) {
    if (!newest.has(row.agent_user_id)) {
      newest.set(row.agent_user_id, { codeHash: row.code_hash, createdAt: new Date(row.created_at) });
    }
  }
  return newest;
}

export async function sweepBefore(cutoff: Date): Promise<void> {
  const pool = loadPool();
  if (!pool) return;
  await pool.query('DELETE FROM agent_run_reports WHERE at <= $1', [cutoff]);
  await pool.query('DELETE FROM agent_run_codes WHERE created_at <= $1', [cutoff]);
}

/** The codes go first, so a report that lands meanwhile finds none to join. */
export async function removeForOwner(ownerUserId: string): Promise<void> {
  const pool = loadPool();
  if (!pool) return;
  await pool.query('DELETE FROM agent_run_codes WHERE owner_user_id = $1', [ownerUserId]);
  await pool.query('DELETE FROM agent_run_reports WHERE owner_user_id = $1', [ownerUserId]);
}

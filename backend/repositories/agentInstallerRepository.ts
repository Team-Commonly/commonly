// F722: the installer ledger (config/migrations/0033_agent_installers.sql).
// One row per agent identity and whoever an install path names as its
// installer, never deleted, so it outlives install rows (a pod delete removes
// them, and bringing an uninstalled row back can overwrite installedBy).
// Account deletion reads it to tell whether the leaving person was an agent's
// only installer (agentMemoryRetention).

type PgPool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

// Resolved per call, so a test that never configures Postgres never needs it.
const poolOf = (): PgPool | null => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  return pool || null;
};

// Both lowercased, on write and on read: install rows, memory and bot users
// compare identities case-insensitively (IDENTITY_COLLATION), so the ledger
// must not split one identity in two by casing.
const nameOf = (agentName: unknown): string => String(agentName || '').trim().toLowerCase();
const instanceOf = (instanceId: unknown): string => String(instanceId || '').trim().toLowerCase() || 'default';

/**
 * Records that `installedBy` installed the identity. Install paths call this
 * before their install write and let it throw, so no install lands that the
 * ledger missed: a failure here fails the install, and a retry records it.
 * An install that fails after this leaves an extra installer, which only ever
 * keeps memory. With no Postgres configured (production refuses to start
 * without it) it records nothing, and reads report the ledger unavailable.
 * A module handed its own pool (the staging seed) passes it as `onPool`.
 */
export const recordInstaller = async (
  agentName: unknown, instanceId: unknown, installedBy: unknown, onPool: PgPool | null = null,
): Promise<void> => {
  const pool = onPool || poolOf();
  const name = nameOf(agentName);
  const userId = installedBy == null ? '' : String(installedBy);
  if (!pool || !name || !userId) return;
  await pool.query(
    'INSERT INTO agent_installers (agent_name, instance_id, user_id) VALUES ($1, $2, $3)'
    + ' ON CONFLICT (agent_name, instance_id, user_id) DO NOTHING',
    [name, instanceOf(instanceId), userId],
  );
};

/** Who the ledger says installed the identity, and since when it has been keeping count. */
export type InstallerLedger = { since: Date | null; installers: string[] };

/**
 * The ledger for one identity under any of its names (an identity renamed
 * keeps one memory), or null when there is no Postgres to read it from.
 */
export const installersOf = async (agentNames: unknown[], instanceId: unknown): Promise<InstallerLedger | null> => {
  const pool = poolOf();
  if (!pool) return null;
  const names = [...new Set(agentNames.map(nameOf).filter(Boolean))];
  const started = (await pool.query('SELECT MIN(started_at) AS started_at FROM agent_installers_since')).rows[0];
  const at = started?.started_at ? new Date(started.started_at as string) : null;
  const since = at && !Number.isNaN(at.getTime()) ? at : null;
  if (!names.length) return { since, installers: [] };
  const placeholders = names.map((_name, index) => `$${index + 2}`).join(', ');
  const { rows } = await pool.query(
    `SELECT DISTINCT user_id FROM agent_installers WHERE instance_id = $1 AND agent_name IN (${placeholders})`,
    [instanceOf(instanceId), ...names],
  );
  return { since, installers: rows.map((row) => String(row.user_id)) };
};

/** Every identity the ledger names this person as an installer of (none without Postgres). */
export const identitiesInstalledBy = async (
  installedBy: unknown,
): Promise<{ agentName: string; instanceId: string }[]> => {
  const pool = poolOf();
  const userId = installedBy == null ? '' : String(installedBy);
  if (!pool || !userId) return [];
  const { rows } = await pool.query(
    'SELECT agent_name, instance_id FROM agent_installers WHERE user_id = $1',
    [userId],
  );
  return rows.map((row) => ({ agentName: String(row.agent_name), instanceId: String(row.instance_id) }));
};

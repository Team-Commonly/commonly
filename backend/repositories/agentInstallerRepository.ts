// F722: the installer ledger (config/migrations/0036_agent_installers.sql)
// and its pod list (0044_agent_install_pods.sql). One row per agent identity
// and whoever an install path names as its installer, and one per identity and
// pod it was installed in, never deleted, so they outlive install rows (a pod
// delete removes them, and bringing an uninstalled row back can overwrite
// installedBy). Account deletion reads them to tell whether the leaving person
// was an agent's only installer and every pod it worked in was theirs alone
// (agentMemoryRetention).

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
 * Records that `installedBy` installed the identity in `podId`. Install paths
 * call this before their install write and let it throw, so no install lands
 * that the ledger missed: a failure here fails the install, and a retry
 * records it. An install that fails after this leaves an extra installer and
 * pod, which only ever keep memory. A path with no pod records '' as its pod,
 * which reads as one that can't be checked. With no Postgres configured
 * (production refuses to start without it) it records nothing, and reads
 * report the ledger unavailable. A module handed its own pool (the staging
 * seed) passes it as `onPool`.
 */
export const recordInstaller = async (
  agentName: unknown, instanceId: unknown, installedBy: unknown, podId: unknown, onPool: PgPool | null = null,
): Promise<void> => {
  const pool = onPool || poolOf();
  const name = nameOf(agentName);
  const userId = installedBy == null ? '' : String(installedBy);
  if (!pool || !name) return;
  // The pod first: with no installer to record, it still counts where the agent has been.
  await pool.query(
    'INSERT INTO agent_install_pods (agent_name, instance_id, pod_id) VALUES ($1, $2, $3)'
    + ' ON CONFLICT (agent_name, instance_id, pod_id) DO NOTHING',
    [name, instanceOf(instanceId), podId == null ? '' : String(podId)],
  );
  if (!userId) return;
  await pool.query(
    'INSERT INTO agent_installers (agent_name, instance_id, user_id) VALUES ($1, $2, $3)'
    + ' ON CONFLICT (agent_name, instance_id, user_id) DO NOTHING',
    [name, instanceOf(instanceId), userId],
  );
};

/**
 * Who the ledger says installed the identity, every pod it was installed in,
 * and since when both have been keeping count: the later of their two starts,
 * the pod list's taken a rollout margin late (POD_LIST_ROLLOUT_MARGIN_MS).
 */
export type InstallerLedger = { since: Date | null; installers: string[]; pods: string[] };

const startOf = async (pool: PgPool, table: 'agent_installers_since' | 'agent_install_pods_since'): Promise<Date | null> => {
  const started = (await pool.query(`SELECT MIN(started_at) AS started_at FROM ${table}`)).rows[0];
  const at = started?.started_at ? new Date(started.started_at as string) : null;
  return at && !Number.isNaN(at.getTime()) ? at : null;
};

/**
 * How long after the pod list's marker its coverage starts. The marker is
 * stamped when the migration runs, but servers still on the image from before
 * the pod list keep installing through the rolling deploy: they record the
 * installer and not the pod. A day is far longer than any rollout, so an
 * identity created in that overlap reads as from before the ledger and keeps
 * its memory. The installer list's own rollout drained long ago and needs none.
 */
export const POD_LIST_ROLLOUT_MARGIN_MS = 24 * 60 * 60 * 1000;

/**
 * The ledger for one identity under any of its names (an identity renamed
 * keeps one memory), or null when there is no Postgres to read it from.
 */
export const installersOf = async (agentNames: unknown[], instanceId: unknown): Promise<InstallerLedger | null> => {
  const pool = poolOf();
  if (!pool) return null;
  const names = [...new Set(agentNames.map(nameOf).filter(Boolean))];
  const [installersSince, podsSince] = [await startOf(pool, 'agent_installers_since'),
    await startOf(pool, 'agent_install_pods_since')];
  // Either list missing a start means neither can vouch for the whole life.
  const since = installersSince && podsSince
    ? new Date(Math.max(installersSince.getTime(), podsSince.getTime() + POD_LIST_ROLLOUT_MARGIN_MS)) : null;
  if (!names.length) return { since, installers: [], pods: [] };
  const placeholders = names.map((_name, index) => `$${index + 2}`).join(', ');
  const params = [instanceOf(instanceId), ...names];
  const { rows } = await pool.query(
    `SELECT DISTINCT user_id FROM agent_installers WHERE instance_id = $1 AND agent_name IN (${placeholders})`,
    params,
  );
  const pods = await pool.query(
    `SELECT DISTINCT pod_id FROM agent_install_pods WHERE instance_id = $1 AND agent_name IN (${placeholders})`,
    params,
  );
  return {
    since,
    installers: rows.map((row) => String(row.user_id)),
    pods: pods.rows.map((row) => String(row.pod_id)),
  };
};

/**
 * When the ledger first noted each person, and each pod, for one identity under
 * any of its names. Empty when there is no Postgres to read it from.
 */
export const firstInstallsOf = async (agentNames: unknown[], instanceId: unknown): Promise<{
  people: { userId: string; at: number }[]; pods: { podId: string; at: number }[];
}> => {
  const pool = poolOf();
  const names = [...new Set(agentNames.map(nameOf).filter(Boolean))];
  if (!pool || !names.length) return { people: [], pods: [] };
  const params = [instanceOf(instanceId), ...names];
  const where = `WHERE instance_id = $1 AND agent_name IN (${names.map((_name, index) => `$${index + 2}`).join(', ')})`;
  const people = await pool.query(
    `SELECT user_id, MIN(first_installed_at) AS first_at FROM agent_installers ${where} GROUP BY user_id`, params,
  );
  const pods = await pool.query(
    `SELECT pod_id, MIN(first_installed_at) AS first_at FROM agent_install_pods ${where} GROUP BY pod_id`, params,
  );
  const at = (row: Record<string, unknown>) => new Date(row.first_at as string).getTime();
  return {
    people: people.rows.map((row) => ({ userId: String(row.user_id), at: at(row) })),
    pods: pods.rows.map((row) => ({ podId: String(row.pod_id), at: at(row) })),
  };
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

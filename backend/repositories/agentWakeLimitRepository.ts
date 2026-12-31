/**
 * F849: how often agents have woken one another in each pod, and the waits that
 * follow (0052_agent_wake_limits.sql). One row per pod. Domain operations only,
 * returning plain values; services/agentWakeLimitStore.ts makes the decisions
 * saved here.
 *
 * Without a pool (no PG_HOST) there is no store: `isAvailable` says so, reads
 * find nothing and writes are dropped. A query that fails throws.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */
import type { PodWakes, WakeRelease, WakeScope } from '../services/agentWakeLimit';

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export const isAvailable = (): boolean => Boolean(loadPool());

export interface WakeLimitRow {
  podId: string;
  /** Moves on every write; a decision is saved only over the row it was made from. */
  rev: number;
  state: PodWakes;
  /** In a private chat between two agents, both of them, as `agentName:instanceId`. Empty anywhere else. */
  privateAgents: string[];
}

const UNIQUE_VIOLATION = '23505';

const time = (value: unknown): Date | null => (value == null ? null : new Date(value as string));

// Dates inside JSONB are read back as text.
const scopeOf = <T extends WakeScope>(scope: T): T => ({
  ...scope,
  recent: scope.recent.map(({ id, at }) => ({ id, at: new Date(at) })),
  until: time(scope.until),
});

const privateAgentsOf = (row: any): string[] => [row.private_agent_1, row.private_agent_2].filter(Boolean);
const releasesOf = (row: any): WakeRelease[] => (row.releases as WakeRelease[])
  .map((release) => ({ ...release, at: new Date(release.at) }));

const toRow = (row: any): WakeLimitRow => ({
  podId: String(row.pod_id),
  rev: Number(row.rev),
  state: {
    since: time(row.since),
    pod: scopeOf(row.pod as WakeScope),
    pairs: (row.pairs as PodWakes['pairs']).map(scopeOf),
    releases: releasesOf(row),
    lineDue: row.line_due === true,
    lineAt: time(row.line_at),
    told: row.told === true,
  },
  privateAgents: privateAgentsOf(row),
});

/** $2 to $9 of both writes below. */
const stateValues = ({
  since, pod, pairs, releases, lineDue, lineAt, told,
}: PodWakes): unknown[] => [
  since || null, JSON.stringify(pod), JSON.stringify(pairs), JSON.stringify(releases),
  releases.length ? new Date(Math.min(...releases.map(({ at }) => new Date(at).getTime()))) : null,
  lineDue, lineAt || null, told,
];

const inList = (values: unknown[], from = 1): string => values.map((_, index) => `$${index + from}`).join(', ');

export const findRow = async (podId: string): Promise<WakeLimitRow | null> => {
  const pool = loadPool();
  if (!pool) return null;
  const { rows } = await pool.query('SELECT * FROM agent_wake_limits WHERE pod_id = $1', [podId]);
  return rows[0] ? toRow(rows[0]) : null;
};

/** The pod's first row. False when another server made one meanwhile. */
export const insertRow = async (podId: string, state: PodWakes, privateAgents: string[]): Promise<boolean> => {
  const pool = loadPool();
  if (!pool) return true;
  try {
    await pool.query(
      `INSERT INTO agent_wake_limits (pod_id, since, pod, pairs, releases, release_at, line_due, line_at, told,
         private_agent_1, private_agent_2, rev)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11, 1)`,
      [podId, ...stateValues(state), privateAgents[0] || null, privateAgents[1] || null],
    );
    return true;
  } catch (error) {
    // Not ON CONFLICT DO NOTHING: pg-mem answers it as if the row had been written.
    if ((error as { code?: string })?.code === UNIQUE_VIOLATION) return false;
    throw error;
  }
};

/** Saves over the row as it was read. False when somebody wrote since. */
export const saveRow = async (podId: string, rev: number, state: PodWakes): Promise<boolean> => {
  const pool = loadPool();
  if (!pool) return true;
  const { rows } = await pool.query(
    `UPDATE agent_wake_limits SET since = $2, pod = $3::jsonb, pairs = $4::jsonb, releases = $5::jsonb,
       release_at = $6, line_due = $7, line_at = $8, told = $9, rev = rev + 1, updated_at = CURRENT_TIMESTAMP
     WHERE pod_id = $1 AND rev = $10 RETURNING pod_id`,
    [podId, ...stateValues(state), rev],
  );
  return rows.length > 0;
};

/** Releases that began before this time and are still there. */
export const releasesBefore = async (before: Date): Promise<Array<{ podId: string; target: string }>> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query('SELECT pod_id, releases FROM agent_wake_limits WHERE release_at < $1', [before]);
  return rows.flatMap((row) => releasesOf(row)
    .filter(({ at }) => at < before)
    .map(({ target }) => ({ podId: String(row.pod_id), target })));
};

/** Of these pods, those where something is counted. */
export const countedAmong = async (
  podIds: string[],
): Promise<Array<{ podId: string; since: Date; privateAgents: string[] }>> => {
  const pool = loadPool();
  if (!pool || !podIds.length) return [];
  const { rows } = await pool.query(
    `SELECT pod_id, since, private_agent_1, private_agent_2 FROM agent_wake_limits WHERE pod_id IN (${inList(podIds)})`,
    podIds,
  );
  return rows.flatMap((row) => (
    row.since ? { podId: String(row.pod_id), since: new Date(row.since), privateAgents: privateAgentsOf(row) } : []));
};

/** The private chats that one of these agents is in. */
export const privateChatsWith = async (agents: string[]): Promise<Array<{ podId: string; agents: string[] }>> => {
  const pool = loadPool();
  if (!pool || !agents.length) return [];
  const { rows } = await pool.query(
    `SELECT pod_id, private_agent_1, private_agent_2 FROM agent_wake_limits
      WHERE private_agent_1 IN (${inList(agents)}) OR private_agent_2 IN (${inList(agents)})`,
    agents,
  );
  return rows.map((row) => ({ podId: String(row.pod_id), agents: privateAgentsOf(row) }));
};

/** The pods owed their line that no server has been posting since `before`. */
export const podsOwedLine = async (before: Date): Promise<string[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    'SELECT pod_id FROM agent_wake_limits WHERE line_due = true AND (line_at IS NULL OR line_at < $1) ORDER BY pod_id',
    [before],
  );
  return rows.map((row) => String(row.pod_id));
};

/** Takes that line for the caller, from `at`. Null when another server has it, or it isn't owed any more. */
export const takeLine = async (podId: string, at: Date, before: Date): Promise<WakeLimitRow | null> => {
  const pool = loadPool();
  if (!pool) return null;
  const { rows } = await pool.query(
    `UPDATE agent_wake_limits SET line_at = $2, rev = rev + 1, updated_at = CURRENT_TIMESTAMP
      WHERE pod_id = $1 AND line_due = true AND (line_at IS NULL OR line_at < $3) RETURNING *`,
    [podId, at, before],
  );
  return rows[0] ? toRow(rows[0]) : null;
};

/** Gives the line taken at `at` back, saying whether it is still owed. Nothing if the row moved on since. */
export const putLine = async (podId: string, at: Date, { due, told }: { due: boolean; told: boolean }): Promise<void> => {
  const pool = loadPool();
  if (!pool) return;
  await pool.query(
    `UPDATE agent_wake_limits SET line_at = NULL, line_due = $3, told = $4, rev = rev + 1, updated_at = CURRENT_TIMESTAMP
      WHERE pod_id = $1 AND line_due = true AND line_at = $2`,
    [podId, at, due, told],
  );
};

/** A deleted pod's counts go with it; returns how many rows went. */
export const deleteForPod = async (podId: string): Promise<number> => {
  const pool = loadPool();
  if (!pool || !podId) return 0;
  const result = await pool.query('DELETE FROM agent_wake_limits WHERE pod_id = $1', [podId]);
  return result?.rowCount ?? 0;
};

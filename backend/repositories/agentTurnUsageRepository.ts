/**
 * What each turn of a self-run agent cost (0049_agent_turn_usage.sql). A null
 * count is one the harness didn't give, and is stored as null.
 *
 * Without a pool (no PG_HOST) there is no store, and a write refuses with
 * `turn_usage_store_unavailable` (the route answers 503).
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export const TURN_USAGE_OUTCOMES = ['posted', 'worked', 'nothing', 'failed', 'unknown'] as const;
export const TURN_USAGE_RETENTION_DAYS = 180;

export interface AgentTurnUsage {
  /** The person whose setting allowed the row; it goes with their account. */
  ownerUserId: string;
  agentUserId: string;
  podId: string;
  adapter: string;
  model: string | null;
  wake: string;
  events: number;
  resumed: boolean;
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  requests: number | null;
  toolCalls: number | null;
  subagents: boolean | null;
  compacted: boolean | null;
  outcome: (typeof TURN_USAGE_OUTCOMES)[number];
}

/** Stores one turn. */
export const recordTurnUsage = async (turn: AgentTurnUsage, now: Date = new Date()): Promise<void> => {
  const pool = loadPool();
  if (!pool) {
    throw Object.assign(new Error('Turn usage needs PostgreSQL'), { code: 'turn_usage_store_unavailable', status: 503 });
  }
  await pool.query(
    `INSERT INTO agent_turn_usage (owner_user_id, agent_user_id, pod_id, adapter, model, wake, events, resumed,
       input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, requests, tool_calls, subagents,
       compacted, outcome, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [turn.ownerUserId, turn.agentUserId, turn.podId, turn.adapter, turn.model, turn.wake, turn.events, turn.resumed,
      turn.input, turn.cacheRead, turn.cacheWrite, turn.output, turn.requests, turn.toolCalls, turn.subagents,
      turn.compacted, turn.outcome, now],
  );
};

/** Drops every row past the retention, whether or not its agent still runs. Daily (schedulerService). */
export const deleteExpiredTurnUsage = async (now: Date = new Date()): Promise<number> => {
  const pool = loadPool();
  if (!pool) return 0;
  const result = await pool.query(
    'DELETE FROM agent_turn_usage WHERE at < $1',
    [new Date(now.getTime() - TURN_USAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000)],
  );
  return result.rowCount;
};

/** Account deletion: every row stored under this person's setting, in any pod. */
export const deleteTurnUsageFor = async (ownerUserId: string): Promise<void> => {
  await loadPool()?.query('DELETE FROM agent_turn_usage WHERE owner_user_id = $1', [ownerUserId]);
};

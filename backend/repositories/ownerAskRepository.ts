/**
 * The "ask it yourself" record store (0051_owner_asks.sql). Domain operations
 * only, returning plain records; callers never see SQL. Without a pool (no
 * PG_HOST) there is no store: nothing is created and reads find nothing.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */
import { randomBytes } from 'crypto';

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export type OwnerAskSource = { type: 'message' | 'run_request' | 'task'; id: string };

export interface OwnerAskRecord {
  id: string;
  podId: string;
  agentUserId: string;
  /** `name:instance`, as system lines name an agent. */
  agentKey: string;
  ownerUserId: string;
  askerUserId: string;
  askerIsAgent: boolean;
  source: OwnerAskSource;
  threadRootId: string | null;
  lineMessageId: string | null;
  status: 'open' | 'sent';
}

const NOTICE_INTERVAL_MS = 60 * 60 * 1000;
const LISTED_AT_MOST = 500;
const UNIQUE_VIOLATION = '23505';

const toRecord = (row: any): OwnerAskRecord => ({
  id: row.id,
  podId: row.pod_id,
  agentUserId: row.agent_user_id,
  agentKey: row.agent_key,
  ownerUserId: row.owner_user_id,
  askerUserId: row.asker_user_id,
  askerIsAgent: row.asker_is_agent,
  source: { type: row.source_type, id: row.source_id },
  threadRootId: row.thread_root_id ?? null,
  lineMessageId: row.line_message_id ?? null,
  status: row.status,
});

const read = async (sql: string, values: unknown[]): Promise<OwnerAskRecord[]> => {
  const pool = loadPool();
  return pool ? (await pool.query(sql, values)).rows.map(toRecord) : [];
};
const write = async (sql: string, values: unknown[]): Promise<number> => (
  (await loadPool()?.query(sql, values))?.rowCount ?? 0
);

/**
 * A new open ask, or null when this request already has one, or (with `notice`,
 * for one the owner is told about) they were told about this asker and agent
 * here within the hour. The unique indexes settle two at once.
 */
export const create = async (
  ask: Omit<OwnerAskRecord, 'id' | 'lineMessageId' | 'status'>, { notice }: { notice: boolean },
): Promise<OwnerAskRecord | null> => {
  const pool = loadPool();
  if (!pool) return null;
  const noticeKey = notice ? `${ask.podId}:${ask.agentUserId}:${ask.askerUserId}` : null;
  if (noticeKey) {
    await pool.query(
      'UPDATE owner_asks SET notice_key = NULL WHERE notice_key = $1 AND created_at <= $2',
      [noticeKey, new Date(Date.now() - NOTICE_INTERVAL_MS)],
    );
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO owner_asks (id, pod_id, agent_user_id, agent_key, owner_user_id, asker_user_id, asker_is_agent,
         source_type, source_id, thread_root_id, notice_key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
       RETURNING *`,
      [randomBytes(12).toString('hex'), ask.podId, ask.agentUserId, ask.agentKey, ask.ownerUserId, ask.askerUserId,
        ask.askerIsAgent, ask.source.type, ask.source.id, ask.threadRootId, noticeKey, new Date()],
    );
    return toRecord(rows[0]);
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    if (code === UNIQUE_VIOLATION || /duplicate key|unique constraint/i.test(String(message))) return null;
    throw error;
  }
};

export const findOwned = async (id: string, ownerUserId: string): Promise<OwnerAskRecord | null> => (
  (await read('SELECT * FROM owner_asks WHERE id = $1 AND owner_user_id = $2', [id, ownerUserId]))[0] || null
);

export const findBySource = async (
  agentUserId: string, podId: string, source: OwnerAskSource,
): Promise<OwnerAskRecord | null> => (await read(
  'SELECT * FROM owner_asks WHERE agent_user_id = $1 AND pod_id = $2 AND source_type = $3 AND source_id = $4',
  [agentUserId, podId, source.type, source.id],
))[0] || null;

/** An owner's asks in a pod, newest first. */
export const listOwned = (podId: string, ownerUserId: string): Promise<OwnerAskRecord[]> => read(
  'SELECT * FROM owner_asks WHERE pod_id = $1 AND owner_user_id = $2 ORDER BY created_at DESC LIMIT $3',
  [podId, ownerUserId, LISTED_AT_MOST],
);

/** An owner's open asks by their own ids, or by the held requests they are for. */
export const listByIds = async (
  ownerUserId: string, ids: string[], approvalIds: string[],
): Promise<OwnerAskRecord[]> => {
  // An IN list, not ANY: pg-mem finds nothing for ANY on the primary key.
  const open = (column: string, wanted: string[]) => (wanted.length ? read(
    `SELECT * FROM owner_asks WHERE owner_user_id = $1 AND status = 'open'
       AND ${column} IN (${wanted.map((_id, i) => `$${i + 2}`).join(', ')})`,
    [ownerUserId, ...wanted],
  ) : []);
  const [own, held] = await Promise.all([open('id', ids), open('source_id', approvalIds)]);
  return [...own, ...held.filter((ask) => ask.source.type === 'run_request')];
};

/** Which line in the pod shows the ask. */
export const setLine = (id: string, lineMessageId: string): Promise<number> => write(
  'UPDATE owner_asks SET line_message_id = $2, updated_at = $3 WHERE id = $1', [id, lineMessageId, new Date()],
);

/** True only for the one call that moved it from open. */
export const markSent = async (id: string, messageId: string): Promise<boolean> => (await write(
  `UPDATE owner_asks SET status = 'sent', sent_message_id = $2, sent_at = $3, updated_at = $3
   WHERE id = $1 AND status = 'open'`,
  [id, messageId, new Date()],
)) > 0;

export const deleteById = (id: string): Promise<number> => write('DELETE FROM owner_asks WHERE id = $1', [id]);
export const deleteForPod = (podId: string): Promise<number> => write('DELETE FROM owner_asks WHERE pod_id = $1', [podId]);

/** Every ask a person made or was given. */
export const listForUser = (userId: string): Promise<OwnerAskRecord[]> => (
  read('SELECT * FROM owner_asks WHERE owner_user_id = $1 OR asker_user_id = $1', [userId])
);
export const deleteForUser = (userId: string): Promise<number> => (
  write('DELETE FROM owner_asks WHERE owner_user_id = $1 OR asker_user_id = $1', [userId])
);

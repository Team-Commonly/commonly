/**
 * The "ask it yourself" record store (0052_owner_asks.sql). Domain operations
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

const isDuplicate = (error: unknown): boolean => {
  const { code, message } = error as { code?: string; message?: string };
  return code === UNIQUE_VIOLATION || /duplicate key|unique constraint/i.test(String(message));
};

const noticeKeyOf = (ask: Pick<OwnerAskRecord, 'podId' | 'agentUserId' | 'askerUserId'>): string => (
  `${ask.podId}:${ask.agentUserId}:${ask.askerUserId}`
);
/** Frees the key once an hour has passed since the owner was last told. */
const endOldNotice = (key: string): Promise<number> => write(
  'UPDATE owner_asks SET notice_key = NULL WHERE notice_key = $1 AND created_at <= $2',
  [key, new Date(Date.now() - NOTICE_INTERVAL_MS)],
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
  const noticeKey = notice ? noticeKeyOf(ask) : null;
  if (noticeKey) await endOldNotice(noticeKey);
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
    if (isDuplicate(error)) return null;
    throw error;
  }
};

/** Whether the owner may be told about this ask again now: once an hour for its asker, agent and pod. */
export const claimNotice = async (ask: OwnerAskRecord): Promise<boolean> => {
  const key = noticeKeyOf(ask);
  await endOldNotice(key);
  try {
    return await write(
      'UPDATE owner_asks SET notice_key = $2, created_at = $3, updated_at = $3 WHERE id = $1 AND notice_key IS NULL',
      [ask.id, key, new Date()],
    ) > 0;
  } catch (error) {
    if (isDuplicate(error)) return false;
    throw error;
  }
};

/** Opens an owner's sent asks for these tasks again, those sent before `sentBefore` only when it is given. */
export const reopenTasks = async ({ podId, agentUserId, ownerUserId, taskIds, sentBefore }: {
  podId: string; agentUserId: string; ownerUserId: string; taskIds: string[]; sentBefore?: Date;
}): Promise<OwnerAskRecord[]> => (taskIds.length ? read(
  `UPDATE owner_asks SET status = 'open', sent_message_id = NULL, sent_at = NULL, updated_at = $4
   WHERE agent_user_id = $1 AND pod_id = $2 AND source_type = 'task' AND owner_user_id = $3 AND status = 'sent'
     AND sent_at < $5 AND source_id IN (${taskIds.map((_id, i) => `$${i + 6}`).join(', ')})
   RETURNING *`,
  [agentUserId, podId, ownerUserId, new Date(), sentBefore || new Date(Date.now() + NOTICE_INTERVAL_MS), ...taskIds],
) : []);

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

const IN_POD_BY_AGENT = 'FROM owner_asks WHERE agent_user_id = $1 AND pod_id = $2';
export const listForAgentInPod = (agentUserId: string, podId: string): Promise<OwnerAskRecord[]> => (
  read(`SELECT * ${IN_POD_BY_AGENT}`, [agentUserId, podId])
);
export const deleteForAgentInPod = (agentUserId: string, podId: string): Promise<number> => (
  write(`DELETE ${IN_POD_BY_AGENT}`, [agentUserId, podId])
);

/** SQL for every ask these accounts, people or agents, are on: as owner, asker or the agent asked. */
export const onAnySide = (count: number): string => {
  const ids = Array.from({ length: count }, (_id, i) => `$${i + 1}`).join(', ');
  return `FROM owner_asks WHERE owner_user_id IN (${ids}) OR asker_user_id IN (${ids}) OR agent_user_id IN (${ids})`;
};
export const listForAccounts = (userIds: string[]): Promise<OwnerAskRecord[]> => (
  read(`SELECT * ${onAnySide(userIds.length)}`, userIds)
);
export const deleteForAccounts = (userIds: string[]): Promise<number> => (
  write(`DELETE ${onAnySide(userIds.length)}`, userIds)
);

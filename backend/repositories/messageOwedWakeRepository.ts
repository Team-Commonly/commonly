/**
 * F856 store: the wakes that saved chat messages still owe
 * (0053_message_owed_wakes.sql). A message writes its own row, in its INSERT
 * (models/pg/Message.ts), and the line that gives up on one removes it
 * (services/systemActionLineService.ts). Without a pool nothing is ever owed.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */
import type { MessageWakeHow } from '../models/pg/Message';

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export interface OwedMessageWake {
  messageId: string;
  how: MessageWakeHow;
  tries: number;
  owedSince: Date;
}

/** The wakes to send by `now`, the longest due first. */
export const findDueWakes = async (now: Date, limit: number): Promise<OwedMessageWake[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT message_id, how, tries, owed_since FROM message_owed_wakes
     WHERE try_after <= $1 ORDER BY try_after, message_id LIMIT $2`,
    [now, limit],
  );
  return rows.map((row) => ({
    messageId: String(row.message_id),
    how: typeof row.how === 'string' ? JSON.parse(row.how) : row.how,
    tries: Number(row.tries),
    owedSince: new Date(row.owed_since),
  }));
};

/** Every message that still owes a wake. */
export const owedMessageIds = async (): Promise<string[]> => {
  const pool = process.env.PG_HOST ? loadPool() : null;
  if (!pool) return [];
  const { rows } = await pool.query('SELECT message_id FROM message_owed_wakes');
  return rows.map((row) => String(row.message_id));
};

/** Take this try, and set when the next one is due. False when another process took it. */
export const takeTry = async (messageId: string, tries: number, tryAfter: Date): Promise<boolean> => {
  const pool = loadPool();
  if (!pool) return false;
  const { rowCount } = await pool.query(
    'UPDATE message_owed_wakes SET tries = tries + 1, try_after = $3 WHERE message_id = $1 AND tries = $2',
    [Number(messageId), tries, tryAfter],
  );
  return rowCount === 1;
};

/** Change what a resend will do, once part of the message has been answered. */
export const changeHow = async (messageId: string, how: MessageWakeHow): Promise<void> => {
  await loadPool()?.query(
    'UPDATE message_owed_wakes SET how = $2::jsonb WHERE message_id = $1',
    [Number(messageId), JSON.stringify(how)],
  );
};

/** Whether a system line with this key was written. */
export const hasSystemLine = async (key: string): Promise<boolean> => {
  const result = await loadPool()?.query('SELECT 1 FROM system_line_keys WHERE key = $1', [key]);
  return Boolean(result?.rows.length);
};

/** Every agent has its wake: the message owes nothing more. */
export const settleWake = async (messageId: string): Promise<void> => {
  await loadPool()?.query('DELETE FROM message_owed_wakes WHERE message_id = $1', [Number(messageId)]);
};

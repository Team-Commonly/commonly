/**
 * The server copies words out of chat messages, into a recap or a digest line. A
 * message can be deleted or edited before that copy is saved, when there is
 * nothing to take along yet. So whoever saves one looks at its messages again.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../config/db-pg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MongoMessage = require('../models/Message');

// An edit this much older than the read may still be newer: the database and this
// server each have a clock of their own.
const CLOCKS_APART_MS = 5000;

export const usesPostgres = (): boolean => Boolean(pool && process.env.PG_HOST);

/** Which of these messages are still there, and say what they said at `at`. */
export async function unchangedSince(ids: string[], at: Date): Promise<string[]> {
  const before = new Date(+at - CLOCKS_APART_MS);
  if (!usesPostgres()) {
    const rows: Array<{ _id: unknown }> = await MongoMessage.find({
      _id: { $in: ids },
      // A new message's two times are stamped a moment apart.
      $or: [
        { updatedAt: { $not: { $gt: before } } },
        { $expr: { $lt: [{ $subtract: ['$updatedAt', '$createdAt'] }, 1000] } },
      ],
    }).select('_id').lean();
    return rows.map((row) => String(row._id));
  }
  // A message kept its MongoDB id when it moved to Postgres, and is served under it.
  const numbered = ids.filter((id) => /^\d+$/.test(id));
  const moved = ids.filter((id) => !/^\d+$/.test(id));
  // Only then: not every server has an index on that column.
  const orMoved = moved.length ? 'OR legacy_mongo_id = ANY($3::text[])' : '';
  const { rows } = await pool.query(
    `SELECT id, legacy_mongo_id FROM messages
      WHERE (id = ANY($1::int[]) ${orMoved})
        AND (updated_at IS NULL OR updated_at <= $2 OR updated_at = created_at)`,
    [numbered.map(Number), before, ...(moved.length ? [moved] : [])],
  );
  const there = new Set(rows.flatMap((row: { id: number; legacy_mongo_id?: string }) => [String(row.id), row.legacy_mongo_id]));
  return ids.filter((id) => there.has(id));
}

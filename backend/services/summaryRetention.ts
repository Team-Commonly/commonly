// F819: which summaries the clean-ups must leave. A quiet pod gets no new
// recap, so deleting its last one would leave its agents with none.

// eslint-disable-next-line global-require
const Summary = require('../models/Summary');

// What the on-demand fallback stores for an hour with no messages
// (chatSummarizerService.createEmptySummary). It recaps nothing, so it neither
// replaces a pod's recap nor marks its messages as read.
export const EMPTY_RECAP = { title: 'Quiet Hour', 'metadata.totalItems': 0 };

/** The newest chat recap of each pod, grouped in the database. */
export async function newestRecapIds(): Promise<unknown[]> {
  const rows: Array<{ newest: unknown }> = await Summary.aggregate([
    { $match: { type: 'chats', podId: { $ne: null }, $nor: [EMPTY_RECAP] } },
    { $sort: { podId: 1, createdAt: -1 } },
    { $group: { _id: '$podId', newest: { $first: '$_id' } } },
  ]);
  return rows.map((row) => row.newest);
}

/**
 * A message was deleted or edited: the pod's chat recaps that may quote it go,
 * and the hourly run writes a new one from what's left. "May" is any recap that
 * read as far as the message (timeRange.end). Its start isn't trusted: a recap
 * stored before the bot sent one says an hour, whatever the bot had read.
 * Never throws: the message change has already happened.
 */
export async function dropRecapsCovering(podId: unknown, messageAt: unknown): Promise<void> {
  const at = new Date(messageAt as string | Date);
  if (!podId || !messageAt || Number.isNaN(at.getTime())) return;
  try {
    // Don't hold a message delete on a buffered write while Mongo is away.
    if (Summary.db.readyState !== 1) throw new Error('MongoDB is not connected');
    await Summary.deleteMany({ type: 'chats', podId: String(podId), 'timeRange.end': { $gte: at } });
  } catch (error) {
    console.warn('[summary-retention] recap not dropped for pod=%s: %s', String(podId), (error as Error)?.message);
  }
}

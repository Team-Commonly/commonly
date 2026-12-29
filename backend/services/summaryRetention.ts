// F819: which summaries the clean-ups must leave. A quiet pod gets no new
// recap, so deleting its last one would leave its agents with none.

// eslint-disable-next-line global-require
const Summary = require('../models/Summary');

// What the on-demand fallback stores for an hour with no messages
// (chatSummarizerService.createEmptySummary). It recaps nothing, so it neither
// replaces a pod's recap nor marks its messages as read.
export const EMPTY_RECAP = { title: 'Quiet Hour', 'metadata.totalItems': 0 };

// The window a summary gets when whoever stored it sent none
// (persistSummaryFromAgentMessage): an hour before saving, whatever was read.
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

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
 *
 * Retention passes `newestExpired` too, since a nightly delete of old messages
 * would otherwise take every later recap with it: one that started after the
 * newest message lost never read any, so it stays. A start that is only the
 * default hour doesn't count.
 *
 * Never throws: the message change has already happened.
 */
export async function dropRecapsCovering(
  podId: unknown, messageAt: unknown, newestExpired?: Date,
): Promise<void> {
  const at = new Date(messageAt as string | Date);
  if (!podId || !messageAt || Number.isNaN(at.getTime())) return;
  try {
    // Don't hold a message delete on a buffered write while Mongo is away.
    if (Summary.db.readyState !== 1) throw new Error('MongoDB is not connected');
    const startedLater = {
      'timeRange.start': { $gt: newestExpired },
      $expr: { $ne: [{ $subtract: ['$timeRange.end', '$timeRange.start'] }, DEFAULT_WINDOW_MS] },
    };
    await Summary.deleteMany({
      type: 'chats',
      podId: String(podId),
      'timeRange.end': { $gte: at },
      ...(newestExpired ? { $nor: [startedLater] } : {}),
    });
  } catch (error) {
    console.warn('[summary-retention] recap not dropped for pod=%s: %s', String(podId), (error as Error)?.message);
  }
}

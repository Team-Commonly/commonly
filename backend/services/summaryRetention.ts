// F819: which summaries the clean-ups must leave. A quiet pod gets no new
// recap, so deleting its last one would leave its agents with none.

import { dropRecapCopies } from './recapCopies';

// eslint-disable-next-line global-require
const Summary = require('../models/Summary');

// What the on-demand fallback stores for an hour with no messages
// (chatSummarizerService.createEmptySummary). It recaps nothing, so it neither
// replaces a pod's recap nor marks its messages as read.
export const EMPTY_RECAP = { title: 'Quiet Hour', 'metadata.totalItems': 0 };

// The window a summary gets when whoever stored it sent none
// (persistSummaryFromAgentMessage): an hour before saving, whatever was read.
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

// The summaries that say how far the bot has read (summaryFreshness): its own
// pod summaries and the on-demand fallback (no source), not one another agent
// posted, and not an empty hour.
export const BOT_RECAP = {
  type: 'chats',
  'metadata.source': { $in: ['pod', null] },
  $nor: [EMPTY_RECAP],
};

/**
 * The chat recaps the clean-ups keep, grouped in the database: each pod's
 * newest, and its newest BOT_RECAP. Without the second, a newer post by another
 * agent would leave the pod no covered mark, and it would be woken again.
 */
export async function newestRecapIds(): Promise<unknown[]> {
  const newestPerPod = async (match: Record<string, unknown>): Promise<unknown[]> => {
    const rows: Array<{ newest: unknown }> = await Summary.aggregate([
      { $match: { ...match, podId: { $ne: null } } },
      { $sort: { podId: 1, createdAt: -1 } },
      { $group: { _id: '$podId', newest: { $first: '$_id' } } },
    ]);
    return rows.map((row) => row.newest);
  };
  const [shown, read] = await Promise.all([
    newestPerPod({ type: 'chats', $nor: [EMPTY_RECAP] }),
    newestPerPod(BOT_RECAP),
  ]);
  return [...shown, ...read];
}

/**
 * A message was deleted or edited: the pod's chat recaps that may quote it go,
 * and the hourly run writes a new one from what's left. "May" is any recap that
 * read as far as the message (timeRange.end). Its start isn't trusted: a recap
 * stored before the bot sent one says an hour, whatever the bot had read. Their
 * copies in pod memory go too, by a rule of their own (recapCopies).
 *
 * Retention passes a list, the time of every message it took from the pod. A
 * nightly delete of old messages would otherwise take every later recap with it:
 * one that started after the newest message lost never read any, so it stays. A
 * start that is only the default hour doesn't count.
 *
 * Never throws: the message change has already happened.
 */
export async function dropRecapsCovering(podId: unknown, messageAt: unknown): Promise<void> {
  const times = [messageAt].flat().filter(Boolean).map((at) => new Date(at as string | Date))
    .filter((at) => !Number.isNaN(at.getTime())).sort((a, b) => Number(a) - Number(b));
  if (!podId || !times.length) return;
  const startedLater = {
    'timeRange.start': { $gt: times[times.length - 1] },
    $expr: { $ne: [{ $subtract: ['$timeRange.end', '$timeRange.start'] }, DEFAULT_WINDOW_MS] },
  };
  const drop = async (what: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      // Don't hold a message delete on a buffered write while Mongo is away.
      if (Summary.db.readyState !== 1) throw new Error('MongoDB is not connected');
      await run();
    } catch (error) {
      console.warn('[summary-retention] %s not dropped for pod=%s: %s', what, String(podId), (error as Error)?.message);
    }
  };
  await drop('recap', () => Summary.deleteMany({
    type: 'chats',
    podId: String(podId),
    'timeRange.end': { $gte: times[0] },
    ...(Array.isArray(messageAt) ? { $nor: [startedLater] } : {}),
  }));
  await drop('recap copy', () => dropRecapCopies(podId, times));
}

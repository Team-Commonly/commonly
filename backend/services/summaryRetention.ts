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

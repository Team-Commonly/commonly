/**
 * What a task row carries of its history wherever a row goes out: the board
 * list, every write route's response, and the `task_updated` socket event.
 * Never the whole `updates[]`. Prod boards reached 395 updates on one task and
 * 18k in one pod, 90% of an 8 MB list read that the backend parsed and
 * serialized on every board poll, stalling the event loop for seconds (F761).
 * A row carries:
 *   - `updates`: the newest LIST_RECENT_UPDATES, oldest first as stored. The
 *     board's drawer shows the two newest (VISIBLE_UPDATES in V2PodBoard);
 *   - `updateCount`: how many there are, so a reader knows what was left out
 *     and can read them all from GET /api/v1/tasks/:podId/:taskId;
 *   - `claimAuthor`: the author on the newest update the claimant wrote, which
 *     the board shows for a claimant no longer in the pod. The claim route
 *     writes that update, but later notes can push it out of the newest two.
 * It leaves out `ownerOnlyAgent`, which names a person: routes/tasksApi.ts writes
 * that line for each reader.
 *
 * Two forms of one rule: LIST_ROW_HISTORY trims in Mongo for the list, so the
 * history never reaches this process; trimTaskHistory trims a row a write
 * already holds. taskRowHistory.test.js runs both on the same rows.
 */
export const LIST_RECENT_UPDATES = 2;

const ALL_UPDATES = { $ifNull: ['$updates', []] };

// Every expression in one $set reads the stored row, so `updateCount` and
// `claimAuthor` see the whole array even though `updates` is trimmed beside them.
export const LIST_ROW_HISTORY = {
  updateCount: { $size: ALL_UPDATES },
  claimAuthor: {
    $let: {
      vars: {
        own: {
          $filter: {
            input: ALL_UPDATES,
            as: 'u',
            // As the board matched it: a non-empty authorId equal to the
            // claimant's User id or holder id. A row with neither matches nothing.
            cond: {
              $and: [
                { $eq: [{ $type: '$$u.authorId' }, 'string'] },
                { $ne: ['$$u.authorId', ''] },
                { $in: ['$$u.authorId', [{ $ifNull: ['$claimedByUserId', null] }, { $ifNull: ['$claimedBy', null] }]] },
              ],
            },
          },
        },
      },
      in: { $ifNull: [{ $arrayElemAt: ['$$own.author', -1] }, null] },
    },
  },
  updates: { $slice: [ALL_UPDATES, -LIST_RECENT_UPDATES] },
};

type Row = Record<string, unknown>;

/**
 * The same trim on a row in hand: a lean object or a mongoose document. Any
 * other value passes through, so a caller never has to check first.
 */
export function trimTaskHistory(task: unknown): unknown {
  const row = (task && typeof (task as { toObject?: unknown }).toObject === 'function'
    ? (task as { toObject: () => Row }).toObject()
    : task) as Row | null;
  if (!row || typeof row !== 'object' || Array.isArray(row)) return task;
  const { ownerOnlyAgent: _forEachReader, authorship: _record, replacedWords: _forPeople, ...shown } = row;
  const all = (Array.isArray(row.updates) ? row.updates : []) as Row[];
  const holders = [row.claimedByUserId ?? null, row.claimedBy ?? null];
  // `$$own.author` skips an update with no author field, and keeps a null one.
  const authors = all
    .filter((update) => update && typeof update.authorId === 'string' && update.authorId !== ''
      && holders.includes(update.authorId))
    .filter((update) => update.author !== undefined)
    .map((update) => update.author);
  return {
    ...shown,
    updateCount: all.length,
    claimAuthor: authors.length ? (authors[authors.length - 1] ?? null) : null,
    updates: all.slice(-LIST_RECENT_UPDATES),
  };
}

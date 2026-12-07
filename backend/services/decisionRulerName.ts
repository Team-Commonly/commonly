// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');

/**
 * F645. A ruling stores the ruler's handle (`byUsername`), the stable key the
 * asking agent's wake carries. People read the display name, so every read of a
 * ruling also sends `byName`: the ruler's displayName, else the handle. One
 * read covers a page of rows; a ruler who is gone falls back to the stored handle.
 */
export const rulerNamesFor = async (rows: any[]): Promise<Map<string, string>> => {
  // F735: a closed card's closer is read in the same query.
  const ids = [...new Set(rows
    .flatMap((row) => [String(row?.ruling?.byUserId || ''), String(row?.closedBy?.userId || '')])
    .filter((id) => /^[a-f0-9]{24}$/i.test(id)))];
  if (!ids.length) return new Map();
  try {
    const users = await User.find({ _id: { $in: ids } }).select('username displayName').lean() as Array<{
      _id: unknown; username?: string; displayName?: string;
    }>;
    return new Map(users
      .filter((user) => user.displayName?.trim() || user.username)
      .map((user) => [String(user._id), String(user.displayName?.trim() || user.username)]));
  } catch {
    // A name is display only. The ruling still reads with its stored handle.
    return new Map();
  }
};

export const rulerNameOf = (row: any, names: Map<string, string>): string | undefined => {
  const ruling = row?.ruling;
  if (!ruling) return undefined;
  return names.get(String(ruling.byUserId || '')) || ruling.byUsername || undefined;
};

/**
 * F735: who closed a closed card, when a person did, for the card's own copy
 * ("Sam closed this card"). `you` when the viewer closed it. Undefined for a
 * card closed by its agent's withdraw or by a sweep: that card reads withdrawn.
 */
export const closerOf = (
  row: any, names: Map<string, string>, viewerId?: unknown,
): { name?: string; you?: true } | undefined => {
  const by = row?.status === 'closed' ? row?.closedBy : undefined;
  if (!by?.userId) return undefined;
  const name = names.get(String(by.userId)) || by.username || undefined;
  const you = viewerId !== undefined && viewerId !== null && String(by.userId) === String(viewerId);
  if (!name && !you) return undefined;
  return { ...(name ? { name } : {}), ...(you ? { you: true as const } : {}) };
};

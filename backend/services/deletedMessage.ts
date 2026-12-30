/**
 * What stands in a deleted message's place while other messages still reply to
 * it: a platform line with none of the author's words. It is stored as a system
 * line, so every reader that already sets those apart (editing, agents'
 * context, unread counts) treats it as one.
 */
export const DELETED_ACTION = 'message-deleted';
export const DELETED_CONTENT = 'This message was deleted.';

/** The same question as isDeletedMessage, in SQL, about a row of `messages`. */
export const IS_DELETED_SQL = `message_type = 'system' AND COALESCE(payload->>'action', '') = '${DELETED_ACTION}'`;

export const isDeletedMessage = (row: unknown): boolean => {
  const { message_type: type, payload } = (row || {}) as { message_type?: unknown; payload?: unknown };
  return type === 'system' && (payload as { action?: unknown } | null | undefined)?.action === DELETED_ACTION;
};

/** Whether a message can still be read, by either of the ids it may answer to. Throws if the store can't say. */
export const messageStillThere = async (id: unknown): Promise<boolean> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const store = process.env.PG_HOST ? require('../models/pg/Message') : require('../models/Message');
  const row = await store.findById(String(id));
  return Boolean(row) && !isDeletedMessage(row);
};

export default { DELETED_ACTION, DELETED_CONTENT, IS_DELETED_SQL, isDeletedMessage, messageStillThere };
// CJS compat: let require() return the default export directly
module.exports = exports["default"]; Object.assign(module.exports, exports);

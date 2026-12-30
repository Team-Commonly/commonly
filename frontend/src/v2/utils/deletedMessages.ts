import type { TFunction } from 'i18next';
import type { V2Message } from '../hooks/useV2PodDetail';

/**
 * What the server stores in place of a deleted message's words. Never shown as
 * it is: every surface reads `attentionText.messageDeleted` in the app's
 * language, so this only fills a `content` that other code expects to exist.
 */
export const DELETED_CONTENT = 'This message was deleted.';

/**
 * A decision's answer, or the reason beside it, as people read it. The server
 * keeps the sentence above where a deleted reply's words were.
 */
export const answerText = (text: string | undefined, t: TFunction): string => (
  text === DELETED_CONTENT ? t('attentionText.messageDeleted') : text || ''
);

/** The row that stands where a message with replies was deleted. */
export const isDeletedMessage = (
  message: Pick<V2Message, 'message_type' | 'messageType' | 'payload'> | null | undefined,
): boolean => (
  (message?.message_type === 'system' || message?.messageType === 'system')
  && message?.payload?.kind === 'system-action'
  && message.payload.action === 'message-deleted'
);

/**
 * The messages known to be deleted in the open pod, by id: the row that stands
 * in each one's place, or null where nothing does.
 */
export type DeletedMessages = Map<string, V2Message | null>;

/**
 * A message copied from MongoDB keeps its old id, while quotes and threads
 * name it by its Postgres one, so it answers to both.
 */
export const idsOf = ({ id, pgId }: V2Message): string[] => (
  [id, pgId].filter((one) => one !== null && one !== undefined && one !== '').map(String)
);

export const quotedIdOf = (message: V2Message): string | null => {
  const id = message.replyTo?.id ?? message.reply_msg_id;
  return id === null || id === undefined || id === '' ? null : String(id);
};

/** The placeholder this app shows until the server's own row arrives. */
const placeholderFor = (message: V2Message): V2Message => ({
  id: message.id,
  pgId: message.pgId,
  pod_id: message.pod_id,
  user_id: message.user_id,
  content: DELETED_CONTENT,
  message_type: 'system',
  payload: { kind: 'system-action', action: 'message-deleted' },
  created_at: message.created_at,
  thread_root_id: message.thread_root_id ?? null,
});

/** The placeholder if a loaded message replies to this one, else null. */
export const standInFor = (id: string, held: V2Message[]): V2Message | null => {
  const message = held.find((row) => idsOf(row).includes(id));
  if (!message) return null;
  const ids = idsOf(message);
  const answered = held.some((row) => (
    ids.includes(String(row.thread_root_id ?? '')) || ids.includes(quotedIdOf(row) ?? '')
  ));
  return answered ? placeholderFor(message) : null;
};

/** Remembers one deletion under every id the message is known by. */
export const recordDeleted = (
  id: string, standIn: V2Message | null, held: V2Message[], deleted: DeletedMessages,
): void => {
  const row = held.find((one) => idsOf(one).includes(id));
  [id, ...(row ? idsOf(row) : []), ...(standIn ? idsOf(standIn) : [])]
    .forEach((one) => deleted.set(one, standIn));
};

/** Records the deletions a page of server rows gives away. */
export const learnDeleted = (rows: V2Message[], held: V2Message[], deleted: DeletedMessages): void => {
  rows.forEach((row) => {
    if (isDeletedMessage(row)) recordDeleted(String(row.id), row, held, deleted);
  });
  // A reply outlives the message it answers, so its quote can be the only news
  // of a deletion that happened while this tab was offline.
  rows.forEach((row) => {
    const quoted = row.replyTo?.deleted ? quotedIdOf(row) : null;
    if (quoted && !deleted.has(quoted)) {
      recordDeleted(quoted, standInFor(quoted, [...held, row]), held, deleted);
    }
  });
};

const withoutQuotedWords = (message: V2Message, quoted: string): V2Message => ({
  ...message,
  replyTo: { id: quoted, content: DELETED_CONTENT, username: '', deleted: true },
  reply_content: null,
  reply_username: null,
});

/**
 * The list with every known deletion applied: the words gone from the rows and
 * from the quotes of them. Untouched rows keep their identity, because every
 * message row is memoized on it.
 */
export const applyDeleted = (messages: V2Message[], deleted: DeletedMessages): V2Message[] => {
  if (deleted.size === 0) return messages;
  return messages.flatMap((message) => {
    // A placeholder carries no words, so one the server sent always stands.
    if (isDeletedMessage(message)) return [message];
    const known = idsOf(message).find((id) => deleted.has(id));
    if (known !== undefined) {
      const standIn = deleted.get(known);
      return standIn ? [standIn] : [];
    }
    const quoted = quotedIdOf(message);
    if (quoted && deleted.has(quoted) && !message.replyTo?.deleted) return [withoutQuotedWords(message, quoted)];
    return [message];
  });
};

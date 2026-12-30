/**
 * PostgreSQL is the only message store once configured (TASK-503). Any failed
 * read or write on it surfaces as this retryable error, never the driver's own
 * message: that text can carry the database host and port, and agent tool
 * results put an error's message straight into a model's context.
 */
type MessageStoreUnavailable = Error & { code: 'MESSAGE_STORE_UNAVAILABLE'; statusCode: 503 };

export function isMessageStoreUnavailable(error: unknown): error is MessageStoreUnavailable {
  return (error as { code?: unknown } | null)?.code === 'MESSAGE_STORE_UNAVAILABLE';
}

export const MESSAGE_ALREADY_POSTED = 'MESSAGE_ALREADY_POSTED';

/** A post given `once` whose message is in the chat already. Nothing was written. */
export const messageAlreadyPosted = (): Error => Object.assign(
  new Error('This message is already posted.'), { code: MESSAGE_ALREADY_POSTED },
);

export function messageStoreUnavailable(op: string, cause: unknown): MessageStoreUnavailable {
  console.error(`[message-store] PostgreSQL message ${op} failed:`, (cause as Error)?.message);
  return Object.assign(
    new Error('Messages are temporarily unavailable. Please try again shortly.'),
    { code: 'MESSAGE_STORE_UNAVAILABLE' as const, statusCode: 503 as const, cause },
  );
}

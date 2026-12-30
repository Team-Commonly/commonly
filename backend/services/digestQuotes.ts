/**
 * A digest line can quote a chat message: "Ben in Launch: can you try it?". The
 * digest keeps, for each such line, which message it is from and who wrote that
 * (Summary metadata.quotes). The line goes when the message is deleted or edited,
 * and when its author deletes their account.
 *
 * The digest itself stays, without lines too: it is what stops a second one that
 * day. An email that was already sent can't be taken back.
 */
import { unchangedSince } from './messagesUnchanged';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Summary = require('../models/Summary');

export interface DigestQuote { line: string; messageId: string; userId: string }
type Digest = { _id: unknown; content: string; metadata: { quotes?: DigestQuote[] } };

const NOTHING_LEFT = 'The messages in this digest were deleted or changed.';

const quotedIn = (digest: Digest): DigestQuote[] => Array.from(digest.metadata.quotes || []);

/** Takes the lines quoting any of these out of every digest that has one, or out of `only` one. */
const dropLines = async (field: 'messageId' | 'userId', values: string[], only?: unknown): Promise<void> => {
  const oneOfThem = {
    type: 'daily-digest', [`metadata.quotes.${field}`]: { $in: values }, ...(only ? { _id: only } : {}),
  };
  const next = (): Promise<Digest | null> => Summary.findOne(oneOfThem).select('content metadata.quotes').lean();
  let digest = await next();
  while (digest) {
    const quotes = quotedIn(digest);
    const going = quotes.filter((quote) => values.includes(quote[field])).map((quote) => `- ${quote.line}`);
    const lines = digest.content.split('\n').filter((line) => {
      const at = going.indexOf(line);
      // One line for each: another message can have given the very same one.
      if (at !== -1) going.splice(at, 1);
      return at === -1 && line.startsWith('- ');
    });
    // Another message of this digest can go at the same moment. The one that finds
    // other lines than it read changes nothing, and reads the digest again.
    // eslint-disable-next-line no-await-in-loop
    await Summary.updateOne({ _id: digest._id, content: digest.content }, {
      $set: {
        content: lines.join('\n') || NOTHING_LEFT,
        'metadata.totalItems': lines.length,
        'metadata.quotes': quotes.filter((quote) => !values.includes(quote[field])),
      },
    });
    // eslint-disable-next-line no-await-in-loop
    digest = await next();
  }
};

/** These messages were deleted or edited. Never throws: that has already happened. */
export async function dropDigestQuotes(messageIds: unknown[]): Promise<void> {
  const ids = messageIds.filter(Boolean).map(String);
  if (!ids.length) return;
  try {
    // Don't hold a message delete on a buffered write while Mongo is away.
    if (Summary.db.readyState !== 1) throw new Error('MongoDB is not connected');
    await dropLines('messageId', ids);
  } catch (error) {
    console.warn('[digest] a deleted or edited message keeps its digest line:', (error as Error).message);
  }
}

/** This person's account is deleted: their digests go, and the lines quoting them in anyone else's. */
export async function deleteDigestsOf(userId: string): Promise<void> {
  await Summary.deleteMany({ type: 'daily-digest', 'metadata.userId': userId });
  await dropLines('userId', [userId]);
}

/**
 * Call it after a digest is saved, with when its first read began. A message that
 * was deleted or edited in between loses its line here. When that can't be told,
 * every quoting line goes. Other digests keep theirs: a message that really changed
 * has already taken those. Gives back the digest as it is now.
 */
export async function forgetStaleQuotes(digest: Digest, readAt: Date): Promise<unknown> {
  const ids = quotedIn(digest).map((quote) => quote.messageId);
  if (!ids.length) return digest;
  const unchanged = await unchangedSince(ids, readAt).catch(() => [] as string[]);
  const stale = ids.filter((id) => !unchanged.includes(id));
  if (!stale.length) return digest;
  await dropLines('messageId', stale, digest._id);
  return Summary.findById(digest._id);
}

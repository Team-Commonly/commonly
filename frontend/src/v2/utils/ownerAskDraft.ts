// The draft an owner gets when they ask their own agent for someone else's
// request. No imports: the server's tests build the same text from this file.

/** The agent's handle wherever the text mentions it. */
export const mentionsOf = (handle: string) => (
  new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi')
);

/**
 * The request as a quote. `heading` ("Ben asked:") is its first line: it holds a
 * name the asker chose, so like the request it is never the owner's own words.
 */
export const quoteOf = (heading: string, request: string) => (
  `${heading}\n${request}`.split('\n').map((line) => (line.trim() ? `> ${line}` : '>')).join('\n')
);

/** The person's own words and the agent's handle, then the quote. */
export const askDraftText = ({ before, handle, quote }: { before: string; handle: string; quote: string }) => {
  const top = [before, mentionsOf(handle).test(before) ? '' : `@${handle} `].filter(Boolean).join('\n\n');
  return `${top}\n\n${quote}`;
};

/** Where the quote starts, with the empty line above it, or -1 once its first line is gone. */
export const quoteStart = (draft: string, quote: string) => draft.indexOf(`\n\n${quote.split('\n', 1)[0]}`);

const isQuoted = (line: string) => line.trimStart().startsWith('>');

/** True once the draft holds words beside the quote, the agent's handle and attached files. */
export const hasOwnWords = (draft: string, handle: string) => draft.split('\n').some((line) => !isQuoted(line)
  && line.replace(mentionsOf(handle), '').replace(/\[\[upload:[^\]]*\]\]/g, '').trim() !== '');

/** The draft without its quote. An address with nothing written after it goes too. */
export const withoutQuote = (draft: string, { handle, quote }: { handle: string; quote: string }) => {
  const quoted = new Set(quote.split('\n'));
  let inQuote = false;
  const rest = draft.split('\n').filter((line) => {
    inQuote = isQuoted(line) && (inQuote || quoted.has(line));
    return !inQuote;
  }).join('\n').trimEnd();
  const address = `@${handle}`;
  return rest === address || rest.endsWith(`\n${address}`) ? rest.slice(0, -address.length).trimEnd() : rest;
};

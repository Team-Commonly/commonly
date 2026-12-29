// The draft an owner gets when they ask their own agent for someone else's
// request. No imports: the server's tests build the same text from this file.

/** The agent's handle wherever the text mentions it. */
export const mentionsOf = (handle: string) => (
  new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi')
);

export const quoteOf = (request: string) => (
  request.split('\n').map((line) => (line.trim() ? `> ${line}` : '>')).join('\n')
);

/** The person's own words and the agent's handle, then the request as a quote under `heading` ("Ben asked:"). */
export const askDraftText = ({ before, handle, heading, quote }: {
  before: string; handle: string; heading: string; quote: string;
}) => {
  const top = [before, mentionsOf(handle).test(before) ? '' : `@${handle} `].filter(Boolean).join('\n\n');
  return `${top}\n\n${heading}\n${quote}`;
};

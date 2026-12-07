/**
 * F734: the excerpt a reply carries of the message it answers
 * (`replyTo.content`).
 *
 * The cut used to land mid-word with nothing to show for it, so a ruling
 * quoted its card as "…Recommendation: #4349, since it touches sandbo". A cut
 * text now ends in "…". It ends on a whole word when a space is near, and it
 * never keeps half of an emoji or half of a file marker, which would read as
 * raw `[[upload:…` markup.
 */
export const REPLY_EXCERPT_MAX = 150;

// How far back a cut may move to end on a whole word. Past this, a long word
// (a URL, a hash, or Chinese text with no spaces) is cut where it stands.
const WORD_BACKOFF = 40;

const UPLOAD_OPEN = '[[upload:';

export const replyExcerpt = (value: unknown, max = REPLY_EXCERPT_MAX): string => {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  // Leave room for the ellipsis, and never keep half of a surrogate pair.
  let cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  const open = cut.lastIndexOf(UPLOAD_OPEN);
  if (open !== -1 && !cut.includes(']]', open)) {
    cut = cut.slice(0, open);
  } else if (/\S$/.test(cut) && /^\S/.test(text.slice(cut.length))) {
    const space = cut.search(/\s\S*$/);
    if (space !== -1 && cut.length - space <= WORD_BACKOFF) cut = cut.slice(0, space);
  }
  return `${cut.replace(/[\s,;:]+$/, '')}…`;
};

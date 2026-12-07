// F733: text that people and agents write as a link without markup.
//
// A full http(s) URL links, as it always has. Two forms without a scheme link
// too, opening over https:
//   - a `www.` host, as GitHub's own autolinks do;
//   - `github.com` or `gist.github.com`, with or without a path, which agents
//     write bare in PR and release references ("(github.com/o/r/pull/12)").
// Any other text without a scheme stays text, so a file name like `notes.md`
// or a version like `v1.2` never becomes a link.
//
// A link stops at whitespace, `<`, `>` and `"`. Trailing sentence punctuation
// and emphasis marks stay outside it, and so does a closing paren the link
// does not open: "(see github.com/o/r)." links `github.com/o/r`.
// U+0000 and U+0001 are the placeholders the message renderer masks code and
// existing links with, so a link never runs into one.

const URL_CHARS = String.raw`[^\s<>"\u0000\u0001]`;
// Without a scheme, the host must start a word: not `api.github.com`,
// `me@github.com`, `<github.com>`, or the host inside `https://github.com/...`.
// An opening paren or bracket is fine: "(github.com/o/r)".
const SCHEMELESS = String.raw`(?<![<\w@./:-])(?:www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|(?:gist\.)?github\.com(?![\w-]))${URL_CHARS}*`;

/**
 * A fresh global matcher for bare links (it is stateful under `g`). In
 * markdown, a full URL right after `(`, `<` or `[` is already inside link
 * syntax (`[label](url)`, `<url>`, `[url]`) and is left alone.
 */
export const bareLinkPattern = ({ markdown = false }: { markdown?: boolean } = {}): RegExp => new RegExp(
  [String.raw`${markdown ? '(?<![(<[])' : ''}https?:\/\/${URL_CHARS}+`, SCHEMELESS].join('|'),
  'gi',
);

export interface BareLink {
  /** The link as written, without the punctuation that trails it. */
  url: string;
  /** What followed the link in the match and stays outside it. */
  rest: string;
  /** Where it opens: the URL, with https added when it had no scheme. */
  href: string;
}

/** Splits one match into the link and the punctuation that trails it. */
export const trimBareLink = (raw: string): BareLink => {
  let url = raw;
  for (;;) {
    const before = url;
    url = url.replace(/[.,!?;:*'’”]+$/, '');
    if (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
      url = url.slice(0, -1);
    }
    if (url === before) break;
  }
  return { url, rest: raw.slice(url.length), href: /^https?:\/\//i.test(url) ? url : `https://${url}` };
};

export interface LinkSegment {
  text: string;
  href?: string;
}

/** Plain text split into text and links, for a surface that renders no markdown. */
export const splitBareLinks = (text: string): LinkSegment[] => {
  const segments: LinkSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(bareLinkPattern())) {
    const start = match.index ?? 0;
    const { url, href } = trimBareLink(match[0]);
    if (start > last) segments.push({ text: text.slice(last, start) });
    segments.push({ text: url, href });
    last = start + url.length;
  }
  if (last < text.length) segments.push({ text: text.slice(last) });
  return segments;
};

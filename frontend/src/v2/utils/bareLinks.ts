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
// A link stops at whitespace, `<`, `>` and `"`. Trailing sentence punctuation,
// emphasis, strikethrough and code marks stay outside it, as in GFM's own
// autolinks (which drop a trailing `_` and `~` too), and so does a closing
// paren or bracket the link does not open: "(see github.com/o/r)." links
// `github.com/o/r`, and so do "[github.com/o/r]", "`github.com/o/r`" and
// "_see github.com/o/r_". An underscore inside a link stays: `o/my_repo`.
// U+0000 and U+0001 are the placeholders the message renderer masks code and
// existing links with, so a link never runs into one.

const URL_CHARS = String.raw`[^\s<>"\u0000\u0001]`;
// Without a scheme, the host must start a word: not `api.github.com`,
// `me@github.com`, `<github.com>`, `my_github.com`, or the host inside
// `https://github.com/...`. An opening paren or bracket is fine:
// "(github.com/o/r)", and so is emphasis: "_github.com/o/r_", where the
// underscores have no letter or digit before them. The host must also end
// where github.com does, so `github.com.example.net` and
// `github.com@example.net` (a host that only starts with it) stay text, and
// so does the possessive `github.com's`, which would open a host that isn't.
const SCHEMELESS = String.raw`(?<![<@./:-])(?<![a-z0-9]_*)(?:www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|(?:gist\.)?github\.com(?![\w-]|[.@:'’][\w-]))${URL_CHARS}*`;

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

const TRAILING = new Set(['.', ',', '!', '?', ';', ':', '*', '_', '~', "'", '’', '”', '`']);
const OPENER: Record<string, string> = { ')': '(', ']': '[' };

/**
 * Splits one match into the link and the punctuation that trails it. One pass
 * from the end, with the brackets counted once, so a long run of closers costs
 * no more than its length.
 */
export const trimBareLink = (match: string): BareLink => {
  // `](` closes a markdown label, and no real URL holds it, so a bare link
  // stops there: in "[a\n\ngithub.com/o/r](https://x.dev)", where a blank
  // line broke the markdown link, the bare link is `github.com/o/r`.
  const label = match.indexOf('](');
  const raw = label === -1 ? match : match.slice(0, label);
  const tail = label === -1 ? '' : match.slice(label);
  const count: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0 };
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] in count) count[raw[i]] += 1;
  }
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    const opener = OPENER[ch];
    if (TRAILING.has(ch)) {
      end -= 1;
    } else if (opener && count[ch] > count[opener]) {
      count[ch] -= 1;
      end -= 1;
    } else {
      break;
    }
  }
  const url = raw.slice(0, end);
  return { url, rest: raw.slice(end) + tail, href: /^https?:\/\//i.test(url) ? url : `https://${url}` };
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

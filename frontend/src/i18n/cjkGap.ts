// zh-CN puts a half-width space between hanzi and Latin text and none between
// hanzi and hanzi (the zh-cn-ui-localization glossary). A name can be either
// ("Maya" or "周屿"), so a zh template can't hold that space itself. Written as
// `{{name, gap}}` with no spaces around it, the value gets a space on each side
// where its edge is visible and outside CJK: a Latin letter or a digit, and also
// Latin punctuation or a symbol ("Maya (bot)", "@maya"). CJK text and every
// full-width form get none: full-width punctuation, and full-width letters and
// digits too ("Ｍａｙａ７"). Those are drawn at a hanzi's width and sit flush
// like one; the space is for half-width Latin. `gap(side: start)` or
// `gap(side: end)` limits that to one edge, for a value that opens or closes
// the template or meets full-width punctuation on the other side.
//
// Other languages get the value unchanged, so their templates keep their own
// spaces. Registered on the app's i18n instance in ./index.ts (F723).

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-￯]/u;
const SPACE = /\s/u;

const needsGap = (edge: string | undefined): boolean => Boolean(edge && !SPACE.test(edge) && !CJK.test(edge));

export const cjkGap = (value: unknown, lng?: string, options?: { side?: string }): string => {
  const text = String(value ?? '');
  if (!text || !String(lng || '').toLowerCase().startsWith('zh')) return text;
  const side = options?.side;
  const chars = Array.from(text);
  const before = side !== 'end' && needsGap(chars[0]) ? ' ' : '';
  const after = side !== 'start' && needsGap(chars[chars.length - 1]) ? ' ' : '';
  return `${before}${text}${after}`;
};

export default cjkGap;

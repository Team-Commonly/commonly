// F734: the excerpt a reply carries of the message it answers.
const { replyExcerpt, REPLY_EXCERPT_MAX } = require('../../../utils/replyExcerpt');

// A card message as the decision service writes it (title, question, options,
// a blank line between each). A ruling on a walk quoted one like it as
// "…since it touches sandbo".
const CARD = 'Which merged PR should Codex review first?\n\nWhich of this week\'s merged PRs should '
  + 'Codex review first? Recommendation: #4349, since it touches sandbox code and is the riskiest.'
  + '\n\nOptions:\n- #4349 Windows sandbox\n- #4350 Docs';

describe('replyExcerpt (F734)', () => {
  test('a text that fits comes back unchanged', () => {
    expect(replyExcerpt('short')).toBe('short');
    expect(replyExcerpt('x'.repeat(REPLY_EXCERPT_MAX))).toBe('x'.repeat(REPLY_EXCERPT_MAX));
    expect(replyExcerpt(undefined)).toBe('');
  });

  test('a cut ends on a whole word, with an ellipsis, within the limit', () => {
    const excerpt = replyExcerpt(CARD);
    expect(CARD.slice(0, REPLY_EXCERPT_MAX - 1).endsWith('touches sandbo')).toBe(true);
    expect(excerpt).toBe('Which merged PR should Codex review first?\n\nWhich of this week\'s merged PRs should '
      + 'Codex review first? Recommendation: #4349, since it touches…');
    expect(excerpt.length).toBeLessThanOrEqual(REPLY_EXCERPT_MAX);
  });

  test('a cut right after a word keeps that word and drops trailing punctuation', () => {
    expect(replyExcerpt(`${'a'.repeat(140)} word, and more`, 150)).toBe(`${'a'.repeat(140)} word…`);
  });

  test('a long word with no space near the cut is cut where it stands', () => {
    const url = `see https://example.com/${'x'.repeat(200)}`;
    const excerpt = replyExcerpt(url);
    expect(excerpt).toBe(`${url.slice(0, REPLY_EXCERPT_MAX - 1)}…`);
    expect(replyExcerpt('修'.repeat(200))).toBe(`${'修'.repeat(REPLY_EXCERPT_MAX - 1)}…`);
  });

  test('a cut never keeps half of an emoji', () => {
    const text = `${'a'.repeat(REPLY_EXCERPT_MAX - 2)}🙂 and more`;
    expect(replyExcerpt(text)).toBe(`${'a'.repeat(REPLY_EXCERPT_MAX - 2)}…`);
  });

  test('a file marker the cut would split is left out whole', () => {
    const text = `${'b'.repeat(120)} [[upload:1765000000000-abcdef.png|screenshot.png|image/png]]`;
    expect(replyExcerpt(text)).toBe(`${'b'.repeat(120)}…`);
    // Opened far before the cut, with spaces in its file name: a cut at the
    // nearest space would still land inside it.
    const far = `${'b'.repeat(60)} [[upload:${'f'.repeat(40)}.png|my screenshot from the walk today.png|image/png]]`;
    expect(replyExcerpt(far)).toBe(`${'b'.repeat(60)}…`);
    const whole = `see [[upload:a.png|a.png|image/png]] ${'c '.repeat(80)}`;
    expect(replyExcerpt(whole)).toMatch(/^see \[\[upload:a\.png\|a\.png\|image\/png\]\] c c /);
  });
});

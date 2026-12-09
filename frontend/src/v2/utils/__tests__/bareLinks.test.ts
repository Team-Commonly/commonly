// F733: links written without markup, in plain text and in messages.
import { splitBareLinks } from '../bareLinks';

const links = (text: string) => splitBareLinks(text).filter((s) => s.href).map((s) => [s.text, s.href]);

describe('bare links (F733)', () => {
  test('a github.com reference without a scheme links over https, and its parens and period stay text', () => {
    const text = 'It touches the sandbox (github.com/Team-Commonly/commonly/pull/4349).';
    expect(splitBareLinks(text)).toEqual([
      { text: 'It touches the sandbox (' },
      { text: 'github.com/Team-Commonly/commonly/pull/4349', href: 'https://github.com/Team-Commonly/commonly/pull/4349' },
      { text: ').' },
    ]);
  });

  test('a www. host and a gist link too; a full URL keeps its own scheme', () => {
    expect(links('see www.example.com/docs, gist.github.com/u/abc and http://a.example/x!')).toEqual([
      ['www.example.com/docs', 'https://www.example.com/docs'],
      ['gist.github.com/u/abc', 'https://gist.github.com/u/abc'],
      ['http://a.example/x', 'http://a.example/x'],
    ]);
  });

  test('emphasis and closing quotes around a link stay outside it', () => {
    expect(links('**github.com/o/r** and ‘github.com/o/s’')).toEqual([
      ['github.com/o/r', 'https://github.com/o/r'],
      ['github.com/o/s', 'https://github.com/o/s'],
    ]);
  });

  test('underscore and tilde emphasis around a link stay outside it; an underscore inside stays', () => {
    expect(links('_see github.com/o/r_ and ~www.example.com/x~ and __github.com/o/s__')).toEqual([
      ['github.com/o/r', 'https://github.com/o/r'],
      ['www.example.com/x', 'https://www.example.com/x'],
      ['github.com/o/s', 'https://github.com/o/s'],
    ]);
    expect(links('_github.com/o/r_')).toEqual([['github.com/o/r', 'https://github.com/o/r']]);
    expect(links('see github.com/o/my_repo/blob/main/a_b.md now')).toEqual([
      ['github.com/o/my_repo/blob/main/a_b.md', 'https://github.com/o/my_repo/blob/main/a_b.md'],
    ]);
  });

  test('a link stops before `](`, which closes a markdown label', () => {
    expect(links('github.com/o/r](https://docs.example.com) and https://a.dev/x](y)')).toEqual([
      ['github.com/o/r', 'https://github.com/o/r'],
      ['https://a.dev/x', 'https://a.dev/x'],
    ]);
    const text = 'see github.com/o/r](https://docs.example.com) now';
    expect(splitBareLinks(text).map((segment) => segment.text).join('')).toBe(text);
  });

  test('a possessive on the host stays text, since it would open a host that is not github.com', () => {
    expect(links("github.com's UI and github.com’s docs")).toEqual([]);
    expect(links("github.com, then github.com/o/r")).toEqual([
      ['github.com', 'https://github.com'],
      ['github.com/o/r', 'https://github.com/o/r'],
    ]);
  });

  test('a host inside an identifier stays text, underscores and all', () => {
    expect(links('my_github.com/x, foo__github.com/x, v2_www.example.com, A_github.com/x')).toEqual([]);
  });

  test('code marks around a link stay outside it, with or without a scheme', () => {
    expect(links('Merge `github.com/o/r/pull/12` first, then `https://a.example/x`.')).toEqual([
      ['github.com/o/r/pull/12', 'https://github.com/o/r/pull/12'],
      ['https://a.example/x', 'https://a.example/x'],
    ]);
  });

  test('a closing bracket the link does not open stays outside it; one it opens stays in', () => {
    expect(splitBareLinks('[github.com/o/r] and [www.example.com]')).toEqual([
      { text: '[' },
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
      { text: '] and [' },
      { text: 'www.example.com', href: 'https://www.example.com' },
      { text: ']' },
    ]);
    expect(links('github.com/o/r/blob/main/a[1].md')).toEqual([
      ['github.com/o/r/blob/main/a[1].md', 'https://github.com/o/r/blob/main/a[1].md'],
    ]);
  });

  test('a host that only starts with github.com stays text', () => {
    expect(links('github.com.example.net/x, github.com@example.net and github.com:x@example.net')).toEqual([]);
    expect(links('It lives on github.com. And github.com: the rest.')).toEqual([
      ['github.com', 'https://github.com'],
      ['github.com', 'https://github.com'],
    ]);
  });

  test('a long run of closing parens is trimmed in one pass', () => {
    const started = Date.now();
    expect(links(`github.com/o/r${')'.repeat(20000)}`)).toEqual([['github.com/o/r', 'https://github.com/o/r']]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('other text without a scheme stays text', () => {
    expect(links('notes.md, v1.2, api.github.com/x, me@github.com, github.community, mygithub.com/x, www.localhost')).toEqual([]);
  });

  test('nothing but http(s) ever becomes a destination', () => {
    // A script URL is the input under test: it must stay text.
    // eslint-disable-next-line no-script-url
    expect(links('javascript:alert(1) data:text/html,x ftp://a.example/x')).toEqual([]);
  });

  test('text with no link comes back whole', () => {
    expect(splitBareLinks('Nothing to open here.')).toEqual([{ text: 'Nothing to open here.' }]);
    expect(splitBareLinks('')).toEqual([]);
  });
});

test('in plain text a full URL in parens links too, without its closing paren', () => {
  expect(links('see (https://a.example/x).')).toEqual([['https://a.example/x', 'https://a.example/x']]);
});

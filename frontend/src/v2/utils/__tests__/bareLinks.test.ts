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

// @ts-nocheck
// TASK-374. The suite maps react-markdown to a mock (moduleNameMapper), which
// echoes its source and so hid two linkify defects. This file loads the real
// package by path and renders the linkified markdown through it, so each href
// asserted here is the one a reader would click.
import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { linkifyBareUrls, messageMarkdownComponents, prUrlsToRefLinks } from '../components/V2MessageRow';
import V2GithubPrCard from '../components/V2GithubPrCard';
import { MentionLabelsContext } from '../components/V2MentionChip';
import { buildMentionLabels, useMentionLabelMap } from '../utils/mentionLabels';
import i18n, { i18nReady } from '../../i18n';

beforeAll(async () => { await i18nReady; await i18n.changeLanguage('en'); });

const RealReactMarkdown = jest.requireActual('../../../node_modules/react-markdown/index.js').default;

const linksFor = (content) => {
  const { container, unmount } = render(
    <RealReactMarkdown>{linkifyBareUrls(content)}</RealReactMarkdown>,
  );
  const links = Array.from(container.querySelectorAll('a'))
    .map((a) => ({ text: a.textContent, href: a.getAttribute('href') }));
  unmount();
  return links;
};

const CLI_LINE = 'claude mcp add commonly -e COMMONLY_API_URL=https://api.commonly.me -e COMMONLY_AGENT_TOKEN=<your key> -- npx -y @commonlyai/mcp';

const rendered = (source) => {
  const { container, unmount } = render(<RealReactMarkdown>{source}</RealReactMarkdown>);
  const out = {
    code: Array.from(container.querySelectorAll('code')).map((c) => c.textContent),
    links: Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href')),
  };
  unmount();
  return out;
};

describe('a URL inside code stays as written, because people copy it', () => {
  it('a fenced command keeps its URL', () => {
    const { code, links } = rendered(linkifyBareUrls(`Run this:\n\n\`\`\`\n${CLI_LINE}\n\`\`\`\n`));
    expect(code).toEqual([`${CLI_LINE}\n`]);
    expect(links).toEqual([]);
  });

  it('a fence the message never closed still counts as code', () => {
    const { code, links } = rendered(linkifyBareUrls(`Run this:\n\n\`\`\`\n${CLI_LINE}`));
    expect(code[0]).toContain('COMMONLY_API_URL=https://api.commonly.me -e');
    expect(links).toEqual([]);
  });

  it('single and double backtick spans keep their URL', () => {
    expect(rendered(linkifyBareUrls('set `URL=https://a.example/x` first')).code).toEqual(['URL=https://a.example/x']);
    expect(rendered(linkifyBareUrls('set ``URL=https://a.example/`x`` first')).code).toEqual(['URL=https://a.example/`x']);
  });

  it('a URL beside the code still links', () => {
    const { code, links } = rendered(linkifyBareUrls('see https://b.example/docs then run `curl https://a.example/x`'));
    expect(code).toEqual(['curl https://a.example/x']);
    expect(links).toEqual(['https://b.example/docs']);
  });

  it('a URL ends where a code span starts', () => {
    const { code, links } = rendered(linkifyBareUrls('https://b.example/docs`token`'));
    expect(code).toEqual(['token']);
    expect(links).toEqual(['https://b.example/docs']);
  });

  it('a stray fence mid-sentence hides nothing after it', () => {
    expect(rendered(linkifyBareUrls('Use ``` to fence code, see https://b.example/docs')).links)
      .toEqual(['https://b.example/docs']);
  });

  it('a stray fence mid-sentence does not pair with a real fence below it', () => {
    const { code, links } = rendered(linkifyBareUrls(`Use \`\`\` to fence code:\n\n\`\`\`\n${CLI_LINE}\n\`\`\`\n`));
    expect(code).toEqual([`${CLI_LINE}\n`]);
    expect(links).toEqual([]);
  });

  it('a longer fence holds a shorter one and keeps its URL', () => {
    const { code, links } = rendered(linkifyBareUrls('````\n```\nrun https://a.example/x\n```\n````\n'));
    expect(code).toEqual(['```\nrun https://a.example/x\n```\n']);
    expect(links).toEqual([]);
  });

  it('a fence indented inside a list keeps its URL', () => {
    const { code, links } = rendered(linkifyBareUrls('1. Run:\n\n   ```\n   curl https://a.example/x\n   ```\n'));
    expect(code).toEqual(['curl https://a.example/x\n']);
    expect(links).toEqual([]);
  });

  it('text after a closed fence still links', () => {
    expect(rendered(linkifyBareUrls('```\ncurl https://a.example/x\n```\n\nsee https://b.example/docs')).links)
      .toEqual(['https://b.example/docs']);
  });

  it('a one-line triple-backtick span keeps its URL', () => {
    const { code, links } = rendered(linkifyBareUrls('run ```curl https://a.example/x``` first'));
    expect(code).toEqual(['curl https://a.example/x']);
    expect(links).toEqual([]);
  });

  it('a NUL already in the message cannot be taken for a masked span', () => {
    expect(linkifyBareUrls('a\u00000\u0000b `c`')).toBe('a0b `c`');
    expect(prUrlsToRefLinks('a\u00005\u0000b')).toBe('a5b');
  });

  it('a PR URL in code is not turned into a ref link', () => {
    const line = '`gh pr view https://github.com/o/r/pull/12`';
    expect(prUrlsToRefLinks(`${line} and https://github.com/o/r/pull/13`)).toBe(`${line} and [o/r#13](https://github.com/o/r/pull/13)`);
  });
});

// F733: agents write PR and release references without a scheme.
describe('a link written without a scheme', () => {
  it('a bare github.com reference links over https, and its parens and period stay outside', () => {
    expect(linksFor('It touches the sandbox (github.com/Team-Commonly/commonly/pull/4349).')).toEqual([
      { text: 'github.com/Team-Commonly/commonly/pull/4349', href: 'https://github.com/Team-Commonly/commonly/pull/4349' },
    ]);
  });

  it('a www. host links; a file name or a subdomain of github.com does not', () => {
    expect(linksFor('see www.example.com/docs, notes.md and api.github.com/x')).toEqual([
      { text: 'www.example.com/docs', href: 'https://www.example.com/docs' },
    ]);
  });

  it('a markdown link keeps its own text and destination, even with a bare host inside its text', () => {
    expect(linksFor('[see github.com/o/r](https://github.com/o/r/pull/1) and ![github.com/x](https://a.example/i.png)')).toEqual([
      { text: 'see github.com/o/r', href: 'https://github.com/o/r/pull/1' },
    ]);
  });

  it('inside code it stays as written', () => {
    const { code, links } = rendered(linkifyBareUrls('run `git clone github.com/o/r` then read github.com/o/r'));
    expect(code).toEqual(['git clone github.com/o/r']);
    expect(links).toEqual(['https://github.com/o/r']);
  });

  it('a bare link in brackets opens without the bracket', () => {
    expect(linksFor('see [github.com/o/r] first')).toEqual([
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
    ]);
  });

  it('a link in underscore emphasis links, and the emphasis stays around it', () => {
    const { container, unmount } = render(
      <RealReactMarkdown>{linkifyBareUrls('_github.com/o/r_ and _see github.com/o/s_')}</RealReactMarkdown>,
    );
    const links = Array.from(container.querySelectorAll('em a'))
      .map((a) => ({ text: a.textContent, href: a.getAttribute('href') }));
    unmount();
    expect(links).toEqual([
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
      { text: 'github.com/o/s', href: 'https://github.com/o/s' },
    ]);
  });

  it('a markdown link whose label runs over a line break keeps its own destination', () => {
    expect(linksFor('[see\ngithub.com/o/r reference](https://docs.example.com)')).toEqual([
      { text: 'see\ngithub.com/o/r reference', href: 'https://docs.example.com' },
    ]);
  });

  it('a blank line ends a label, so the bare link after it still links', () => {
    expect(linksFor('[a label\n\nthat never closes, then github.com/o/r and](https://x.example)')).toEqual([
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
    ]);
  });

  it('a CRLF or CR line break is a line break too: one keeps the label, a blank line ends it', () => {
    for (const lineBreak of ['\r\n', '\r']) {
      const kept = linksFor(`[see${lineBreak}github.com/o/r reference](https://docs.example.com)`);
      expect(kept.map((link) => link.href)).toEqual(['https://docs.example.com']);
      expect(kept[0].text).toMatch(/^see\s+github\.com\/o\/r reference$/);
    }
    // A blank line ends the label, so the markdown link never forms: the
    // host after it links on its own, and stops before `](`.
    expect(linksFor('[a\r\n\r\ngithub.com/o/r](https://docs.example.com)')).toEqual([
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
    ]);
    expect(linksFor('[a\r\rgithub.com/o/r](https://docs.example.com)')).toEqual([
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
    ]);
    expect(linksFor('[a\r\n \t\r\ngithub.com/o/r](https://docs.example.com)')).toEqual([
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
    ]);
  });

  it('many lines of unclosed brackets cost one pass, not one per line', () => {
    const text = `${'[x\n'.repeat(20000)}github.com/o/r`;
    const started = Date.now();
    const out = linkifyBareUrls(text);
    expect(Date.now() - started).toBeLessThan(500);
    expect(out.endsWith('[github.com/o/r](https://github.com/o/r)')).toBe(true);
  });

  it('a stray placeholder character in the text is dropped, not read as a kept link', () => {
    // Without the drop, the stray `\u00010\u0001` reads as the first kept
    // link and the docs link shows twice.
    const { container, unmount } = render(
      <RealReactMarkdown>{linkifyBareUrls('\u00010\u0001 [docs](https://a.example/d) and github.com/o/r')}</RealReactMarkdown>,
    );
    const links = Array.from(container.querySelectorAll('a'))
      .map((a) => ({ text: a.textContent, href: a.getAttribute('href') }));
    const text = container.textContent;
    unmount();
    expect(links).toEqual([
      { text: 'docs', href: 'https://a.example/d' },
      { text: 'github.com/o/r', href: 'https://github.com/o/r' },
    ]);
    expect(text).toBe('0 docs and github.com/o/r');
  });
});

describe('the copy key on a code block', () => {
  const renderMessage = (content) => render(
    <RealReactMarkdown components={messageMarkdownComponents}>{linkifyBareUrls(content)}</RealReactMarkdown>,
  );
  let writeText;
  beforeEach(() => {
    writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  });

  it('copies a command with a URL in it exactly as the agent wrote it', async () => {
    renderMessage(`Run this:\n\n\`\`\`\n${CLI_LINE}\n\`\`\`\n`);
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenCalledWith(CLI_LINE);
    expect(await screen.findByRole('button', { name: 'Copied!' })).toBeInTheDocument();
  });

  it('keeps every line, and the spacing inside them', () => {
    const code = 'if true; then\n  echo "a  b"\n\nfi';
    renderMessage(`\`\`\`bash\n${code}\n\`\`\`\n`);
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenCalledWith(code);
  });

  it('copies all of a collapsed block, not the part on screen', () => {
    const code = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
    renderMessage(`\`\`\`\n${code}\n\`\`\`\n`);
    expect(screen.getByRole('button', { name: /Show/ })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenCalledWith(code);
  });

  it('a block keeps its one copy key per block, and inline code gets none', () => {
    renderMessage('see `inline` here\n\n```\none\n```\n\n```\ntwo\n```\n');
    expect(screen.getAllByRole('button', { name: 'Copy code' })).toHaveLength(2);
  });

  it('stays on Copy code when the clipboard refuses', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    renderMessage('```\none\n```\n');
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Copied!' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument();
  });

  it('falls back without the clipboard API, and only says Copied when it worked', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const execCommand = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    document.execCommand = execCommand;
    renderMessage('```\none\n```\n');
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() => expect(execCommand).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Copied!' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(await screen.findByRole('button', { name: 'Copied!' })).toBeInTheDocument();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('reads in zh-CN', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      renderMessage('```\none\n```\n');
      fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
      expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});

describe('bare URL linkification through the real react-markdown', () => {
  it('a closing bracket inside the URL stays one link with the full href', () => {
    expect(linksFor('see https://example.com/a]b now')).toEqual([
      { text: 'https://example.com/a]b', href: 'https://example.com/a%5Db' },
    ]);
  });

  it('a full stop after a URL inside parentheses is not part of the link', () => {
    expect(linksFor('(see https://example.com/guide.)')).toEqual([
      { text: 'https://example.com/guide', href: 'https://example.com/guide' },
    ]);
  });

  it('a repo URL is one full link, not just the first dot', () => {
    expect(linksFor('see https://github.com/Team-Commonly/commonly for the code')).toEqual([
      { text: 'https://github.com/Team-Commonly/commonly', href: 'https://github.com/Team-Commonly/commonly' },
    ]);
  });

  it('a PR URL keeps its full href when the card fetch fails', async () => {
    const previousFetch = global.fetch;
    global.fetch = jest.fn().mockRejectedValue(new Error('private repo'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { container } = render(
        <V2GithubPrCard owner="Team-Commonly" repo="commonly" number={374901} />,
      );
      const link = await screen.findByRole('link', { name: 'https://github.com/Team-Commonly/commonly/pull/374901' });
      expect(link).toHaveAttribute('href', 'https://github.com/Team-Commonly/commonly/pull/374901');
      expect(container.querySelectorAll('a')).toHaveLength(1);
    } finally {
      warn.mockRestore();
      global.fetch = previousFetch;
    }
  });

  // TASK-382. A PR URL that gets a card is replaced by a short owner/repo#N link,
  // so the sentence keeps its punctuation and words. Checked through the real renderer.
  // TASK-382 review: a PR URL already inside `[label](url)` must not be nested into a second link.
  it('a PR URL that is already a markdown link keeps its label and href', () => {
    const { container, unmount } = render(
      <RealReactMarkdown>{prUrlsToRefLinks('see [the PR](https://github.com/Team-Commonly/commonly/pull/12) now')}</RealReactMarkdown>,
    );
    const links = Array.from(container.querySelectorAll('a'));
    const text = container.textContent;
    unmount();
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toBe('the PR');
    expect(links[0]).toHaveAttribute('href', 'https://github.com/Team-Commonly/commonly/pull/12');
    expect(text).toBe('see the PR now');
  });

  // TASK-306. react-markdown hands every component its mdast `node`; the
  // renderers must not spread it onto the DOM as node="[object Object]".
  it('rendered links and fenced code carry no node attribute', () => {
    const { container, unmount } = render(
      <RealReactMarkdown components={messageMarkdownComponents}>
        {'see [docs](https://example.com/docs)\n\n```\nconst x = 1;\n```'}
      </RealReactMarkdown>,
    );
    expect(container.querySelector('a')).not.toHaveAttribute('node');
    expect(container.querySelector('pre')).not.toHaveAttribute('node');
    unmount();
  });

  it('a PR URL in a sentence reads as a short ref, with its punctuation intact', () => {
    const { container, unmount } = render(
      <RealReactMarkdown>{prUrlsToRefLinks('Review: https://github.com/Team-Commonly/commonly/pull/12. Then merge.')}</RealReactMarkdown>,
    );
    const text = container.textContent;
    const href = container.querySelector('a')?.getAttribute('href');
    unmount();
    expect(text).toBe('Review: Team-Commonly/commonly#12. Then merge.');
    expect(href).toBe('https://github.com/Team-Commonly/commonly/pull/12');
  });

  it('a PR URL mid-sentence keeps the words around it', () => {
    const { container, unmount } = render(
      <RealReactMarkdown>{prUrlsToRefLinks('see https://github.com/Team-Commonly/commonly/pull/13 for the fix')}</RealReactMarkdown>,
    );
    const text = container.textContent;
    unmount();
    expect(text).toBe('see Team-Commonly/commonly#13 for the fix');
  });
});

describe('mention pills through the real react-markdown', () => {
  const pills = (content) => {
    const { container } = render(
      <RealReactMarkdown components={messageMarkdownComponents}>{content}</RealReactMarkdown>,
    );
    return Array.from(container.querySelectorAll('.v2-msg__mention')).map((pill) => pill.textContent);
  };

  it.each([
    'Run npx -y @commonlyai/mcp to add it',
    'npm i -g @commonlyai/cli@latest',
    'npx -y @commonlyai/mcp@1.2.3',
    'mail foo@bar.com',
  ])('%s has no mention', (content) => {
    expect(pills(content)).toEqual([]);
  });

  it('a mention still pills, also at the end of a sentence', () => {
    expect(pills('ask @sam-xu, or @lily.')).toEqual(['@sam-xu', '@lily']);
  });

  it('a slash between mentions keeps both', () => {
    expect(pills('@alice/@bob please look')).toEqual(['@alice', '@bob']);
  });
});

// F645: a chip reads as the name people know; the text keeps the handle.
describe('mention chips read display names', () => {
  const members = [
    { _id: 'h-1', username: 'growth-t002-10160904a', displayName: 'Alex', isBot: false },
    { _id: 'b-1', username: 'claude-code-gw3-claude', isBot: true, displayLabel: 'gw3-claude' },
  ];
  const agents = [{ agentName: 'claude-code', instanceId: 'gw3-claude', displayName: 'Claude Code' }];
  const chips = (content, labels = buildMentionLabels(members, agents)) => {
    const { container } = render(
      <MentionLabelsContext.Provider value={labels}>
        <RealReactMarkdown components={messageMarkdownComponents}>{content}</RealReactMarkdown>
      </MentionLabelsContext.Provider>,
    );
    return Array.from(container.querySelectorAll('.v2-msg__mention'))
      .map((chip) => ({ text: chip.textContent, title: chip.getAttribute('title') }));
  };

  // The server sends displayLabel 'gw3-claude' for this seat (the leak rule);
  // the install's chosen "Claude Code" wins, as on its author line.
  it('an agent handle reads as its display label, with the handle in the tooltip', () => {
    // Codex's handoff opens with a plain-text handle: agent content chips too.
    expect(chips('@gw3-claude please review the branch')).toEqual([
      { text: '@Claude Code', title: '@gw3-claude' },
    ]);
  });

  it('a person reads as their display name', () => {
    expect(chips('For @growth-t002-10160904a: which way?')).toEqual([
      { text: '@Alex', title: '@growth-t002-10160904a' },
    ]);
  });

  it('an unknown handle stays as written', () => {
    expect(chips('ask @nobody-here')).toEqual([{ text: '@nobody-here', title: null }]);
  });

  it('with no pod labels every chip stays the handle', () => {
    expect(chips('@gw3-claude look', new Map())).toEqual([{ text: '@gw3-claude', title: null }]);
  });

  it('never shows the runtime agentName as a label', () => {
    const labels = buildMentionLabels(
      [{ _id: 'b-2', username: 'claude-code-seat', isBot: true }],
      [{ agentName: 'claude-code', instanceId: 'seat' }],
    );
    expect(labels.get('seat')).toBe('seat');
    expect([...labels.values()]).not.toContain('claude-code');
  });

  // A default install's fallback slug ('review', from displayName 'Review')
  // must not take the key a sibling install claims as its own handle.
  it('a sibling install keeps its own handle over a default install\'s fallback slug', () => {
    const labels = buildMentionLabels([], [
      { agentName: 'reviewer', instanceId: 'default', displayName: 'Review' },
      { agentName: 'reviewer', instanceId: 'review', displayName: 'Second Reviewer' },
    ]);
    expect(labels.get('review')).toBe('Second Reviewer');
    expect(labels.get('reviewer-default')).toBe('Review');
    expect(labels.get('reviewer')).toBe('Review');
    expect(labels.get('reviewer-review')).toBe('Second Reviewer');
  });

  // F730: the pod shows the identity's label, routing slugs the install's. When
  // the server lists `claude-code` as reaching the second install, a chip for it
  // reads as that install, not as the first one whose shown label slugs to it.
  it('a shared slug reads as the install the server routes it to', () => {
    const labels = buildMentionLabels([], [
      {
        agentName: 'alpha-claude', instanceId: 'default', displayName: 'Claude Code',
        mention: 'alpha-claude', mentionKeys: ['alpha-claude', 'alpha-claude-default'],
      },
      {
        agentName: 'zz-claude', instanceId: 'default', displayName: 'Claude Code (Default)',
        mention: 'zz-claude', mentionKeys: ['claude-code', 'zz-claude', 'zz-claude-default'],
      },
    ]);
    expect(labels.get('claude-code')).toBe('Claude Code (Default)');
    expect(labels.get('alpha-claude')).toBe('Claude Code');
  });
});

describe('the label map keeps its identity across equal re-renders (F645)', () => {
  const make = () => ({
    members: [{ _id: 'h-1', username: 'growth-t002-10160904a', displayName: 'Alex', isBot: false }],
    agents: [{ agentName: 'claude-code', instanceId: 'gw3-claude', displayName: 'Claude Code' }],
  });

  it('a change to the routed keys alone rebuilds the map (F730)', () => {
    const { result, rerender } = renderHook(({ members, agents }) => useMentionLabelMap(members, agents), {
      initialProps: make(),
    });
    const first = result.current;
    const moved = make();
    moved.agents = moved.agents.map((agent) => ({ ...agent, mentionKeys: ['gw3-claude', 'claude-code'] }));
    rerender(moved);
    expect(result.current).not.toBe(first);
    expect(result.current.get('claude-code')).toBe('Claude Code');
  });

  it('fresh but equal arrays return the same Map', () => {
    const { result, rerender } = renderHook(({ members, agents }) => useMentionLabelMap(members, agents), {
      initialProps: make(),
    });
    const first = result.current;
    rerender(make());
    expect(result.current).toBe(first);
  });

  it('a changed name builds a new Map', () => {
    const { result, rerender } = renderHook(({ members, agents }) => useMentionLabelMap(members, agents), {
      initialProps: make(),
    });
    const first = result.current;
    const next = make();
    next.members[0].displayName = 'Alexandra';
    rerender(next);
    expect(result.current).not.toBe(first);
    expect(result.current.get('growth-t002-10160904a')).toBe('Alexandra');
  });
});

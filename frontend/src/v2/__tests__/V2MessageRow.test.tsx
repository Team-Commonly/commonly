import uiCardRevision from '../cards/uiCardCatalogueRevision.json';
import React from 'react';
import { TextEncoder } from 'util';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n';
import V2MessageRow from '../components/V2MessageRow';

Object.assign(global, { TextEncoder });

jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { username: 'viewer' } }),
}));

describe('V2MessageRow', () => {
  const previousApiUrl = process.env.REACT_APP_API_URL;

  afterEach(() => {
    process.env.REACT_APP_API_URL = previousApiUrl;
    return i18n.changeLanguage('en');
  });

  it('shows a sender-only non-member notice as a quiet system line', () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: 'unreachable-mention', pod_id: 'pod-1', user_id: 'viewer-1',
          message_type: 'text', content: 'Please review @rhea',
          created_at: '2026-10-23T21:00:00.000Z', user: { username: 'viewer' },
          mentionNotices: [{ code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: "rhea isn't in this pod. Invite them, or ask in a pod they're in." }],
        }} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status')).toHaveClass('v2-msg__sender-notice');
    expect(screen.getByRole('status')).toHaveTextContent("rhea isn't in this pod");
  });

  it('uses Chinese UI copy instead of the English MCP sentence', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: 'zh-mention', pod_id: 'pod-1', user_id: 'viewer-1',
          message_type: 'text', content: '@rhea',
          created_at: '2026-10-23T21:00:00.000Z', user: { username: 'viewer' },
          mentionNotices: [{ code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: 'English MCP text' }],
        }} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('rhea 不在这个 Pod 中');
    expect(screen.getByRole('status')).not.toHaveTextContent('English MCP text');
  });

  it('tells the sender a handle that reached no agent to send again, in both languages (F757)', async () => {
    const row = (
      <MemoryRouter>
        <V2MessageRow message={{
          id: 'undelivered-mention', pod_id: 'pod-1', user_id: 'viewer-1',
          message_type: 'text', content: '@claude-code-default @rhea hi',
          created_at: '2026-12-08T08:00:00.000Z', user: { username: 'viewer' },
          mentionNotices: [
            { code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: 'API feedback' },
            { code: 'MENTION_UNDELIVERED', handle: 'claude-code-default', message: 'English MCP text' },
          ],
        }} />
      </MemoryRouter>
    );
    const { unmount } = render(row);
    const [notInPod, undelivered] = screen.getAllByRole('status');
    expect(notInPod).toHaveTextContent("rhea isn't in this pod");
    expect(undelivered).toHaveClass('v2-msg__sender-notice');
    expect(undelivered).toHaveTextContent("claude-code-default didn't get this message. Send it again in a moment.");
    unmount();

    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(row);
    expect(screen.getAllByRole('status')[1]).toHaveTextContent('claude-code-default 没有收到这条消息，请稍后再发一次。');
    expect(screen.getAllByRole('status')[1]).not.toHaveTextContent('English MCP text');
  });

  it('tells the sender a saved message is still being sent to its agents, in both languages (F856)', async () => {
    const row = (
      <MemoryRouter>
        <V2MessageRow message={{
          id: 'not-told-yet', pod_id: 'pod-1', user_id: 'viewer-1',
          message_type: 'text', content: '@forge hi',
          created_at: '2026-12-29T08:00:00.000Z', user: { username: 'viewer' },
          deliveryNotice: { code: 'AGENTS_NOT_TOLD_YET', message: 'English MCP text' },
        }} />
      </MemoryRouter>
    );
    const { unmount } = render(row);
    expect(screen.getByRole('status')).toHaveClass('v2-msg__sender-notice');
    expect(screen.getByRole('status')).toHaveTextContent(
      "Saved, but not every agent could be told right away. Commonly tells the rest on its own, so don't send it again.",
    );
    unmount();

    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(row);
    expect(screen.getByRole('status')).toHaveTextContent('消息已保存');
    expect(screen.getByRole('status')).not.toHaveTextContent('English MCP text');
  });

  it('links the sender to a visible pod where the mentioned agent is installed', () => {
    render(<MemoryRouter><V2MessageRow message={{
      id: 'mention-location', pod_id: 'pod-1', user_id: 'viewer-1', message_type: 'text',
      content: '@rhea review', created_at: '2026-10-24T10:00:00.000Z', user: { username: 'viewer' },
      mentionNotices: [{ code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: 'API feedback',
        pods: [{ id: 'reviews-pod', name: 'Reviews' }] }],
    }} /></MemoryRouter>);
    expect(screen.getByRole('status')).toHaveTextContent("rhea isn't in this pod. Ask in:");
    expect(screen.getByRole('link', { name: 'Reviews' })).toHaveAttribute('href', '/v2/pods/reviews-pod');
  });

  it('keeps the runtime beside the agent name before its timestamp', () => {
    render(
      <MemoryRouter>
        <V2MessageRow
          message={{ id: 'runtime-label', pod_id: 'pod-1', user_id: 'vale-1',
            message_type: 'text', content: 'Review complete.',
            created_at: '2026-09-08T20:00:00.000Z',
            user: { username: 'vale', isBot: true } }}
          agentTags={new Map([['vale', 'claude']])}
          agentDisplayNames={new Map([['vale', 'Vale']])}
        />
      </MemoryRouter>,
    );
    const tag = screen.getByText('claude');
    expect(tag.previousElementSibling).toHaveTextContent('Vale');
    expect(tag.nextElementSibling).toHaveClass('v2-msg__time');
  });

  // TASK-374. The auto-linkify match used to stop at the first dot, so
  // github.com/x linked only "https://github". The markdown renderer is mocked
  // in this suite and echoes its source, so each case checks the markdown the
  // row produced for the body.
  const markdownFor = (content) => {
    const { container, unmount } = render(
      <MemoryRouter>
        <V2MessageRow
          message={{ id: 'link-case', pod_id: 'pod-1', user_id: 'sender-1',
            content, message_type: 'text', created_at: '2026-10-23T00:00:00.000Z',
            user: { username: 'sender' } }}
        />
      </MemoryRouter>,
    );
    const text = container.querySelector('[data-testid="react-markdown"]').textContent;
    unmount();
    return text;
  };

  it('a PR URL whose card loads shows the card, and the URL is not repeated as text', async () => {
    const previousFetch = global.fetch;
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ title: 'Card loads', state: 'open', merged: false, number: 374101, html_url: 'https://github.com/Team-Commonly/commonly/pull/374101', commits: 1, additions: 1, deletions: 0, changed_files: 1 }) })
      .mockResolvedValueOnce({ ok: true, json: async () => [] });
    try {
      const { container } = render(
        <MemoryRouter>
          <V2MessageRow
            message={{ id: 'pr-ok', pod_id: 'pod-1', user_id: 'sender-1',
              content: 'opened https://github.com/Team-Commonly/commonly/pull/374101 today',
              message_type: 'text', created_at: '2026-10-23T00:00:00.000Z', user: { username: 'sender' } }}
          />
        </MemoryRouter>,
      );
      expect(await screen.findByRole('link', { name: 'Pull request #374101: Card loads' })).toBeInTheDocument();
      const text = container.querySelector('[data-testid="react-markdown"]').textContent;
      // TASK-382: the sentence keeps a short ref (anchor asserted in realMarkdown); the card is the only anchor here.
      expect(text).toContain('[Team-Commonly/commonly#374101](https://github.com/Team-Commonly/commonly/pull/374101)');
      expect(container.querySelectorAll('a[href*="pull/374101"]')).toHaveLength(1);
    } finally {
      global.fetch = previousFetch;
    }
  });

  it('a PR URL whose card fails keeps one full link, not zero and not two', async () => {
    const previousFetch = global.fetch;
    global.fetch = jest.fn().mockRejectedValue(new Error('private repo'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { container } = render(
        <MemoryRouter>
          <V2MessageRow
            message={{ id: 'pr-fail', pod_id: 'pod-1', user_id: 'sender-1',
              content: 'opened https://github.com/Team-Commonly/commonly/pull/374102 today',
              message_type: 'text', created_at: '2026-10-23T00:00:00.000Z', user: { username: 'sender' } }}
          />
        </MemoryRouter>,
      );
      const links = await screen.findAllByRole('link', { name: 'https://github.com/Team-Commonly/commonly/pull/374102' });
      expect(links).toHaveLength(1);
      expect(links[0]).toHaveAttribute('href', 'https://github.com/Team-Commonly/commonly/pull/374102');
      expect(container.querySelectorAll('a[href*="pull/374102"]')).toHaveLength(1);
    } finally {
      warn.mockRestore();
      global.fetch = previousFetch;
    }
  });

  it('links a repo URL as one full link, not just the first dot', () => {
    expect(markdownFor('see https://github.com/Team-Commonly/commonly for the code'))
      .toBe('see [https://github.com/Team-Commonly/commonly](https://github.com/Team-Commonly/commonly) for the code');
  });

  it('links a URL followed by a full stop without taking the stop', () => {
    expect(markdownFor('ship it at https://example.com/docs/page.'))
      .toBe('ship it at [https://example.com/docs/page](https://example.com/docs/page).');
  });

  it('links a URL in parentheses without taking the closing paren', () => {
    expect(markdownFor('(read https://example.com/guide)'))
      .toBe('(read [https://example.com/guide](https://example.com/guide))');
  });

  it('keeps a URL with its own balanced paren whole, encoding the parens in the destination', () => {
    expect(markdownFor('see https://en.wikipedia.org/wiki/Foo_(bar) now'))
      .toBe('see [https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_%28bar%29) now');
  });

  it('a closing bracket inside the URL stays in the link, escaped, and does not end the link early', () => {
    expect(markdownFor('see https://example.com/a]b now'))
      .toBe('see [https://example.com/a\\]b](https://example.com/a%5Db) now');
  });

  it('a paren after trailing punctuation is stripped in the right order', () => {
    expect(markdownFor('(see https://example.com/guide.)'))
      .toBe('(see [https://example.com/guide](https://example.com/guide).)');
  });

  it('leaves a markdown link untouched', () => {
    expect(markdownFor('[docs](https://example.com/docs) here'))
      .toBe('[docs](https://example.com/docs) here');
  });

  it('marks a Commonly-authored seat post without marking an agent post', () => {
    const { rerender } = render(
      <MemoryRouter>
        <V2MessageRow
          message={{ id: 'kernel-1', pod_id: 'pod-1', user_id: 'seat-1',
            message_type: 'text', content: 'Your agent is ready.',
            author_kind: 'kernel', created_at: '2026-09-08T20:00:00.000Z',
            user: { username: 'vale', isBot: true } }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByLabelText('Commonly system message')).toHaveTextContent('Commonly');

    rerender(
      <MemoryRouter>
        <V2MessageRow
          message={{ id: 'agent-1', pod_id: 'pod-1', user_id: 'seat-1',
            message_type: 'text', content: 'I am ready.',
            author_kind: null, created_at: '2026-09-08T20:00:00.000Z',
            user: { username: 'vale', isBot: true } }}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByLabelText('Commonly system message')).not.toBeInTheDocument();
  });

  it('resolves relative uploaded images against the configured API origin', () => {
    process.env.REACT_APP_API_URL = 'https://api.commonly.me';

    render(
      <MemoryRouter>
        <V2MessageRow
          message={{
            id: '1',
            pod_id: 'pod-1',
            user_id: 'sender-1',
            content: '/api/uploads/avatar.png',
            message_type: 'image',
            created_at: '2026-08-04T00:00:00.000Z',
            user: { username: 'sender' },
          }}
        />
      </MemoryRouter>,
    );

    // Direction C: the image is a thumbnail that opens the lightbox, not a link.
    expect(screen.getByRole('img', { name: 'image' })).toHaveAttribute(
      'src',
      'https://api.commonly.me/api/uploads/avatar.png',
    );
    expect(screen.getByRole('button', { name: 'Open image' })).toHaveClass('v2-msg__thumb');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  // A message with no reactions renders NO reactions row at all — the
  // trigger lives in the hover action cluster (2026-08-23), so the 2026-08-13
  // phantom-band bug cannot recur structurally. The trigger must still be
  // reachable, just from the cluster.
  it('renders no reactions row when a message has no reactions — the trigger lives in the cluster', () => {
    render(
      <MemoryRouter>
        <V2MessageRow
          message={{
            id: '42',
            pod_id: 'pod-1',
            user_id: 'sender-1',
            content: 'hello',
            message_type: 'text',
            created_at: '2026-08-13T00:00:00.000Z',
            user: { username: 'sender' },
            reactions: [],
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByLabelText('Reactions')).toBeNull();
    // Reachability is preserved: the cluster carries the trigger.
    expect(screen.getByRole('button', { name: 'Add reaction' })).toBeInTheDocument();
  });

  it('keeps the reactions row in flow when chips exist', () => {
    render(
      <MemoryRouter>
        <V2MessageRow
          message={{
            id: '43',
            pod_id: 'pod-1',
            user_id: 'sender-1',
            content: 'hello',
            message_type: 'text',
            created_at: '2026-08-13T00:00:00.000Z',
            user: { username: 'sender' },
            reactions: [{ emoji: '👍', count: 2, mine: false }],
          }}
        />
      </MemoryRouter>,
    );

    const row = screen.getByLabelText('Reactions');
    expect(row.className).not.toContain('v2-msg__reactions--bare');
    expect(screen.getByText('👍')).toBeInTheDocument();
  });

  it('marks a system card with its action state', () => {
    render(
      <MemoryRouter>
        <V2MessageRow
          message={{
            id: '44',
            pod_id: 'pod-1',
            user_id: 'system-1',
            content: '🤝 Pixel and codex started a DM — [view](/v2/pods/0123456789abcdef01234567)',
            message_type: 'text',
            created_at: '2026-08-13T00:00:00.000Z',
            user: { username: 'commonly-bot' },
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('Pixel and codex started a DM').closest('.v2-syscard')).toHaveClass('v2-syscard--action');
  });

  // F844: an agent placed on a computer is started by that computer.
  it('tells nobody to connect a placed agent that has not connected yet', () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '46', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-12-28T20:00:00.000Z',
          payload: { kind: 'system-action', action: 'agent-not-connected', actorName: 'Forge', placed: true },
          user: { username: 'forge-agent', isBot: true },
        }} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Forge isn't connected yet, so it won't answer here until it's running.")).toBeInTheDocument();
    expect(screen.queryByText(/owner can connect/)).not.toBeInTheDocument();
  });

  it.each([
    ['agent-stopped', "Forge is stopped, so it can't answer until its owner starts it."],
    ['agent-removed', "Forge was removed, so it can't answer here."],
    ['agent-offline', "Forge looks offline, so it may not answer for now."],
    ['agent-unsandboxed-pod', "Forge has been run without a sandbox. Run that way, it answers only while every pod it's in is private and invite-only, so it may not answer, here or elsewhere. Open right now: this pod. Remove Forge there so it can answer in its other pods."],
    ['agent-turn-not-started', "Forge couldn't start on its owner's computer. It will try again, one message at a time."],
    ['agent-turn-given-up', "Forge couldn't start on its owner's computer, so it didn't answer. A shorter message may work."],
    ['agent-paused', "Forge is paused, so it won't answer this."],
    ['agent-not-connected', "Forge isn't connected yet, so it won't see this until it runs. Its owner can connect it."],
    ['mention-unanswered', "Forge didn't answer this and may be offline. Ask again later, or ask someone else in the pod."],
    ['connection-ended', 'Forge is no longer connected to this pod, because the person who connected it deleted their account.'],
    ['ingest-token-ended', 'An incoming-message token on Forge stopped working, because the person who made it deleted their account.'],
    ['chat-token-ended', "Agents here can no longer read the Forge group, because the person who saved its access token deleted their account. The connector stays, and its owner can add a new token."],
    ['feed-token-ended', "The Forge feed stopped, because the person who saved its access token deleted their account. It starts again once a new token is saved."],
    ['bot-id-ended', "The Forge connector here needs a new bot ID, because the person who entered it deleted their account. Until then it can't answer commands in the group, and agents can't read the group."],
    ['app-install-ended', "Forge can no longer use this pod, because the person who installed it deleted their account. Install it again if you still need it."],
    ['invite-links-ended', 'Some invite links to this pod stopped working, because the person who made them deleted their account. Make a new one if you still need it.'],
    ['agent-webhook-ended', "Forge no longer gets this pod's events at its webhook, because the person who added it deleted their account. Its owner can add a new one."],
    ['agent-keys-ended', "A key or tool in Forge's settings stopped working, because the person who added it deleted their account. Its owner can add a new one."],
    ['run-request-refused', "Forge asks its owner before running other people's requests, and this one couldn't reach them, so it won't run."],
    ['wake-gave-up', 'Not every agent could be told about this message. Commonly tried for a day and has stopped. @mention whoever should act on it.'],
  ])('renders %s as a quiet line from the action, not the stored text', (action, text) => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '46', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-10-23T20:00:00.000Z',
          payload: { kind: 'system-action', action, actorName: 'Forge' },
          user: { username: 'forge-agent', isBot: true },
        }} />
      </MemoryRouter>,
    );
    const line = screen.getByText(text).closest('.v2-system-action-line');
    expect(line).toHaveClass('v2-system-action-line--notice');
    expect(screen.queryByText('stored server text')).not.toBeInTheDocument();
    expect(line?.querySelector('button')).toBeNull();
  });

  // F856: the line comes a day after its message. Its live copy names the message by
  // its id alone, a loaded one by the joined reply.
  it.each([
    ['live', { reply_to_message_id: 12 }],
    ['loaded', { replyTo: { id: '12', content: '@forge hi', username: 'viewer' } }],
  ])('a %s gave-up line opens the message it is about', (_which, about) => {
    const onQuoteNavigate = jest.fn();
    const gaveUp = {
      id: '90', pod_id: 'pod-1', user_id: 'viewer-1', content: 'stored server text', message_type: 'system',
      created_at: '2026-12-30T08:00:00.000Z', user: { username: 'viewer', isBot: false },
      payload: { kind: 'system-action', action: 'wake-gave-up', actorName: 'viewer' }, ...about,
    };
    render(<MemoryRouter><V2MessageRow message={gaveUp} onQuoteNavigate={onQuoteNavigate} /></MemoryRouter>);
    const link = screen.getByRole('link', { name: 'Open the message' });
    expect(link).toHaveAttribute('href', '#message-12');
    fireEvent.click(link);
    // Not on the page yet, so the thread pages back to it.
    expect(onQuoteNavigate.mock.calls.map(([id]) => String(id))).toEqual(['12']);
    expect(window.location.hash).toBe('#message-12');
    window.location.hash = '';
  });

  test('an MCP-only not-connected line says it won\'t hear the mention and how it can', () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '46', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-10-23T20:00:00.000Z',
          payload: { kind: 'system-action', action: 'agent-not-connected', actorName: 'Forge', mcpOnly: true },
          user: { username: 'forge-agent', isBot: true },
        }} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Forge won't hear this mention. It only reads the pod when someone opens it in its app, "
      + 'or once its owner connects it with the computer setup command.')).toBeInTheDocument();
  });

  // F837: the refusal of another person's agent, told to both people.
  const refusal = (payload: Record<string, unknown>) => ({
    id: '49', pod_id: 'pod-1', user_id: 'agent-1',
    content: 'stored server text', message_type: 'system',
    created_at: '2026-12-28T20:00:00.000Z',
    payload: {
      kind: 'system-action', action: 'request-not-taken', actorName: 'Forge', askerName: 'Scout', ...payload,
    },
    user: { username: 'forge-agent', isBot: true },
  });
  it.each([
    ['names whose login it is and both ways forward', { ownerName: 'Bo' },
      "Forge didn't take Scout's request. It runs on Bo's own login, so it only takes requests from Bo. "
      + "To get this done, Bo can ask it directly, or move it to an API key so other agents can ask it too."],
    ['names a login or a key in an open pod, and no owner', { ownerName: null, open: true },
      "Forge didn't take Scout's request. It runs on its owner's own login or API key, so here it only takes requests "
      + 'from its owner. To get this done, its owner can ask it directly.'],
  ])('a request-not-taken line %s', (_what, payload, text) => {
    render(<MemoryRouter><V2MessageRow message={refusal(payload)} /></MemoryRouter>);
    const line = screen.getByText(text).closest('.v2-system-action-line');
    expect(line).toHaveClass('v2-system-action-line--notice');
    expect(screen.queryByText('stored server text')).not.toBeInTheDocument();
  });

  it('a request-not-taken line reads in Chinese, spaced for a Latin or a Chinese name', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(<MemoryRouter><V2MessageRow message={refusal({ ownerName: '周屿' })} /></MemoryRouter>);
    expect(screen.getByText('Forge 没有接 Scout 的请求。它用的是周屿自己的登录账号，所以只接周屿的请求。'
      + '要办成这件事，周屿可以直接 @ 它，或者让它改用 API 密钥，这样其他智能体也能 @ 它。')).toBeInTheDocument();
  });

  // F872: its computer refused a message, because a pod it's in is open.
  const unsandboxed = (payload: Record<string, unknown>) => ({
    id: '46', pod_id: 'pod-1', user_id: 'agent-1',
    content: 'stored server text', message_type: 'system' as const,
    created_at: '2026-12-30T20:00:00.000Z',
    payload: {
      kind: 'system-action', action: 'agent-unsandboxed-pod', actorName: 'Forge', refused: true, leaveOnly: false, here: false, elsewhere: 0, podNames: [], ...payload,
    },
    user: { username: 'forge-agent', isBot: true },
  });

  it.each([
    ['this pod, and one more without its name', { here: true, elsewhere: 1 },
      "Open right now: this pod and another pod it's in. There, set “Who can join” to “Invite-only” or remove Forge, then ask again.",
      '目前不符合条件的有：这里和它所在的另一个 Pod。请把相应 Pod 的「谁可以加入」改成「仅限邀请」，或者把 Forge 从中移除，然后再问一次。'],
    ["the names, in its owner's private chat", { podNames: ['Launch', 'Plans'] },
      'Open right now: “Launch” and “Plans”. There, set “Who can join” to “Invite-only” or remove Forge, then ask again.',
      '目前不符合条件的有：「Launch」和「Plans」。请把相应 Pod 的「谁可以加入」改成「仅限邀请」，或者把 Forge 从中移除，然后再问一次。'],
    ['a pod with a placeholder for a name', { podNames: ['{{name}} & {{pods}}'] },
      'Open right now: “{{name}} & {{pods}}”. There, set “Who can join” to “Invite-only” or remove Forge, then ask again.',
      '目前不符合条件的有：「{{name}} & {{pods}}」。请把相应 Pod 的「谁可以加入」改成「仅限邀请」，或者把 Forge 从中移除，然后再问一次。'],
    ['several more, one of them public', { podNames: ['Launch'], elsewhere: 2, leaveOnly: true },
      "Open right now: “Launch” and other pods it's in. Remove Forge there so it can answer in its other pods again.",
      '目前不符合条件的有：「Launch」和它所在的其他 Pod。请把 Forge 从中移除，它就能重新在其余 Pod 里回复。'],
  ])('an agent without a sandbox refused a message: %s', async (_what, payload, en, zh) => {
    const row = <MemoryRouter><V2MessageRow message={unsandboxed(payload)} /></MemoryRouter>;
    const { unmount } = render(row);
    expect(screen.getByText("Forge didn't answer. It has no sandbox on its owner's computer, so it answers only "
      + `while every pod it's in is private and invite-only. ${en}`)).toBeInTheDocument();
    unmount();
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(row);
    expect(screen.getByText('Forge 没有回复。它在所有者的电脑上没有沙箱，所以只有当它所在的 Pod 都是私密的邀请制 Pod 时，它才会回复。'
      + zh)).toBeInTheDocument();
  });

  // F873: its turn ended before it started. A newer CLI says why.
  it.each([
    ['agent-turn-not-started', false, "Forge couldn't start on its owner's computer. It will try again, one message at a time.",
      'Forge 在所有者的电脑上没能启动。它会重试，每次只处理一条消息。'],
    ['agent-turn-not-started', true, "Forge couldn't start on its owner's computer: what it had to read was too long. It will try again, one message at a time.",
      'Forge 在所有者的电脑上没能启动：它要读的内容太长。它会重试，每次只处理一条消息。'],
    ['agent-turn-given-up', undefined, "Forge couldn't start on its owner's computer, so it didn't answer. A shorter message may work.",
      'Forge 在所有者的电脑上没能启动，所以没有回复。换成短一点的消息可能就行。'],
  ])('an agent whose turn never started: %s, too long: %s', async (action, tooLong, en, zh) => {
    const row = (
      <MemoryRouter>
        <V2MessageRow message={{
          id: '46', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-12-31T20:00:00.000Z',
          payload: { kind: 'system-action', action, actorName: 'Forge', tooLong },
          user: { username: 'forge-agent', isBot: true },
        }} />
      </MemoryRouter>
    );
    const { unmount } = render(row);
    expect(screen.getByText(en)).toBeInTheDocument();
    unmount();
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(row);
    expect(screen.getByText(zh)).toBeInTheDocument();
  });

  // F873: an older CLI, so updating it may be the fix. The command stands apart, whole.
  it.each([
    ['en', 'It will try again, one message at a time. Updating Commonly on that computer may fix it: stop the agent there, then run ',
      '. If it was started with --unsandboxed, add that again.'],
    ['zh-CN', '它会重试，每次只处理一条消息。在那台电脑上更新 Commonly 可能就能解决：先停止这个智能体，再运行 ',
      '。如果之前启动时加了 --unsandboxed，这次也要加上。'],
  ])('an agent whose turn never started, on an older CLI: how to update it (%s)', async (language, said, then) => {
    const command = 'npx.cmd -y @commonlyai/cli@latest agent run forge';
    await act(async () => { await i18n.changeLanguage(language); });
    const { container } = render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '46', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-12-31T20:00:00.000Z',
          payload: {
            kind: 'system-action', action: 'agent-turn-not-started', actorName: 'Forge', tooLong: false, updateCommand: command,
          },
          user: { username: 'forge-agent', isBot: true },
        }} />
      </MemoryRouter>,
    );
    expect([...container.querySelectorAll('.v2-system-action-line__notice code')].map((code) => code.textContent))
      .toEqual([command, '--unsandboxed']);
    expect(container.querySelector('.v2-system-action-line__notice')?.textContent?.endsWith(`${said}${command}${then}`)).toBe(true);
  });

  // F449: the decline line rendered as an ordinary message from the owner,
  // because the row had no notice key for its action.
  test('renders run-request-declined as a quiet line naming the owner, who asked and the agent', () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '47', pod_id: 'pod-1', user_id: 'owner-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-11-11T22:55:00.000Z',
          payload: {
            kind: 'system-action', action: 'run-request-declined',
            actorName: 'Ana', requesterName: 'Ben', agentLabel: 'Nova',
          },
          user: { username: 'ana', isBot: false },
        }} />
      </MemoryRouter>,
    );
    const line = screen.getByText("Ana declined Ben's request, so Nova won't run it.").closest('.v2-system-action-line');
    expect(line).toHaveClass('v2-system-action-line--notice');
    expect(screen.queryByText('stored server text')).not.toBeInTheDocument();
    expect(line?.querySelector('button')).toBeNull();
  });

  test('renders run-request-ended as a quiet line, in both languages', async () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '49', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-12-28T10:00:00.000Z',
          payload: {
            kind: 'system-action', action: 'run-request-ended',
            actorName: 'Nova', requesterName: 'Ben', agentLabel: 'Nova',
          },
          user: { username: 'nova', isBot: true },
        }} />
      </MemoryRouter>,
    );
    const line = screen.getByText("Ben's request to Nova ended without an answer. Ben can ask again.")
      .closest('.v2-system-action-line');
    expect(line).toHaveClass('v2-system-action-line--notice');
    expect(screen.queryByText('stored server text')).not.toBeInTheDocument();
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    expect(screen.getByText('Ben 向 Nova 提出的请求一直没有答复，现已结束。Ben 可以重新提出。')).toBeInTheDocument();
  });

  test.each([
    ['pair', /^Aria and Bolt kept going back and forth, so .* Write anything here to let them continue\.$/],
    ['pod', /^The agents here kept going back and forth, so .* Write anything here to let them continue\.$/],
    ['private-chat', /^Aria and Bolt kept going back and forth here, so .* write to it in any pod to let them continue\.$/],
  ])('F849: says whose messages are on hold and what lets them go on (%s)', (scope, text) => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '48', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-12-29T09:00:00.000Z',
          payload: {
            kind: 'system-action', action: 'agents-waiting', actorName: 'Aria', agentLabel: 'Bolt', scope: scope as 'pair',
          },
          user: { username: 'aria', isBot: true },
        }} />
      </MemoryRouter>,
    );
    expect(screen.getByText(text).closest('.v2-system-action-line')).toHaveClass('v2-system-action-line--notice');
  });

  // F339: new people @mentioned their own never-connected agent, read "Its owner
  // can connect it", and left without connecting.
  const notConnected = (agentKey?: string) => ({
    id: '48', pod_id: 'pod-1', user_id: 'agent-1',
    content: 'stored server text', message_type: 'system',
    created_at: '2026-11-08T15:00:00.000Z',
    payload: { kind: 'system-action', action: 'agent-not-connected', actorName: 'Forge', ...(agentKey ? { agentKey } : {}) },
    user: { username: 'forge-agent', isBot: true },
  });
  const connectLink = '/v2/agents/byo?pod=pod-1&name=forge&instanceId=default&reconnect=1';

  it("tells the agent's owner it's theirs to connect, and links there", () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={notConnected('Forge:undefined')} ownerConnectLinks={new Map([['forge:default', connectLink]])} />
      </MemoryRouter>,
    );
    const line = screen.getByText(/You haven't connected Forge yet, so it won't see this until it runs\./).closest('.v2-system-action-line');
    expect(line).toHaveClass('v2-system-action-line--notice');
    expect(screen.getByRole('link', { name: 'Connect' })).toHaveAttribute('href', connectLink);
    expect(screen.getByRole('link', { name: 'Connect' })).toHaveClass('v2-system-action-line__link');
    expect(screen.queryByText(/Its owner can connect it/)).not.toBeInTheDocument();
  });

  it('keeps the owner-neutral notice for anyone else, or another agent', () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={notConnected('forge:default')} ownerConnectLinks={new Map([['nova:default', connectLink]])} />
        <V2MessageRow message={{ ...notConnected(), id: '49' }} ownerConnectLinks={new Map([['forge:default', connectLink]])} />
      </MemoryRouter>,
    );
    expect(screen.getAllByText("Forge isn't connected yet, so it won't see this until it runs. Its owner can connect it.")).toHaveLength(2);
    expect(screen.queryByRole('link', { name: 'Connect' })).not.toBeInTheDocument();
  });

  it("renders the owner's notice in zh-CN", async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    render(
      <MemoryRouter>
        <V2MessageRow message={notConnected('forge:default')} ownerConnectLinks={new Map([['forge:default', connectLink]])} />
      </MemoryRouter>,
    );
    expect(screen.getByText(/你还没有接入 Forge，它运行起来才能看到这条消息。/)).toBeInTheDocument();
  });

  describe('an agent that needs a new key', () => {
    const needsKey = (payload: Record<string, unknown> = {}) => ({
      ...notConnected(),
      payload: {
        kind: 'system-action', action: 'agent-needs-new-key', actorName: 'Forge', agentKey: 'forge:default', connectPodId: 'pod-1', ...payload,
      },
    });
    const show = (owned: string[], payload?: Record<string, unknown>) => render(
      <MemoryRouter><V2MessageRow message={needsKey(payload)} ownedAgentKeys={new Set(owned)} /></MemoryRouter>,
    );
    const text = "Forge needs a new key before it can take its owner's requests. The key it runs on now doesn't show that it "
      + "was made for them. Its owner can make a new one on the agent's connect page or in its settings.";

    it('says so, and links its owner to where they make one', () => {
      show(['forge:default']);
      expect(screen.getByText(text, { exact: false }).closest('.v2-system-action-line')).toHaveClass('v2-system-action-line--notice');
      expect(screen.getByRole('link', { name: 'Make a new key' })).toHaveAttribute('href', connectLink);
      expect(screen.queryByText('stored server text')).not.toBeInTheDocument();
    });

    it("links to the agent's settings when no pod opens its connect page", () => {
      show(['forge:default'], { connectPodId: undefined });
      expect(screen.getByRole('link', { name: 'Make a new key' })).toHaveAttribute('href', '/v2/agents/forge/default');
    });

    it('gives anyone else the words and no link', () => {
      show(['nova:default']);
      expect(screen.getByText(text, { exact: false })).toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });

    it('reads in zh-CN', async () => {
      await act(async () => { await i18n.changeLanguage('zh-CN'); });
      show(['forge:default']);
      expect(screen.getByText(/^Forge 需要换一个新密钥，才能接它所有者的请求。/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: '创建新密钥' })).toHaveAttribute('href', connectLink);
    });
  });

  it('leaves an unknown system action to the existing renderer', () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '47', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'stored server text', message_type: 'system',
          created_at: '2026-10-23T20:00:00.000Z',
          payload: { kind: 'system-action', action: 'something-new', actorName: 'Forge' },
          user: { username: 'forge-agent', isBot: true },
        }} />
      </MemoryRouter>,
    );
    expect(screen.getByText('stored server text')).toBeInTheDocument();
  });

  it('renders a structured task claim as a quiet line without message actions', () => {
    render(
      <MemoryRouter>
        <V2MessageRow message={{
          id: '45', pod_id: 'pod-1', user_id: 'agent-1',
          content: 'Forge claimed TASK-406', message_type: 'system',
          created_at: '2026-10-23T20:00:00.000Z',
          payload: { kind: 'system-action', action: 'task-claimed', actorName: 'Forge', taskId: 'TASK-406' },
          user: { username: 'forge-agent', isBot: true },
        }} />
      </MemoryRouter>,
    );
    const line = screen.getByText('Forge').closest('.v2-system-action-line');
    expect(line).toBeInTheDocument();
    expect(line).toHaveTextContent('ForgeclaimedTASK-406');
    expect(line?.querySelector('.v2-system-action-line__object')).toHaveTextContent('TASK-406');
    expect(line?.querySelector('.v2-avatar')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

it('server-bound origin pod links a plain message after its content', () => {
  const runPodId = 'aaaaaaaaaaaaaaaaaaaaaaa1';
  const runId = 'bbbbbbbbbbbbbbbbbbbbbbb1';
  render(<MemoryRouter><V2MessageRow message={{ id: 'origin-run', pod_id: 'ccccccccccccccccccccccc1',
    user_id: 'agent-1', message_type: 'text', content: 'Approval requested.', created_at: '2026-10-25T00:00:00Z',
    user: { username: 'lark', isBot: true }, payload: { runId, runPodId },
  }} /></MemoryRouter>);
  const link = screen.getByRole('link', { name: 'How this reply was made' });
  expect(link).toHaveAttribute('href', `/v2/pods/${runPodId}/runs/${runId}`);
  const content = link.closest('.v2-msg__body').querySelector('.v2-msg__content');
  expect(content.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('the approval-card branch links to its server-bound original pod', () => {
  const runPodId = 'aaaaaaaaaaaaaaaaaaaaaaa1', runId = 'bbbbbbbbbbbbbbbbbbbbbbb1';
  render(<MemoryRouter><V2MessageRow message={{ id: 'approval-origin-run', pod_id: 'ccccccccccccccccccccccc1',
    user_id: 'agent-1', message_type: 'card', content: 'Approve the research pod', created_at: '2026-10-25T00:00:00Z',
    user: { username: 'lark', isBot: true }, payload: { kind: 'approval-card', runId, runPodId,
      approvalId: 'approval-1', actionType: 'create_pod', params: { name: 'Research' },
      summary: 'Approve the research pod', status: 'resolved', decision: 'declined', ownerUserId: 'owner-1',
    },
  }} /></MemoryRouter>);
  expect(screen.getByTestId('approval-card')).toBeInTheDocument();
  // A Threads row lands on this card by its standard anchor.
  expect(screen.getByTestId('approval-card').closest('#message-approval-origin-run')).toHaveAttribute('tabindex', '-1');
  expect(screen.getByRole('link', { name: 'How this reply was made' })).toHaveAttribute('href', `/v2/pods/${runPodId}/runs/${runId}`);
});


// Two lazy boundaries load the real parser/runtime; cold Jest transforms can exceed 1s.
test('dispatches a kind ui message into the real catalogue renderer', async () => {
  render(<MemoryRouter future={{v7_startTransition:true,v7_relativeSplatPath:true}}><V2MessageRow message={{
    id:'ui-dispatch',pod_id:'111111111111111111111111',user_id:'agent',message_type:'card',
    user:{username:'polish',isBot:true},created_at:new Date().toISOString(),content:'Fallback copy',
    payload:{...uiCardRevision,kind:'ui',v:1,lang:'openui@1',source:'root = Card("Dispatch proof", [Text("Actual rendered card")])'},
  }} /></MemoryRouter>);
  expect(await screen.findByText('Actual rendered card', {}, { timeout: 15000 })).toBeInTheDocument();
  const card = screen.getByTestId('ui-card');
  expect(card).toHaveAttribute('id', 'message-ui-dispatch');
  card.focus();
  expect(card).toHaveFocus();
}, 20000);

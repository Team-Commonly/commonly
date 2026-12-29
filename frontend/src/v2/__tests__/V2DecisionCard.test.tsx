import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import V2DecisionCard, { changedMessageId, toHandBackView, withCardRuling } from '../components/V2DecisionCard';
import i18n, { i18nReady } from '../../i18n';

const mockPost = jest.fn();

jest.mock('../hooks/useV2Api', () => ({
  useV2Api: () => ({ post: mockPost }),
}));

const decision = {
  id: 'decision-1',
  title: 'Choose the workspace cutover',
  detail: 'Which implementation should ship?',
  actorName: 'Sprint impl',
  options: [
    { label: 'Ship the rebuilt workspace', description: 'The full artboard cutover.' },
    { label: 'Keep the legacy chat', recommended: true, description: 'Do not ship the new workspace.' },
  ],
};

describe('V2DecisionCard', () => {
  beforeAll(() => i18nReady);
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('renders a structured fork rather than its prose fallback and posts the chosen option', async () => {
    mockPost.mockResolvedValue({ decision: { ruling: { value: 'Ship the rebuilt workspace', by: 'Sam' } } });
    render(<V2DecisionCard decision={decision} />);

    expect(screen.getByText('Choose the workspace cutover')).toBeInTheDocument();
    expect(screen.getByText('Which implementation should ship?')).toBeInTheDocument();
    expect(screen.getByText('Sprint impl')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ship the rebuilt workspace' })).toHaveClass('v2-decision-card__choice--primary');
    expect(screen.getByRole('button', { name: 'Rule: Keep the legacy chat (Recommended)' })).not.toHaveClass('v2-decision-card__choice--primary');
    const recommendedChoice = screen.getByRole('button', { name: 'Rule: Keep the legacy chat (Recommended)' });
    expect(recommendedChoice).not.toHaveTextContent('Recommended');
    expect(within(recommendedChoice.parentElement as HTMLElement).getByText('Recommended')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Ship the rebuilt workspace' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(
      '/api/activity/decisions/decision-1/choose',
      { value: 'Ship the rebuilt workspace' },
    ));
    expect(await screen.findByRole('status')).toHaveTextContent('Sam ruled: Ship the rebuilt workspace');
  });

  // F733: agents write PR references without a scheme.
  test("a bare github.com link in an option's description opens, and the choice still reads the whole description", () => {
    const described = 'It touches the sandbox (github.com/Team-Commonly/commonly/pull/4349).';
    render(<V2DecisionCard decision={{
      ...decision,
      options: [
        { label: 'Merge it', description: described },
        { label: 'Wait', description: 'Read www.example.com/notes or notes.md first.' },
      ],
    }}
    />);
    const pr = screen.getByRole('link', { name: 'github.com/Team-Commonly/commonly/pull/4349' });
    expect(pr).toHaveAttribute('href', 'https://github.com/Team-Commonly/commonly/pull/4349');
    expect(pr).toHaveAttribute('target', '_blank');
    expect(pr).toHaveAttribute('rel', 'noopener noreferrer');
    expect(pr).toHaveClass('v2-inline-link');
    // The choice still points at the whole description. (jsdom spaces an
    // inline link inside an accessible description; a browser does not.)
    const describedBy = screen.getByRole('button', { name: 'Merge it' }).getAttribute('aria-describedby');
    expect(document.getElementById(describedBy as string)).toHaveTextContent(described, { normalizeWhitespace: false });
    expect(screen.getByRole('link', { name: 'www.example.com/notes' })).toHaveAttribute('href', 'https://www.example.com/notes');
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  test('shows the standing ruling from a racing human instead of presenting a second choice', async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { decision: { ruling: { value: 'Keep the legacy chat', by: 'Lily' } } } },
    });
    render(<V2DecisionCard decision={decision} />);

    fireEvent.click(screen.getByRole('button', { name: 'Rule: Keep the legacy chat (Recommended)' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Lily ruled: Keep the legacy chat');
    expect(screen.queryByRole('button', { name: 'Ship the rebuilt workspace' })).not.toBeInTheDocument();
  });

  // ADR-037 Phase 1: a hand-back card offers only its allowed values, needs a
  // reason, and shows what the agent says it changed, checked and did not.
  const handBackCard = {
    id: 'decision-hb',
    title: 'Result: fix the flaky login test',
    actorName: 'claude',
    options: [{ label: 'Accept' }, { label: 'Refuse' }],
    allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
    handBack: {
      status: 'handed_back',
      stage: 'result' as const,
      asked: { text: 'Fix the flaky login test', provenance: 'message' as const, requesterName: 'alice' },
      plan: 'Pin the clock in the login spec.',
      changed: [{ kind: 'pr', ref: 'https://example.com/pull/7', note: 'clock pinned' }],
      checked: [{ what: 'login spec', how: 'ran it 50 times' }],
      unverified: [{ what: 'CI on Windows', why: 'no runner here' }],
      nextAgent: 'codex',
    },
  };

  test('a hand-back card needs a reason, hides Other, and posts the value with the reason', async () => {
    mockPost.mockResolvedValue({ decision: { ruling: { value: 'Accept', by: 'bob', reason: 'Green 50 times' } } });
    // An option the card's allowed values leave out is never offered.
    render(<V2DecisionCard decision={{ ...handBackCard, options: [...handBackCard.options, { label: 'Ship it anyway' }] }} />);
    expect(screen.queryByRole('button', { name: 'Ship it anyway' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refuse' })).toBeInTheDocument();

    expect(screen.getByText('Fix the flaky login test')).toBeInTheDocument();
    expect(screen.getByText('Requester: alice, from the message that asked.')).toBeInTheDocument();
    expect(screen.getByText(/CI on Windows/)).toBeInTheDocument();
    expect(screen.getByText(/ran it 50 times/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://example.com/pull/7' })).toHaveAttribute('href', 'https://example.com/pull/7');
    expect(screen.getByText('Next: codex')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Other…' })).not.toBeInTheDocument();

    const accept = screen.getByRole('button', { name: 'Accept' });
    expect(accept).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Your reason (required)'), { target: { value: '   ' } });
    expect(accept).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Your reason (required)'), { target: { value: 'Green 50 times' } });
    expect(accept).not.toBeDisabled();
    fireEvent.click(accept);
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(
      '/api/activity/decisions/decision-hb/choose',
      { value: 'Accept', reason: 'Green 50 times' },
    ));
    expect(await screen.findByRole('status')).toHaveTextContent('bob ruled: Accept. Green 50 times');
  });

  test('a ruling that lost to another tab shows the standing reason too', async () => {
    mockPost.mockRejectedValue({
      response: {
        status: 409,
        data: { decision: { ruling: { value: 'Refuse', by: 'bob', reason: 'Fix the race, not the clock' } } },
      },
    });
    render(<V2DecisionCard decision={handBackCard} />);
    fireEvent.change(screen.getByLabelText('Your reason (required)'), { target: { value: 'looks fine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Fix the race, not the clock');
    expect(status).not.toHaveTextContent('looks fine');
  });

  test('a withdrawn card answers that it was withdrawn instead of a generic failure', async () => {
    mockPost.mockRejectedValue({ response: { status: 409, data: { code: 'decision_closed' } } });
    render(<V2DecisionCard decision={handBackCard} />);
    fireEvent.change(screen.getByLabelText('Your reason (required)'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refuse' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This card was withdrawn. Nothing to rule.');
  });

  // F735: a ruling refused because someone closed the card names them.
  test('a ruling refused on a card a person closed names them', async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { code: 'decision_closed', decision: { closedBy: { name: 'Alice Chen' } } } },
    });
    render(<V2DecisionCard decision={handBackCard} />);
    fireEvent.change(screen.getByLabelText('Your reason (required)'), { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refuse' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Alice Chen closed this card. Nothing to rule.');
  });

  // F735: closed by a person, by the viewer, or withdrawn; in Chinese too.
  // The server keeps the English sentence where a deleted reply's words were.
  test("a ruling whose reply was deleted says so in the reader's language, and keeps the choice", async () => {
    const gone = 'This message was deleted.';
    const { rerender } = render(<V2DecisionCard decision={{ ...decision, ruling: { value: 'after lunch', byName: 'Ana' } }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Ana ruled: after lunch');
    // An open card takes the change from the next read.
    rerender(<V2DecisionCard decision={{ ...decision, ruling: { value: gone, byName: 'Ana' } }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Ana ruled: This message was deleted.');
    rerender(<V2DecisionCard decision={{ ...decision, ruling: { value: 'Refuse', reason: gone, byName: 'Ana' } }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Ana ruled: Refuse. This message was deleted.');
    await i18n.changeLanguage('zh-CN');
    try {
      rerender(<V2DecisionCard decision={{ ...decision, ruling: { value: 'Refuse', reason: gone, byName: '周屿' } }} />);
      expect(screen.getByRole('status').textContent).toBe('周屿已裁定：Refuse。这条消息已被删除。');
      rerender(<V2DecisionCard decision={{ ...decision, ruling: { value: gone, byName: '周屿' } }} />);
      expect(screen.getByRole('status').textContent).toBe('周屿已裁定：这条消息已被删除。');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  test('a closed card says who closed it, or that it was withdrawn', async () => {
    const closedCard = { ...decision, status: 'closed' as const };
    const { rerender } = render(<V2DecisionCard decision={{ ...closedCard, closedBy: { name: 'Alice Chen' } }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Alice Chen closed this card. Nothing to rule.');
    rerender(<V2DecisionCard decision={{ ...closedCard, closedBy: { name: 'Alice Chen', you: true } }} />);
    expect(screen.getByRole('status')).toHaveTextContent('You closed this card. Nothing to rule.');
    rerender(<V2DecisionCard decision={closedCard} />);
    expect(screen.getByRole('status')).toHaveTextContent('This card was withdrawn. Nothing to rule.');
    await i18n.changeLanguage('zh-CN');
    try {
      rerender(<V2DecisionCard decision={{ ...closedCard, closedBy: { name: 'Alice Chen' } }} />);
      expect(screen.getByRole('status')).toHaveTextContent('Alice Chen 关闭了这张卡片，无需裁定。');
      rerender(<V2DecisionCard decision={{ ...closedCard, closedBy: { name: '陈爱丽' } }} />);
      expect(screen.getByRole('status')).toHaveTextContent('陈爱丽关闭了这张卡片，无需裁定。');
      rerender(<V2DecisionCard decision={{ ...closedCard, closedBy: { you: true } }} />);
      expect(screen.getByRole('status')).toHaveTextContent('你关闭了这张卡片，无需裁定。');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  // F709: a read-only card names who it waits on in the reader's language.
  // With nobody named it says only that nobody has decided: the reader may be
  // able to rule it, so it never says someone else is on it.
  test('a read-only card says who it waits on, in Chinese too, and offers no choice', async () => {
    const readOnly = { ...handBackCard, readOnly: true, waitingOn: ['Bea Ruiz', 'Dan'] };
    const { unmount } = render(<V2DecisionCard decision={readOnly} />);
    expect(screen.getByTestId('decision-card-waiting')).toHaveTextContent('Waiting on Bea Ruiz and Dan to decide.');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    unmount();
    await i18n.changeLanguage('zh-CN');
    try {
      const { unmount: unmountZh } = render(<V2DecisionCard decision={readOnly} />);
      expect(screen.getByTestId('decision-card-waiting')).toHaveTextContent('等待 Bea Ruiz和Dan 裁定。');
      unmountZh();
      render(<V2DecisionCard decision={{ ...readOnly, waitingOn: [] }} />);
      expect(screen.getByTestId('decision-card-waiting')).toHaveTextContent('还没有人裁定。');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  // F723: the zh ruled line formats its name, and i18next prints a formatted
  // placeholder raw when its value is undefined. A ruling with no name reads
  // without one, never as template text.
  test('in Chinese, a ruling with no name reads without one, not as a placeholder', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      const { unmount } = render(<V2DecisionCard decision={{ ...handBackCard, ruling: { value: 'Accept' } }} />);
      expect(screen.getByText(/已裁定/).textContent).toMatch(/^已裁定：Accept$/);
      expect(document.body.textContent).not.toContain('{{');
      unmount();
      // The line with a reason is a template of its own.
      const { unmount: unmountReason } = render(
        <V2DecisionCard decision={{ ...handBackCard, ruling: { value: 'Accept', reason: '可以' } }} />,
      );
      expect(screen.getByText(/已裁定/).textContent).toMatch(/^已裁定：Accept。可以$/);
      expect(document.body.textContent).not.toContain('{{');
      unmountReason();
      render(<V2DecisionCard decision={{ ...handBackCard, ruling: { value: 'Accept', byName: '周屿', reason: '可以' } }} />);
      expect(screen.getByText(/已裁定/).textContent).toMatch(/^周屿已裁定：Accept。可以$/);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  // F711: a card the server already closed, read back from history, opens closed.
  test('a card the server closed opens closed, with nothing to rule', () => {
    const { unmount } = render(<V2DecisionCard decision={{ ...decision, status: 'closed' as const }} />);
    expect(screen.getByRole('status')).toHaveTextContent('This card was withdrawn. Nothing to rule.');
    expect(screen.queryByRole('button', { name: 'Ship the rebuilt workspace' })).not.toBeInTheDocument();
    unmount();
    // An open card that the next read finds closed turns closed in place.
    const { rerender } = render(<V2DecisionCard decision={{ ...decision, id: 'decision-2', status: 'pending' as const }} />);
    expect(screen.getByRole('button', { name: 'Ship the rebuilt workspace' })).toBeInTheDocument();
    rerender(<V2DecisionCard decision={{ ...decision, id: 'decision-2', status: 'closed' as const }} />);
    expect(screen.getByRole('status')).toHaveTextContent('This card was withdrawn. Nothing to rule.');
    expect(screen.queryByRole('button', { name: 'Ship the rebuilt workspace' })).not.toBeInTheDocument();
  });

  test('the owner fallback is labelled as such', () => {
    render(<V2DecisionCard decision={{
      ...handBackCard,
      handBack: { ...handBackCard.handBack, asked: { text: 'Do it', provenance: 'owner' as const, requesterName: 'alice' } },
    }} />);
    expect(screen.getByText("Requester: alice, the agent's owner. No source message.")).toBeInTheDocument();
  });

  // F687: a hand-back's history, chained by supersedes, and the names on it.
  const ruling = (verdict: 'Accept' | 'Refuse', reason: string, byUserId = 'bea') => ({
    verdict, reason, byUserId, at: '2026-12-01T10:00:00.000Z',
  });
  const attempt = (id: string, extra: Record<string, unknown>) => ({
    id, status: 'plan_sent', supersedes: null, createdAt: '2026-12-01T09:00:00.000Z',
    authorAgentUserId: 'agent-claude', agentName: 'claude-code', ownerInstalledBy: 'alice', ownerUserId: null,
    reviewerUserId: 'bea', asked: { text: 'Fix the flaky login test', provenance: 'message', requesterUserId: 'carl' },
    plan: { text: 'Pin the clock.' }, planRuling: null, handbackRuling: null, withdrawnBy: null, handedBackAt: null,
    ...extra,
  });
  const names = {
    'agent-claude': 'Scribe', alice: 'Alice Wu', bea: 'Bea', carl: 'Carl',
  };
  const first = attempt('hb-1', {
    status: 'refused', planRuling: ruling('Accept', 'Pinning the clock is fine'),
    handedBackAt: '2026-12-01T11:00:00.000Z', handbackRuling: ruling('Refuse', 'Fix the race, not the clock'),
  });
  const second = attempt('hb-2', {
    status: 'accepted', supersedes: 'hb-1', createdAt: '2026-12-01T12:00:00.000Z',
    planRuling: ruling('Accept', 'The race is the cause'),
    handedBackAt: '2026-12-01T13:00:00.000Z', handbackRuling: ruling('Accept', 'Green 50 times'),
  });
  const byId = new Map([[first.id, first], [second.id, second]]);

  test('toHandBackView chains attempts by supersedes and names every step', () => {
    const view = toHandBackView(second, {}, 'result', { byId, names });
    expect(view).toMatchObject({ agentName: 'Scribe', ownerName: 'Alice Wu', reviewerName: 'Bea', isRedo: true });
    expect(view.asked.requesterName).toBe('Carl');
    expect(view.history?.map((item) => item.id)).toEqual(['hb-1', 'hb-2']);
    expect(view.history?.[1].current).toBe(true);
    expect(view.history?.[0].steps).toEqual([
      { kind: 'asked', name: 'Carl' },
      { kind: 'planAccepted', name: 'Bea', reason: 'Pinning the clock is fine' },
      { kind: 'handedBack', name: 'Scribe' },
      { kind: 'refused', name: 'Bea', reason: 'Fix the race, not the clock' },
    ]);
    expect(view.history?.[1].steps.map((step) => step.kind)).toEqual(['asked', 'planAccepted', 'handedBack', 'accepted']);
    // The older card sees the later redo too.
    expect(toHandBackView(first, {}, 'result', { byId, names }).history?.map((item) => item.id)).toEqual(['hb-1', 'hb-2']);
  });

  test('a fork (two redos of one refused attempt) keeps both branches and their reasons', () => {
    const left = attempt('hb-2a', {
      status: 'plan_refused', supersedes: 'hb-1', createdAt: '2026-12-01T12:00:00.000Z',
      planRuling: ruling('Refuse', 'Still pins the clock'),
    });
    const right = attempt('hb-2b', {
      status: 'plan_sent', supersedes: 'hb-1', createdAt: '2026-12-01T12:30:00.000Z',
    });
    const forked = new Map([[first.id, first], [left.id, left], [right.id, right]]);
    const fromFirst = toHandBackView(first, {}, 'result', { byId: forked, names });
    expect(fromFirst.history?.map((item) => item.id)).toEqual(['hb-1', 'hb-2a', 'hb-2b']);
    expect(fromFirst.history?.[1].steps).toContainEqual({ kind: 'planRefused', name: 'Bea', reason: 'Still pins the clock' });
    // Asked from one branch, the other branch still shows.
    expect(toHandBackView(right, {}, 'plan', { byId: forked, names }).history?.map((item) => item.id))
      .toEqual(['hb-1', 'hb-2a', 'hb-2b']);
  });

  // F708: the chain sets the order, not the timestamps. A redo stamped before
  // its original (clock skew, a backdated row) still reads as the redo.
  test('a redo stamped older than its original still comes after it, and reads as the redo', () => {
    const backdated = attempt('hb-2', { ...second, createdAt: '2026-11-30T09:00:00.000Z' });
    const skewed = new Map([[first.id, first], [backdated.id, backdated]]);
    expect(toHandBackView(backdated, {}, 'result', { byId: skewed, names }).history?.map((item) => item.id))
      .toEqual(['hb-1', 'hb-2']);
    const view = toHandBackView(backdated, {}, 'result', { byId: skewed, names });
    render(<V2DecisionCard decision={{ ...handBackCard, handBack: { ...handBackCard.handBack, ...view } }} />);
    const history = screen.getByTestId('handback-history');
    expect(within(history.querySelector('[data-attempt="hb-1"]') as HTMLElement).getByText('Attempt 1')).toBeInTheDocument();
    expect(within(history.querySelector('[data-attempt="hb-2"]') as HTMLElement).getByText(/Redo, attempt 2/)).toBeInTheDocument();
  });

  test('a fork orders by time once each attempt follows the one it redoes', () => {
    const left = attempt('hb-2a', { supersedes: 'hb-1', createdAt: '2026-12-01T12:00:00.000Z' });
    const right = attempt('hb-2b', { supersedes: 'hb-1', createdAt: '2026-12-01T12:30:00.000Z' });
    // A redo of the left branch, made before the right branch began.
    const leftRedo = attempt('hb-3', { supersedes: 'hb-2a', createdAt: '2026-12-01T12:15:00.000Z' });
    // A redo of the right branch, stamped before its parent.
    const rightRedo = attempt('hb-4', { supersedes: 'hb-2b', createdAt: '2026-12-01T12:20:00.000Z' });
    const forked = new Map([first, left, right, leftRedo, rightRedo].map((item) => [item.id, item]));
    expect(toHandBackView(first, {}, 'result', { byId: forked, names }).history?.map((item) => item.id))
      .toEqual(['hb-1', 'hb-2a', 'hb-3', 'hb-2b', 'hb-4']);
  });

  // Equal or missing times fall back to the id, so the order never depends on
  // which sibling the walk met first. Inserted hb-b before hb-a on purpose.
  test.each([
    ['equal times', '2026-12-01T12:00:00.000Z'],
    ['no times', undefined],
  ])('siblings with %s order by id, whichever the walk meets first', (_label, createdAt) => {
    const later = attempt('hb-b', { supersedes: 'hb-1', createdAt });
    const earlier = attempt('hb-a', { supersedes: 'hb-1', createdAt });
    const tied = new Map([first, later, earlier].map((item) => [item.id, item]));
    expect(toHandBackView(first, {}, 'result', { byId: tied, names }).history?.map((item) => item.id))
      .toEqual(['hb-1', 'hb-a', 'hb-b']);
  });

  test('a supersedes cycle still lists every attempt, once, by time', () => {
    const a = attempt('hb-a', { supersedes: 'hb-b', createdAt: '2026-12-01T10:00:00.000Z' });
    const b = attempt('hb-b', { supersedes: 'hb-a', createdAt: '2026-12-01T11:00:00.000Z' });
    const looped = new Map([[a.id, a], [b.id, b]]);
    expect(toHandBackView(a, {}, 'plan', { byId: looped, names }).history?.map((item) => item.id)).toEqual(['hb-a', 'hb-b']);
    // Asked from the later one, which the walk finds first: still by time.
    expect(toHandBackView(b, {}, 'plan', { byId: looped, names }).history?.map((item) => item.id)).toEqual(['hb-a', 'hb-b']);
  });

  // Equal times sort the descendant's redo first by id; it still waits for
  // the attempt it redoes once the cycle is broken.
  test('attempts that descend from a cycle still follow the attempt they redo', () => {
    const at = '2026-12-01T10:00:00.000Z';
    const cycleA = attempt('cycle-a', { supersedes: 'cycle-b', createdAt: at });
    const cycleB = attempt('cycle-b', { supersedes: 'cycle-a', createdAt: at });
    const parent = attempt('z-parent', { supersedes: 'cycle-a', createdAt: at });
    const child = attempt('a-child', { supersedes: 'z-parent', createdAt: at });
    const looped = new Map([cycleA, cycleB, parent, child].map((item) => [item.id, item]));
    const order = ['cycle-a', 'cycle-b', 'z-parent', 'a-child'];
    expect(toHandBackView(child, {}, 'plan', { byId: looped, names }).history?.map((item) => item.id)).toEqual(order);
    expect(toHandBackView(cycleB, {}, 'plan', { byId: looped, names }).history?.map((item) => item.id)).toEqual(order);
  });

  test('an attempt that names itself as the one it redoes still comes before its own redo', () => {
    const self = attempt('hb-s', { supersedes: 'hb-s', createdAt: '2026-12-01T10:00:00.000Z' });
    const redo = attempt('hb-r', { supersedes: 'hb-s', createdAt: '2026-12-01T09:00:00.000Z' });
    const odd = new Map([[self.id, self], [redo.id, redo]]);
    expect(toHandBackView(redo, {}, 'plan', { byId: odd, names }).history?.map((item) => item.id)).toEqual(['hb-s', 'hb-r']);
  });

  test('an attempt whose original is not loaded starts the chain, and its redo follows it', () => {
    const orphan = attempt('hb-m', { supersedes: 'hb-gone', createdAt: '2026-12-01T10:00:00.000Z' });
    const redo = attempt('hb-n', { supersedes: 'hb-m', createdAt: '2026-12-01T09:00:00.000Z' });
    const partial = new Map([[orphan.id, orphan], [redo.id, redo]]);
    expect(toHandBackView(redo, {}, 'plan', { byId: partial, names }).history?.map((item) => item.id)).toEqual(['hb-m', 'hb-n']);
  });

  test('a waiting or withdrawn attempt says who it waits on or who withdrew it', () => {
    const waiting = toHandBackView(attempt('hb-3', {}), {}, 'plan', { byId: new Map(), names });
    expect(waiting.history?.[0].steps).toEqual([{ kind: 'asked', name: 'Carl' }, { kind: 'planSent', name: 'Bea' }]);
    const withdrawn = toHandBackView(attempt('hb-4', {
      status: 'withdrawn', withdrawnBy: { kind: 'owner', userId: 'alice', reason: 'Wrong reviewer' },
    }), {}, 'plan', { byId: new Map(), names });
    expect(withdrawn.history?.[0].steps).toEqual([
      { kind: 'asked', name: 'Carl' },
      { kind: 'withdrawn', name: 'Alice Wu', reason: 'Wrong reviewer' },
    ]);
    expect(withdrawn.isRedo).toBe(false);
  });

  // The card settles from the choose response at once; its history used to
  // wait for the next poll and kept saying "Waiting on Bea" until then.
  const stepTexts = (history: HTMLElement, attemptId: string) => within(
    history.querySelector(`[data-attempt="${attemptId}"]`) as HTMLElement,
  ).getAllByRole('listitem').map((item) => item.textContent);

  test('the history shows the ruling from the same response the card settles from, before any poll', async () => {
    // The ruler's name differs from the reviewer's, so the step shows whose it is.
    mockPost.mockResolvedValue({ decision: { ruling: { value: 'Accept', by: 'bea', byName: 'Bea Ruiz', reason: 'Green 50 times' } } });
    const waiting = toHandBackView(attempt('hb-11', {
      status: 'handed_back', planRuling: ruling('Accept', 'Fine'), handedBackAt: '2026-12-01T11:00:00.000Z',
    }), {}, 'result', { byId: new Map(), names });
    render(<V2DecisionCard decision={{ ...handBackCard, handBack: { ...handBackCard.handBack, ...waiting } }} />);
    const history = screen.getByTestId('handback-history');
    expect(stepTexts(history, 'hb-11')).toContain('Waiting on Bea');
    fireEvent.change(screen.getByLabelText('Your reason (required)'), { target: { value: 'Green 50 times' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Bea Ruiz ruled: Accept. Green 50 times');
    expect(stepTexts(history, 'hb-11')).toEqual([
      'Asked by Carl', 'Plan accepted by Bea \u201cFine\u201d', 'Handed back by Scribe', 'Accepted by Bea Ruiz \u201cGreen 50 times\u201d',
    ]);
  });

  test('the added step names the ruler, then the reviewer, then the handle', () => {
    const sent = toHandBackView(attempt('hb-17', {}), {}, 'plan', { byId: new Map(), names }).history || [];
    const namedBy = (ruling: { value: string; by?: string; byName?: string }, reviewerName?: string) => (
      withCardRuling(sent, 'plan', ruling, reviewerName)[0].steps.slice(-1)[0].name
    );
    expect(namedBy({ value: 'Accept', by: 'bea', byName: 'Bea Ruiz' }, 'Bea')).toBe('Bea Ruiz');
    expect(namedBy({ value: 'Accept', by: 'bea' }, 'Bea')).toBe('Bea');
    expect(namedBy({ value: 'Accept', by: 'bea' })).toBe('bea');
  });

  test('a ruled plan drops its sent step only when nothing follows it; a ruling the poll shows is not added twice', () => {
    const sent = toHandBackView(attempt('hb-12', {}), {}, 'plan', { byId: new Map(), names });
    expect(withCardRuling(sent.history || [], 'plan', { value: 'Refuse', byName: 'Bea', reason: 'Too broad' }, 'Bea')[0].steps)
      .toEqual([{ kind: 'asked', name: 'Carl' }, { kind: 'planRefused', name: 'Bea', reason: 'Too broad' }]);
    // The poll catches up: the record's own ruling stands, nothing doubles.
    const polled = toHandBackView(attempt('hb-12', { status: 'plan_refused', planRuling: ruling('Refuse', 'Too broad') }),
      {}, 'plan', { byId: new Map(), names });
    const settled = withCardRuling(polled.history || [], 'plan', { value: 'Refuse', byName: 'Bea', reason: 'Too broad' }, 'Bea');
    expect(settled).toEqual(polled.history);
    expect(settled[0].steps).toEqual(withCardRuling(sent.history || [], 'plan', {
      value: 'Refuse', byName: 'Bea', reason: 'Too broad',
    }, 'Bea')[0].steps);
    // A sent step with a later step after it (a wait that was noted) stays.
    const noted = [{ id: 'hb-13', current: true, steps: [
      { kind: 'asked' as const, name: 'Carl' }, { kind: 'planSent' as const, name: 'Bea' },
      { kind: 'handedBack' as const, name: 'Scribe' },
    ] }];
    expect(withCardRuling(noted, 'plan', { value: 'Accept', byName: 'Bea' }, 'Bea')[0].steps.map((step) => step.kind))
      .toEqual(['asked', 'planSent', 'handedBack', 'planAccepted']);
    // A result's waiting step goes on a refusal too, with the reason.
    const waiting = toHandBackView(attempt('hb-16', {
      status: 'handed_back', planRuling: ruling('Accept', 'Fine'), handedBackAt: '2026-12-01T11:00:00.000Z',
    }), {}, 'result', { byId: new Map(), names });
    expect(withCardRuling(waiting.history || [], 'result', { value: 'Refuse', byName: 'Bea', reason: 'Still flaky' }, 'Bea')[0]
      .steps.slice(-2)).toEqual([{ kind: 'handedBack', name: 'Scribe' }, { kind: 'refused', name: 'Bea', reason: 'Still flaky' }]);
  });

  test('a ruling that lost to another tab puts the standing ruling in the history', async () => {
    mockPost.mockRejectedValue({ response: { status: 409, data: { decision: { ruling: {
      value: 'Refuse', by: 'bea', byName: 'Bea', reason: 'Already refused',
    } } } } });
    const waiting = toHandBackView(attempt('hb-17', {
      status: 'handed_back', planRuling: ruling('Accept', 'Fine'), handedBackAt: '2026-12-01T11:00:00.000Z',
    }), {}, 'result', { byId: new Map(), names });
    render(<V2DecisionCard decision={{ ...handBackCard, handBack: { ...handBackCard.handBack, ...waiting } }} />);
    fireEvent.change(screen.getByLabelText('Your reason (required)'), { target: { value: 'Looks good' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Bea ruled: Refuse. Already refused');
    const steps = stepTexts(screen.getByTestId('handback-history'), 'hb-17');
    expect(steps).not.toContain('Waiting on Bea');
    expect(steps[steps.length - 1]).toBe('Refused by Bea \u201cAlready refused\u201d');
  });

  test('only the current attempt takes the ruling, and a value that is neither Accept nor Refuse changes nothing', () => {
    const view0 = (redo: ReturnType<typeof attempt>) => toHandBackView(
      redo, {}, 'result', { byId: new Map([[first.id, first], [redo.id, redo]]), names },
    );
    const redo = attempt('hb-14', { status: 'handed_back', supersedes: 'hb-1', createdAt: '2026-12-01T12:00:00.000Z',
      planRuling: ruling('Accept', 'Ok'), handedBackAt: '2026-12-01T13:00:00.000Z' });
    expect(view0(redo).history?.map((item) => item.id)).toEqual(['hb-1', 'hb-14']);
    const view = view0(redo);
    const ruled = withCardRuling(view.history || [], 'result', { value: 'accept', by: 'bea' }, 'Bea');
    expect(ruled[0]).toBe(view.history?.[0]);
    expect(ruled[1].steps.map((step) => step.kind)).toEqual(['asked', 'planAccepted', 'handedBack', 'accepted']);
    // No display name on the ruling: the reviewer's name, never the handle.
    expect(ruled[1].steps[3]).toEqual({ kind: 'accepted', name: 'Bea' });
    expect(withCardRuling(view.history || [], 'result', { value: 'Accept', by: 'bea' })[1].steps[3])
      .toEqual({ kind: 'accepted', name: 'bea' });
    expect(withCardRuling(view.history || [], 'result', { value: 'Ship it anyway' }, 'Bea')).toBe(view.history);
    expect(withCardRuling(view.history || [], 'result', null, 'Bea')).toBe(view.history);
    // A withdrawn attempt takes no ruling.
    const gone = toHandBackView(attempt('hb-15', { status: 'withdrawn', withdrawnBy: { kind: 'agent' } }),
      {}, 'plan', { byId: new Map(), names });
    expect(withCardRuling(gone.history || [], 'plan', { value: 'Accept' }, 'Bea')).toBe(gone.history);
  });

  // ADR-037 §3 overdue cards: the stage that waited past the overdue time, and who was told.
  test('an overdue stage sits where it happened: after the wait it ended, before the ruling that came later', () => {
    const waiting = toHandBackView(attempt('hb-6', {
      planOverdueAt: '2026-12-03T09:05:00.000Z', planOverdueTold: ['carl', 'bea'],
    }), {}, 'plan', { byId: new Map(), names });
    expect(waiting.history?.[0].steps).toEqual([
      { kind: 'asked', name: 'Carl' },
      { kind: 'planSent', name: 'Bea' },
      {
        kind: 'overdue', name: 'Bea', waited: { unit: 'days', count: 2 }, told: { reviewer: 'Bea', requester: 'Carl' },
      },
    ]);
    const ruledLate = toHandBackView(attempt('hb-7', {
      status: 'handed_back', planRuling: ruling('Accept', 'Fine'), planOverdueAt: '2026-12-01T15:00:00.000Z',
      planOverdueTold: ['carl'], handedBackAt: '2026-12-02T09:00:00.000Z',
      handbackOverdueAt: '2026-12-04T09:00:00.000Z', handbackOverdueTold: [],
    }), {}, 'result', { byId: new Map(), names });
    expect(ruledLate.history?.[0].steps).toEqual([
      { kind: 'asked', name: 'Carl' },
      { kind: 'planSent', name: 'Bea' },
      {
        kind: 'overdue', name: 'Bea', waited: { unit: 'hours', count: 6 }, told: { requester: 'Carl' },
      },
      { kind: 'planAccepted', name: 'Bea', reason: 'Fine' },
      { kind: 'handedBack', name: 'Scribe' },
      { kind: 'waiting', name: 'Bea' },
      {
        kind: 'overdue', name: 'Bea', waited: { unit: 'days', count: 2 }, told: {},
      },
    ]);
  });

  test('a told person with no readable name shows as ?, never a raw id', () => {
    const view = toHandBackView(attempt('hb-10', {
      reviewerUserId: 'dee', planOverdueAt: '2026-12-03T09:00:00.000Z', planOverdueTold: ['dee'],
    }), {}, 'plan', { byId: new Map(), names });
    const overdue = view.history?.[0].steps.find((step) => step.kind === 'overdue');
    expect(overdue?.told).toEqual({ reviewer: '?' });
  });

  test('the history says how long the card waited and who was told', () => {
    const view = toHandBackView(attempt('hb-8', {
      status: 'handed_back', planRuling: ruling('Accept', 'Fine'), planOverdueAt: '2026-12-01T10:00:00.000Z',
      planOverdueTold: ['carl'], handedBackAt: '2026-12-02T09:00:00.000Z',
      handbackOverdueAt: '2026-12-04T10:00:00.000Z', handbackOverdueTold: ['bea', 'carl'],
    }), {}, 'result', { byId: new Map(), names });
    render(<V2DecisionCard decision={{ ...handBackCard, handBack: view }} />);
    const overdue = within(screen.getByTestId('handback-history')).getAllByRole('listitem')
      .filter((item) => item.dataset.step === 'overdue');
    expect(overdue.map((item) => item.textContent)).toEqual([
      'No ruling after 1 hour · told Carl',
      'No ruling after 2 days · told Bea and Carl',
    ]);
    const nobody = toHandBackView(attempt('hb-9', {
      planOverdueAt: '2026-12-01T15:00:00.000Z', planOverdueTold: [],
    }), {}, 'plan', { byId: new Map(), names });
    render(<V2DecisionCard decision={{ ...handBackCard, id: 'decision-9', handBack: nobody }} />);
    const lone = screen.getAllByTestId('handback-history')[1];
    expect(within(lone).getAllByRole('listitem').find((item) => item.dataset.step === 'overdue'))
      .toHaveTextContent('No ruling after 6 hours · nobody left in the pod to tell');
  });

  test('a hand-back card names the agent and its owner, and marks a redo', () => {
    const view = toHandBackView(second, {}, 'result', { byId, names });
    render(<V2DecisionCard decision={{ ...handBackCard, handBack: view }} />);
    expect(screen.getByText('Scribe for Alice Wu')).toBeInTheDocument();
    expect(screen.getByText('Redo of an earlier attempt')).toBeInTheDocument();
  });

  test('the history view lists each attempt with the reviewer and the reason', () => {
    const view = toHandBackView(second, {}, 'result', { byId, names });
    render(<V2DecisionCard decision={{ ...handBackCard, handBack: view }} />);
    const history = screen.getByTestId('handback-history');
    // Two attempts: open from the start, so the chain is visible.
    expect(history).toHaveAttribute('open');
    expect(within(history).getByText('History · 2 attempts')).toBeInTheDocument();
    expect(within(history).getByText('Asked by Carl, reviewed by Bea.')).toBeInTheDocument();
    const attempts = within(history).getAllByRole('listitem').filter((item) => item.dataset.attempt);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toHaveTextContent('Attempt 1');
    expect(attempts[0]).toHaveTextContent('Refused by Bea');
    expect(attempts[0]).toHaveTextContent('“Fix the race, not the clock”');
    expect(attempts[1]).toHaveTextContent('Redo');
    expect(attempts[1]).toHaveTextContent('This card');
    expect(attempts[1]).toHaveTextContent('Accepted by Bea');
  });

  test('the agent label never falls back to the runtime name', () => {
    const lone = attempt('hb-6', {});
    // No user row for the agent: no label rather than "claude-code".
    expect(toHandBackView(lone, {}, 'plan', { byId: new Map(), names: {} }).agentName).toBeUndefined();
    // A named instance is the next best label.
    expect(toHandBackView({ ...lone, instanceId: 'scout' }, {}, 'plan', { byId: new Map(), names: {} }).agentName).toBe('scout');
    expect(toHandBackView({ ...lone, instanceId: 'default' }, {}, 'plan', { byId: new Map(), names: {} }).agentName).toBeUndefined();
  });

  test('a redo that arrives later opens a folded history, unless the reader closed it', () => {
    const alone = toHandBackView(first, {}, 'result', { byId: new Map([[first.id, first]]), names });
    const chained = toHandBackView(first, {}, 'result', { byId, names });
    const { rerender, unmount } = render(<V2DecisionCard decision={{ ...handBackCard, handBack: alone }} />);
    expect(screen.getByTestId('handback-history')).not.toHaveAttribute('open');
    rerender(<V2DecisionCard decision={{ ...handBackCard, handBack: chained }} />);
    expect(screen.getByTestId('handback-history')).toHaveAttribute('open');
    unmount();

    const second = render(<V2DecisionCard decision={{ ...handBackCard, handBack: alone }} />);
    const history = screen.getByTestId('handback-history') as HTMLDetailsElement;
    // The reader opens it and closes it again: their choice holds when the redo arrives.
    history.open = true;
    fireEvent(history, new Event('toggle'));
    history.open = false;
    fireEvent(history, new Event('toggle'));
    second.rerender(<V2DecisionCard decision={{ ...handBackCard, handBack: chained }} />);
    expect(screen.getByTestId('handback-history')).not.toHaveAttribute('open');
    expect(screen.getByText('History · 2 attempts')).toBeInTheDocument();
  });

  test('a history the reader closed stays closed when the ruling and then a redo arrive', () => {
    const view = toHandBackView(second, {}, 'result', { byId, names });
    const { rerender } = render(<V2DecisionCard decision={{ ...handBackCard, handBack: view }} />);
    const history = screen.getByTestId('handback-history') as HTMLDetailsElement;
    expect(history).toHaveAttribute('open');
    history.open = false;
    fireEvent(history, new Event('toggle'));
    rerender(<V2DecisionCard decision={{
      ...handBackCard, handBack: view, ruling: { value: 'Accept', reason: 'Green 50 times', by: 'bea', byName: 'Bea' },
    }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Bea ruled: Accept. Green 50 times');
    // The same element: a ruling never remounts the history.
    expect(screen.getByTestId('handback-history')).toBe(history);
    expect(history).not.toHaveAttribute('open');
    const third = attempt('hb-3', { supersedes: 'hb-2', createdAt: '2026-12-01T15:00:00.000Z' });
    const grown = toHandBackView(second, {}, 'result', { byId: new Map([...byId, [third.id, third]]), names });
    rerender(<V2DecisionCard decision={{
      ...handBackCard, handBack: grown, ruling: { value: 'Accept', reason: 'Green 50 times', by: 'bea', byName: 'Bea' },
    }} />);
    expect(screen.getByText('History · 3 attempts')).toBeInTheDocument();
    expect(screen.getByTestId('handback-history')).not.toHaveAttribute('open');
  });

  test('a single attempt keeps its history folded', () => {
    const view = toHandBackView(attempt('hb-5', {}), {}, 'plan', { byId: new Map(), names });
    render(<V2DecisionCard decision={{ ...handBackCard, handBack: view }} />);
    expect(screen.getByTestId('handback-history')).not.toHaveAttribute('open');
    expect(screen.getByText('History · 1 attempt')).toBeInTheDocument();
    expect(screen.queryByText('Redo of an earlier attempt')).not.toBeInTheDocument();
  });

  test('a ruled hand-back card keeps its record and shows the ruling with its reason', () => {
    const view = toHandBackView(first, {}, 'result', { byId, names });
    render(<V2DecisionCard decision={{
      ...handBackCard,
      handBack: view,
      ruling: { value: 'Refuse', reason: 'Fix the race, not the clock', by: 'bea', byName: 'Bea' },
    }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Bea ruled: Refuse. Fix the race, not the clock');
    expect(screen.getByText('Fix the flaky login test')).toBeInTheDocument();
    expect(screen.getByText('Pin the clock.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rule:/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Your reason (required)')).not.toBeInTheDocument();
  });
  // F729: each part of a hand-back shows once, a changed message reads as a
  // quote of it and opens it, and Next reads the agent's label.
  describe('the hand-back card shows the work once (F729)', () => {
    const resultCard = {
      ...handBackCard,
      detail: 'Changed:\n- message: 41 (the summary)\n\nChecked:\n- login spec: ran it 50 times',
      handBack: {
        ...handBackCard.handBack,
        changed: [{ kind: 'message', ref: '41', note: 'the summary' }],
      },
    };

    test('the server\'s plain-text copy of the record is not shown beside the record', () => {
      const { unmount } = render(<V2DecisionCard decision={resultCard} />);
      expect(screen.queryByText(/Changed:\s*- message/)).not.toBeInTheDocument();
      expect(screen.getByText('login spec: ran it 50 times')).toBeInTheDocument();
      unmount();
      // Without the record (its read failed), the copy is all there is.
      const { handBack: _record, ...unloaded } = resultCard;
      render(<V2DecisionCard decision={unloaded} />);
      expect(screen.getByText(/Changed:\s*- message: 41/)).toBeInTheDocument();
    });

    test('a changed message the thread has loaded shows who wrote it and how it starts, and opens it', () => {
      const onOpenMessage = jest.fn();
      const messagePreview = jest.fn((id) => (id === '41' ? { author: 'Alice Wu', text: 'Here is the summary of the fix' } : null));
      render(<V2DecisionCard decision={resultCard} messageLinks={{ messagePreview, onOpenMessage }} />);
      const quote = screen.getByRole('link', { name: /Alice Wu.*Here is the summary of the fix/ });
      expect(quote).toHaveClass('v2-msg__quote');
      expect(screen.getByText('the summary')).toBeInTheDocument();
      expect(screen.queryByText(/message: 41/)).not.toBeInTheDocument();
      fireEvent.click(quote);
      expect(onOpenMessage).toHaveBeenLastCalledWith('41');
      fireEvent.keyDown(quote, { key: 'Enter' });
      expect(onOpenMessage).toHaveBeenCalledTimes(2);
    });

    test('a changed message the thread hasn\'t loaded still opens, and other refs stay as written', () => {
      const onOpenMessage = jest.fn();
      const decisionWithRefs = {
        ...resultCard,
        handBack: {
          ...resultCard.handBack,
          changed: [
            { kind: 'message', ref: '#message-77' },
            { kind: 'message', ref: 'the summary I posted' },
            { kind: 'message', ref: 'standup-notes' },
            { kind: 'file', ref: 'src/login.ts' },
          ],
        },
      };
      render(<V2DecisionCard decision={decisionWithRefs} messageLinks={{ messagePreview: () => null, onOpenMessage }} />);
      fireEvent.click(screen.getByRole('link', { name: 'Open the message' }));
      expect(onOpenMessage).toHaveBeenCalledWith('77');
      expect(screen.getByText('message: the summary I posted')).toBeInTheDocument();
      // A slug is the agent's words, not an id: it stays as written.
      expect(screen.getByText('message: standup-notes')).toBeInTheDocument();
      expect(screen.getAllByRole('link')).toHaveLength(1);
      expect(screen.getByText('file: src/login.ts')).toBeInTheDocument();
    });

    test('outside a thread (Activity) a changed message stays a plain line', () => {
      render(<V2DecisionCard decision={resultCard} />);
      expect(screen.getByText('message: 41 (the summary)')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /Open the message/ })).not.toBeInTheDocument();
    });

    test('in Chinese, an unloaded message reads 查看这条消息', async () => {
      await i18n.changeLanguage('zh-CN');
      try {
        render(<V2DecisionCard decision={resultCard} messageLinks={{ messagePreview: () => null, onOpenMessage: jest.fn() }} />);
        expect(screen.getByRole('link', { name: '查看这条消息' })).toBeInTheDocument();
      } finally {
        await i18n.changeLanguage('en');
      }
    });

    test('changedMessageId takes a message id, bare or as an anchor, and nothing else', () => {
      expect(changedMessageId('135324')).toBe('135324');
      expect(changedMessageId(' #message-41 ')).toBe('41');
      expect(changedMessageId('message-41')).toBe('41');
      expect(changedMessageId('64b7f0c2e4b0a1d2c3e4f5a6')).toBe('64b7f0c2e4b0a1d2c3e4f5a6');
      // An ObjectId in capitals comes back lowercase, as the transcript keys it.
      expect(changedMessageId('#message-64B7F0C2E4B0A1D2C3E4F5A6')).toBe('64b7f0c2e4b0a1d2c3e4f5a6');
      // Words and slugs an agent might write are not ids.
      expect(changedMessageId('summary')).toBeNull();
      expect(changedMessageId('standup-notes')).toBeNull();
      expect(changedMessageId('message-standup')).toBeNull();
      expect(changedMessageId('64b7f0c2e4b0a1d2c3e4f5')).toBeNull();
      expect(changedMessageId('https://commonly.me/v2/pods/p#message-41')).toBeNull();
      expect(changedMessageId('the summary I posted')).toBeNull();
      expect(changedMessageId('')).toBeNull();
    });

    test('Next reads the agent\'s label, and the name it was handed to only without one', () => {
      const handed = attempt('hb-3', {
        status: 'handed_back', handedBackAt: '2026-12-01T13:00:00.000Z',
        next: { agentUserId: 'agent-codex', agentName: 'codex', instanceId: 'default' },
      });
      const withLabel = toHandBackView(handed, {}, 'result', { byId: new Map([[handed.id, handed]]), names: { ...names, 'agent-codex': 'Reviewer' } });
      expect(withLabel.nextAgent).toBe('Reviewer');
      const withoutLabel = toHandBackView(handed, {}, 'result', { byId: new Map([[handed.id, handed]]), names });
      expect(withoutLabel.nextAgent).toBe('codex');
      // A username in `people` never outranks the install name.
      const withHandle = toHandBackView(handed, { 'agent-codex': 'codex-bot' }, 'result', { byId: new Map([[handed.id, handed]]), names });
      expect(withHandle.nextAgent).toBe('codex');
    });
  });
});

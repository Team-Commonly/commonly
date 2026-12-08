// @ts-nocheck
// F729: a hand-back card's changed message, through V2MessageRow's own lookup.
// The card's tests stub the preview. These give the row a real message lookup,
// so the author's label order, the 240-character cut and the fallback when the
// message isn't on the page are the row's own.
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2MessageRow from '../components/V2MessageRow';

jest.mock('../components/V2Avatar', () => {
  const MockAvatar = () => <span data-testid="avatar" />;
  MockAvatar.displayName = 'MockAvatar';
  return MockAvatar;
});
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { _id: 'u1', username: 'me' }, token: 't' }),
}));
jest.mock('../hooks/useV2Api', () => ({ useV2Api: () => ({ get: jest.fn(), post: jest.fn() }) }));

const cardMessage = {
  id: '42',
  pod_id: 'p1',
  user_id: 'agent-1',
  content: 'Result for review: fix the flaky login test',
  message_type: 'text',
  created_at: '2026-12-07T00:00:00Z',
  user: { username: 'claude-bot', isBot: true },
};

const decisionFor = (ref) => ({
  id: 'decision-hb',
  title: 'Result: fix the flaky login test',
  actorName: 'claude',
  options: [{ label: 'Accept' }, { label: 'Refuse' }],
  allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
  handBack: {
    status: 'handed_back',
    stage: 'result',
    asked: { text: 'Fix the flaky login test', provenance: 'message', requesterName: 'alice' },
    plan: 'Pin the clock in the login spec.',
    changed: [{ kind: 'message', ref }],
    checked: [],
    unverified: [],
    nextAgent: 'codex',
  },
});

const showCard = ({ ref = '41', target, agentDisplayNames, onQuoteNavigate } = {}) => render(
  <MemoryRouter>
    <V2MessageRow
      message={cardMessage}
      decision={decisionFor(ref)}
      messageForId={(id) => (target && String(target.id) === String(id) ? target : undefined)}
      agentDisplayNames={agentDisplayNames}
      onQuoteNavigate={onQuoteNavigate}
    />
  </MemoryRouter>,
);

const quoteAuthor = (container) => container.querySelector('.v2-decision-card__handback-message .v2-msg__quote-author')?.textContent;

describe('a hand-back card quotes a changed message through the row (F729)', () => {
  const written = (user) => ({ id: '41', content: 'Here is the summary of the fix', user });

  test.each([
    ['the agent label first', { username: 'wren-bot', isBot: true, displayName: 'Wren Profile' }, new Map([['wren-bot', 'Wren']]), 'Wren'],
    ['then the display name', { username: 'maya', isBot: false, displayName: 'Maya Chen' }, undefined, 'Maya Chen'],
    ['then the handle', { username: 'maya', isBot: false }, undefined, 'maya'],
  ])('the author reads %s', (_case, user, agentDisplayNames, expected) => {
    const { container } = showCard({ target: written(user), agentDisplayNames });
    expect(quoteAuthor(container)).toBe(expected);
  });

  test('the quote shows the first 240 characters of the message', () => {
    const content = `${'a'.repeat(239)}Z${'b'.repeat(60)}`;
    const { container } = showCard({ target: { id: '41', content, user: { username: 'maya' } } });
    const text = container.querySelector('.v2-decision-card__handback-message .v2-msg__quote-text').textContent;
    expect(text).toBe(`${'a'.repeat(239)}Z`);
  });

  test('a message the page hasn\'t loaded is reached through the hash and the paging callback', () => {
    window.location.hash = '';
    const onQuoteNavigate = jest.fn();
    showCard({ ref: '#message-99999', onQuoteNavigate });
    fireEvent.click(screen.getByRole('link', { name: 'Open the message' }));
    expect(window.location.hash).toBe('#message-99999');
    expect(onQuoteNavigate).toHaveBeenCalledWith('99999');
    window.location.hash = '';
  });

  test('a message already on the page is landed on, with no paging', () => {
    const row = document.createElement('div');
    row.id = 'message-41';
    row.scrollIntoView = jest.fn();
    document.body.appendChild(row);
    const onQuoteNavigate = jest.fn();
    showCard({ target: written({ username: 'maya' }), onQuoteNavigate });
    fireEvent.click(screen.getByRole('link', { name: /maya/ }));
    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(onQuoteNavigate).not.toHaveBeenCalled();
    row.remove();
  });
});

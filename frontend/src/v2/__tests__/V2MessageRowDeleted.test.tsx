// @ts-nocheck
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2MessageRow from '../components/V2MessageRow';
import i18n from '../../i18n';

jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { _id: 'ana', username: 'ana' }, token: 't' }),
}));
jest.mock('../hooks/useV2Api', () => ({ useV2Api: () => ({ get: jest.fn(), post: jest.fn(), del: jest.fn() }) }));

const base = {
  id: '7', pod_id: 'p1', user_id: 'ana', content: 'my words', message_type: 'text',
  created_at: '2026-12-29T10:00:00Z', user: { username: 'ana', isBot: false }, reactions: [],
};
const deletedRow = {
  ...base, content: 'This message was deleted.', message_type: 'system',
  payload: { kind: 'system-action', action: 'message-deleted' },
  reactions: [{ emoji: 'x', count: 2, mine: false }],
};
const show = (message, props = {}) => render(
  <MemoryRouter><V2MessageRow message={message} onReply={jest.fn()} onThread={jest.fn()} onDelete={jest.fn()} {...props} /></MemoryRouter>,
);
const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More' }));

afterEach(async () => { await i18n.changeLanguage('en'); });

describe('Delete message in the menu', () => {
  test.each([['text'], ['image']])('is there for your own %s message, and hands it over', (type) => {
    const onDelete = jest.fn();
    const message = { ...base, message_type: type };
    show(message, { onDelete });
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete message' }));
    expect(onDelete).toHaveBeenCalledWith(message);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    // The dialog gives focus back to whatever has it when it opens.
    expect(screen.getByRole('button', { name: 'More' })).toHaveFocus();
  });

  test('is there for your own reply that answered a decision', () => {
    const onDelete = jest.fn();
    show(base, { isDecisionRuling: true, sourceMessageId: '3', onDelete });
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete message' }));
    expect(onDelete).toHaveBeenCalledWith(base);
  });

  test.each([
    ["someone else's", { user_id: 'ben', user: { username: 'ben', isBot: false } }, {}],
    ["an agent's", { user_id: 'nova', user: { username: 'nova', isBot: true } }, {}],
    ['a system line', { message_type: 'system' }, {}],
    ['a kernel line under your name', { author_kind: 'kernel' }, {}],
    ['one that carries a payload', { payload: { kind: 'starts', starts: [] } }, {}],
    ['a ruling row', { id: 'decision-ruling-3' }, { isDecisionRuling: true }],
  ])('is not there for %s', (_name, change, props) => {
    show({ ...base, ...change }, props);
    openMenu();
    expect(screen.getByRole('menuitem', { name: 'Copy text' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete message' })).not.toBeInTheDocument();
  });

  test('a card has no menu at all', () => {
    show({ ...base, payload: { kind: 'approval-card', status: 'flagged' } });
    expect(screen.queryByRole('button', { name: 'More' })).not.toBeInTheDocument();
  });

  test('is not there where the pod gives no way to delete', () => {
    show(base, { onDelete: undefined });
    openMenu();
    expect(screen.queryByRole('menuitem', { name: 'Delete message' })).not.toBeInTheDocument();
  });
});

describe('where the menu opens', () => {
  const box = (top, bottom) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top });
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  beforeEach(() => { Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 100 }); });
  afterEach(() => {
    jest.restoreAllMocks();
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', height);
  });

  // The list shows 100 to 500 and the menu is 100 tall.
  test.each([
    ['below, where it fits', 200, false],
    ['above, near the bottom edge', 440, true],
  ])('%s', (_name, keyTop, above) => {
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
      return this.classList.contains('v2-chat__messages') ? box(100, 500) : box(keyTop, keyTop + 28);
    });
    render(
      <MemoryRouter>
        <div className="v2-chat__messages"><V2MessageRow message={base} onDelete={jest.fn()} /></div>
      </MemoryRouter>,
    );
    openMenu();
    expect(screen.getByRole('menu').classList.contains('v2-msg__more-menu--above')).toBe(above);
  });
});

describe('the placeholder row', () => {
  test('is one line and its time, with nobody and nothing to act on', () => {
    const { container } = show(deletedRow);
    const row = container.querySelector('#message-7');
    expect(row).toHaveClass('v2-msg', 'v2-msg--deleted');
    expect(row).toHaveTextContent(/^This message was deleted\./);
    expect(row.querySelector('time')).toHaveAttribute('datetime', deletedRow.created_at);
    expect(row).not.toHaveTextContent('ana');
    expect(container.querySelector('button, .v2-avatar, .v2-msg__reactions, .v2-msg__actions')).toBeNull();
  });

  test('reads in the app language', async () => {
    await i18n.changeLanguage('zh-CN');
    const { container } = show(deletedRow);
    expect(container).toHaveTextContent('这条消息已被删除。');
    expect(container).not.toHaveTextContent('deleted');
  });
});

describe('a quote of a deleted message', () => {
  const quoting = {
    ...base, content: 'the reply', replyTo: { id: '3', content: 'This message was deleted.', username: 'ben', deleted: true },
  };
  test('says so, without a name', () => {
    show(quoting);
    expect(screen.getByRole('link')).toHaveTextContent(/^This message was deleted\.$/);
  });
  test('reads in the app language', async () => {
    await i18n.changeLanguage('zh-CN');
    show(quoting);
    expect(screen.getByRole('link')).toHaveTextContent(/^这条消息已被删除。$/);
  });
});

describe('the line that says a request was deleted', () => {
  const line = (byAsker, requesterName = 'Ben', agentLabel = 'Nova') => ({
    ...base, user_id: 'nova', user: { username: 'nova', isBot: true }, message_type: 'system', content: 'fallback',
    payload: { kind: 'system-action', action: 'run-request-deleted', requesterName, agentLabel, byAsker },
  });
  test.each([
    [true, 'en', "Ben deleted this request, so Nova won't run it."],
    [false, 'en', "This request was deleted, so Nova won't run it."],
    [true, 'zh-CN', 'Ben 删除了这条请求，Nova 不会执行。'],
    [false, 'zh-CN', '这条请求已被删除，Nova 不会执行。'],
  ])('byAsker %s in %s', async (byAsker, language, text) => {
    await i18n.changeLanguage(language);
    show(line(byAsker));
    expect(screen.getByText(text)).toBeInTheDocument();
  });
  test('puts no space beside a Chinese name', async () => {
    await i18n.changeLanguage('zh-CN');
    show(line(true, '周屿', '小周'));
    expect(screen.getByText('周屿删除了这条请求，小周不会执行。')).toBeInTheDocument();
  });
});

test('a hand-back that names a deleted message says so in the app language', async () => {
  await i18n.changeLanguage('zh-CN');
  show({ ...base, id: '9', user_id: 'nova', user: { username: 'nova', isBot: true } }, {
    decision: {
      id: 'd1', title: 'Result', options: [], status: 'pending',
      handBack: {
        status: 'handed_back', stage: 'result', asked: { text: 'Do it', provenance: 'owner', requesterName: 'ben' },
        changed: [{ kind: 'message', ref: '7' }], checked: [], unverified: [],
      },
    },
    messageForId: () => deletedRow,
  });
  const quote = screen.getAllByRole('link').find((node) => node.className.includes('v2-msg__quote'));
  expect(quote).toHaveTextContent(/^这条消息已被删除。$/);
});

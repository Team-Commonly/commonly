// @ts-nocheck
// F704: a mounted thread whose chip previews a platform stop line re-reads it
// when the app language changes, without a reload or a new message
// (CodeRabbit on #4453: the zh-CN tests all set the language before render).
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Thread from '../components/V2Thread';
import { AuthContext } from '../../context/AuthContext';
import i18n, { i18nReady } from '../../i18n';

const mockGet = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    get: (...args) => mockGet(...args),
    post: jest.fn(() => Promise.resolve({ data: {} })),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
    },
  },
}));

jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({ socket: null, connected: false }),
}));

jest.mock('../components/V2Avatar', () => {
  const MockAvatar = () => <span data-testid="avatar" />;
  MockAvatar.displayName = 'MockAvatar';
  return MockAvatar;
});

beforeAll(async () => {
  Element.prototype.scrollIntoView = jest.fn();
  await i18nReady;
});
afterEach(() => i18n.changeLanguage('en'));

const auth = {
  currentUser: { _id: 'human-1', username: 'lily' },
  user: { _id: 'human-1', username: 'lily' },
  token: 'token', loading: false, error: null, isAuthenticated: true,
  register: jest.fn(), login: jest.fn(), logout: jest.fn(), updateProfile: jest.fn(),
};

const STOP_EN = 'There are no turns left in this pod today, so I can\'t answer this one. They reset at midnight UTC.';
const STOP_ZH = '这个 Pod 今天的轮数用完了，这条我没法回答。轮数会在 UTC 零点重置。';

const detail = {
  pod: { _id: 'pod-1', name: 'Sharpen', description: 'Make the next cut', type: 'chat' },
  members: [{ _id: 'human-1', username: 'lily', isBot: false }],
  agents: [],
  messages: [
    {
      id: '40', pod_id: 'pod-1', user_id: 'human-1', user: { username: 'lily', isBot: false },
      content: 'Can you look at the flaky test?', message_type: 'text', created_at: '2026-12-06T12:00:00.000Z',
    },
    {
      id: '41', pod_id: 'pod-1', user_id: 'agent-1', user: { username: 'scribe', isBot: true },
      thread_root_id: '40', author_kind: 'kernel', content: STOP_EN,
      payload: { kind: 'kernel-line', line: 'podTurnsUsed' },
      message_type: 'text', created_at: '2026-12-06T12:01:00.000Z',
    },
  ],
  sendMessage: jest.fn(), loading: false, error: null, sendError: null,
  hasMore: false, loadingOlder: false, loadOlder: jest.fn(), refresh: jest.fn(),
};

test('a resting thread chip re-reads its stop-line preview when the language changes on the mounted thread', async () => {
  mockGet.mockResolvedValue({ data: {} });
  const { container } = render(
    <AuthContext.Provider value={auth}>
      <MemoryRouter><V2Thread detail={detail} /></MemoryRouter>
    </AuthContext.Provider>,
  );
  const preview = () => container.querySelector('.v2-thread-card__preview')?.textContent;
  await waitFor(() => expect(preview()).toBe(STOP_EN));

  await act(async () => { await i18n.changeLanguage('zh-CN'); });
  await waitFor(() => expect(preview()).toBe(STOP_ZH));
});

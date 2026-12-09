// @ts-nocheck
// F781: a person who just joined by invite sees a one-time hint to ask an
// agent someone else installed, with a chip that starts the message with its
// handle. It goes once they post or dismiss it.
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Thread from '../components/V2Thread';
import { AuthContext } from '../../context/AuthContext';

jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({ socket: null, connected: false }),
}));

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(() => Promise.resolve({ data: {} })),
    post: jest.fn(() => Promise.resolve({ data: {} })),
    patch: jest.fn(),
    delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
    },
  };
  return { __esModule: true, default: mock, ...mock };
});

const axios = jest.requireMock('axios').default;

const authValue = {
  currentUser: { _id: 'u1', username: 'solo-user' },
  user: { _id: 'u1', username: 'solo-user' },
  token: 't',
  loading: false,
  error: null,
  isAuthenticated: true,
  register: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
  updateProfile: jest.fn(),
};

const makeDetail = (overrides = {}) => ({
  pod: { _id: 'p1', name: 'My Workspace', type: 'chat' },
  members: [{ _id: 'u1', username: 'solo-user', isBot: false }],
  messages: [],
  agents: [{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent' }],
  sendMessage: jest.fn(() => Promise.resolve({ _id: 'm1' })),
  loading: false,
  error: null,
  refresh: jest.fn(),
  ...overrides,
});

const mockStates = (agents) => {
  axios.get.mockImplementation((url) => {
    if (typeof url === 'string' && url.endsWith('/agent-states')) {
      return Promise.resolve({ data: { agents } });
    }
    return Promise.resolve({ data: {} });
  });
};

const renderChat = (detail) => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2Thread detail={detail} />
    </MemoryRouter>
  </AuthContext.Provider>,
);

afterEach(() => { jest.clearAllMocks(); sessionStorage.clear(); });

const samRow = {
  agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'reachable', isOwner: false,
  askCost: { kind: 'owner-turns', owner: 'Ana' },
};
const scoutRow = {
  agentName: 'scout', instanceId: 'default', displayName: 'Scout', state: 'listening', isOwner: false,
  askCost: { kind: 'own-setup', owner: 'Ana' },
};
const podAgents = [
  { agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent' },
  { agentName: 'scout', instanceId: 'default', displayName: 'Scout' },
];
const shared = (overrides = {}) => makeDetail({
  pod: { _id: 'p1', name: 'Launch', type: 'team' },
  members: [
    { _id: 'u1', username: 'solo-user', isBot: false },
    { _id: 'u2', username: 'ana', isBot: false },
  ],
  agents: podAgents,
  ...overrides,
});
const open = async (rows, detail = shared()) => {
  mockStates(rows);
  renderChat(detail);
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
};

describe('V2Thread: the ask hint after an invite join (F781)', () => {
  test('names whose agent it is; the chip starts the message, and the cost line follows', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([samRow]);
    const hint = await screen.findByTestId('guest-ask-hint');
    expect(hint.textContent).toContain("Sam Agent is Ana's agent. Ask it something:");
    fireEvent.click(screen.getByRole('button', { name: '@sam-agent' }));
    expect(screen.getByPlaceholderText(/message launch/i).value).toBe('@sam-agent ');
    expect((await screen.findByTestId('mention-ask-note')).textContent).toBe("@sam-agent answers on Ana's daily turns.");
  });

  test('an agent a mention pulled in is not called its installer\'s agent', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([{ ...samRow, askCost: { kind: 'owner-turns', owner: 'Ben', ownsAgent: false } }]);
    const hint = await screen.findByTestId('guest-ask-hint');
    expect(hint.textContent).toContain('Sam Agent is in this pod. Ask it something:');
    expect(hint.textContent).not.toContain('Ben');
    // The cost line still names whose turns it spends.
    fireEvent.click(screen.getByRole('button', { name: '@sam-agent' }));
    expect((await screen.findByTestId('mention-ask-note')).textContent).toBe("@sam-agent answers on Ben's daily turns.");
  });

  test('the chip adds the handle when only a longer one is in the draft', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([samRow]);
    await screen.findByTestId('guest-ask-hint');
    const input = screen.getByPlaceholderText(/message launch/i);
    fireEvent.change(input, { target: { value: '@sam-agent-2 hi' } });
    fireEvent.click(screen.getByRole('button', { name: '@sam-agent' }));
    expect(input.value).toBe('@sam-agent @sam-agent-2 hi');
    fireEvent.click(screen.getByRole('button', { name: '@sam-agent' }));
    expect(input.value).toBe('@sam-agent @sam-agent-2 hi');
  });

  test('the chip leaves a draft that already mentions the agent before punctuation', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([samRow]);
    await screen.findByTestId('guest-ask-hint');
    const input = screen.getByPlaceholderText(/message launch/i);
    fireEvent.change(input, { target: { value: 'hey @sam-agent, can you look?' } });
    fireEvent.click(screen.getByRole('button', { name: '@sam-agent' }));
    expect(input.value).toBe('hey @sam-agent, can you look?');
  });

  test('points at the agent that posted last', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([samRow, scoutRow], shared({
      messages: [
        { id: 'm1', content: 'Morning', user: { username: 'sam-agent' } },
        { id: 'm2', content: 'Done with the list', user: { username: 'scout' } },
      ],
    }));
    await screen.findByTestId('guest-ask-hint');
    expect(screen.getByRole('button', { name: '@scout' })).toBeInTheDocument();
  });

  test('finds the agent that posted last by its id, when a live post carries its display label', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    const scoutId = '64b0c0ffee0000000000d001';
    await open([samRow, scoutRow], shared({
      members: [
        { _id: 'u1', username: 'solo-user', isBot: false },
        { _id: 'u2', username: 'ana', isBot: false },
        { _id: scoutId, username: 'scout', isBot: true },
      ],
      messages: [
        { id: 'm1', content: 'Morning', user: { username: 'sam-agent' } },
        // As a live post arrives: the author's label where history has the username.
        { id: 'm2', content: 'Done with the list', userId: { _id: scoutId, username: 'List Keeper' } },
      ],
    }));
    await screen.findByTestId('guest-ask-hint');
    expect(screen.getByRole('button', { name: '@scout' })).toBeInTheDocument();
  });

  test('nothing without a join mark', async () => {
    await open([samRow]);
    await screen.findByPlaceholderText(/message launch/i);
    expect(screen.queryByTestId('guest-ask-hint')).not.toBeInTheDocument();
  });

  test('a mark for another pod shows nothing here', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p-other');
    await open([samRow]);
    await screen.findByPlaceholderText(/message launch/i);
    expect(screen.queryByTestId('guest-ask-hint')).not.toBeInTheDocument();
  });

  test('once the person has posted, the hint is gone for good', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([samRow], shared({ messages: [{ id: 'm1', content: 'hi all', user_id: 'u1', user: { username: 'solo-user' } }] }));
    await waitFor(() => expect(sessionStorage.getItem('v2.inviteJoin.joined')).toBeNull());
    expect(screen.queryByTestId('guest-ask-hint')).not.toBeInTheDocument();
  });

  test('dismissing it ends it', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([samRow]);
    await screen.findByTestId('guest-ask-hint');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('guest-ask-hint')).not.toBeInTheDocument();
    expect(sessionStorage.getItem('v2.inviteJoin.joined')).toBeNull();
  });

  test('no hint for the person\'s own agent, or for one that can\'t hear a mention', async () => {
    sessionStorage.setItem('v2.inviteJoin.joined', 'p1');
    await open([
      // The server sends no cost on the viewer's own agent; the client holds the line too.
      { ...samRow, isOwner: true },
      { ...scoutRow, state: 'never-connected' },
    ]);
    await screen.findByPlaceholderText(/message launch/i);
    expect(screen.queryByTestId('guest-ask-hint')).not.toBeInTheDocument();
  });
});

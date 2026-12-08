// @ts-nocheck
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Thread from '../components/V2Thread';
import axios from 'axios';
import { AuthContext } from '../../context/AuthContext';

let mockSocketValue = { socket: null, connected: false };
jest.mock('../../context/SocketContext', () => ({
  useSocket: () => mockSocketValue,
}));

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

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

beforeEach(() => {
  sessionStorage.clear();
  mockSocketValue = { socket: null, connected: false };
});

const authValue = {
  currentUser: { _id: 'u1', username: 'alice' },
  user: { _id: 'u1', username: 'alice' },
  token: 't',
  loading: false,
  error: null,
  isAuthenticated: true,
  register: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
  updateProfile: jest.fn(),
};

const renderThread = () => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2Thread detail={{
        pod: { _id: 'pod-1', name: 'Launch Room', type: 'chat' },
        members: [{ _id: 'u1', username: 'alice', isBot: false }],
        messages: [],
        agents: [{ agentName: 'guide', instanceId: 'default', displayName: 'Guide', status: 'active' }],
        sendMessage: jest.fn(),
        loading: false,
        error: null,
        refresh: jest.fn(),
      }}
      />
    </MemoryRouter>
  </AuthContext.Provider>,
);

// The server caps in-process agent turns; a turn past the cap waits for a
// slot and its pod is told so (agent_typing_start with status 'waiting').
describe('V2Thread agent waiting line', () => {
  test('a queued turn says it is waiting, not thinking, then switches to thinking when it runs', () => {
    const handlers = {};
    mockSocketValue = {
      socket: { on: (event, fn) => { handlers[event] = fn; }, off: jest.fn(), emit: jest.fn() },
      connected: true,
    };
    renderThread();

    act(() => {
      handlers.agent_typing_start({
        podId: 'pod-1', agentName: 'guide', instanceId: 'default', displayName: 'Guide', status: 'waiting',
      });
    });
    expect(screen.getByText('Guide is waiting for a free slot…')).toBeInTheDocument();
    expect(screen.queryByText('Guide is thinking…')).not.toBeInTheDocument();

    act(() => {
      handlers.agent_typing_start({ podId: 'pod-1', agentName: 'guide', instanceId: 'default', displayName: 'Guide' });
    });
    expect(screen.getByText('Guide is thinking…')).toBeInTheDocument();
    expect(screen.queryByText('Guide is waiting for a free slot…')).not.toBeInTheDocument();

    act(() => {
      handlers.agent_typing_stop({ podId: 'pod-1', agentName: 'guide', instanceId: 'default' });
    });
    expect(screen.queryByText('Guide is thinking…')).not.toBeInTheDocument();
  });

  test('a waiting agent and a thinking agent each get their own line', () => {
    const handlers = {};
    mockSocketValue = {
      socket: { on: (event, fn) => { handlers[event] = fn; }, off: jest.fn(), emit: jest.fn() },
      connected: true,
    };
    renderThread();
    act(() => {
      handlers.agent_typing_start({ podId: 'pod-1', agentName: 'aria', displayName: 'Aria' });
      handlers.agent_typing_start({ podId: 'pod-1', agentName: 'guide', displayName: 'Guide', status: 'waiting' });
    });
    expect(screen.getByText('Aria is thinking…')).toBeInTheDocument();
    expect(screen.getByText('Guide is waiting for a free slot…')).toBeInTheDocument();
  });
});

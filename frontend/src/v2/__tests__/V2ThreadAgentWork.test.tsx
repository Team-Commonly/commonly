// @ts-nocheck
// ADR-038 (F657): the thread's agent-states read is where the inspector gets
// each agent's work. A record the owner narrowed or withdrew must not stay on
// screen: only the latest read applies, a failed read drops the work it can't
// vouch for, and the owner's change makes open views read again at once.
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Thread from '../components/V2Thread';
import { AuthContext } from '../../context/AuthContext';

const mockHandlers: Record<string, Array<(payload: unknown) => void>> = {};
const mockSocket = {
  on: jest.fn((event, handler) => { (mockHandlers[event] ||= []).push(handler); }),
  off: jest.fn((event, handler) => { mockHandlers[event] = (mockHandlers[event] || []).filter((h) => h !== handler); }),
  emit: jest.fn(),
};
jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({ socket: mockSocket, connected: true }),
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

const detail = {
  pod: { _id: 'p1', name: 'Team', type: 'chat' },
  members: [{ _id: 'u1', username: 'solo-user', isBot: false }],
  messages: [],
  agents: [{ agentName: 'wren', instanceId: 'default', displayName: 'Wren' }],
  sendMessage: jest.fn(() => Promise.resolve({ _id: 'm1' })),
  loading: false,
  error: null,
  refresh: jest.fn(),
};

const work = (branch) => ({ repo: 'github.com/team/app', branch, untrackedCount: 0 });
const row = (branch) => ({ agentName: 'wren', instanceId: 'default', state: 'listening', isOwner: false, work: work(branch) });

// Each agent-states read takes the next answer from the queue: a value, an
// Error (rejects), or a promise the test settles later.
const answers: unknown[] = [];
const statesReads = () => axios.get.mock.calls.filter(([url]) => String(url).endsWith('/agent-states')).length;
beforeEach(() => {
  answers.length = 0;
  Object.keys(mockHandlers).forEach((event) => { delete mockHandlers[event]; });
  axios.get.mockImplementation((url) => {
    if (!String(url).endsWith('/agent-states')) return Promise.resolve({ data: {} });
    const next = answers.shift();
    if (next instanceof Error) return Promise.reject(next);
    if (next && typeof (next as Promise<unknown>).then === 'function') return next;
    return Promise.resolve({ data: { agents: next || [] } });
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

const renderThread = (onAgentStates) => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2Thread detail={detail} onAgentStates={onAgentStates} />
    </MemoryRouter>
  </AuthContext.Provider>,
);

describe('the agent-states read and work records', () => {
  test('a slow read that lands after a newer one is ignored', async () => {
    jest.useFakeTimers();
    let settleOld;
    answers.push(new Promise((resolve) => { settleOld = resolve; }), [row('newer')]);
    const onAgentStates = jest.fn();
    renderThread(onAgentStates);
    await waitFor(() => expect(statesReads()).toBe(1));

    await act(async () => { jest.advanceTimersByTime(60_000); });
    await waitFor(() => expect(onAgentStates).toHaveBeenLastCalledWith('p1', [expect.objectContaining({ work: work('newer') })]));

    await act(async () => { settleOld({ data: { agents: [row('older')] } }); });
    expect(onAgentStates).toHaveBeenLastCalledWith('p1', [expect.objectContaining({ work: work('newer') })]);
    expect(onAgentStates).not.toHaveBeenCalledWith('p1', [expect.objectContaining({ work: work('older') })]);
  });

  test('a failed read keeps the agents and drops their work', async () => {
    jest.useFakeTimers();
    answers.push([row('main')], new Error('offline'));
    const onAgentStates = jest.fn();
    renderThread(onAgentStates);
    await waitFor(() => expect(onAgentStates).toHaveBeenCalledWith('p1', [expect.objectContaining({ work: work('main') })]));

    await act(async () => { jest.advanceTimersByTime(60_000); });
    await waitFor(() => expect(statesReads()).toBe(2));
    await waitFor(() => expect(onAgentStates).toHaveBeenLastCalledWith('p1', [
      expect.not.objectContaining({ work: expect.anything() }),
    ]));
    expect(onAgentStates.mock.calls.at(-1)[1][0]).toMatchObject({ agentName: 'wren', state: 'listening' });
  });

  // A row that isn't an object (here a string) beside a real one: the check
  // for work must not throw on it, or the real row's work stays on screen.
  test('a failed read drops the work beside a row that isn\'t an object', async () => {
    jest.useFakeTimers();
    answers.push(['bad', row('main')], new Error('offline'));
    const onAgentStates = jest.fn();
    renderThread(onAgentStates);
    await waitFor(() => expect(onAgentStates).toHaveBeenCalledWith('p1', ['bad', expect.objectContaining({ work: work('main') })]));

    await act(async () => { jest.advanceTimersByTime(60_000); });
    await waitFor(() => expect(statesReads()).toBe(2));
    await waitFor(() => expect(onAgentStates).toHaveBeenLastCalledWith('p1', [
      'bad', expect.not.objectContaining({ work: expect.anything() }),
    ]));
  });

  test('the owner\'s change to this pod reads the states again at once; another pod\'s doesn\'t', async () => {
    answers.push([row('main')], []);
    const onAgentStates = jest.fn();
    renderThread(onAgentStates);
    await waitFor(() => expect(onAgentStates).toHaveBeenCalledTimes(1));
    expect(mockHandlers.agentWorkChanged).toHaveLength(1);

    act(() => { mockHandlers.agentWorkChanged.forEach((handler) => handler({ podId: 'other' })); });
    expect(statesReads()).toBe(1);

    act(() => { mockHandlers.agentWorkChanged.forEach((handler) => handler({ podId: 'p1' })); });
    await waitFor(() => expect(statesReads()).toBe(2));
    await waitFor(() => expect(onAgentStates).toHaveBeenLastCalledWith('p1', []));
  });
});

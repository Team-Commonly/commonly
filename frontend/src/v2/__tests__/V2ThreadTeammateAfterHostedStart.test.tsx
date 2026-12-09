// @ts-nocheck
// F716: in My Workspace, the teammate card follows the person's own agent's
// answer, and needs that agent's row in the pod's agent list to make its new
// pod. An agent the welcome's "Run an agent here" starts joins after the pod
// loaded, so the thread asks the pod detail to read its agents again once the
// start is live. Before, only a reload did, and the card waited for one.
// F781: the card now waits for that agent's first work (here, a file), and
// knows the agent is the person's own from agent-states, read again on start.
import React, { useCallback, useState } from 'react';
import {
  act, fireEvent, render, screen, waitFor,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2Thread from '../components/V2Thread';
import { AuthContext } from '../../context/AuthContext';

jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({ socket: null, connected: false }),
}));

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(() => Promise.resolve({ data: {} })),
    post: jest.fn(() => Promise.resolve({ data: {} })),
    patch: jest.fn(),
    put: jest.fn(() => Promise.resolve({ data: {} })),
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

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

// agent-states knows the started agent only once the start has provisioned it.
let provisioned = false;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  provisioned = false;
  axios.get.mockImplementation((url) => Promise.resolve({
    data: url === '/api/pods/pod-1/agent-states' && provisioned
      ? { agents: [{ agentName: 'maya-agent', instanceId: 'default', state: 'reachable', isOwner: true }] }
      : {},
  }));
  axios.post.mockReset();
  axios.post.mockImplementation((url) => {
    if (url === '/api/hosted/welcome-start') return Promise.resolve({ data: PLAN });
    if (url === '/api/registry/install') return Promise.resolve({ data: { success: true } });
    if (url === '/api/hosted/provision') { provisioned = true; return Promise.resolve({ data: { ready: true } }); }
    return Promise.resolve({ data: {} });
  });
});

const authValue = {
  currentUser: { _id: 'u1', username: 'maya' },
  user: { _id: 'u1', username: 'maya' },
  token: 't',
  loading: false,
  error: null,
  isAuthenticated: true,
  register: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
  updateProfile: jest.fn(),
};

const HOSTED = 'Run an agent here';
const PLAN = { podId: 'pod-1', existing: null, agentName: 'maya-agent' };
const at = (minute) => `2026-12-06T10:${String(minute).padStart(2, '0')}:00.000Z`;

const welcome = {
  id: 'welcome',
  pod_id: 'pod-1',
  user_id: 'scout-1',
  content: "I'm Scout. Pick a start or tell me your goal.",
  message_type: 'text',
  created_at: at(0),
  user: { username: 'scout', isBot: true },
  payload: {
    kind: 'starts',
    starts: [{
      id: 'run-hosted', label: HOSTED, href: '/v2/agents/byo?pod=pod-1&mode=hosted', action: 'run-hosted',
    }],
  },
};
const asked = {
  id: 'asked', pod_id: 'pod-1', user_id: 'u1', content: 'Can you sort my week?', message_type: 'text',
  created_at: at(1), user: { username: 'maya' },
};
const answer = {
  id: 'answer', pod_id: 'pod-1', user_id: 'agent-1', content: 'Here is your week, sorted.', message_type: 'text',
  created_at: at(2), user: { username: 'maya-agent', isBot: true },
};
const shared = {
  id: 'shared', pod_id: 'pod-1', user_id: 'agent-1', message_type: 'text',
  content: 'The plan as a file: [[upload:user-agent-1-week.md|week-plan.md|200|file]]',
  created_at: at(3), user: { username: 'maya-agent', isBot: true },
};

const SCOUT = { agentName: 'scout', instanceId: 'u1a2b3c4d5e', displayName: 'Scout', status: 'active' };
const OWN_AGENT = { agentName: 'maya-agent', instanceId: 'default', displayName: 'maya-agent', status: 'active' };

// Stands in for useV2PodDetail: refreshAgents reads the agents the server
// now has, which include the one the welcome just started.
let pushMessage = null;
const Harness = ({ refreshAgentsSpy, refreshSpy }) => {
  const [messages, setMessages] = useState([welcome, asked]);
  const [agents, setAgents] = useState([SCOUT]);
  pushMessage = (message) => setMessages((current) => [...current, message]);
  const refreshAgents = useCallback(async () => {
    refreshAgentsSpy();
    setAgents([SCOUT, OWN_AGENT]);
  }, [refreshAgentsSpy]);
  const detail = {
    pod: { _id: 'pod-1', name: 'My Workspace', type: 'chat', createdBy: 'u1' },
    members: [{ _id: 'u1', username: 'maya', isBot: false }],
    messages,
    agents,
    sendMessage: jest.fn(),
    loading: false,
    error: null,
    initialLoadComplete: true,
    initialMessagesLoaded: true,
    refresh: refreshSpy,
    refreshAgents,
  };
  return <V2Thread detail={detail} />;
};

// The full refresh is a stable spy too: it reads the messages again, which
// a start must never cause.
let refreshSpy = null;
const renderThread = (refreshAgentsSpy = jest.fn()) => {
  refreshSpy = jest.fn();
  render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter>
        <Harness refreshAgentsSpy={refreshAgentsSpy} refreshSpy={refreshSpy} />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
  return refreshAgentsSpy;
};

const teammateCard = () => document.querySelector('section.v2-teammate');

describe('V2Thread: the workspace teammate card after a welcome hosted start (F716)', () => {
  test('the pod reads its agents again once the start is live, and not before, and nothing else', async () => {
    const refreshAgentsSpy = renderThread();
    expect(refreshAgentsSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: HOSTED }));
    await waitFor(() => expect(refreshAgentsSpy).toHaveBeenCalledTimes(1));
    const provisioned = axios.post.mock.calls.findIndex(([url]) => url === '/api/hosted/provision');
    expect(provisioned).toBeGreaterThanOrEqual(0);
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); });
    expect(refreshAgentsSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  test("the own agent's first work gets the card with no reload; its plain answer doesn't", async () => {
    const refreshAgentsSpy = renderThread();
    fireEvent.click(screen.getByRole('button', { name: HOSTED }));
    await waitFor(() => expect(refreshAgentsSpy).toHaveBeenCalledTimes(1));
    expect(teammateCard()).toBeNull();
    await act(async () => { pushMessage(answer); });
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    expect(teammateCard()).toBeNull();
    await act(async () => { pushMessage(shared); });
    await waitFor(() => expect(teammateCard()).not.toBeNull());
    // It sits under that file, as the new-pod card for that agent.
    const sharedText = screen.getByText(/The plan as a file/);
    expect(sharedText.compareDocumentPosition(teammateCard()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(teammateCard()).toHaveTextContent('maya-agent');
  });

  test('a failed start reads nothing again', async () => {
    axios.post.mockImplementation((url) => {
      if (url === '/api/hosted/welcome-start') return Promise.resolve({ data: PLAN });
      if (url === '/api/registry/install') return Promise.resolve({ data: { success: true } });
      if (url === '/api/hosted/provision') return Promise.reject({ response: { status: 500, data: { error: 'boom' } } });
      return Promise.resolve({ data: {} });
    });
    const refreshAgentsSpy = renderThread();
    fireEvent.click(screen.getByRole('button', { name: HOSTED }));
    await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument());
    expect(refreshAgentsSpy).not.toHaveBeenCalled();
  });
});

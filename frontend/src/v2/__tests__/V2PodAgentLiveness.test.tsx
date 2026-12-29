// @ts-nocheck
// A group pod names each installed agent that isn't running, so a newcomer
// doesn't wait on a reply that can't come. Silence census 10-30: 5 of 7 people
// who heard nothing in their first pod had an agent that never connected.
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

afterEach(() => jest.clearAllMocks());

const HOURS_AGO_3 = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();

describe('group pod agent liveness', () => {
  test('names an agent that never connected', async () => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: true }]);
    renderChat(makeDetail());

    const row = await screen.findByTestId('pod-agent-liveness');
    expect(row).toHaveTextContent("Sam Agent isn't connected yet");
  });

  // F515: the agent's first run stopped before it started waiting and said
  // why, by code. The line names the reason instead of only "not connected".
  test.each([
    [{ reason: 'harness-signed-out', harness: 'claude' }, "Sam Agent isn't connected yet: Claude Code isn't signed in on its computer."],
    [{ reason: 'harness-missing', harness: 'codex' }, "Sam Agent isn't connected yet: Codex isn't installed on its computer."],
    [{ reason: 'harness-missing', harness: null }, "Sam Agent isn't connected yet: its computer has no Claude Code, Codex or pi."],
    [{ reason: 'node-too-old', harness: null }, "Sam Agent isn't connected yet: its computer's Node is too old to run it."],
    // F571: the two sandbox stops.
    [{ reason: 'sandbox-unavailable', harness: null }, "Sam Agent isn't connected yet: its computer can't start the sandbox it runs in."],
    [{ reason: 'unsandboxed-refused', harness: null }, "Sam Agent isn't connected yet: --unsandboxed doesn't apply on its computer."],
    // F689: a first run that found its Codex below the version its turns need.
    [{ reason: 'harness-too-old', harness: 'codex' }, "Sam Agent isn't connected yet: Codex on its computer is older than it needs."],
  ])('says why it is not connected: %j', async (listenReason, line) => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: false, listenReason,
    }]);
    renderChat(makeDetail());

    expect(await screen.findByTestId('pod-agent-liveness')).toHaveTextContent(line);
  });

  test('a reason code this build does not know reads as the plain line', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: false,
      listenReason: { reason: 'something-new', harness: null },
    }]);
    renderChat(makeDetail());

    expect(await screen.findByTestId('pod-agent-liveness')).toHaveTextContent(
      "Sam Agent isn't connected yet, so it won't answer here until it's running.",
    );
  });

  test('gives the installer a way back to the connect command', async () => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: true, connectPodId: 'pod-1' }]);
    renderChat(makeDetail());

    const row = await screen.findByTestId('pod-agent-liveness');
    expect(row.querySelector('a')).toHaveAttribute(
      'href',
      '/v2/agents/byo?pod=pod-1&name=sam-agent&instanceId=default&reconnect=1',
    );
  });

  test('says when an agent that went quiet last checked in', async () => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'gone-dark', lastUsedAt: HOURS_AGO_3, isOwner: false }]);
    renderChat(makeDetail());

    const row = await screen.findByTestId('pod-agent-liveness');
    expect(row).toHaveTextContent('Sam Agent last checked in 3h ago');
  });

  test('says what failed when a webhook agent did not take its last delivery', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'gone-dark', lastUsedAt: HOURS_AGO_3,
      isOwner: false, deliveryError: { at: HOURS_AGO_3, kind: 'http', status: 502 },
    }]);
    renderChat(makeDetail());

    const row = await screen.findByTestId('pod-agent-liveness');
    expect(row).toHaveTextContent("Sam Agent didn't get the last message (HTTP 502, 3h ago). It can't get new ones until its endpoint is back.");
    expect(row).not.toHaveTextContent('checked in');
  });

  test.each([
    ['timeout', undefined, 'timed out'],
    ['network', undefined, "couldn't connect"],
    ['refused', undefined, 'address not allowed'],
    ['http', undefined, 'HTTP error'],
  ])('names a %s webhook failure in words', async (kind, status, words) => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'gone-dark', lastUsedAt: null,
      isOwner: false, deliveryError: { at: HOURS_AGO_3, kind, ...(status ? { status } : {}) },
    }]);
    renderChat(makeDetail());

    const row = await screen.findByTestId('pod-agent-liveness');
    expect(row).toHaveTextContent(`(${words}, 3h ago)`);
  });

  test.each([
    ['listening', { state: 'listening', lastUsedAt: HOURS_AGO_3 }],
    ['hosted (reachable)', { state: 'reachable', lastUsedAt: null, hosted: true }],
    ['unknown', { state: 'unknown', lastUsedAt: null }],
  ])('shows nothing for an agent that is %s', async (_label, fields) => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', isOwner: true, ...fields }]);
    renderChat(makeDetail());

    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
    expect(screen.queryByTestId('pod-agent-liveness')).not.toBeInTheDocument();
  });

  test('two agents away fold into one closed line that names both and opens to their rows', async () => {
    mockStates([
      { agentName: 'flint', instanceId: 'default', displayName: 'Flint', state: 'gone-dark', lastUsedAt: HOURS_AGO_3, isOwner: false },
      { agentName: 'swift', instanceId: 'default', displayName: 'Swift', state: 'never-connected', lastUsedAt: null, isOwner: false },
    ]);
    renderChat(makeDetail());

    const away = await screen.findByTestId('pod-agents-away');
    expect(away.tagName).toBe('DETAILS');
    expect(away).not.toHaveAttribute('open');
    expect(away.querySelector('summary')).toHaveTextContent("Flint and Swift aren't answering right now");
    const rows = screen.getAllByTestId('pod-agent-liveness');
    expect(rows.map((r) => r.textContent)).toEqual([
      "Flint last checked in 3h ago. It answers when it's back.",
      "Swift isn't connected yet, so it won't answer here until it's running.",
    ]);
    expect(rows.every((r) => away.contains(r))).toBe(true);
    rows.forEach((r) => expect(r).not.toBeVisible());
    fireEvent.click(away.querySelector('summary'));
    expect(away).toHaveAttribute('open');
    rows.forEach((r) => expect(r).toBeVisible());
    expect(document.querySelectorAll('.v2-chat__agent-room-status')).toHaveLength(1);
  });

  test('three agents away name two and count the rest', async () => {
    mockStates(['Flint', 'Swift', 'Dart'].map((name) => ({
      agentName: name.toLowerCase(), instanceId: 'default', displayName: name, state: 'gone-dark', lastUsedAt: HOURS_AGO_3, isOwner: false,
    })));
    renderChat(makeDetail());

    const away = await screen.findByTestId('pod-agents-away');
    expect(away.querySelector('summary')).toHaveTextContent("Flint, Swift and 1 other aren't answering right now");
    expect(screen.getAllByTestId('pod-agent-liveness')).toHaveLength(3);
  });

  test('five agents away count every one and list every one, past the old three-row cap', async () => {
    mockStates(['Flint', 'Swift', 'Dart', 'Echo', 'Kite'].map((name) => ({
      agentName: name.toLowerCase(), instanceId: 'default', displayName: name, state: 'gone-dark', lastUsedAt: HOURS_AGO_3, isOwner: false,
    })));
    renderChat(makeDetail());

    const away = await screen.findByTestId('pod-agents-away');
    expect(away.querySelector('summary')).toHaveTextContent("Flint, Swift and 3 others aren't answering right now");
    const rows = screen.getAllByTestId('pod-agent-liveness');
    expect(rows).toHaveLength(5);
    expect(rows[4]).toHaveTextContent('Kite last checked');
  });

  test('the away line is announced from a live region outside the summary', async () => {
    mockStates(['Flint', 'Swift'].map((name) => ({
      agentName: name.toLowerCase(), instanceId: 'default', displayName: name, state: 'gone-dark', lastUsedAt: HOURS_AGO_3, isOwner: false,
    })));
    renderChat(makeDetail());

    const away = await screen.findByTestId('pod-agents-away');
    const live = screen.getByRole('status');
    expect(live).toHaveTextContent("Flint and Swift aren't answering right now");
    expect(away.contains(live)).toBe(false);
    expect(away.querySelector('summary [role="status"]')).toBeNull();
  });

  test('a 1:1 agent room keeps its own row and never doubles it', async () => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: true }]);
    renderChat(makeDetail({
      pod: { _id: 'p1', name: 'Sam Agent', type: 'agent-room' },
      members: [
        { _id: 'u1', username: 'solo-user', isBot: false },
        { _id: 'b1', username: 'sam-agent', isBot: true },
      ],
    }));

    await screen.findByTestId('agent-room-liveness');
    expect(screen.queryByTestId('pod-agent-liveness')).not.toBeInTheDocument();
  });

  test('a 1:1 agent room says why its agent is not connected (F515)', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: true,
      listenReason: { reason: 'harness-signed-out', harness: 'codex' },
    }]);
    renderChat(makeDetail({
      pod: { _id: 'p1', name: 'Sam Agent', type: 'agent-room' },
      members: [
        { _id: 'u1', username: 'solo-user', isBot: false },
        { _id: 'b1', username: 'sam-agent', isBot: true },
      ],
    }));

    expect(await screen.findByTestId('agent-room-liveness')).toHaveTextContent(
      "Sam Agent isn't connected yet: Codex isn't signed in on its computer. Messages sent here will wait until it runs.",
    );
  });
});

// F339: two new people @mentioned their own never-connected agent, read "Its
// owner can connect it" under their message, and left without connecting.
describe("the not-connected notice under the owner's own mention", () => {
  const notice = {
    id: 'n1', pod_id: 'p1', user_id: 'bot-1', content: 'stored server text', message_type: 'system',
    created_at: '2026-11-08T15:00:00.000Z',
    payload: { kind: 'system-action', action: 'agent-not-connected', actorName: 'Sam Agent', agentKey: 'sam-agent:default' },
    user: { username: 'sam-agent', isBot: true },
  };

  test('tells the owner and links to connect it', async () => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: true, connectPodId: 'pod-1' }]);
    renderChat(makeDetail({ messages: [notice] }));

    const line = (await screen.findByText(/You haven't connected Sam Agent yet/)).closest('.v2-system-action-line');
    expect(line.querySelector('a')).toHaveAttribute('href', '/v2/agents/byo?pod=pod-1&name=sam-agent&instanceId=default&reconnect=1');
  });

  test('stays owner-neutral for someone who does not own the agent', async () => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner: false }]);
    renderChat(makeDetail({ messages: [notice] }));

    await screen.findByTestId('pod-agent-liveness');
    const line = screen.getByText(/Its owner can connect it/).closest('.v2-system-action-line');
    expect(line.querySelector('a')).toBeNull();
  });
});

// The agent's row in agent-states says whose it is; the notice only names the agent.
describe('the new-key notice, in the pod and in a thread', () => {
  const at = (id, extra = {}) => ({
    id, pod_id: 'p1', user_id: 'bot-1', content: 'stored server text', message_type: 'system',
    created_at: '2026-12-29T15:01:00.000Z',
    payload: { kind: 'system-action', action: 'agent-needs-new-key', actorName: 'Sam Agent', agentKey: 'sam-agent:default', connectPodId: 'p1' },
    user: { username: 'sam-agent', isBot: true },
    ...extra,
  });
  const messages = [
    {
      id: '40', pod_id: 'p1', user_id: 'u1', content: 'Can you look at this?', message_type: 'text',
      created_at: '2026-12-29T15:00:00.000Z', user: { username: 'solo-user', isBot: false },
    },
    at('41', { thread_root_id: '40' }),
    at('42'),
  ];
  const show = (isOwner) => {
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent', state: 'never-connected', lastUsedAt: null, isOwner }]);
    renderChat(makeDetail({ messages }));
  };
  const openThread = () => fireEvent.click(screen.getByRole('button', { name: /^Expand thread/ }));

  test('links its owner to where they make one', async () => {
    show(true);
    await screen.findByRole('link', { name: 'Make a new key' });
    openThread();
    await waitFor(() => expect(screen.getAllByRole('link', { name: 'Make a new key' })).toHaveLength(2));
    screen.getAllByRole('link', { name: 'Make a new key' }).forEach((link) => (
      expect(link).toHaveAttribute('href', '/v2/agents/byo?pod=p1&name=sam-agent&instanceId=default&reconnect=1')));
  });

  test('gives anyone else the words and no link', async () => {
    show(false);
    await screen.findByTestId('pod-agent-liveness');
    openThread();
    await waitFor(() => expect(screen.getAllByText(/Sam Agent needs a new key/)).toHaveLength(2));
    expect(screen.queryByRole('link', { name: 'Make a new key' })).not.toBeInTheDocument();
  });
});

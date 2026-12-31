// @ts-nocheck
import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

const makeMessage = (content, agentDelivery) => ({
  id: `message-${content}`,
  pod_id: 'pod-1',
  user_id: 'u1',
  content,
  message_type: 'text',
  created_at: '2026-07-22T12:00:00.000Z',
  user: { username: 'alice' },
  ...(agentDelivery ? { agentDelivery } : {}),
});

const DEFAULT_AGENTS = [{
  agentName: 'openclaw', instanceId: 'aria', displayName: 'Aria', status: 'active',
}];

const DeliveryHarness = ({ response, sendSpy, agents = DEFAULT_AGENTS, podType = 'chat', podId = 'pod-1', onOpenInvite, sendGate }) => {
  const [messages, setMessages] = useState([]);
  const sendMessage = async (...args) => {
    sendSpy(...args);
    if (sendGate) await sendGate;
    setMessages((current) => [...current, response]);
    return response;
  };
  const detail = {
    pod: { _id: podId, name: 'Launch Room', type: podType },
    members: [{ _id: 'u1', username: 'alice', isBot: false }],
    messages,
    agents,
    sendMessage,
    loading: false,
    error: null,
    refresh: jest.fn(),
  };
  return <V2Thread detail={detail} onOpenInvite={onOpenInvite} />;
};

const harnessElement = (response, sendSpy = jest.fn(), extra = {}) => (
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <DeliveryHarness response={response} sendSpy={sendSpy} {...extra} />
    </MemoryRouter>
  </AuthContext.Provider>
);

const renderHarness = (response, sendSpy = jest.fn(), extra = {}) => render(
  harnessElement(response, sendSpy, extra),
);

const sendDraft = (content) => {
  fireEvent.change(screen.getByPlaceholderText(/message launch room/i), {
    target: { value: content },
  });
  fireEvent.click(screen.getByRole('button', { name: /send message/i }));
};

describe('V2Thread agent delivery hint', () => {
  test('shows a real-agent example after a zero-enqueued send', async () => {
    const response = makeMessage('hello room', {
      enqueued: 0, implicit: [], agentsInPod: 1,
    });
    renderHarness(response);

    sendDraft('hello room');

    const hint = await screen.findByRole('status');
    expect(hint).toHaveTextContent('No agent was notified');
    // A human-chosen instanceId ("aria") IS the identity — it stays the
    // handle; agentName ("openclaw") is the runtime label we never surface.
    expect(hint).toHaveTextContent('@aria');
    expect(sessionStorage.getItem('v2.agentDeliveryHint.pod-1')).toBe('1');
  });

  test('an opaque per-user instance token is never the suggested handle', async () => {
    // The u+sha10 convention (and its legacy long form) is a machine key.
    // The backend resolves the bare agentName for single-install agents, so
    // "@guide" both reads right and lands — "@u3f9c2a1b7d" does neither.
    const response = makeMessage('hello guide', {
      enqueued: 0, implicit: [], agentsInPod: 1,
    });
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter>
          <DeliveryHarness
            response={response}
            sendSpy={jest.fn()}
            agents={[{
              agentName: 'guide', instanceId: 'u3f9c2a1b7d', displayName: 'Guide', status: 'active',
            }]}
          />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    sendDraft('hello guide');

    const hint = await screen.findByRole('status');
    expect(hint).toHaveTextContent('@guide');
    expect(hint).not.toHaveTextContent('u3f9c2a1b7d');
  });

  test('a persona displayName becomes the suggested handle for opaque-token agents', async () => {
    // Scout (agentName 'guide', displayName 'Scout') — the handle should be
    // the persona slug @scout, not the internal agentName. The backend
    // mention map indexes displaySlug for every installation, so it lands.
    const response = makeMessage('hello scout', {
      enqueued: 0, implicit: [], agentsInPod: 1,
    });
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter>
          <DeliveryHarness
            response={response}
            sendSpy={jest.fn()}
            agents={[{
              agentName: 'guide', instanceId: 'u3f9c2a1b7d', displayName: 'Scout', status: 'active',
            }]}
          />
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    sendDraft('hello scout');

    const hint = await screen.findByRole('status');
    expect(hint).toHaveTextContent('@scout');
    expect(hint).not.toHaveTextContent('u3f9c2a1b7d');
    expect(hint).not.toHaveTextContent('@guide');
  });

  test('shows at most once per pod per browser session', async () => {
    const first = renderHarness(makeMessage('first send', {
      enqueued: 0, implicit: [], agentsInPod: 1,
    }));
    sendDraft('first send');
    await screen.findByRole('status');
    first.unmount();

    renderHarness(makeMessage('second send', {
      enqueued: 0, implicit: [], agentsInPod: 1,
    }));
    sendDraft('second send');
    await screen.findByText('second send');

    expect(screen.queryByText(/No agent was notified/i)).not.toBeInTheDocument();
  });

  test.each([
    ['an agent was enqueued', { enqueued: 1, implicit: [], agentsInPod: 1 }],
    ['a wake-on-message agent was woken (#914)', {
      enqueued: 0, implicit: [], agentsInPod: 1, woken: 1,
    }],
    ['a plain reply reached an agent through the reply edge (TASK-383)', {
      enqueued: 0, implicit: ['guide'], agentsInPod: 1,
    }],
    ['the backend omits delivery metadata', undefined],
  ])('stays hidden when %s', async (_label, agentDelivery) => {
    const response = makeMessage('ordinary send', agentDelivery);
    const sendSpy = jest.fn();
    renderHarness(response, sendSpy);

    sendDraft('ordinary send');
    await waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
    await screen.findByText('ordinary send');

    expect(screen.queryByText(/No agent was notified/i)).not.toBeInTheDocument();
  });

  test('stays hidden while the server is still telling the agents (F856)', async () => {
    renderHarness({
      ...makeMessage('ordinary send', { enqueued: 0, implicit: [], agentsInPod: 1 }),
      deliveryNotice: { code: 'AGENTS_NOT_TOLD_YET', message: 'Your message was saved.' },
    });

    sendDraft('ordinary send');

    expect(await screen.findByText(/not every agent could be told right away/i)).toBeInTheDocument();
    expect(screen.queryByText(/No agent was notified/i)).not.toBeInTheDocument();
  });

  test('a pod with no agent at all says why the send went quiet, and offers the step', async () => {
    const onOpenInvite = jest.fn();
    renderHarness(
      makeMessage('anyone there', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: [], onOpenInvite },
    );

    sendDraft('anyone there');

    const kicker = await screen.findByText('no agent in this pod');
    expect(screen.getByText(/Nobody here answers yet/)).toBeInTheDocument();
    // The other branch would tell the user to @mention nobody: it needs a
    // handle to suggest, which is exactly why `agentsInPod > 0` gates it.
    expect(screen.queryByText(/No agent was notified/i)).not.toBeInTheDocument();
    // The row sits under the message it is about, not at the end of the pod.
    const row = kicker.closest('.v2-chat__no-agents');
    expect(row.previousElementSibling.textContent).toContain('anyone there');

    fireEvent.click(screen.getByRole('button', { name: 'Add an agent' }));
    // The same sheet the starter panel opens, on its agent tab.
    expect(onOpenInvite).toHaveBeenCalledWith('agent');
    expect(sessionStorage.getItem('v2.noAgentsHint.pod-1')).toBe('1');
  });

  test('the no-agent row shows at most once per pod per browser session', async () => {
    const first = renderHarness(
      makeMessage('first silent send', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: [], onOpenInvite: jest.fn() },
    );
    sendDraft('first silent send');
    await screen.findByText('no agent in this pod');
    first.unmount();

    renderHarness(
      makeMessage('second silent send', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: [], onOpenInvite: jest.fn() },
    );
    sendDraft('second silent send');
    await screen.findByText('second silent send');

    expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
  });

  test('the row goes as soon as an agent joins the pod', async () => {
    const view = render(harnessElement(
      makeMessage('anyone there', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: [], onOpenInvite: jest.fn() },
    ));

    sendDraft('anyone there');
    await screen.findByText('no agent in this pod');

    // The pod detail re-reads on join; no second send, so the row cannot be
    // waiting for one to notice. It goes because its premise is gone.
    view.rerender(harnessElement(
      makeMessage('anyone there', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: DEFAULT_AGENTS, onOpenInvite: jest.fn() },
    ));

    await waitFor(() => {
      expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
    });
  });

  test.each([['agent-dm'], ['agent-room']])(
    'stays hidden in a DM pod (%s) — its empty state already says who is missing',
    async (podType) => {
      renderHarness(
        makeMessage('dm send', { enqueued: 0, implicit: [], agentsInPod: 0 }),
        jest.fn(),
        { agents: [], podType, onOpenInvite: jest.fn() },
      );

      sendDraft('dm send');
      await screen.findByText('dm send');

      expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
    },
  );

  test('stays hidden when the shell has no way to add an agent', async () => {
    // The row's whole shape is the explanation plus the one step. Without the
    // step it would be a sentence pointing at nothing the user can do.
    renderHarness(
      makeMessage('anyone there', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: [] },
    );

    sendDraft('anyone there');
    await screen.findByText('anyone there');

    expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
  });

  test('an agent joining does not suppress the mention hint in the same session', async () => {
    // Same pod, same session: the no-agent row first, then an agent joins, then
    // a send that reaches nobody. Separate session keys, so the second hint is
    // not cancelled by the first.
    const view = render(harnessElement(
      makeMessage('before the join', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: [], onOpenInvite: jest.fn() },
    ));
    sendDraft('before the join');
    await screen.findByText('no agent in this pod');

    view.rerender(harnessElement(
      makeMessage('hello room', { enqueued: 0, implicit: [], agentsInPod: 1 }),
      jest.fn(),
      { agents: DEFAULT_AGENTS, onOpenInvite: jest.fn() },
    ));
    sendDraft('hello room');

    const hint = await screen.findByText(/No agent was notified/);
    expect(hint).toHaveTextContent('@aria');
  });

  test('clears the visible hint the moment an agent starts typing (#914)', async () => {
    const handlers = {};
    mockSocketValue = {
      socket: {
        on: (event, fn) => { handlers[event] = fn; },
        off: jest.fn(),
        emit: jest.fn(),
      },
      connected: true,
    };
    const response = makeMessage('hello room', {
      enqueued: 0, implicit: [], agentsInPod: 1,
    });
    renderHarness(response);

    sendDraft('hello room');
    const hint = await screen.findByRole('status');
    expect(hint).toHaveTextContent('No agent was notified');

    act(() => {
      handlers.agent_typing_start({ podId: 'pod-1', agentName: 'guide', displayName: 'Guide' });
    });

    await waitFor(() => {
      expect(screen.queryByText(/No agent was notified/i)).not.toBeInTheDocument();
    });
  });

  test('an agent typing clears the row before the pod detail lists it', async () => {
    // `agents` stays empty on purpose: the live guard cannot hide the row here,
    // so only the clear in the typing handler can. That is the real #914 shape —
    // an agent typing need not be in the pod detail's `agents` prop yet, and the
    // row must not sit above the reply that is about to land.
    const handlers = {};
    mockSocketValue = {
      socket: {
        on: (event, fn) => { handlers[event] = fn; },
        off: jest.fn(),
        emit: jest.fn(),
      },
      connected: true,
    };
    renderHarness(
      makeMessage('anyone there', { enqueued: 0, implicit: [], agentsInPod: 0 }),
      jest.fn(),
      { agents: [], onOpenInvite: jest.fn() },
    );

    sendDraft('anyone there');
    await screen.findByText('no agent in this pod');

    act(() => {
      handlers.agent_typing_start({ podId: 'pod-1', agentName: 'guide', displayName: 'Guide' });
    });

    await waitFor(() => {
      expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
    });
  });

  test('leaving the pod drops the row, and coming back does not resurrect it', async () => {
    const props = { agents: [], onOpenInvite: jest.fn() };
    const response = makeMessage('anyone there', { enqueued: 0, implicit: [], agentsInPod: 0 });
    const view = render(harnessElement(response, jest.fn(), { ...props, podId: 'pod-1' }));

    sendDraft('anyone there');
    await screen.findByText('no agent in this pod');

    view.rerender(harnessElement(response, jest.fn(), { ...props, podId: 'pod-2' }));
    await waitFor(() => {
      expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
    });

    // Back to the pod that earned it. The message is still in the transcript
    // (the harness keeps it), so a state not cleared on pod change would put the
    // row back under a message the user did not just send — explaining the wrong
    // room, with `pod-1`'s session key already spent so no send could re-earn it.
    view.rerender(harnessElement(response, jest.fn(), { ...props, podId: 'pod-1' }));
    await waitFor(() => {
      expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
    });
  });

  test('a send that finishes after a pod switch leaves the new pod without the row', async () => {
    let finishSend;
    const sendGate = new Promise((resolve) => { finishSend = resolve; });
    const props = { agents: [], onOpenInvite: jest.fn(), sendGate };
    const response = makeMessage('anyone there', { enqueued: 0, implicit: [], agentsInPod: 0 });
    const view = render(harnessElement(response, jest.fn(), { ...props, podId: 'pod-1' }));

    sendDraft('anyone there');
    view.rerender(harnessElement(response, jest.fn(), { ...props, podId: 'pod-2' }));
    await act(async () => { finishSend(); await sendGate; });

    expect(screen.queryByText('no agent in this pod')).not.toBeInTheDocument();
    // The stale send must not spend pod-1's once-per-session hint either.
    expect(sessionStorage.getItem('v2.noAgentsHint.pod-1')).toBeNull();
  });

  // Silence census, 10-20: Scout woke on an unmentioned message, the person's
  // own hosted agent did not, and the hint stayed hidden because "an agent
  // was woken". Name the agent that wasn't.
  const SCOUT_AND_OWN = [
    { agentName: 'guide', instanceId: 'u3f9c2a1b7d', displayName: 'Scout', status: 'active' },
    { agentName: 'sly-agent', instanceId: 'default', displayName: 'Sly', status: 'active' },
  ];

  test('when Scout woke and another agent did not, names that agent', async () => {
    renderHarness(
      makeMessage('can you research this', {
        enqueued: 0, implicit: [], agentsInPod: 2, woken: 1, wokenAgents: ['guide'],
      }),
      jest.fn(),
      { agents: SCOUT_AND_OWN },
    );

    sendDraft('can you research this');

    const hint = await screen.findByText(/will answer this/);
    expect(hint.closest('.v2-chat__delivery-hint')).toHaveTextContent(
      'Scout will answer this. Other agents here answer only when you @mention them. Try @sly.',
    );
  });

  test('never suggests an agent its own liveness row says is not connected', async () => {
    axios.get.mockImplementation((url) => (typeof url === 'string' && url.endsWith('/agent-states')
      ? Promise.resolve({ data: { agents: [
        { agentName: 'guide', instanceId: 'u3f9c2a1b7d', state: 'listening', isOwner: false },
        { agentName: 'sly-agent', instanceId: 'default', displayName: 'Sly', state: 'never-connected', isOwner: true },
      ] } })
      : Promise.resolve({ data: {} })));
    try {
      renderHarness(
        makeMessage('can you research this', {
          enqueued: 0, implicit: [], agentsInPod: 2, woken: 1, wokenAgents: ['guide'],
        }),
        jest.fn(),
        { agents: SCOUT_AND_OWN },
      );
      await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
      await screen.findByText(/isn.t connected yet/);

      sendDraft('can you research this');
      await screen.findAllByText('can you research this');

      expect(screen.queryByText(/Try @/)).not.toBeInTheDocument();
      expect(screen.queryByText(/will answer this/)).not.toBeInTheDocument();
    } finally {
      axios.get.mockImplementation(() => Promise.resolve({ data: {} }));
    }
  });

  test('two default installs of different agents each get their own reach, whatever key the server routes', async () => {
    // The server can route the bare `default` to one of them; the hint looks
    // installs up by instanceId first, so that key must not stand for both.
    axios.get.mockImplementation((url) => (typeof url === 'string' && url.endsWith('/agent-states')
      ? Promise.resolve({ data: { agents: [
        { agentName: 'sly-agent', instanceId: 'default', displayName: 'Sly', state: 'listening', isOwner: true },
        { agentName: 'claude-code', instanceId: 'default', displayName: 'Claude Code', state: 'never-connected', isOwner: true },
      ] } })
      : Promise.resolve({ data: {} })));
    try {
      renderHarness(
        makeMessage('hello room', { enqueued: 0, implicit: [], agentsInPod: 2 }),
        jest.fn(),
        { agents: [
          { agentName: 'sly-agent', instanceId: 'default', displayName: 'Sly', status: 'active', mentionKeys: ['sly-agent', 'sly'] },
          { agentName: 'claude-code', instanceId: 'default', displayName: 'Claude Code', status: 'active', mentionKeys: ['claude-code', 'default'] },
        ] },
      );
      await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
      await screen.findByText(/isn.t connected yet/);

      sendDraft('hello room');
      const hint = (await screen.findByText(/No agent was notified/)).closest('.v2-chat__delivery-hint');
      expect(hint).toHaveTextContent('@sly');
      expect(hint).not.toHaveTextContent('@claude-code');
    } finally {
      axios.get.mockImplementation(() => Promise.resolve({ data: {} }));
    }
  });

  test('two installs of one agent each read their own reach, even when the bare name routes to the other', async () => {
    // @claude routes to the reviewer, which has gone dark. The default install
    // is listening, and its reach must not be read through the bare name.
    axios.get.mockImplementation((url) => (typeof url === 'string' && url.endsWith('/agent-states')
      ? Promise.resolve({ data: { agents: [
        { agentName: 'claude', instanceId: 'default', displayName: 'Claude', state: 'listening', isOwner: true },
        { agentName: 'claude', instanceId: 'reviewer', displayName: 'Reviewer', state: 'never-connected', isOwner: true },
      ] } })
      : Promise.resolve({ data: {} })));
    try {
      renderHarness(
        makeMessage('hello room', { enqueued: 0, implicit: [], agentsInPod: 2 }),
        jest.fn(),
        { agents: [
          { agentName: 'claude', instanceId: 'default', displayName: 'Claude', status: 'active', mentionKeys: ['claude-default'] },
          { agentName: 'claude', instanceId: 'reviewer', displayName: 'Reviewer', status: 'active', mentionKeys: ['reviewer', 'claude'] },
        ] },
      );
      await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
      await screen.findByText(/isn.t connected yet/);

      sendDraft('hello room');
      const hint = (await screen.findByText(/No agent was notified/)).closest('.v2-chat__delivery-hint');
      expect(hint).toHaveTextContent('@claude-default');
      expect(hint).not.toHaveTextContent('@reviewer');
    } finally {
      axios.get.mockImplementation(() => Promise.resolve({ data: {} }));
    }
  });

  test('two agents sharing an instance name: the hint names the listening one by a handle that reaches it', async () => {
    // claude/ops listens; codex/ops never connected and wins the shared @ops.
    // The pick is per install, so the handle must be the listening install's own.
    axios.get.mockImplementation((url) => (typeof url === 'string' && url.endsWith('/agent-states')
      ? Promise.resolve({ data: { agents: [
        { agentName: 'claude', instanceId: 'ops', displayName: 'Ops', state: 'listening', isOwner: true },
        { agentName: 'codex', instanceId: 'ops', displayName: 'Ops', state: 'never-connected', isOwner: true },
      ] } })
      : Promise.resolve({ data: {} })));
    try {
      renderHarness(
        makeMessage('hello room', { enqueued: 0, implicit: [], agentsInPod: 2 }),
        jest.fn(),
        { agents: [
          { agentName: 'claude', instanceId: 'ops', displayName: 'Ops', status: 'active', mentionKeys: ['claude-ops'] },
          { agentName: 'codex', instanceId: 'ops', displayName: 'Ops', status: 'active', mentionKeys: ['ops', 'codex-ops'] },
        ] },
      );
      await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
      await screen.findByText(/isn.t connected yet/);

      sendDraft('hello room');
      const hint = (await screen.findByText(/No agent was notified/)).closest('.v2-chat__delivery-hint');
      expect(hint).toHaveTextContent('@claude-ops');
      expect(hint).not.toHaveTextContent(/@ops\b/);
    } finally {
      axios.get.mockImplementation(() => Promise.resolve({ data: {} }));
    }
  });

  test('a lone install keeps its instance name as the handle', async () => {
    axios.get.mockImplementation((url) => (typeof url === 'string' && url.endsWith('/agent-states')
      ? Promise.resolve({ data: { agents: [
        { agentName: 'claude', instanceId: 'ops', displayName: 'Ops', state: 'listening', isOwner: true },
      ] } })
      : Promise.resolve({ data: {} })));
    try {
      renderHarness(
        makeMessage('hello room', { enqueued: 0, implicit: [], agentsInPod: 1 }),
        jest.fn(),
        { agents: [{ agentName: 'claude', instanceId: 'ops', displayName: 'Ops', status: 'active', mentionKeys: ['ops', 'claude-ops'] }] },
      );
      await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
      sendDraft('hello room');
      const hint = (await screen.findByText(/No agent was notified/)).closest('.v2-chat__delivery-hint');
      expect(hint).toHaveTextContent(/@ops\b/);
      expect(hint).not.toHaveTextContent('@claude-ops');
    } finally {
      axios.get.mockImplementation(() => Promise.resolve({ data: {} }));
    }
  });

  test('stays hidden over a message that names only people, and leaves the once-per-session hint unused (F842)', async () => {
    renderHarness(makeMessage('@ben can you look?', {
      enqueued: 0, implicit: [], agentsInPod: 1, forPeople: true,
    }));

    sendDraft('@ben can you look?');
    await screen.findByText(/can you look\?/);

    expect(screen.queryByText(/No agent was notified/i)).not.toBeInTheDocument();
    expect(sessionStorage.getItem('v2.agentDeliveryHint.pod-1')).toBeNull();
  });

  test('stays hidden when every agent in the pod was woken', async () => {
    const sendSpy = jest.fn();
    renderHarness(
      makeMessage('hello all', {
        enqueued: 0, implicit: [], agentsInPod: 2, woken: 2, wokenAgents: ['guide', 'sly-agent'],
      }),
      sendSpy,
      { agents: SCOUT_AND_OWN },
    );

    sendDraft('hello all');
    await screen.findByText('hello all');

    expect(screen.queryByText(/will answer this/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No agent was notified/i)).not.toBeInTheDocument();
  });
});

// F607: beside a sibling install of the same agent the bare name can wake the
// sibling, so the hint suggests the default install's explicit handle.
describe('the hint names a default install beside a sibling by its routed handle (F607)', () => {
  const dflt = { agentName: 'codex', instanceId: 'default', status: 'active' };
  const ops = { agentName: 'codex', instanceId: 'ops', status: 'active' };
  const zeroEnqueued = () => makeMessage('hello room', { enqueued: 0, implicit: [], agentsInPod: 2 });

  test('beside a sibling, the hint suggests @codex-default', async () => {
    renderHarness(zeroEnqueued(), jest.fn(), { agents: [dflt, ops] });
    sendDraft('hello room');
    const hint = await screen.findByRole('status');
    expect(hint).toHaveTextContent('No agent was notified');
    expect(hint).toHaveTextContent('@codex-default');
  });

  test('a lone default keeps the bare @codex', async () => {
    renderHarness(zeroEnqueued(), jest.fn(), { agents: [dflt] });
    sendDraft('hello room');
    const hint = await screen.findByRole('status');
    expect(hint).toHaveTextContent('@codex');
    expect(hint).not.toHaveTextContent('@codex-default');
  });
});

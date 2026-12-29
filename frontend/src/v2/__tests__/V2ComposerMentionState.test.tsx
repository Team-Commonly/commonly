// @ts-nocheck
// #891 surface 1 — compose-time honesty about mentioned agents. The moment a
// draft mentions an agent that cannot hear it, the composer says so:
// certainty-matched copy (never-connected flat, gone-dark hedged), fix
// command only when the endpoint attached one (owner), and the typeahead
// itself carries the state so a dead mention is never offered silently.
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

describe('V2Composer mention-state honesty (#891 surface 1)', () => {
  test('mentioning a never-connected agent warns the OWNER with the fix command', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: true, fixCommand: 'commonly agent run sam-agent',
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: 'hey @sam-agent can you look' },
    });

    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toContain("isn't connected");
    expect(warning.textContent).toContain('commonly agent run sam-agent');
  });

  test('from a Windows browser, the owner\'s fix is the line PowerShell runs (F342)', async () => {
    const realUserAgent = window.navigator.userAgent;
    Object.defineProperty(window.navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', configurable: true });
    try {
      mockStates([{
        agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: true, fixCommand: 'commonly agent run sam-agent',
      }]);
      renderChat(makeDetail());
      await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
      fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
        target: { value: 'hey @sam-agent can you look' },
      });
      const warning = await screen.findByTestId('mention-state-warning');
      expect(warning.textContent).toContain('commonly.cmd agent run sam-agent');
    } finally {
      Object.defineProperty(window.navigator, 'userAgent', { value: realUserAgent, configurable: true });
    }
  });

  test('an agent Bring your own can connect offers Connect, not a command that can\'t run', async () => {
    mockStates([{
      agentName: 'sam-agent',
      instanceId: 'default',
      state: 'never-connected',
      isOwner: true,
      fixCommand: 'commonly agent run sam-agent',
      connectPodId: 'pod-1',
      noSavedKey: true,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: 'hey @sam-agent can you look' },
    });

    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning).toHaveTextContent("@sam-agent isn't connected");
    expect(warning).not.toHaveTextContent('commonly agent run');
    expect(warning.querySelector('a')).toHaveAttribute(
      'href',
      '/v2/agents/byo?pod=pod-1&name=sam-agent&instanceId=default&reconnect=1',
    );
  });

  test('a NON-owner gets the explanation without the instruction', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: false,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent ping' },
    });

    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toContain('Its owner can connect it');
    expect(warning.textContent).not.toContain('commonly agent run');
  });

  // F844: an agent placed on a computer has no command and no Connect link.
  test.each([true, false])('nobody is told that the owner of a placed agent can connect it (owner: %s)', async (isOwner) => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner, placed: true,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent ping' },
    });

    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning).toHaveTextContent("@sam-agent isn't connected — it won't see this.");
    expect(warning).not.toHaveTextContent('owner');
  });

  // An agent room's row names whoever opened it, so a guest reads as its owner
  // there, and the server takes the command off. Its real owner can still connect it.
  test('a guest in another agent\'s room is still told that its owner can connect it', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: true,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent ping' },
    });

    expect(await screen.findByTestId('mention-state-warning')).toHaveTextContent('Its owner can connect it.');
  });

  test('gone-dark copy is hedged, never flat', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'gone-dark', isOwner: false,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent still there?' },
    });

    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toContain('may not answer');
    expect(warning.textContent).not.toContain("isn't connected");
  });

  test('a push webhook whose last delivery failed says so, not that it stopped checking in', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'gone-dark', isOwner: true,
      fixCommand: 'Run the program behind your webhook URL.',
      deliveryError: { at: new Date().toISOString(), kind: 'http', status: 502 },
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam' },
    });
    const option = await screen.findByRole('option');
    expect(option.textContent).toContain("didn't get the last message");
    expect(option.textContent).not.toContain('checked in');

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent still there?' },
    });
    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toBe("@sam-agent didn't get the last message and may not get this one. Fix: Run the program behind your webhook URL.");
  });

  // F781: `default` is never a handle key (a typed @default reads only the
  // install the server routes it to). An agent whose runtime name is itself
  // `default` then had no key for the picker's lookups and lost its reach line.
  test('an agent whose runtime name is default still says it is not connected in the picker', async () => {
    mockStates([{
      agentName: 'default', instanceId: 'default', state: 'never-connected', isOwner: true,
      fixCommand: 'commonly agent run default',
    }]);
    renderChat(makeDetail({ agents: [{ agentName: 'default', instanceId: 'default', displayName: 'Default' }] }));
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@def' },
    });
    const option = await screen.findByRole('option');
    expect(option.textContent).toContain("not connected, can't answer");
  });

  test('an agent used only over MCP is marked in the picker, and the warning says how it can hear', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: true,
      fixCommand: 'commonly agent run sam-agent', mcpOnly: true,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam' },
    });
    const option = await screen.findByRole('option');
    expect(option.textContent).toContain("opens in its app, won't hear mentions");

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent can you look' },
    });
    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toContain('only reads the pod when you open it in its app');
    expect(warning.textContent).toContain('commonly agent run sam-agent');
    expect(warning.textContent).not.toContain("isn't connected");
  });

  test('an MCP-only key made on the page offers Connect, not a run command that can\'t find the key', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: true,
      fixCommand: 'commonly agent run sam-agent', mcpOnly: true, noSavedKey: true, connectPodId: 'pod-1',
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent can you look' },
    });
    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toContain('only reads the pod when you open it in its app');
    expect(warning.textContent).not.toContain('commonly agent run');
    expect(warning.querySelector('a')).not.toBeNull();
  });

  test('a non-owner of an MCP-only agent hears why, with no command', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: false, mcpOnly: true,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent ping' },
    });
    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toBe("@sam-agent won't hear this mention. It only reads the pod when its owner opens it in its app.");
  });

  test('a listening agent draws no warning at all', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'listening', isOwner: true,
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam-agent all good' },
    });

    expect(screen.queryByTestId('mention-state-warning')).not.toBeInTheDocument();
  });

  test('the typeahead itself carries the state for a dead agent', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: true, fixCommand: 'commonly agent run sam-agent',
    }]);
    renderChat(makeDetail());
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: '@sam' },
    });

    const option = await screen.findByRole('option');
    expect(option.textContent).toContain("not connected");
  });
});

// F607: beside a sibling install the composer inserts the default's explicit
// `<agentName>-default` handle, so that handle has to carry the warning too.
describe('the default install\'s explicit handle carries its state (F607)', () => {
  test('@<agentName>-default of a disconnected default shows the warning', async () => {
    mockStates([{
      agentName: 'sam-agent', instanceId: 'default', state: 'never-connected', isOwner: true, fixCommand: 'commonly agent run sam-agent',
    }]);
    renderChat(makeDetail({
      agents: [
        { agentName: 'sam-agent', instanceId: 'default', displayName: 'Sam Agent' },
        { agentName: 'sam-agent', instanceId: 'ops', displayName: 'Ops' },
      ],
    }));
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));

    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), {
      target: { value: 'hey @sam-agent-default can you look' },
    });

    const warning = await screen.findByTestId('mention-state-warning');
    expect(warning.textContent).toContain("isn't connected");
  });
});

// F645: a picker row reads as the name people know, beside the handle it inserts.
describe('the @ picker reads display names (F645)', () => {
  test('rows show the display name and the handle, never the runtime name', async () => {
    mockStates([]);
    renderChat(makeDetail({
      members: [
        { _id: 'u1', username: 'solo-user', isBot: false },
        { _id: 'b1', username: 'claude-code-gw3-claude', isBot: true, displayLabel: 'gw3-claude' },
        { _id: 'h2', username: 'growth-t002-10160904a', displayName: 'Alex', isBot: false },
      ],
      agents: [{ agentName: 'claude-code', instanceId: 'gw3-claude', displayName: 'Claude Code' }],
    }));
    const input = screen.getByPlaceholderText(/message my workspace/i);
    fireEvent.change(input, { target: { value: '@gw3' } });

    const option = await screen.findByRole('option');
    expect(option.querySelector('.v2-mention-item__label').textContent).toBe('Claude Code');
    expect(option.textContent).toContain('@gw3-claude');
    expect(option.textContent).not.toMatch(/claude-code(?!-)/);

    fireEvent.change(input, { target: { value: '@ale' } });
    const person = await screen.findByRole('option');
    expect(person.querySelector('.v2-mention-item__label').textContent).toBe('Alex');
    expect(person.textContent).toContain('@growth-t002-10160904a');
  });
});

// ADR-038 (F657): the inspector shows where agents are working from the
// thread's own agent-states read, so the layout gets each read with its pod.
describe('the agent-states read reaches the inspector', () => {
  test('each read is handed up with its pod, work and all', async () => {
    const work = { repo: 'github.com/team/app', branch: 'main', paths: ['a.ts'], pathsTruncated: false, untrackedCount: 0 };
    mockStates([{ agentName: 'sam-agent', instanceId: 'default', state: 'listening', isOwner: false, work }]);
    const onAgentStates = jest.fn();
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter>
          <V2Thread detail={makeDetail()} onAgentStates={onAgentStates} />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(onAgentStates).toHaveBeenCalledWith('p1', [
      expect.objectContaining({ agentName: 'sam-agent', work }),
    ]));
  });
});

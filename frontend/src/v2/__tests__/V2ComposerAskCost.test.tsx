// @ts-nocheck
// F781: a pod member who @s an agent someone else installed sees whose turns
// the answer spends, named by the owner's label, and never a count of them.
import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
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

const typeMention = async (row, text = '@sam-agent can you look?') => {
  mockStates([{ agentName: 'sam-agent', instanceId: 'default', isOwner: false, ...row }]);
  renderChat(makeDetail());
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
  fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), { target: { value: text } });
};

describe('V2Composer: whose turns an ask spends (F781)', () => {
  test('a hosted or native agent answers on its owner\'s daily turns, by name, with no count', async () => {
    await typeMention({ state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Ana' } });
    const note = await screen.findByTestId('mention-ask-note');
    expect(note.textContent).toBe("@sam-agent answers on Ana's daily turns.");
    expect(note.textContent).not.toMatch(/\d/);
  });

  test('an agent its owner runs names only the owner\'s own setup, never a computer or an account', async () => {
    await typeMention({ state: 'listening', askCost: { kind: 'own-setup', owner: 'Ana' } });
    const note = await screen.findByTestId('mention-ask-note');
    expect(note.textContent).toBe("@sam-agent runs on Ana's own setup.");
    expect(note.textContent).not.toMatch(/computer|account/i);
  });

  test('an owner who approves others\' requests first is named as the approver', async () => {
    await typeMention({
      state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Ana', approvesFirst: true, approver: 'Ana' },
    });
    const note = await screen.findByTestId('mention-ask-note');
    expect(note.textContent).toBe("@sam-agent answers on Ana's daily turns. Ana approves requests from others before it answers.");
  });

  test('without a readable owner, it says "its owner"', async () => {
    await typeMention({ state: 'reachable', askCost: { kind: 'own-setup', approvesFirst: true } });
    const note = await screen.findByTestId('mention-ask-note');
    expect(note.textContent).toBe("@sam-agent runs on its owner's own setup. Its owner approves requests from others before it answers.");
  });

  test('an agent that can\'t hear the mention gets the reach warning instead', async () => {
    await typeMention({ state: 'never-connected', askCost: { kind: 'own-setup', owner: 'Ana' } });
    expect(await screen.findByTestId('mention-state-warning')).toBeInTheDocument();
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  test('the agent\'s owner, whose row carries no cost, sees no line', async () => {
    await typeMention({ state: 'reachable', isOwner: true });
    await screen.findByDisplayValue('@sam-agent can you look?');
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  test('a draft without the mention shows no line', async () => {
    await typeMention({ state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Ana' } }, 'sam-agent, no at sign');
    await screen.findByDisplayValue('sam-agent, no at sign');
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  test('a mention by the handle the composer inserts, a display-name slug, gets the line', async () => {
    mockStates([{
      agentName: 'claude', instanceId: 'default', isOwner: false, state: 'reachable',
      askCost: { kind: 'owner-turns', owner: 'Ana' },
    }]);
    renderChat(makeDetail({ agents: [{ agentName: 'claude', instanceId: 'default', displayName: 'Review Buddy' }] }));
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), { target: { value: '@review-buddy can you look?' } });
    const note = await screen.findByTestId('mention-ask-note');
    expect(note.textContent).toBe("@review-buddy answers on Ana's daily turns.");
  });

  // Two installs of one agent: the server routes `@claude` to one of them
  // (its mentionKeys), and the line must be that install's, never the other's.
  const twoClaudes = [
    { agentName: 'claude', instanceId: 'default', displayName: 'Claude', mentionKeys: ['claude-default'] },
    { agentName: 'claude', instanceId: 'reviewer', displayName: 'Reviewer', mentionKeys: ['claude', 'reviewer'] },
  ];
  const askClaude = async (states) => {
    mockStates(states);
    renderChat(makeDetail({ agents: twoClaudes }));
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), { target: { value: '@claude can you look?' } });
  };
  test('with two installs of one agent, a mention gets the line of the install the server routes it to', async () => {
    // The routed install's row comes first: a guess by agentName alone would
    // take the last row, the other install's.
    await askClaude([
      { agentName: 'claude', instanceId: 'reviewer', isOwner: false, state: 'reachable', askCost: { kind: 'own-setup', owner: 'Bo' } },
      { agentName: 'claude', instanceId: 'default', isOwner: false, state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Ana' } },
    ]);
    const note = await screen.findByTestId('mention-ask-note');
    expect(note.textContent).toBe("@claude runs on Bo's own setup.");
  });
  test('a mention routed to an install with no state here shows no line, not another install\'s', async () => {
    await askClaude([
      { agentName: 'claude', instanceId: 'default', isOwner: false, state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Ana' } },
    ]);
    await screen.findByDisplayValue('@claude can you look?');
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  // `default` is every default install's instanceId, so it is never guessed
  // from one install's row. When the server routes it to one install, it
  // reaches that install as surely as `@claude` does, and gets its line.
  test.each(['@claude help', '@default help'])('%s, routed by the server to another person\'s listening install, gets its line', async (text) => {
    mockStates([
      { agentName: 'codex', instanceId: 'default', isOwner: false, state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Cy' } },
      { agentName: 'claude', instanceId: 'default', isOwner: false, state: 'listening', askCost: { kind: 'own-setup', owner: 'Ana' } },
    ]);
    renderChat(makeDetail({ agents: [
      { agentName: 'claude', instanceId: 'default', displayName: 'Claude', mentionKeys: ['claude', 'claude-default', 'default'] },
      { agentName: 'codex', instanceId: 'default', displayName: 'Codex', mentionKeys: ['codex', 'codex-default'] },
    ] }));
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), { target: { value: text } });
    const note = await screen.findByTestId('mention-ask-note');
    expect(note.textContent).toBe(`${text.split(' ')[0]} runs on Ana's own setup.`);
  });
  // Renders the pod, types `control` and waits for its line, so the rows have
  // landed and the line can show; then types `draft` and returns.
  const typeAfterControl = async (states, podAgents, control, controlLine, draft) => {
    mockStates(states);
    renderChat(makeDetail({ agents: podAgents }));
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/agent-states'), expect.anything()));
    const box = screen.getByPlaceholderText(/message my workspace/i);
    fireEvent.change(box, { target: { value: control } });
    expect((await screen.findByTestId('mention-ask-note')).textContent).toBe(controlLine);
    fireEvent.change(box, { target: { value: draft } });
    await screen.findByDisplayValue(draft);
    await act(async () => { await Promise.resolve(); });
  };
  const claudeAndCodex = [
    { agentName: 'claude', instanceId: 'default', isOwner: false, state: 'listening', askCost: { kind: 'own-setup', owner: 'Ana' } },
    { agentName: 'codex', instanceId: 'default', isOwner: false, state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Cy' } },
  ];
  test.each([
    ['no install', ['claude'], ['codex']],
    ['two installs', ['claude', 'default'], ['codex', 'default']],
  ])('`default` the server routes to %s shows no line, though a routed handle in the same pod does', async (_how, claudeKeys, codexKeys) => {
    await typeAfterControl(claudeAndCodex, [
      { agentName: 'claude', instanceId: 'default', displayName: 'Claude', mentionKeys: claudeKeys },
      { agentName: 'codex', instanceId: 'default', displayName: 'Codex', mentionKeys: codexKeys },
    ], '@claude help', "@claude runs on Ana's own setup.", '@default help');
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  // An agent whose own name is `default`: its agentName is not a handle for
  // `@default`, which only the server's routing names.
  const agentNamedDefault = [
    { agentName: 'default', instanceId: 'default', isOwner: false, state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Ana' } },
    { agentName: 'default', instanceId: 'reviewer', isOwner: false, state: 'listening', askCost: { kind: 'own-setup', owner: 'Bo' } },
  ];
  test('an agent named `default`: a typed @default shows the routed install\'s line, never the other install\'s', async () => {
    await typeAfterControl(agentNamedDefault, [
      { agentName: 'default', instanceId: 'default', displayName: 'Main', mentionKeys: ['default-default', 'default'] },
      { agentName: 'default', instanceId: 'reviewer', displayName: 'Reviewer', mentionKeys: ['default-reviewer', 'reviewer'] },
    ], '@reviewer help', "@reviewer runs on Bo's own setup.", '@default help');
    expect((await screen.findByTestId('mention-ask-note')).textContent).toBe("@default answers on Ana's daily turns.");
  });
  test('an agent named `default`: a typed @default the server routes nowhere shows no line', async () => {
    await typeAfterControl(agentNamedDefault, [
      { agentName: 'default', instanceId: 'default', displayName: 'Main', mentionKeys: ['default-default'] },
      { agentName: 'default', instanceId: 'reviewer', displayName: 'Reviewer', mentionKeys: ['default-reviewer', 'reviewer'] },
    ], '@reviewer help', "@reviewer runs on Bo's own setup.", '@default help');
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  // The server lowercases an instanceId before it claims a key, so `Default`
  // is the default install: it is reached by `<agentName>-default`, and is
  // never guessed into `@default`.
  test('an instanceId of `Default` is the default install', async () => {
    await typeAfterControl([
      { agentName: 'claude', instanceId: 'Default', isOwner: false, state: 'listening', askCost: { kind: 'own-setup', owner: 'Ana' } },
    ], [{ agentName: 'claude', instanceId: 'Default', displayName: 'Claude' }],
    '@claude-default help', "@claude-default runs on Ana's own setup.", '@default help');
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  // A display name that slugs to `default` is not a guess for `@default`
  // either: without the server's routing, the typed handle names nothing.
  test('a display name that slugs to `default` does not take @default', async () => {
    await typeAfterControl([
      { agentName: 'claude', instanceId: 'default', isOwner: false, state: 'listening', askCost: { kind: 'own-setup', owner: 'Ana' } },
    ], [{ agentName: 'claude', instanceId: 'default', displayName: 'Default' }],
    '@claude help', "@claude runs on Ana's own setup.", '@default help');
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });

  test.each([
    ['still loading', () => new Promise(() => {})],
    ['failed', () => Promise.reject(new Error('read failed'))],
  ])('moving to another pod whose read is %s shows nothing from the last pod', async (_how, nextRead) => {
    axios.get.mockImplementation((url) => {
      if (typeof url !== 'string' || !url.endsWith('/agent-states')) return Promise.resolve({ data: {} });
      if (url.includes('/p1/')) {
        return Promise.resolve({ data: { agents: [{
          agentName: 'sam-agent', instanceId: 'default', isOwner: false, state: 'reachable',
          askCost: { kind: 'owner-turns', owner: 'Ana', approvesFirst: true, approver: 'Ana' },
        }] } });
      }
      return nextRead();
    });
    const view = renderChat(makeDetail());
    fireEvent.change(screen.getByPlaceholderText(/message my workspace/i), { target: { value: '@sam-agent hi' } });
    // The first pod's line shows, so its rows are in hand.
    expect(await screen.findByTestId('mention-ask-note')).toBeInTheDocument();

    view.rerender(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter>
          <V2Thread detail={makeDetail({ pod: { _id: 'p2', name: 'Other Pod', type: 'chat' } })} />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/p2/agent-states'), expect.anything()));
    fireEvent.change(screen.getByPlaceholderText(/message other pod/i), { target: { value: '@sam-agent hi again' } });
    await screen.findByDisplayValue('@sam-agent hi again');
    expect(screen.queryByTestId('mention-ask-note')).not.toBeInTheDocument();
  });
});

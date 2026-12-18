// @ts-nocheck
// The default agent name follows where it runs (C14 rehearsal, 2026-10-20).
// "Run it here" takes `<user>-agent`. When "Use my own agent" defaulted to the
// same name, a person who had just started a hosted agent was refused at the
// token step with "Commonly runs this agent, so it has no runtime token": the
// own agent shared the hosted one's name.
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import { PERSONA_CARDS } from '../agents/personaCatalogData';
import { toOtherWays } from '../__testkit__/byoHostedDefault';

// Keep setup request assertions independent of funnel telemetry.
jest.mock('../utils/byoTelemetry', () => ({ recordByoStep: jest.fn() }));

jest.mock('../components/V2NavRail', () => () => null);
jest.mock('axios', () => {
  const mock = {
    get: jest.fn(),
    post: jest.fn(),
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
  currentUser: { _id: 'u1', username: 'sam' },
  user: { _id: 'u1', username: 'sam' },
  token: 'user-jwt',
  loading: false,
  error: null,
  isAuthenticated: true,
  register: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
  updateProfile: jest.fn(),
};

const pods = [{ _id: 'p1', name: 'Workspace', type: 'chat' }];

// Hosting on, so the page asks where the agent runs.
const mockGet = (roster = []) => {
  axios.get.mockImplementation((url) => {
    if (url === '/api/registry/pods/p1/agents') return Promise.resolve({ data: {
      agents: roster.map((row) => ({ instanceId: 'default', ...row })),
    } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured: true, caps: { agentsPerUser: 1, turnsPerDay: 30 } } });
    }
    if (url === '/api/pods') return Promise.resolve({ data: pods });
    return Promise.resolve({ data: {} });
  });
};

const renderAt = (path = '/v2/agents/byo') => {
  window.history.pushState({}, '', path);
  return render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter initialEntries={[path]}>
        <V2AgentBYO />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
};

const nameInput = () => screen.getByPlaceholderText('my-mcp-agent');

afterEach(() => {
  jest.clearAllMocks();
  authValue.currentUser.username = 'sam';
  window.history.pushState({}, '', '/');
});

describe('BYO default agent name follows where it runs', () => {
  test('pressing the connect action keeps the name field focused until click', async () => {
    mockGet();
    renderAt();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    const action = screen.getByRole('button', { name: /get my connect command/i });
    await waitFor(() => expect(action).toBeEnabled());
    nameInput().focus();
    expect(nameInput()).toHaveFocus();
    expect(fireEvent.mouseDown(action, { cancelable: true })).toBe(false);
    expect(nameInput()).toHaveFocus();
    const moreWays = screen.getByTestId('byo-more-ways').querySelector('summary');
    expect(fireEvent.mouseDown(moreWays, { cancelable: true })).toBe(false);
    expect(nameInput()).toHaveFocus();
  });

  test('reconnect deep link keeps the name and rotates a revoked key with one action', async () => {
    mockGet([{ name: 'local', installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_new' } });
    renderAt('/v2/agents/byo?pod=p1&name=local&reconnect=1');
    await waitFor(() => expect(screen.getByTestId('byo-connection-state'))
      .toHaveTextContent('Disconnected: key revoked'), { timeout: 5000 });
    expect(nameInput()).toHaveValue('local');
    expect(axios.get.mock.calls.some(([url]) => url.startsWith('/api/registry/agents/next-free-name?'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith(
      '/api/registry/pods/p1/agents/local/runtime-tokens',
      { label: 'BYO MCP — replacement', force: true, instanceId: 'default', connectCode: true }, expect.anything(),
    ));
  });

  // F516: an owner back for an agent whose first command was never run gets a
  // new command in one click; the unused key had nothing to lose.
  test('a never-connected agent from a connect link gets a new command in one click', async () => {
    mockGet([{ name: 'walk-pending', installedBy: 'u1', runtime: { runtimeType: 'claude-code' },
      connection: { state: 'never', lastSeenAt: null } }]);
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_new' } });
    renderAt('/v2/agents/byo?pod=p1&name=walk-pending&instanceId=default&reconnect=1');
    await waitFor(() => expect(screen.getByTestId('byo-finish-connect'))
      .toHaveTextContent('walk-pending’s first command can’t be shown again'), { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: 'Get a new connect command' }));
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith(
      '/api/registry/pods/p1/agents/walk-pending/runtime-tokens',
      { label: 'BYO MCP — replacement', force: true, instanceId: 'default', connectCode: true }, expect.anything(),
    ));
    expect(axios.post.mock.calls.some(([url]) => url === '/api/registry/install')).toBe(false);
    expect(screen.queryByTestId('byo-replace-key-confirmation')).toBeNull();
    expect((await screen.findAllByText(/cm_agent_new/)).length).toBeGreaterThan(0);
  });

  test.each([
    ['someone else’s agent', '&reconnect=1', { installedBy: 'u2' }],
    ['no connect link', '', {}],
    ['a key a tools-only client uses', '&reconnect=1', { connection: { state: 'never', lastSeenAt: null, keyUsed: true } }],
  ])('%s: the key is never replaced in one click', async (_label, linkTail, override) => {
    mockGet([{ name: 'walk-pending', installedBy: 'u1', runtime: { runtimeType: 'claude-code' },
      connection: { state: 'never', lastSeenAt: null }, ...override }]);
    renderAt(`/v2/agents/byo?pod=p1&name=walk-pending&instanceId=default${linkTail}`);
    if (!linkTail) {
      await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('byo-mode-byo'));
    }
    await waitFor(() => expect(screen.getByTestId('byo-connection-state')).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.queryByTestId('byo-finish-connect')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Get a new connect command' })).toBeNull();
  });

  test('choosing Run it here from the connect link does not replace the key', async () => {
    mockGet([{ name: 'walk-pending', installedBy: 'u1', runtime: { runtimeType: 'claude-code' },
      connection: { state: 'never', lastSeenAt: null } }]);
    renderAt('/v2/agents/byo?pod=p1&name=walk-pending&instanceId=default&reconnect=1');
    await waitFor(() => expect(screen.getByTestId('byo-finish-connect')).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    expect(screen.queryByTestId('byo-finish-connect')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Get a new connect command' })).toBeNull();
  });

  // F353 (Growth re-walk, 11-08): reconnecting a Codex agent opened on Claude
  // Code and printed `commonly agent run gw-codex --adapter claude`.
  test('a reconnect opens on the harness the agent runs, so the command names codex', async () => {
    mockGet([{ name: 'gw-codex', installedBy: 'u1', runtime: { runtimeType: 'codex' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_new' } });
    renderAt('/v2/agents/byo?pod=p1&name=gw-codex&reconnect=1');
    await waitFor(() => expect(screen.getByTestId('byo-connection-state'))
      .toHaveTextContent('Disconnected: key revoked'), { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(document.body.textContent).toMatch(/agent run gw-codex[^\n]*--adapter codex/), { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/--adapter claude/);
  });

  // CodeRabbit r4507271127: a revoked seat reached by typing its name, without
  // reconnect=1, offers Reconnect too, so it must open on its harness as well.
  test('typing a revoked Codex seat\'s name without a reconnect link opens on codex', async () => {
    mockGet([{ name: 'gw-codex', installedBy: 'u1', runtime: { runtimeType: 'codex' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    renderAt('/v2/agents/byo?pod=p1&name=gw-codex');
    await waitFor(() => expect(screen.getByTestId('byo-connection-state'))
      .toHaveTextContent('Disconnected: key revoked'), { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId('byo-runner-codex')).toHaveAttribute('aria-pressed', 'true'));
  });

  // CodeRabbit r4507311218: moving the name from a Codex seat to a Claude seat
  // moves the default with it.
  test('the default follows the seat when the name moves to another one', async () => {
    mockGet([
      { name: 'gw-codex', installedBy: 'u1', runtime: { runtimeType: 'codex' }, connection: { state: 'revoked', lastSeenAt: null } },
      { name: 'gw-claude', installedBy: 'u1', runtime: { runtimeType: 'claude-code' }, connection: { state: 'revoked', lastSeenAt: null } },
    ]);
    renderAt('/v2/agents/byo?pod=p1&name=gw-codex&reconnect=1');
    await waitFor(() => expect(screen.getByTestId('byo-runner-codex')).toHaveAttribute('aria-pressed', 'true'), { timeout: 5000 });
    fireEvent.change(nameInput(), { target: { value: 'gw-claude' } });
    await waitFor(() => expect(screen.getByTestId('byo-runner-claude')).toHaveAttribute('aria-pressed', 'true'), { timeout: 5000 });
  });

  // CodeRabbit r4507373296: until the lookup for a new name lands, the old
  // seat's Reconnect must not show under it.
  test('a name change drops the previous seat\'s connection before the next lookup lands', async () => {
    mockGet([{ name: 'gw-codex', installedBy: 'u1', runtime: { runtimeType: 'codex' }, connection: { state: 'revoked', lastSeenAt: null } }]);
    renderAt('/v2/agents/byo?pod=p1&name=gw-codex&reconnect=1');
    await waitFor(() => expect(screen.getByTestId('byo-connection-state')).toBeInTheDocument(), { timeout: 5000 });
    fireEvent.change(nameInput(), { target: { value: 'gw-other' } });
    expect(screen.queryByTestId('byo-connection-state')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  test('a runner picked before the roster arrives is not replaced by the agent\'s harness', async () => {
    let releaseRoster;
    const rosterReady = new Promise((resolve) => { releaseRoster = resolve; });
    mockGet();
    const plainGet = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => (url === '/api/registry/pods/p1/agents'
      ? rosterReady.then(() => ({ data: { agents: [{ name: 'gw-codex', instanceId: 'default', installedBy: 'u1',
        runtime: { runtimeType: 'codex' }, connection: { state: 'revoked', lastSeenAt: null } }] } }))
      : plainGet(url)));
    renderAt('/v2/agents/byo?pod=p1&name=gw-codex&reconnect=1');
    fireEvent.click(await screen.findByTestId('byo-runner-claude', {}, { timeout: 5000 }));
    releaseRoster();
    await waitFor(() => expect(screen.getByTestId('byo-connection-state'))
      .toHaveTextContent('Disconnected: key revoked'), { timeout: 5000 });
    expect(screen.getByTestId('byo-runner-claude')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('byo-runner-codex')).toHaveAttribute('aria-pressed', 'false');
  });

  // Gate review of the Linux Codex page PR: Reconnect was checked before the
  // runner's alternative, so a revoked agent's name with OpenCode picked
  // issued a key into a command view that has no listener for OpenCode.
  test('a reconnect with a runner the page has no listener for shows that runner\'s way, not Reconnect', async () => {
    mockGet([{ name: 'local', installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    renderAt('/v2/agents/byo?pod=p1&name=local&reconnect=1&adapter=opencode');
    await waitFor(() => expect(screen.getByTestId('byo-connection-state'))
      .toHaveTextContent('Disconnected: key revoked'), { timeout: 5000 });
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(screen.queryByTestId('byo-opencode') || screen.queryByTestId('byo-opencode-unavailable')).not.toBeNull();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('a nondefault webhook reconnect selects and rotates only that instance', async () => {
    mockGet([
      { name: 'local', instanceId: 'default', installedBy: 'u1', runtime: { runtimeType: 'webhook' },
        connection: { state: 'connected', lastSeenAt: new Date().toISOString() } },
      { name: 'local', instanceId: 'alpha', installedBy: 'u1', runtime: { runtimeType: 'webhook' },
        connection: { state: 'revoked', lastSeenAt: null } },
    ]);
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_alpha' } });
    renderAt('/v2/agents/byo?pod=p1&name=local&instanceId=alpha&reconnect=1');
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith(
      '/api/registry/pods/p1/agents/local/runtime-tokens',
      { label: 'BYO MCP — replacement', force: true, instanceId: 'alpha', connectCode: true }, expect.anything(),
    ));
  });

  test('ordinary BYO does not offer a nondefault instance as a default reconnect', async () => {
    mockGet([{ name: 'local', instanceId: 'alpha', installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    renderAt('/v2/agents/byo?pod=p1&name=local&from=card');
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/registry/pods/p1/agents', expect.anything()));
    expect(screen.queryByTestId('byo-connection-state')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  test('compact BYO never offers a non-owner a forced key rotation', async () => {
    mockGet([{ name: 'local', installedBy: 'someone-else', runtime: { runtimeType: 'webhook' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    renderAt('/v2/agents/byo?pod=p1&name=local&from=card');
    await waitFor(() => expect(screen.getByTestId('byo-connection-state'))
      .toHaveTextContent('Disconnected: key revoked'), { timeout: 5000 });
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect agent' })).toBeNull();
  });

  test('wrapper Reconnect requests a daemon rekey instead of repeating placement', async () => {
    mockGet([{ name: 'local', installedBy: 'u1', runtime: { runtimeType: 'wrapper' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    axios.post.mockResolvedValue({ data: { requestedAt: '2026-10-23T16:30:00Z' } });
    renderAt('/v2/agents/byo?pod=p1&name=local&mode=machine&reconnect=1');
    const action = await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 });
    fireEvent.click(action);
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith(
      '/api/agent-binding/reconnect',
      { agentName: 'local', instanceId: 'default' }, expect.anything(),
    ));
    expect(axios.post.mock.calls.some(([url]) => url === '/api/agent-binding/request')).toBe(false);
    expect(await screen.findByTestId('byo-reconnect-result')).toHaveTextContent('Waiting for your computer');
  });

  test('a Settings key link can proactively rekey a connected wrapper', async () => {
    mockGet([{ name: 'local', instanceId: 'alpha', installedBy: 'u1', runtime: { runtimeType: 'wrapper' },
      connection: { state: 'connected', lastSeenAt: new Date().toISOString() } }]);
    axios.post.mockResolvedValue({ data: { requestedAt: new Date().toISOString() } });
    renderAt('/v2/agents/byo?pod=p1&name=local&instanceId=alpha&mode=machine&reconnect=1');
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith(
      '/api/agent-binding/reconnect',
      { agentName: 'local', instanceId: 'alpha' }, expect.anything(),
    ));
  });

  test('a revoked computer key explains the registration step', async () => {
    mockGet([{ name: 'local', installedBy: 'u1', runtime: { runtimeType: 'wrapper' },
      connection: { state: 'revoked', lastSeenAt: null } }]);
    axios.post.mockRejectedValue({ response: { data: { code: 'machine_key_revoked' } } });
    renderAt('/v2/agents/byo?pod=p1&name=local&mode=machine&reconnect=1');
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
    expect(await screen.findByText(/Register the computer again/)).toBeInTheDocument();
  });
  test('trims a long username before asking for a name suggestion', async () => {
    authValue.currentUser.username = 'a'.repeat(60);
    mockGet();
    renderAt();
    await waitFor(() => expect(axios.get.mock.calls.some(([url]) => url.startsWith('/api/registry/agents/next-free-name?'))).toBe(true));
    const lookup = axios.get.mock.calls.find(([url]) => url.startsWith('/api/registry/agents/next-free-name?'))[0];
    expect(new URLSearchParams(lookup.split('?')[1]).get('base')).toHaveLength(64);
  });

  test('hosted keeps <user>-agent; your own agent is <user>-claude', async () => {
    mockGet();
    renderAt();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    expect(nameInput()).toHaveValue('sam-agent');

    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    expect(nameInput()).toHaveValue('sam-agent');

    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    expect(nameInput()).toHaveValue('sam-claude');

    // And back: the defaults never leave the two modes on one name.
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    expect(nameInput()).toHaveValue('sam-agent');
  });

  test('a Codex link defaults your own agent to <user>-codex', async () => {
    mockGet();
    renderAt('/v2/agents/byo?adapter=codex');
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    expect(nameInput()).toHaveValue('sam-codex');
  });

  // sprint-review on #2365: with ?persona= and no ?name=, nothing marks the
  // name as chosen, so only the persona branch's place in defaultNameFor keeps
  // a mode click from renaming it.
  test('a persona link without ?name= keeps the persona name through both modes', async () => {
    const card = PERSONA_CARDS.find((c) => c.availability === 'connect');
    mockGet();
    renderAt(`/v2/agents/byo?persona=${card.key}`);
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toBeInTheDocument());
    expect(nameInput()).toHaveValue(`sam-${card.key}`);
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    expect(nameInput()).toHaveValue(`sam-${card.key}`);
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    expect(nameInput()).toHaveValue(`sam-${card.key}`);
  });

  test('a name the person typed is never replaced by a mode switch', async () => {
    mockGet();
    renderAt();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toBeInTheDocument());
    fireEvent.change(nameInput(), { target: { value: 'my-reviewer' } });
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    expect(nameInput()).toHaveValue('my-reviewer');
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    expect(nameInput()).toHaveValue('my-reviewer');
  });

  test("a name that is the person's hosted agent's is explained, not 'has no runtime token'", async () => {
    mockGet();
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } }) // /api/registry/install ("already installed" tolerance aside)
      .mockRejectedValueOnce({
        response: {
          status: 409,
          data: {
            code: 'in_process_agent_no_token',
            error: 'Commonly runs this agent, so it has no runtime token. To run an agent yourself, connect your own agent instead.',
          },
        },
      });
    renderAt();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    fireEvent.change(nameInput(), { target: { value: 'sam-agent' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /get my connect command/i }));
    expect(await screen.findByText(/sam-agent is your hosted agent's name/)).toBeInTheDocument();
    expect(screen.queryByText(/has no runtime token/)).toBeNull();
  });
});

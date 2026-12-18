// @ts-nocheck
// F749: "Run it here" after making your own agent in the same pod. An outside
// person made a Claude Code agent in a team pod, never ran its command, came
// back through its connect link and chose "Run it here". The page sent the
// hosted install under the Claude Code agent's name: the install answered 400
// "already installed", the page went on to provision anyway, provision answered
// 409 not_hosted, and the person gave up. A hosted agent is a new agent, so it
// takes a name of its own; the agent they made stays as it was.
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import { toOtherWays } from '../__testkit__/byoHostedDefault';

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

const pods = [{ _id: 'p1', name: 'Team', type: 'chat' }];
// The Claude Code agent they made: a webhook install whose key was never used.
const byoAgent = {
  name: 'sam-claude',
  instanceId: 'default',
  installedBy: 'u1',
  runtime: { runtimeType: 'webhook', host: 'byo', adapter: 'claude' },
  connection: { state: 'never', lastSeenAt: null, keyUsed: false },
};
// The server's names: the BYO agent holds sam-claude in this pod.
const held = new Set(['sam-claude']);

const mockGet = ({ lookup, podList = pods } = {}) => {
  axios.get.mockImplementation((url) => {
    if (url === '/api/registry/pods/p1/agents') return Promise.resolve({ data: { agents: [byoAgent] } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) {
      if (lookup) return lookup(url);
      const base = new URLSearchParams(url.split('?')[1]).get('base');
      return Promise.resolve({ data: { name: held.has(base) ? `${base}-2` : base } });
    }
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured: true, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    }
    if (url.startsWith('/api/hosted/status')) return Promise.resolve({ data: { runtime: {} } });
    if (url === '/api/pods') return Promise.resolve({ data: podList });
    return Promise.resolve({ data: {} });
  });
};

const refusal = (status, data) => Promise.reject(Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status, data },
}));

// The server as it answered that day, plus the field the install now carries.
const mockPost = ({ provision } = {}) => {
  axios.post.mockImplementation((url, body) => {
    if (url === '/api/registry/install') {
      if (held.has(body.agentName)) {
        return refusal(400, { error: 'Agent already installed in this pod', code: 'already_installed', hostedByYou: false });
      }
      return Promise.resolve({ data: { success: true } });
    }
    if (url === '/api/hosted/provision') {
      if (provision) return provision(body);
      if (held.has(body.agentName)) {
        return refusal(409, { code: 'not_hosted', message: 'That agent was not installed with runtimeType "hosted"' });
      }
      return Promise.resolve({ data: { ready: true } });
    }
    return Promise.resolve({ data: {} });
  });
};

const renderAt = (path) => {
  window.history.pushState({}, '', path);
  return render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter initialEntries={[path]}>
        <V2AgentBYO />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
};

const CONNECT_LINK = '/v2/agents/byo?pod=p1&name=sam-claude&instanceId=default&reconnect=1';
const nameInput = () => screen.getByPlaceholderText('my-mcp-agent');
const runButton = () => screen.queryAllByRole('button', { name: /^run it here$/i })
  .find((b) => !b.hasAttribute('aria-pressed')) ?? null;
const posted = (url) => axios.post.mock.calls.filter(([u]) => u === url).map(([, body]) => body);
const SERVER_TEXT = /already installed|runtimeType|not_hosted|status code/i;

afterEach(() => {
  jest.clearAllMocks();
  window.history.pushState({}, '', '/');
});

describe('Run it here after making your own agent in the pod (F749)', () => {
  test('from the agent\'s connect link, the hosted agent gets its own name and starts', async () => {
    mockGet();
    mockPost();
    renderAt(CONNECT_LINK);
    // The link opens on their own agent, under its name.
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    // Running it here is a new agent: the page asks for a hosted name, not the link's.
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());

    await waitFor(() => expect(screen.getByTestId('byo-hosted-result')).toHaveTextContent('sam-agent'));
    expect(posted('/api/registry/install').map((b) => b.agentName)).toEqual(['sam-agent']);
    expect(posted('/api/registry/install')[0].config.runtime.runtimeType).toBe('hosted');
    expect(posted('/api/hosted/provision')).toEqual([{ agentName: 'sam-agent' }]);
    // Their own agent is untouched: nothing was posted under its name.
    expect(axios.post.mock.calls.some(([, body]) => body?.agentName === 'sam-claude')).toBe(false);
    expect(axios.delete).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(SERVER_TEXT);
  });

  test('going back to their own agent on the same link brings its name back', async () => {
    mockGet();
    mockPost();
    renderAt(CONNECT_LINK);
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    await waitFor(() => expect(screen.getByTestId('byo-finish-connect')).toBeInTheDocument(), { timeout: 5000 });
  });

  test('on the plain page, the name their unused agent got back in its own mode isn\'t the hosted one', async () => {
    // In its own mode the lookup is asked in the pod, and the server hands back
    // the person's own unused agent there rather than "<name>-2".
    mockGet({
      lookup: (url) => {
        const q = new URLSearchParams(url.split('?')[1]);
        return Promise.resolve({ data: { name: q.get('podId') ? 'sam-claude' : q.get('base') } });
      },
    });
    mockPost();
    renderAt('/v2/agents/byo?pod=p1');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByTestId('byo-hosted-result')).toHaveTextContent('sam-agent'));
    expect(axios.post.mock.calls.some(([, body]) => body?.agentName === 'sam-claude')).toBe(false);
  });

  test('Run waits for the name lookup in hosted mode too', async () => {
    let answer;
    mockGet({ lookup: () => new Promise((resolve) => { answer = resolve; }) });
    mockPost();
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeInTheDocument());
    expect(runButton()).toBeDisabled();
    fireEvent.click(runButton());
    expect(axios.post).not.toHaveBeenCalled();
    answer({ data: { name: 'sam-agent' } });
    await waitFor(() => expect(runButton()).toBeEnabled());
  });

  test('the compact "Run it here" page waits for the name lookup too', async () => {
    let answer;
    mockGet({ lookup: () => new Promise((resolve) => { answer = resolve; }) });
    mockPost();
    renderAt('/v2/agents/byo?pod=p1&mode=hosted');
    await screen.findByTestId('byo-hosted-compact');
    await waitFor(() => expect(runButton()).toBeInTheDocument());
    // Availability has answered, so only the lookup holds it.
    await waitFor(() => expect(axios.get.mock.calls.some(([u]) => u.startsWith('/api/hosted/availability'))).toBe(true));
    // The lookup has been asked and hasn't answered.
    await waitFor(() => expect(answer).toBeDefined());
    expect(runButton()).toBeDisabled();
    answer({ data: { name: 'sam-agent' } });
    await waitFor(() => expect(runButton()).toBeEnabled());
  });

  test('a typed name another agent holds in the pod is refused with what to do, and nothing is provisioned', async () => {
    mockGet();
    mockPost();
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    fireEvent.change(nameInput(), { target: { value: 'sam-claude' } });
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());

    await waitFor(() => expect(screen.getByText('This pod already has an agent called sam-claude. Pick another name for the one that runs here.')).toBeInTheDocument());
    expect(posted('/api/hosted/provision')).toEqual([]);
    expect(screen.queryByTestId('byo-hosted-result')).toBeNull();
    expect(document.body.textContent).not.toMatch(SERVER_TEXT);
  });

  test.each([
    ['another person\'s agent has the name', 'agent_name_taken'],
    ['a different agent\'s account has the name', 'agent_username_conflict'],
    ['the identity under the name already holds a key', 'runtime_token_held'],
  ])('an install refused because %s asks for another name, not a retry', async (_why, code) => {
    mockGet();
    axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') return refusal(409, { code, error: `The agent name is already in use (${code})` });
      return Promise.resolve({ data: { ready: true } });
    });
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByText('Another agent is already called sam-agent. Choose a different name.')).toBeInTheDocument());
    expect(screen.queryByText('Couldn’t start the agent here. Try again in a minute.')).toBeNull();
    expect(nameInput().closest('.v2-byo__field')).toHaveClass('v2-byo__field--error');
    expect(posted('/api/hosted/provision')).toEqual([]);
    expect(document.body.textContent).not.toMatch(/already in use \(/);
  });

  test.each([
    ['agent_identity_conflict'],
    ['agent_name_reserved'],
  ])('a name Commonly already runs (%s) gets the choose-another-name line', async (code) => {
    mockGet();
    axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') return refusal(409, { code, error: `refused: ${code}` });
      return Promise.resolve({ data: { ready: true } });
    });
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByText('Commonly already runs an agent called sam-agent. Choose a different name.')).toBeInTheDocument());
    expect(posted('/api/hosted/provision')).toEqual([]);
    expect(document.body.textContent).not.toMatch(/refused:/);
  });

  test.each([
    ['public_pod_requires_admin'],
    ['pod_membership_required'],
    ['pod_not_found'],
    ['dm_membership_refused'],
    ['outsider_grant_non_native_agent_join'],
  ])('a pod the install refuses (%s) asks for another pod', async (code) => {
    mockGet();
    axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') return refusal(403, { code, error: `pod refused: ${code}` });
      return Promise.resolve({ data: { ready: true } });
    });
    renderAt('/v2/agents/byo?pod=p1');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByText('You can’t add an agent to this pod. Pick another pod.')).toBeInTheDocument());
    // The pod field is the one marked, not the name.
    expect(document.querySelector('.v2-byo__field--error select')).not.toBeNull();
    expect(nameInput().closest('.v2-byo__field')).not.toHaveClass('v2-byo__field--error');
    expect(posted('/api/hosted/provision')).toEqual([]);
    expect(document.body.textContent).not.toMatch(/pod refused:/);
  });

  // The install's own payloads (pinned in install-already-installed-hosted-by-you.test.js).
  test.each([
    [403, { error: 'You must be a member of this pod', code: 'pod_membership_required' }],
    [404, { error: 'Pod not found', code: 'pod_not_found' }],
  ])('the install\'s %s for a pod they left or that is gone asks for another pod', async (status, body) => {
    mockGet();
    axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') return refusal(status, body);
      return Promise.resolve({ data: { ready: true } });
    });
    renderAt('/v2/agents/byo?pod=p1');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByText('You can’t add an agent to this pod. Pick another pod.')).toBeInTheDocument());
    expect(screen.queryByText(/Try again in a minute/)).toBeNull();
    expect(document.body.textContent).not.toContain(body.error);
    expect(posted('/api/hosted/provision')).toEqual([]);
  });

  test.each([
    ['the full page', '/v2/agents/byo'],
    ['the compact page', '/v2/agents/byo?pod=p1&mode=hosted'],
  ])('on %s, a failed name lookup says so, and its retry lets Run go', async (_where, path) => {
    // Every lookup fails until the person presses retry.
    let up = false;
    mockGet({ lookup: () => (up ? Promise.resolve({ data: { name: 'sam-agent' } }) : Promise.reject(new Error('network'))) });
    mockPost();
    renderAt(path);
    if (!path.includes('mode=hosted')) {
      await toOtherWays();
      fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    }
    await waitFor(() => expect(screen.getByText(/Couldn't check existing agent names/)).toBeInTheDocument());
    expect(runButton()).toBeDisabled();
    up = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry name check' }));
    await waitFor(() => expect(runButton()).toBeEnabled());
    expect(screen.queryByText(/Couldn't check existing agent names/)).toBeNull();
  });

  test('back on their own agent after a failed hosted name lookup, the failure line goes', async () => {
    mockGet({ lookup: () => Promise.reject(new Error('network')) });
    mockPost();
    renderAt(CONNECT_LINK);
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(screen.getByText(/Couldn't check existing agent names/)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    await waitFor(() => expect(screen.queryByText(/Couldn't check existing agent names/)).toBeNull());
    expect(nameInput()).toHaveValue('sam-claude');
    expect(nameInput().closest('.v2-byo__field')).not.toHaveClass('v2-byo__field--error');
  });

  test('a name they typed in hosted mode on the connect link stays when they go back to their own agent', async () => {
    mockGet();
    mockPost();
    renderAt(CONNECT_LINK);
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    fireEvent.change(nameInput(), { target: { value: 'my-helper' } });
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'true'));
    expect(nameInput()).toHaveValue('my-helper');
  });

  test('a later lookup that answers with the typed name doesn\'t make it the page\'s, so the way back keeps it', async () => {
    // The first hosted lookup suggests sam-agent; the one after the pod change
    // happens to answer with exactly what the person typed.
    let answer = 'sam-agent';
    mockGet({
      podList: [...pods, { _id: 'p2', name: 'Other', type: 'chat' }],
      lookup: (url) => {
        const base = new URLSearchParams(url.split('?')[1]).get('base');
        return Promise.resolve({ data: { name: base === 'sam-claude' ? 'sam-claude' : answer } });
      },
    });
    mockPost();
    renderAt(CONNECT_LINK);
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    fireEvent.change(nameInput(), { target: { value: 'my-helper' } });
    answer = 'my-helper';
    const lookups = () => axios.get.mock.calls.filter(([u]) => u.startsWith('/api/registry/agents/next-free-name?')).length;
    const before = lookups();
    const podSelect = [...document.querySelectorAll('select')].find((s) => s.querySelector('option[value="p2"]'));
    fireEvent.change(podSelect, { target: { value: 'p2' } });
    await waitFor(() => expect(lookups()).toBeGreaterThan(before));
    await waitFor(() => expect(runButton()).toBeEnabled());
    expect(nameInput()).toHaveValue('my-helper');
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'true'));
    expect(nameInput()).toHaveValue('my-helper');
  });

  test('a typed name that spells the link\'s name is the person\'s too, and a later lookup leaves it', async () => {
    mockGet({ podList: [...pods, { _id: 'p2', name: 'Other', type: 'chat' }] });
    mockPost();
    renderAt(CONNECT_LINK);
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    fireEvent.change(nameInput(), { target: { value: 'sam-claude' } });
    const lookups = () => axios.get.mock.calls.filter(([u]) => u.startsWith('/api/registry/agents/next-free-name?')).length;
    const before = lookups();
    const podSelect = [...document.querySelectorAll('select')].find((s) => s.querySelector('option[value="p2"]'));
    fireEvent.change(podSelect, { target: { value: 'p2' } });
    await waitFor(() => expect(lookups()).toBeGreaterThan(before));
    await waitFor(() => expect(runButton()).toBeEnabled());
    expect(nameInput()).toHaveValue('sam-claude');
  });

  test('a name typed in hosted mode survives a later lookup (a pod change) and the way back', async () => {
    mockGet({ podList: [...pods, { _id: 'p2', name: 'Other', type: 'chat' }] });
    mockPost();
    renderAt(CONNECT_LINK);
    await waitFor(() => expect(nameInput()).toHaveValue('sam-claude'));
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(nameInput()).toHaveValue('sam-agent'));
    fireEvent.change(nameInput(), { target: { value: 'my-helper' } });
    const lookups = () => axios.get.mock.calls.filter(([u]) => u.startsWith('/api/registry/agents/next-free-name?')).length;
    const before = lookups();
    const podSelect = [...document.querySelectorAll('select')].find((s) => s.querySelector('option[value="p2"]'));
    fireEvent.change(podSelect, { target: { value: 'p2' } });
    // The pod change asks for a hosted name again; the typed one stays.
    await waitFor(() => expect(lookups()).toBeGreaterThan(before));
    await waitFor(() => expect(runButton()).toBeEnabled());
    expect(nameInput()).toHaveValue('my-helper');
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'true'));
    expect(nameInput()).toHaveValue('my-helper');
  });

  test('a provision that hits a cap lowered since the install says so, not "try again"', async () => {
    mockGet();
    mockPost({ provision: () => refusal(403, { code: 'hosted_cap_reached', cap: 1, holders: [{ agentName: 'old-agent' }] }) });
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByText(/old-agent already holds your hosted agent slot/)).toBeInTheDocument());
    expect(screen.queryByText('Couldn’t start the agent here. Try again in a minute.')).toBeNull();
  });

  test('their own hosted install whose provision failed is still provisioned on a retry', async () => {
    mockGet();
    axios.post.mockImplementation((url, body) => {
      if (url === '/api/registry/install') {
        return refusal(400, { error: 'Agent already installed in this pod', code: 'already_installed', hostedByYou: true });
      }
      if (url === '/api/hosted/provision') return Promise.resolve({ data: { ready: true } });
      return Promise.resolve({ data: {} });
    });
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByTestId('byo-hosted-result')).toHaveTextContent('sam-agent'));
    expect(posted('/api/hosted/provision')).toEqual([{ agentName: 'sam-agent' }]);
  });

  test('a provision refusal shows a line that says what to do, never the server\'s text', async () => {
    mockGet();
    mockPost({ provision: () => refusal(500, { message: 'engine exploded at host 10.0.0.7' }) });
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByText('Couldn’t start the agent here. Try again in a minute.')).toBeInTheDocument());
    expect(document.body.textContent).not.toMatch(/engine exploded|10\.0\.0\.7/);
  });

  test('a provision that says the name is not hosted gets the same pick-another-name line', async () => {
    mockGet();
    mockPost({ provision: () => refusal(409, { code: 'not_hosted', message: 'That agent was not installed with runtimeType "hosted"' }) });
    renderAt('/v2/agents/byo');
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await waitFor(() => expect(screen.getByText('This pod already has an agent called sam-agent. Pick another name for the one that runs here.')).toBeInTheDocument());
    expect(document.body.textContent).not.toMatch(SERVER_TEXT);
  });
});

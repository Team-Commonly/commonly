// @ts-nocheck
// F630: a plain visit to Bring your own opens on the compact "Run it here"
// form when the instance can host. Two equal choices on the first screen left
// people there; the act is now one press away, and the other ways one click.
// When hosting isn't offered (not set up, full, or a held slot) the page is the
// one it was. A link that already picks a path keeps it. The hosted install
// says which button sent it, so the server's record of the press can tell the
// compact form, the full form and the offer after a key was issued apart.
import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import { resetByoStepsForTest } from '../utils/byoTelemetry';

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

const pods = [{ _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }];
const MAC = { id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [] };
const HELD = { agentName: 'sam-agent', instanceId: 'default', podId: 'p1', podName: 'Workspace' };

const mockGet = ({ hosting = { configured: true }, machines = [] } = {}) => {
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) {
      return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    }
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { caps: { agentsPerUser: 1, turnsPerDay: 200 }, ...hosting } });
    }
    if (url.startsWith('/api/hosted/status')) return Promise.resolve({ data: { runtime: {} } });
    if (url === '/api/machines') return Promise.resolve({ data: { machines } });
    if (url === '/api/pods') return Promise.resolve({ data: pods });
    return Promise.resolve({ data: {} });
  });
};

const renderAt = (path) => {
  window.history.pushState({}, '', path);
  return render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter>
        <V2AgentBYO />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
};

const installBodies = () => axios.post.mock.calls
  .filter(([url]) => url === '/api/registry/install')
  .map(([, body]) => body);

beforeEach(() => {
  sessionStorage.clear();
  resetByoStepsForTest();
  window.matchMedia = jest.fn().mockReturnValue({ matches: false });
  mockGet();
  axios.post.mockImplementation((url) => Promise.resolve({
    data: url.includes('runtime-tokens') ? { token: 'fixture-only-key' } : { ready: true },
  }));
});
afterEach(() => {
  window.history.pushState({}, '', '/');
  jest.resetAllMocks();
});

describe('a plain visit with hosting offered', () => {
  test('waits on a pending block, then opens on the compact form, and its Run is sent as the compact one', async () => {
    renderAt('/v2/agents/byo');
    expect(screen.getByTestId('byo-pending')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('byo-pending')).toHaveTextContent('Checking where your agent can run…');

    const compact = await screen.findByTestId('byo-hosted-compact');
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
    const run = within(compact).getByRole('button', { name: 'Run it here' });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(installBodies()).toHaveLength(1));
    expect(installBodies()[0]).toEqual(expect.objectContaining({
      agentName: 'sam-agent',
      podId: 'p1',
      config: { runtime: { runtimeType: 'hosted' } },
      hostedRunFrom: 'compact',
    }));
  });

  test('Other ways to connect shows the cards with nothing picked, and Run from the full form is sent as the form one', async () => {
    renderAt('/v2/agents/byo');
    fireEvent.click(await screen.findByTestId('byo-other-ways'));
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'false'));
    expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('byo-mode-unchosen')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    // The card is a button with the same name; the act is the one that isn't a toggle.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Run it here' }).some((b) => !b.hasAttribute('aria-pressed'))).toBe(true));
    const run = screen.getAllByRole('button', { name: 'Run it here' }).find((b) => !b.hasAttribute('aria-pressed'));
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(installBodies()).toHaveLength(1));
    expect(installBodies()[0]).toEqual(expect.objectContaining({ agentName: 'sam-agent', hostedRunFrom: 'form' }));
  });

  test('a pick in Other ways sticks: the default never comes back over it', async () => {
    renderAt('/v2/agents/byo');
    fireEvent.click(await screen.findByTestId('byo-other-ways'));
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
    // Let any late read land.
    for (let i = 0; i < 5; i += 1) await act(async () => {});
    expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
  });
});

describe('when hosting is not offered, a plain visit is the page it was', () => {
  test.each([
    ['not set up here', { configured: false }],
    ['full', { configured: true, full: true }],
  ])('hosting %s, with a computer registered: the cards, with nothing picked', async (_why, hosting) => {
    mockGet({ hosting, machines: [MAC] });
    renderAt('/v2/agents/byo');
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
    expect(screen.getByTestId('byo-mode-machine')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('byo-mode-unchosen')).toBeInTheDocument();
    expect(installBodies()).toEqual([]);
  });

  test('a held slot: no compact form and nothing installed', async () => {
    mockGet({ hosting: { configured: true, held: HELD } });
    renderAt('/v2/agents/byo');
    await waitFor(() => expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument());
    for (let i = 0; i < 5; i += 1) await act(async () => {});
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
    expect(installBodies()).toEqual([]);
  });
});

describe('the default waits on the pod list and availability only, and not for long', () => {
  // A read that never answers, for the one URL named.
  const hangOn = (prefix) => {
    const real = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, ...rest) => (url.startsWith(prefix) ? new Promise(() => {}) : real(url, ...rest)));
  };

  test('the form shows once availability answers, while the computers read is still out', async () => {
    hangOn('/api/machines');
    renderAt('/v2/agents/byo');
    expect(await screen.findByTestId('byo-hosted-compact')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
  });

  test('an availability read that hangs gives way to the cards after five seconds', async () => {
    jest.useFakeTimers();
    try {
      hangOn('/api/hosted/availability');
      renderAt('/v2/agents/byo');
      expect(screen.getByTestId('byo-pending')).toBeInTheDocument();
      await act(async () => { jest.advanceTimersByTime(4900); });
      expect(screen.getByTestId('byo-pending')).toBeInTheDocument();
      await act(async () => { jest.advanceTimersByTime(200); });
      expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
      expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Bring your own agent');
    } finally {
      jest.useRealTimers();
    }
  });

  test.each([
    ['availability', '/api/hosted/availability'],
    ['the pod list', '/api/pods'],
    ['the computers', '/api/machines'],
  ])('a failed %s read never leaves the page pending', async (_what, prefix) => {
    const real = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, ...rest) => (url.startsWith(prefix) ? Promise.reject(new Error('down')) : real(url, ...rest)));
    renderAt('/v2/agents/byo');
    await waitFor(() => expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument());
    expect(installBodies()).toEqual([]);
  });
});

describe('a link that already picks a path keeps it', () => {
  test.each([
    ['a named agent', '/v2/agents/byo?name=sam-claude'],
    ['an adapter', '/v2/agents/byo?adapter=codex'],
    ['an OS', '/v2/agents/byo?os=mac'],
    ['bring your own', '/v2/agents/byo?mode=own'],
    ['a computer', '/v2/agents/byo?mode=machine'],
    ['a connect card', '/v2/agents/byo?from=card'],
    ['a reconnect', '/v2/agents/byo?reconnect=1'],
    ['a persona', '/v2/agents/byo?persona=scout'],
    ['memory from another agent', '/v2/agents/byo?memoryFrom=sam-claude'],
  ])('%s: no pending block and no compact form', async (_why, path) => {
    renderAt(path);
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/api/hosted/availability'), expect.anything()));
    for (let i = 0; i < 5; i += 1) await act(async () => {});
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
  });

  test('?mode=hosted opens on the compact form straight away, with no pending block', async () => {
    renderAt('/v2/agents/byo?mode=hosted');
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
    expect(await screen.findByTestId('byo-hosted-compact')).toBeInTheDocument();
  });
});

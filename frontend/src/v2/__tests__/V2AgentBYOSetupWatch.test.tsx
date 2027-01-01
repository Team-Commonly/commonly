// @ts-nocheck
// F692: most people who copied the "Add a computer" line never got a computer
// registered. The page never named what setup needs, said "reload this page"
// instead of watching, and stayed silent when nothing came, while setup that
// stops before login never reaches the server at all.
import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';

jest.mock('../utils/byoTelemetry', () => ({
  recordByoStep: jest.fn(),
  recordByoStepOnce: jest.fn(),
  resetByoStepsForTest: jest.fn(),
}));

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

const machineRow = { id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [] };

let machines = [];
let hostingConfigured = false;
const machineReads = () => axios.get.mock.calls.filter(([url]) => url === '/api/machines').length;

beforeEach(() => {
  jest.useFakeTimers();
  machines = [];
  hostingConfigured = false;
  window.history.pushState({}, '', '/v2/agents/byo');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn().mockResolvedValue(undefined) } });
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: 'agent' } });
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured: hostingConfigured, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    }
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }] });
    if (url === '/api/machines') return Promise.resolve({ data: { machines, offlineAfterMs: 90000 } });
    return Promise.resolve({ data: {} });
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

const renderPage = () => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2AgentBYO />
    </MemoryRouter>
  </AuthContext.Provider>,
);

const advance = async (ms) => {
  await act(async () => { jest.advanceTimersByTime(ms); });
  await act(async () => { await Promise.resolve(); });
};

// A person copies after the page has read its computers (or failed to). This
// comes before any findBy: while one waits, React schedules the page's next
// render on a real timer, and a fast test copied before that render.
const readsSettle = async () => {
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => { await Promise.resolve(); });
  }
};

const copySetupLine = async () => {
  await readsSettle();
  const block = screen.getByTestId('byo-add-computer');
  await act(async () => { fireEvent.click(block.querySelector('button.v2-byo__copy')); });
  return block;
};

test('before the copy, the block names the Node it needs and the sign-in that follows', async () => {
  renderPage();
  const needs = await screen.findByTestId('byo-add-computer-needs');
  expect(needs).toHaveTextContent('Node 22 or newer');
  expect(needs).toHaveTextContent('Claude Code or Codex installed and signed in');
  expect(needs).toHaveTextContent('node --version');
  // Login prints the link and opens a browser only on `o` (device-login.js).
  expect(needs).toHaveTextContent('prints a sign-in link');
  expect(screen.getByTestId('byo-add-computer')).not.toHaveTextContent('Reload this page');
});

test('after the copy, the page watches and shows the computer when it arrives, without a reload', async () => {
  renderPage();
  await copySetupLine();
  expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');

  machines = [machineRow];
  await advance(5000);

  expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-machine')); });
  expect(screen.getByTestId('byo-machine-select')).toHaveTextContent('Sam’s MacBook');
  const reads = machineReads();
  await advance(60_000);
  expect(machineReads()).toBe(reads);
});

test('a hand copy of the line starts the watch too', async () => {
  renderPage();
  await readsSettle();
  const block = await screen.findByTestId('byo-add-computer');
  await act(async () => { fireEvent.copy(block.querySelector('.v2-byo__add-computer-row code')); });
  expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');
});

test('when nothing arrives in four minutes, it says what usually stops setup', async () => {
  renderPage();
  await copySetupLine();
  await advance(3 * 60_000);
  expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');

  await advance(60_000);
  const quiet = screen.getByTestId('byo-add-computer-watch');
  expect(quiet).toHaveTextContent('Nothing has arrived from that computer yet');
  expect(quiet).toHaveTextContent('npx: command not found');
  expect(quiet).toHaveTextContent('Node 22 or newer');
});

// F847: three people stopped at the sign-in link the line prints.
test('a minute after the copy, the line under it says to finish signing in', async () => {
  renderPage();
  await copySetupLine();
  await advance(59_000);
  expect(screen.getByTestId('byo-add-computer-watch')).not.toHaveTextContent('Finish signing in');
  await advance(1_500);
  expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Finish signing in, then run it again.');
});

// An update of a registered computer skips login and register, so no new
// computer appears. The watch ends when a listed one checks in on a version
// that keeps a key per instance, and says nothing about sign-in or Node.
test('updating a computer for a second instance: the watch ends when it checks in on the new version', async () => {
  machines = [{ ...machineRow, cliVersion: '0.1.327' }];
  window.history.pushState({}, '', '/v2/agents/byo?pod=p1&name=sam-claude&instanceId=nova&reconnect=1');
  renderPage();
  expect(await screen.findByText('Update your computer')).toBeInTheDocument();
  expect(screen.queryByTestId('byo-add-computer-needs')).toBeNull();
  expect(screen.getByTestId('byo-add-computer')).not.toHaveTextContent('Reload this page');

  await copySetupLine();
  expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');
  await advance(4 * 60_000);
  const quiet = screen.getByTestId('byo-add-computer-watch');
  expect(quiet).toHaveTextContent('hasn’t checked in with the new version yet');
  expect(quiet).not.toHaveTextContent('npx: command not found');

  machines = [{ ...machineRow, cliVersion: '0.1.328' }];
  await advance(5000);
  expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  const reads = machineReads();
  await advance(60_000);
  expect(machineReads()).toBe(reads);
});

// The page's API client changes with the sign-in token. Only a copy starts a
// watch: a renewed token neither starts one over nor brings back one that
// ended.
const withToken = (token) => (
  <AuthContext.Provider value={{ ...authValue, token }}>
    <MemoryRouter>
      <V2AgentBYO />
    </MemoryRouter>
  </AuthContext.Provider>
);

test('a renewed sign-in token mid-watch does not start the watch over', async () => {
  const view = renderPage();
  await copySetupLine();
  await advance(3 * 60_000);
  view.rerender(withToken('renewed-jwt'));
  await advance(60_000);
  // Four minutes from the copy, not from the new token.
  expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Nothing has arrived from that computer yet');
});

test('a renewed sign-in token after the computer arrived starts no watch', async () => {
  const view = renderPage();
  await copySetupLine();
  machines = [machineRow];
  await advance(5000);
  expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  view.rerender(withToken('renewed-jwt'));
  await advance(5000);
  const reads = machineReads();
  await advance(60_000);
  expect(machineReads()).toBe(reads);
});

test('the watch stops after twenty minutes', async () => {
  renderPage();
  await copySetupLine();
  await advance(20 * 60_000);
  const reads = machineReads();
  await advance(60_000);
  expect(machineReads()).toBe(reads);
  expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Nothing has arrived from that computer yet');
});

// CodeRabbit on f98f5ae3: the watch's edges.
describe('the setup watch, at its edges', () => {
  const machinesAnswer = (implementation) => {
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => (url === '/api/machines' ? implementation() : base(url)));
  };

  test('a new computer listed offline keeps the watch going until it reports online', async () => {
    renderPage();
    await copySetupLine();
    machines = [{ ...machineRow, status: 'offline' }];
    await advance(5000);
    expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');

    machines = [machineRow];
    await advance(5000);
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });

  test('when an update is pending, a new computer on the old version does not end the watch', async () => {
    machines = [{ ...machineRow, cliVersion: '0.1.327' }];
    window.history.pushState({}, '', '/v2/agents/byo?pod=p1&name=sam-claude&instanceId=nova&reconnect=1');
    renderPage();
    expect(await screen.findByText('Update your computer')).toBeInTheDocument();
    await copySetupLine();
    machines = [...machines, { ...machineRow, id: 'm2', machineId: 'mach-b', name: 'Studio', cliVersion: '0.1.327' }];
    await advance(5000);
    expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');
  });

  test('a list the page never read is not taken as no computers: the watch reads it first', async () => {
    machines = [machineRow];
    let failing = true;
    machinesAnswer(() => (failing
      ? Promise.reject(new Error('502'))
      : Promise.resolve({ data: { machines, offlineAfterMs: 90000 } })));
    renderPage();
    await copySetupLine();
    failing = false;
    await advance(5000);
    // The computer that was already there is the "before", not the new one.
    expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');

    machines = [machineRow, { ...machineRow, id: 'm2', machineId: 'mach-b', name: 'Studio' }];
    await advance(5000);
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });

  test('a read that fails is tried again, and the computer still shows when it arrives', async () => {
    let failNext = false;
    machinesAnswer(() => (failNext
      ? Promise.reject(new Error('timeout'))
      : Promise.resolve({ data: { machines, offlineAfterMs: 90000 } })));
    renderPage();
    await copySetupLine();
    failNext = true;
    await advance(5000);
    expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');

    failNext = false;
    machines = [machineRow];
    await advance(5000);
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });

  test('one read at a time: a slow read holds the next, and its answer still ends the watch', async () => {
    renderPage();
    await copySetupLine();
    let answer;
    machinesAnswer(() => new Promise((resolve) => { answer = resolve; }));
    await advance(5000);
    const reads = machineReads();
    await advance(15_000);
    expect(machineReads()).toBe(reads);

    await act(async () => { answer({ data: { machines: [machineRow], offlineAfterMs: 90000 } }); });
    await advance(0);
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });

  test('the four minutes are elapsed time: a tab whose timers paused says it on the next tick', async () => {
    renderPage();
    await copySetupLine();
    // The tab sat in the background: the clock moved, no timer ran.
    jest.setSystemTime(Date.now() + 4 * 60_000);
    await advance(5000);
    expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Nothing has arrived from that computer yet');
  });

  test('a refused clipboard starts no watch; copying the line by hand starts it', async () => {
    navigator.clipboard.writeText.mockRejectedValue(new Error('denied'));
    renderPage();
    const block = await copySetupLine();
    expect(screen.queryByTestId('byo-add-computer-watch')).toBeNull();
    const reads = machineReads();
    await advance(10_000);
    expect(machineReads()).toBe(reads);

    await act(async () => { fireEvent.copy(block.querySelector('.v2-byo__add-computer-row code')); });
    expect(screen.getByTestId('byo-add-computer-watch')).toHaveTextContent('Waiting for your computer');
    machines = [machineRow];
    await advance(5000);
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });
});

test('before an agent is issued, a copied setup line keeps "Run it here instead" beside it until the computer connects', async () => {
  hostingConfigured = true;
  renderPage();
  await act(async () => {});
  fireEvent.click(screen.getByTestId('byo-mode-byo'));
  await act(async () => {});
  expect(screen.queryByTestId('byo-add-computer-hosted')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId('byo-add-computer').querySelector('button.v2-byo__copy')); });
  await act(async () => { jest.advanceTimersByTime(61000); });
  const here = screen.getByTestId('byo-add-computer-hosted');
  expect(here).toHaveTextContent('Run it here instead');
  fireEvent.click(here);
  expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'true');
});

test('the setup way out goes once the computer connects', async () => {
  hostingConfigured = true;
  renderPage();
  await act(async () => {});
  fireEvent.click(screen.getByTestId('byo-mode-byo'));
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByTestId('byo-add-computer').querySelector('button.v2-byo__copy')); });
  expect(screen.getByTestId('byo-add-computer-hosted')).toBeInTheDocument();
  machines = [machineRow];
  await act(async () => { jest.advanceTimersByTime(30000); });
  expect(screen.queryByTestId('byo-add-computer-hosted')).toBeNull();
});

// @ts-nocheck
// F642: people run the one foreground listener, close the terminal, and the
// agent stops. The push to keep it running moves to the moment it works: once
// the page sees the agent listening, it leads with the daemon setup line, the
// same one the CLI prints from npx. A person who already added a computer is
// not handed a second setup line.
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import i18n, { i18nReady } from '../../i18n';
import getApiBaseUrl from '../../utils/apiBaseUrl';

jest.mock('../utils/byoTelemetry', () => ({ recordByoStep: jest.fn(), recordByoStepOnce: jest.fn() }));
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

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const realUserAgent = window.navigator.userAgent;
const setUserAgent = (value) => Object.defineProperty(window.navigator, 'userAgent', { value, configurable: true });
const API = getApiBaseUrl().replace(/\/+$/, '');

let machines = [];
let connected = false;

// With no computer on file, the form waits behind a link (F826). A list that
// couldn't be read, or a link that names a persona, shows the form at once:
// `formWaits: false`.
const issue = async (buttonName = /^Get my connect command/, { queue = true, formWaits = true } = {}) => {
  if (queue) {
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } })
      .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
  }
  render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter><V2AgentBYO /></MemoryRouter>
    </AuthContext.Provider>,
  );
  fireEvent.click(await screen.findByTestId('byo-mode-byo'));
  if (formWaits && machines.length === 0) fireEvent.click(await screen.findByTestId('byo-single-command'));
  const install = await screen.findByRole('button', { name: buttonName });
  await waitFor(() => expect(install).toBeEnabled());
  fireEvent.click(install);
  return screen.findByTestId('byo-listen');
};

// The agent's listener checks in: the page's next poll turns it green.
const goGreen = async () => {
  connected = true;
  await act(async () => { jest.advanceTimersByTime(4000); });
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId('byo-listen-ok')).toBeInTheDocument();
};

beforeAll(async () => { await i18nReady; });
beforeEach(() => {
  machines = [];
  connected = false;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn().mockResolvedValue(undefined) } });
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/hosted/availability')) return Promise.resolve({ data: { configured: true, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
    if (url === '/api/machines') return Promise.resolve({ data: { machines, offlineAfterMs: 90000 } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    if (url === '/api/users/me/agent-connection') {
      return Promise.resolve({
        data: connected
          ? {
            issued: true,
            connected: true,
            lastUsedAt: new Date(Date.now() + 1000).toISOString(),
            connectedAgent: { agentName: 'sam-claude', instanceId: 'default', podId: 'p1' },
          }
          : { issued: true, connected: false },
      });
    }
    return Promise.resolve({ data: {} });
  });
});
afterEach(async () => {
  jest.useRealTimers();
  jest.clearAllMocks();
  setUserAgent(realUserAgent);
  await act(async () => { await i18n.changeLanguage('en'); });
});

describe('Keep an agent running on this computer', () => {
  test('is absent while the page waits for the listener', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    await issue();
    expect(screen.queryByTestId('byo-keep-running')).toBeNull();
  });

  test('leads the result once the listener is green, with the setup line for this instance and a Copy button', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    await issue();
    await goGreen();
    const block = screen.getByTestId('byo-keep-running');
    expect(within(block).getByRole('heading')).toHaveTextContent('Keep an agent running on this computer');
    // F706: On my computer moves this same agent onto the computer.
    expect(block).toHaveTextContent('Then choose On my computer to move sam-claude onto it, and it keeps running after this window closes.');
    expect(block).not.toHaveTextContent('new agent');
    const line = `npx -y @commonlyai/cli@latest daemon setup --instance ${API}`;
    expect(block.querySelector('pre')).toHaveTextContent(line);
    expect(block.querySelector('pre').textContent).not.toContain('--unsandboxed');
    // It leads: above the listener block.
    const listen = screen.getByTestId('byo-listen');
    expect(block.compareDocumentPosition(listen) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => { fireEvent.click(within(block).getByRole('button', { name: 'Copy' })); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(line);
    // The block says the window must stay open, so the older note doesn't repeat it.
    expect(screen.queryByTestId('byo-listen-stops-on-close')).toBeNull();
  });

  test('on Windows the line names npx.cmd and carries --unsandboxed', async () => {
    jest.useFakeTimers();
    setUserAgent(WINDOWS);
    await issue();
    await goGreen();
    expect(screen.getByTestId('byo-keep-running').querySelector('pre'))
      .toHaveTextContent(`npx.cmd -y @commonlyai/cli@latest daemon setup --instance ${API} --unsandboxed`);
  });

  // A failed machine read leaves the list empty without saying there is no
  // computer, the same as a read that hasn't answered yet (a reconnect can go
  // green first): the block waits for a list that was read.
  test('is absent while the machine list has not been read', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => (url === '/api/machines' ? Promise.reject(new Error('offline')) : listOk(url)));
    await issue(undefined, { formWaits: false });
    await goGreen();
    expect(screen.queryByTestId('byo-keep-running')).toBeNull();
  });

  test('is absent for a person who already added a computer', async () => {
    jest.useFakeTimers();
    machines = [{ id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [] }];
    setUserAgent(MAC);
    await issue();
    await goGreen();
    expect(screen.queryByTestId('byo-keep-running')).toBeNull();
  });

  // The block's own instructions end on the page: copy, run, and the computer
  // shows up without a reload, so the block goes and "On my computer" appears.
  const arrive = async (runtimeInventory?: unknown[], { cliVersion, before = [] }: {
    cliVersion?: string; before?: unknown[];
  } = {}) => {
    machines = [...before, {
      id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [],
      ...(runtimeInventory ? { runtimeInventory } : {}),
      ...(cliVersion ? { cliVersion } : {}),
    }];
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await act(async () => { jest.advanceTimersByTime(5000); });
      // eslint-disable-next-line no-await-in-loop
      await act(async () => { await Promise.resolve(); });
    }
  };

  test('copying the line watches for the computer: the block says so, then goes once it arrives', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    await issue();
    await goGreen();
    const block = screen.getByTestId('byo-keep-running');
    await act(async () => { fireEvent.click(within(block).getByRole('button', { name: 'Copy' })); });
    expect(within(block).getByTestId('byo-keep-running-watch')).toHaveTextContent('Waiting for your computer');
    await arrive();
    expect(screen.queryByTestId('byo-keep-running')).toBeNull();
    // The next step takes the block's place, outside the closed Other ways fold.
    const added = screen.getByTestId('byo-keep-running-added');
    expect(within(added).getByRole('heading')).toHaveTextContent('Your computer is added');
    expect(within(added).getByTestId('byo-result-on-my-computer')).toBeVisible();
    expect(screen.getAllByTestId('byo-result-on-my-computer')).toHaveLength(1);
  });

  test('a hand copy of the line, when the clipboard is refused, watches too', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    await issue();
    await goGreen();
    const block = screen.getByTestId('byo-keep-running');
    await act(async () => { fireEvent.copy(block.querySelector('pre')); });
    expect(within(block).getByTestId('byo-keep-running-watch')).toHaveTextContent('Waiting for your computer');
    await arrive();
    expect(screen.queryByTestId('byo-keep-running')).toBeNull();
  });

  test('the block coming into view mints the setup code, and its line carries it, as the Add-a-computer line does', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const CODE = 'Ab3_dE9-xY2zQw7K';
    const StockObserver = global.IntersectionObserver;
    // A browser in which only the keep-running block is in view: the
    // add-a-computer block sits in a closed fold on the result page.
    global.IntersectionObserver = class {
      constructor(callback) { this.callback = callback; }
      observe(el) {
        this.callback([{ isIntersecting: el.getAttribute('data-testid') === 'byo-keep-running', target: el }], this);
      }
      unobserve() {}
      disconnect() {}
    };
    axios.post.mockImplementation((url) => {
      if (url === '/api/machines/setup-code') return Promise.resolve({ data: { code: CODE } });
      if (url.endsWith('/runtime-tokens')) return Promise.resolve({ data: { token: 'cm_agent_test_token' } });
      return Promise.resolve({ data: { ok: true } });
    });
    try {
      await issue(/^Get my connect command/, { queue: false });
      await goGreen();
      const block = screen.getByTestId('byo-keep-running');
      const line = block.querySelector('pre').textContent;
      expect(line).toContain(`--code ${CODE}`);
      // Copy writes the line the block shows, code included.
      await act(async () => { fireEvent.click(within(block).getByRole('button', { name: 'Copy' })); });
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(line);
    } finally {
      global.IntersectionObserver = StockObserver;
      axios.post.mockReset();
    }
  });

  // A pod change reads the computer list again. Until that read answers, the
  // earlier empty list may be out of date (a computer added since), so the
  // block waits; a failed read never shows it.
  test.each(['delayed', 'failed'])('after an empty read, a %s read for a new pod keeps the block away', async (kind) => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    let machineReads = 0;
    let answer;
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [
          { _id: 'p1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
          { _id: 'p2', name: 'Launch', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
        ] });
      }
      if (url === '/api/machines') {
        machineReads += 1;
        if (machineReads === 1) return listOk(url);
        if (kind === 'failed') return Promise.reject(new Error('offline'));
        return new Promise((resolve) => { answer = resolve; });
      }
      return listOk(url);
    });
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } })
      .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter><V2AgentBYO /></MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    fireEvent.click(await screen.findByTestId('byo-single-command'));
    await waitFor(() => expect(machineReads).toBe(1));
    fireEvent.change(screen.getByRole('combobox', { name: /pod it joins/i }), { target: { value: 'p2' } });
    await waitFor(() => expect(machineReads).toBe(2));
    const install = await screen.findByRole('button', { name: /^Get my connect command/ });
    await waitFor(() => expect(install).toBeEnabled());
    fireEvent.click(install);
    await screen.findByTestId('byo-listen');
    await goGreen();
    expect(screen.queryByTestId('byo-keep-running')).toBeNull();
    if (kind === 'delayed') {
      // Once the new pod's read answers empty, the block shows.
      await act(async () => { answer({ data: { machines: [], offlineAfterMs: 90000 } }); });
      expect(screen.getByTestId('byo-keep-running')).toBeInTheDocument();
    }
  });

  // A computer removed while the page is open goes from the list: a later read
  // that answers empty replaces the list the page held, so the block shows.
  test('a computer removed while the page is open: the next empty read brings the block', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    machines = [{ id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [] }];
    const listOk = axios.get.getMockImplementation();
    let machineReads = 0;
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [
          { _id: 'p1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
          { _id: 'p2', name: 'Launch', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
        ] });
      }
      if (url === '/api/machines') machineReads += 1;
      return listOk(url);
    });
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } })
      .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter><V2AgentBYO /></MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    await waitFor(() => expect(machineReads).toBe(1));
    machines = [];
    fireEvent.change(screen.getByRole('combobox', { name: /pod it joins/i }), { target: { value: 'p2' } });
    await waitFor(() => expect(machineReads).toBe(2));
    const install = await screen.findByRole('button', { name: /^Get my connect command/ });
    await waitFor(() => expect(install).toBeEnabled());
    fireEvent.click(install);
    await screen.findByTestId('byo-listen');
    await goGreen();
    expect(screen.getByTestId('byo-keep-running')).toBeInTheDocument();
  });

  // The setup watch can publish a computer while a pod change's read is out.
  // That read began before the computer arrived, so its empty answer is older
  // than the list the watch wrote and can't put "no computer" back.
  test('a pod change read that answers empty after the setup watch found a computer keeps the computer', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    let machineReads = 0;
    let answerPodRead;
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [
          { _id: 'p1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
          { _id: 'p2', name: 'Launch', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
        ] });
      }
      if (url === '/api/machines') {
        machineReads += 1;
        if (machineReads === 2) return new Promise((resolve) => { answerPodRead = resolve; });
      }
      return listOk(url);
    });
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter><V2AgentBYO /></MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    fireEvent.click(await screen.findByTestId('byo-single-command'));
    await waitFor(() => expect(machineReads).toBe(1));
    await act(async () => {
      fireEvent.click(within(screen.getByTestId('byo-add-computer')).getByRole('button', { name: 'Copy' }));
    });
    fireEvent.change(screen.getByRole('combobox', { name: /pod it joins/i }), { target: { value: 'p2' } });
    await waitFor(() => expect(machineReads).toBe(2));
    await arrive();
    expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument();

    await act(async () => { answerPodRead({ data: { machines: [], offlineAfterMs: 90000 } }); });
    expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });

  // The block's copy promises a NEW agent. On a reconnect link the page holds
  // the link's agent's name, so its On my computer asks for an unused name
  // instead of placing the agent the link names.
  test('on a reconnect link, the added block\'s On my computer keeps the link\'s agent', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    // A real pod id: the page keeps only hex from a link's ?pod=.
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [{ _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
      }
      if (url === '/api/registry/pods/a1/agents') {
        return Promise.resolve({ data: { agents: [{ name: 'sam-claude', instanceId: 'default', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'revoked', lastSeenAt: null } }] } });
      }
      if (url.startsWith('/api/registry/agents/next-free-name?')) {
        const base = new URLSearchParams(url.split('?')[1]).get('base');
        return Promise.resolve({ data: { name: `${base}-2` } });
      }
      return listOk(url);
    });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_test_token' } });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&reconnect=1';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
      await screen.findByTestId('byo-listen');
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive([{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }]);
      const asked = axios.get.mock.calls.length;
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      // F706: the same agent moves; no free-name lookup hands back "-2".
      await waitFor(() => expect(screen.getByTestId('byo-machine-moving')).toBeInTheDocument());
      expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude');
      const lookups = axios.get.mock.calls.slice(asked).map(([url]) => url)
        .filter((url) => url.startsWith('/api/registry/agents/next-free-name?'));
      expect(lookups).toEqual([]);
      // The connection the link came for still reads revoked, but the agent is
      // listening: the button places it on the computer, it doesn't re-key it.
      axios.post.mockReset();
      axios.post.mockImplementation((url) => (url === '/api/registry/install'
        ? Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } })
        : Promise.resolve({ data: {} })));
      await act(async () => { jest.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      const posted = axios.post.mock.calls.map(([url]) => url);
      expect(posted).toContain('/api/agent-binding/request');
      expect(posted.filter((url) => /runtime-tokens/.test(url))).toEqual([]);
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  // CodeRabbit on #4472: a reconnect link for a persona names the persona's
  // instance, and a persona link holds no second instance. The key is issued
  // for that instance and its listener checks in as it, so the move must
  // install and bind that instance, not the default one.
  test('on a persona\'s reconnect link, the move binds the persona\'s instance', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [{ _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
      }
      if (url === '/api/registry/pods/a1/agents') {
        return Promise.resolve({ data: { agents: [{ name: 'sam-claude', instanceId: 'scout', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'revoked', lastSeenAt: null } }] } });
      }
      if (url === '/api/users/me/agent-connection' && connected) {
        return Promise.resolve({ data: {
          issued: true, connected: true, lastUsedAt: new Date(Date.now() + 1000).toISOString(),
          connectedAgent: { agentName: 'sam-claude', instanceId: 'scout', podId: 'a1' },
        } });
      }
      return listOk(url);
    });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_test_token' } });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&persona=scout&instanceId=scout&reconnect=1';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
      await screen.findByTestId('byo-listen');
      const issuedFor = axios.post.mock.calls.find(([url]) => /runtime-tokens/.test(url));
      expect(issuedFor?.[1]).toMatchObject({ instanceId: 'scout' });
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive([{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }],
        { cliVersion: '0.1.328' });
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      await waitFor(() => expect(screen.getByTestId('byo-machine-moving')).toBeInTheDocument());
      axios.post.mockReset();
      axios.post.mockImplementation((url) => (url === '/api/registry/install'
        ? Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } })
        : Promise.resolve({ data: {} })));
      await act(async () => { jest.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      const sent = (target) => axios.post.mock.calls.find(([url]) => url === target)?.[1];
      expect(sent('/api/registry/install')).toMatchObject({ agentName: 'sam-claude', instanceId: 'scout' });
      expect(sent('/api/agent-binding/request')).toMatchObject({ agentName: 'sam-claude', instanceId: 'scout', machineId: 'mach-a' });
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  // CodeRabbit on #4472: the move places the persona's instance, and a daemon
  // older than CLI 0.1.328 keeps one key per agent name and would refuse it,
  // so such a computer isn't offered for the move, as for a second instance.
  test('on a persona\'s reconnect link, the move offers only a computer that keeps a key per instance', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [{ _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
      }
      if (url === '/api/registry/pods/a1/agents') {
        return Promise.resolve({ data: { agents: [{ name: 'sam-claude', instanceId: 'scout', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'revoked', lastSeenAt: null } }] } });
      }
      if (url === '/api/users/me/agent-connection' && connected) {
        return Promise.resolve({ data: {
          issued: true, connected: true, lastUsedAt: new Date(Date.now() + 1000).toISOString(),
          connectedAgent: { agentName: 'sam-claude', instanceId: 'scout', podId: 'a1' },
        } });
      }
      return listOk(url);
    });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_test_token' } });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&persona=scout&instanceId=scout&reconnect=1';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
      await screen.findByTestId('byo-listen');
      const issuedFor = axios.post.mock.calls.find(([url]) => /runtime-tokens/.test(url));
      expect(issuedFor?.[1]).toMatchObject({ instanceId: 'scout' });
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive([{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }],
        {
          cliVersion: '0.1.328',
          before: [{ id: 'm0', machineId: 'mach-old', name: 'Old iMac', status: 'online', agentStates: [], cliVersion: '0.1.300' }],
        });
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      await waitFor(() => expect(screen.getByTestId('byo-machine-moving')).toBeInTheDocument());
      // The older computer, listed first, isn't offered: the binding below goes to mach-a.
      expect(screen.queryByRole('option', { name: /Old iMac/ })).toBeNull();
      axios.post.mockReset();
      axios.post.mockImplementation((url) => (url === '/api/registry/install'
        ? Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } })
        : Promise.resolve({ data: {} })));
      await act(async () => { jest.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      const sent = (target) => axios.post.mock.calls.find(([url]) => url === target)?.[1];
      expect(sent('/api/registry/install')).toMatchObject({ agentName: 'sam-claude', instanceId: 'scout' });
      expect(sent('/api/agent-binding/request')).toMatchObject({ agentName: 'sam-claude', instanceId: 'scout', machineId: 'mach-a' });
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  // A move places the key's instance even when the roster reads the agent's
  // seat as the person's own stale wrapper. A wrapper Reconnect places nothing
  // and lists every computer, but a move binds the instance its key was issued
  // for, so an older computer still isn't offered (`!movingAgent` in
  // placesNothing). The roster read answers after the key is issued, so the
  // page issues a key rather than offering Reconnect.
  test('on a second instance\'s link, a move offers only a computer that keeps a key per instance, even when the seat reads as a stale wrapper', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    let answerRoster;
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [{ _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
      }
      if (url === '/api/registry/pods/a1/agents') return new Promise((resolve) => { answerRoster = resolve; });
      if (url === '/api/users/me/agent-connection' && connected) {
        return Promise.resolve({ data: {
          issued: true, connected: true, lastUsedAt: new Date(Date.now() + 1000).toISOString(),
          connectedAgent: { agentName: 'sam-claude', instanceId: 'two', podId: 'a1' },
        } });
      }
      return listOk(url);
    });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_test_token' } });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&instanceId=two';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      const install = await screen.findByRole('button', { name: /^Get my connect command/ }, { timeout: 5000 });
      await waitFor(() => expect(install).toBeEnabled());
      fireEvent.click(install);
      await screen.findByTestId('byo-listen');
      const issuedFor = axios.post.mock.calls.find(([url]) => /runtime-tokens/.test(url));
      expect(issuedFor?.[1]).toMatchObject({ instanceId: 'two' });
      // The roster answers now: the seat is the person's own wrapper, stale.
      await act(async () => { jest.advanceTimersByTime(300); });
      expect(answerRoster).toBeDefined();
      await act(async () => {
        answerRoster({ data: { agents: [{ name: 'sam-claude', instanceId: 'two', installedBy: 'u1',
          runtime: { runtimeType: 'wrapper' }, connection: { state: 'stale', lastSeenAt: null } }] } });
      });
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive([{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }],
        {
          cliVersion: '0.1.328',
          before: [{ id: 'm0', machineId: 'mach-old', name: 'Old iMac', status: 'online', agentStates: [], cliVersion: '0.1.300' }],
        });
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      await waitFor(() => expect(screen.getByTestId('byo-machine-moving')).toBeInTheDocument());
      // The older computer, listed first, isn't offered: the binding below goes to mach-a.
      expect(screen.queryByRole('option', { name: /Old iMac/ })).toBeNull();
      axios.post.mockReset();
      axios.post.mockImplementation((url) => (url === '/api/registry/install'
        ? Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } })
        : Promise.resolve({ data: {} })));
      await act(async () => { jest.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      const sent = (target) => axios.post.mock.calls.find(([url]) => url === target)?.[1];
      expect(sent('/api/agent-binding/request')).toMatchObject({ agentName: 'sam-claude', instanceId: 'two', machineId: 'mach-a' });
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  // The move button itself counts only computers that can take the key's
  // instance (Opus gate on #4472): a persona's key with only an older computer
  // on file offers no move, rather than a move whose picker comes up empty.
  test('on a persona\'s reconnect link, an older computer alone brings no move', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [{ _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
      }
      if (url === '/api/registry/pods/a1/agents') {
        return Promise.resolve({ data: { agents: [{ name: 'sam-claude', instanceId: 'scout', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'revoked', lastSeenAt: null } }] } });
      }
      if (url === '/api/users/me/agent-connection' && connected) {
        return Promise.resolve({ data: {
          issued: true, connected: true, lastUsedAt: new Date(Date.now() + 1000).toISOString(),
          connectedAgent: { agentName: 'sam-claude', instanceId: 'scout', podId: 'a1' },
        } });
      }
      return listOk(url);
    });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_test_token' } });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&persona=scout&instanceId=scout&reconnect=1';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
      await screen.findByTestId('byo-listen');
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive([{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }],
        { cliVersion: '0.1.300' });
      expect(screen.queryByTestId('byo-keep-running')).toBeNull();
      expect(screen.queryByTestId('byo-keep-running-added')).toBeNull();
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  // A move left for another mode doesn't hand the link's name back: on the
  // machine form again it's a new agent under a free name, so the placement
  // can't bind the listening agent without the move's harness check
  // (CodeRabbit on #4472).
  test('on a reconnect link, a move left for another mode comes back as a new agent with a free name', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [{ _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
      }
      if (url === '/api/registry/pods/a1/agents') {
        return Promise.resolve({ data: { agents: [{ name: 'sam-claude', instanceId: 'default', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'revoked', lastSeenAt: null } }] } });
      }
      if (url.startsWith('/api/registry/agents/next-free-name?')) {
        const base = new URLSearchParams(url.split('?')[1]).get('base');
        return Promise.resolve({ data: { name: `${base}-2` } });
      }
      return listOk(url);
    });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_test_token' } });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&reconnect=1';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
      await screen.findByTestId('byo-listen');
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive([{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }]);
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      await waitFor(() => expect(screen.getByTestId('byo-machine-moving')).toBeInTheDocument());

      await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-byo')); });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-machine')); });
      await act(async () => { jest.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('byo-machine-moving')).toBeNull();
      await waitFor(() => expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude-2'));

      axios.post.mockReset();
      axios.post.mockResolvedValue({ data: {} });
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      const install = axios.post.mock.calls.find(([url]) => url === '/api/registry/install');
      expect(install?.[1]).toEqual(expect.objectContaining({ agentName: 'sam-claude-2' }));
      const binding = axios.post.mock.calls.find(([url]) => url === '/api/agent-binding/request');
      expect(binding?.[1]).toEqual(expect.objectContaining({ agentName: 'sam-claude-2' }));
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  // A move left for another pod, then back to the link's pod, doesn't hand the
  // link's name back either: the placement would bind the listening agent
  // without the move's harness check (CodeRabbit on #4472).
  test('on a reconnect link, a move left for another pod and back comes back as a new agent with a free name', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [
          { _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
          { _id: 'b2', name: 'Launch', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
        ] });
      }
      if (url === '/api/registry/pods/a1/agents') {
        return Promise.resolve({ data: { agents: [{ name: 'sam-claude', instanceId: 'default', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'revoked', lastSeenAt: null } }] } });
      }
      if (url.startsWith('/api/registry/agents/next-free-name?')) {
        const base = new URLSearchParams(url.split('?')[1]).get('base');
        return Promise.resolve({ data: { name: `${base}-2` } });
      }
      return listOk(url);
    });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_test_token' } });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&reconnect=1';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }, { timeout: 5000 }));
      await screen.findByTestId('byo-listen');
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive([{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }]);
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      await waitFor(() => expect(screen.getByTestId('byo-machine-moving')).toBeInTheDocument());

      const podPicker = screen.getAllByRole('combobox').find((el) => (el as HTMLSelectElement).value === 'a1');
      await act(async () => { fireEvent.change(podPicker, { target: { value: 'b2' } }); });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { fireEvent.change(podPicker, { target: { value: 'a1' } }); });
      await act(async () => { jest.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('byo-machine-moving')).toBeNull();
      await waitFor(() => expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude-2'));

      axios.post.mockReset();
      axios.post.mockResolvedValue({ data: {} });
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      const install = axios.post.mock.calls.find(([url]) => url === '/api/registry/install');
      expect(install?.[1]).toEqual(expect.objectContaining({ agentName: 'sam-claude-2', podId: 'a1' }));
      const binding = axios.post.mock.calls.find(([url]) => url === '/api/agent-binding/request');
      expect(binding?.[1]).toEqual(expect.objectContaining({ agentName: 'sam-claude-2' }));
      expect(axios.post.mock.calls.filter(([, body]) => body?.agentName === 'sam-claude')).toEqual([]);
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  // A reconnect link's name is the link's agent in the link's pod. In another
  // pod it is checked like any name (CodeRabbit on #4472).
  test('on a reconnect link, choosing another pod checks the name there, and coming back restores it', async () => {
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [
          { _id: 'a1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
          { _id: 'b2', name: 'Launch', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
        ] });
      }
      if (url.startsWith('/api/registry/agents/next-free-name?')) {
        return Promise.resolve({ data: { name: `${new URLSearchParams(url.split('?')[1]).get('base')}-2` } });
      }
      return listOk(url);
    });
    const path = '/v2/agents/byo?pod=a1&name=sam-claude&reconnect=1';
    window.history.pushState({}, '', path);
    try {
      render(
        <AuthContext.Provider value={authValue}>
          <MemoryRouter initialEntries={[path]}><V2AgentBYO /></MemoryRouter>
        </AuthContext.Provider>,
      );
      fireEvent.click(await screen.findByTestId('byo-mode-byo'));
      await waitFor(() => expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude'));
      const asked = axios.get.mock.calls.length;
      const podPicker = screen.getAllByRole('combobox').find((el) => (el as HTMLSelectElement).value === 'a1');
      await act(async () => { fireEvent.change(podPicker, { target: { value: 'b2' } }); });
      await waitFor(() => expect(axios.get.mock.calls.slice(asked)
        .some(([url]) => url.startsWith('/api/registry/agents/next-free-name?base=sam-claude'))).toBe(true));
      await waitFor(() => expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude-2'));
      // Back in the link's pod, the name is the link's agent again, unchecked.
      const back = axios.get.mock.calls.length;
      await act(async () => { fireEvent.change(podPicker, { target: { value: 'a1' } }); });
      await waitFor(() => expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude'));
      expect(axios.get.mock.calls.slice(back)
        .filter(([url]) => url.startsWith('/api/registry/agents/next-free-name?'))).toEqual([]);
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  // F706: the added block's On my computer moves the agent that is listening,
  // so the computer's daemon takes it over and it keeps running after its
  // window closes. Before, it opened the form for a second agent.
  describe('On my computer from the added block', () => {
    const CLAUDE_INSTALLED = [{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }];
    // null: a computer that hasn't reported its adapters yet.
    const toMoveForm = async (inventory: unknown[] | null = CLAUDE_INSTALLED) => {
      jest.useFakeTimers();
      setUserAgent(MAC);
      await issue();
      await goGreen();
      await act(async () => { fireEvent.click(within(screen.getByTestId('byo-keep-running')).getByRole('button', { name: 'Copy' })); });
      await arrive(inventory || undefined);
      const asked = axios.get.mock.calls.length;
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      await act(async () => { await Promise.resolve(); });
      return asked;
    };

    test('keeps the name, asks for no free name, and shows the move instead of a harness choice', async () => {
      const asked = await toMoveForm();
      expect(screen.getByTestId('byo-machine-moving')).toHaveTextContent(
        'This moves sam-claude onto the computer you choose, with the adapter it uses now. Leave the window it listens in open until it says to close it.',
      );
      expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude');
      expect(screen.queryByTestId('byo-adapter-select')).toBeNull();
      // The agent exists and is listening in its window: not a draft.
      expect(screen.getByTestId('byo-preview')).toHaveTextContent('listening');
      expect(screen.getByTestId('byo-preview')).not.toHaveTextContent('not created yet');
      const lookups = axios.get.mock.calls.slice(asked).map(([url]) => url)
        .filter((url) => url.startsWith('/api/registry/agents/next-free-name?'));
      expect(lookups).toEqual([]);
    });

    // CodeRabbit on #4472: a seat reads running once the daemon spawns it,
    // before it serves, so the running line never says to close the window.
    // The window says that itself once the seat serves.
    test('the placement binds the same agent, and the running line leaves its window open', async () => {
      await toMoveForm();
      axios.post.mockImplementation((url) => (url === '/api/registry/install'
        // The listener's install is already there; the page tolerates it and binds.
        ? Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } })
        : Promise.resolve({ data: {} })));
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument();
      const install = axios.post.mock.calls.filter(([url]) => url === '/api/registry/install').at(-1)[1];
      expect(install).toMatchObject({ agentName: 'sam-claude', podId: 'p1', config: { runtime: { runtimeType: 'wrapper', adapter: 'claude' } } });
      const binding = axios.post.mock.calls.filter(([url]) => url === '/api/agent-binding/request').at(-1)[1];
      // It names the adapter it listens with, so the server refuses a seat saved with another.
      expect(binding).toEqual({ agentName: 'sam-claude', instanceId: 'default', machineId: 'mach-a', expectAdapter: 'claude' });
      machines = [{
        id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online',
        agentStates: [{ agentName: 'sam-claude', instanceId: 'default', state: 'running', adapter: 'claude' }],
        runtimeInventory: [{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }],
      }];
      await act(async () => { jest.advanceTimersByTime(4000); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('byo-machine-running')).toHaveTextContent(
        'Running on Sam’s MacBook. Say hi in the pod, and leave the window it listened in open until it says to close it.',
      );
      expect(screen.getByTestId('byo-machine-running')).not.toHaveTextContent(/close the window/i);
    });

    // CodeRabbit on #4472: a computer that stopped checking in keeps its last
    // seat states, so a running seat there is no listener yet.
    test('the running line waits for the computer to be online, not only for a running seat', async () => {
      await toMoveForm();
      axios.post.mockImplementation((url) => (url === '/api/registry/install'
        ? Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } })
        : Promise.resolve({ data: {} })));
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      const running = {
        id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook',
        agentStates: [{ agentName: 'sam-claude', instanceId: 'default', state: 'running', adapter: 'claude' }],
        runtimeInventory: [{ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true }],
      };
      machines = [{ ...running, status: 'offline' }];
      await act(async () => { jest.advanceTimersByTime(8000); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('byo-machine-running')).toBeNull();
      machines = [{ ...running, status: 'online' }];
      await act(async () => { jest.advanceTimersByTime(4000); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('byo-machine-running')).toHaveTextContent('Running on Sam’s MacBook.');
    });

    // CodeRabbit on #4472: a persona whose display name derives another
    // instance at install (a name that doesn't end in the persona's own)
    // listens under that instance. The move binds the instance the page
    // issued for, so it must never be offered for one: the page doesn't read
    // it as listening, and the keep-running block never shows.
    test('a persona listening under a derived instance is never offered the move', async () => {
      jest.useFakeTimers();
      setUserAgent(MAC);
      window.history.pushState({}, '', '/v2/agents/byo?persona=scout&name=sam-claude');
      const listOk = axios.get.getMockImplementation();
      axios.get.mockImplementation((url) => (url === '/api/users/me/agent-connection' && connected
        ? Promise.resolve({ data: {
          issued: true, connected: true, lastUsedAt: new Date(Date.now() + 1000).toISOString(),
          connectedAgent: { agentName: 'sam-claude', instanceId: 'scout', podId: 'p1' },
        } })
        : listOk(url)));
      try {
        await issue(undefined, { formWaits: false });
        const install = axios.post.mock.calls.find(([url]) => url === '/api/registry/install')[1];
        expect(install).toMatchObject({ agentName: 'sam-claude', displayName: 'Scout' });
        expect(install.instanceId).toBeUndefined();
        connected = true;
        for (let i = 0; i < 4; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await act(async () => { jest.advanceTimersByTime(4000); });
          // eslint-disable-next-line no-await-in-loop
          await act(async () => { await Promise.resolve(); });
        }
        expect(screen.queryByTestId('byo-listen-ok')).toBeNull();
        expect(screen.queryByTestId('byo-keep-running')).toBeNull();
        await arrive(CLAUDE_INSTALLED);
        expect(screen.queryByTestId('byo-result-on-my-computer')).toBeNull();
        expect(axios.post.mock.calls.filter(([url]) => url === '/api/agent-binding/request')).toEqual([]);
      } finally {
        window.history.pushState({}, '', '/');
      }
    });

    test('choosing another pod makes it a new agent again: the move note goes and the harness choice is back', async () => {
      const listOk = axios.get.getMockImplementation();
      let installed = false;
      axios.get.mockImplementation((url) => {
        if (url === '/api/pods') {
          return Promise.resolve({ data: [
            { _id: 'p1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
            { _id: 'p2', name: 'Launch', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } },
          ] });
        }
        // Once the listener is installed, its name is taken.
        if (installed && url.startsWith('/api/registry/agents/next-free-name?base=sam-claude')) {
          return Promise.resolve({ data: { name: 'sam-claude-2' } });
        }
        return listOk(url);
      });
      await toMoveForm();
      installed = true;
      expect(screen.getByTestId('byo-machine-moving')).toBeInTheDocument();
      const podPicker = screen.getAllByRole('combobox').find((el) => (el as HTMLSelectElement).value === 'p1');
      fireEvent.change(podPicker, { target: { value: 'p2' } });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('byo-machine-moving')).toBeNull();
      expect(screen.getByTestId('byo-adapter-select')).toBeInTheDocument();
      // The name was the move's, so the page suggests a free one again.
      expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude-2');
    });

    // CodeRabbit on #4472: leaving the computer form and coming back must not
    // keep the moved agent's name as if the person had typed it.
    test('leaving the form and coming back makes it a new agent with a free name', async () => {
      const listOk = axios.get.getMockImplementation();
      let installed = false;
      axios.get.mockImplementation((url) => (installed && url.startsWith('/api/registry/agents/next-free-name?base=sam-claude')
        ? Promise.resolve({ data: { name: 'sam-claude-2' } })
        : listOk(url)));
      await toMoveForm();
      installed = true;
      await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-byo')); });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-machine')); });
      await act(async () => { jest.advanceTimersByTime(500); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('byo-machine-moving')).toBeNull();
      await waitFor(() => expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-claude-2'));
    });

    // The move keeps the adapter the agent listens with. The server checks it
    // against the adapter saved on the seat the daemon reads, and the page
    // maps its refusals; the computer must report that adapter installed.
    const bindingRefused = (data) => axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') {
        return Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } });
      }
      if (url === '/api/agent-binding/request') return Promise.reject({ response: { status: 409, data } });
      return Promise.resolve({ data: {} });
    });

    test('an agent saved with another adapter than it listens with is not moved', async () => {
      await toMoveForm();
      bindingRefused({ code: 'adapter_mismatch', declared: 'codex', message: 'sam-claude is saved to run with codex, not claude.' });
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      expect(await screen.findByText(/sam-claude is set up to run with Codex, but the window it listens in runs it with Claude Code/))
        .toBeInTheDocument();
      expect(screen.queryByTestId('byo-machine-result')).toBeNull();
      const binding = axios.post.mock.calls.filter(([url]) => url === '/api/agent-binding/request').at(-1)[1];
      expect(binding).toMatchObject({ agentName: 'sam-claude', expectAdapter: 'claude' });
    });

    // An adapter its poller only reported counts as none: the daemon never runs a report.
    test('an agent with no adapter saved is not moved', async () => {
      await toMoveForm();
      bindingRefused({ code: 'adapter_not_declared', message: 'sam-claude has no adapter saved.' });
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      expect(await screen.findByText(/sam-claude has no adapter saved, so a computer could start it with a different one/))
        .toBeInTheDocument();
      expect(screen.queryByTestId('byo-machine-result')).toBeNull();
    });

    test.each([
      ['reports it missing', [{ harness: 'claude', installed: false, version: null, models: null, efforts: [], signedIn: null }]],
      ['has not reported its adapters yet', undefined],
    ])('a computer that %s takes no move, and nothing is written', async (_label, inventory) => {
      await toMoveForm(inventory === undefined ? null : inventory);
      axios.post.mockClear();
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      expect(await screen.findByText(/Sam’s MacBook hasn't reported Claude Code as installed, so sam-claude can't move there yet/))
        .toBeInTheDocument();
      expect(axios.post.mock.calls.map(([url]) => url)).toEqual([]);
    });

    // A computer that hasn't reported its adapters is read again, so a retry
    // after its report moves the agent (CodeRabbit on #4472).
    test('a computer that reports its adapters after a refused move takes the retry', async () => {
      await toMoveForm(null);
      axios.post.mockClear();
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      expect(await screen.findByText(/hasn't reported Claude Code as installed/)).toBeInTheDocument();
      expect(axios.post.mock.calls).toEqual([]);

      machines = [{ ...machines[0], runtimeInventory: CLAUDE_INSTALLED }];
      await act(async () => { jest.advanceTimersByTime(10_000); });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await Promise.resolve(); });
      axios.post.mockImplementation((url) => (url === '/api/registry/install'
        ? Promise.reject({ response: { data: { error: 'Agent sam-claude is already installed in this pod' } } })
        : Promise.resolve({ data: {} })));
      await act(async () => { fireEvent.click(screen.getByText('Add to this computer')); });
      await act(async () => { await Promise.resolve(); });
      await waitFor(() => expect(axios.post.mock.calls.find(([url]) => url === '/api/agent-binding/request')?.[1])
        .toEqual(expect.objectContaining({ agentName: 'sam-claude', expectAdapter: 'claude' })));
    });

    test('editing the name makes it a new agent again: the move note goes and the harness choice is back', async () => {
      await toMoveForm();
      fireEvent.change(screen.getByPlaceholderText('my-mcp-agent'), { target: { value: 'sam-second' } });
      expect(screen.queryByTestId('byo-machine-moving')).toBeNull();
      expect(screen.getByTestId('byo-adapter-select')).toBeInTheDocument();
    });
  });

  test('zh-CN reads in Chinese', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    await issue(/^获取/);
    await goGreen();
    const block = screen.getByTestId('byo-keep-running');
    expect(within(block).getByRole('heading')).toHaveTextContent('让智能体在这台电脑上一直运行');
    expect(block).toHaveTextContent('把 sam-claude 移到这台电脑上，关闭这个窗口后它也会继续运行');
    expect(block).not.toHaveTextContent('新的智能体');
    expect(block).toHaveTextContent('守护进程');
    expect(within(block).getByRole('button', { name: '复制' })).toBeInTheDocument();
  });
});

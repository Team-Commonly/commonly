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
import { pastHostedDefault, toOtherWays } from '../__testkit__/byoHostedDefault';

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

const issue = async (buttonName = /^Get my connect command/, { queue = true } = {}) => {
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
  await pastHostedDefault();
  fireEvent.click(await screen.findByTestId('byo-mode-byo'));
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
    // On my computer adds a new agent; the block doesn't promise this one keeps running.
    expect(block).toHaveTextContent("That's a new agent, so sam-claude still stops when this window closes.");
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
    await issue();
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
  const arrive = async () => {
    machines = [{ id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [] }];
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
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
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
    await toOtherWays();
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
    await toOtherWays();
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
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
  test('on a reconnect link, the added block\'s On my computer starts a new agent under an unused name', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    const listOk = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => {
      if (url === '/api/registry/pods/p1/agents') {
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
    const path = '/v2/agents/byo?pod=p1&name=sam-claude&reconnect=1';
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
      await arrive();
      const asked = axios.get.mock.calls.length;
      await act(async () => {
        fireEvent.click(within(screen.getByTestId('byo-keep-running-added')).getByTestId('byo-result-on-my-computer'));
      });
      await waitFor(() => expect(screen.getByPlaceholderText('my-mcp-agent')).not.toHaveValue('sam-claude'));
      const lookups = axios.get.mock.calls.slice(asked).map(([url]) => url)
        .filter((url) => url.startsWith('/api/registry/agents/next-free-name?'));
      expect(lookups.length).toBeGreaterThan(0);
      expect(lookups.every((url) => !url.includes('base=sam-claude'))).toBe(true);
      expect(screen.getByPlaceholderText('my-mcp-agent').value).toMatch(/-2$/);
    } finally {
      window.history.pushState({}, '', '/');
      axios.post.mockReset();
    }
  });

  test('zh-CN reads in Chinese', async () => {
    jest.useFakeTimers();
    setUserAgent(MAC);
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    await issue(/^获取/);
    await goGreen();
    const block = screen.getByTestId('byo-keep-running');
    expect(within(block).getByRole('heading')).toHaveTextContent('让智能体在这台电脑上一直运行');
    expect(block).toHaveTextContent('那是一个新的智能体');
    expect(block).toHaveTextContent('守护进程');
    expect(within(block).getByRole('button', { name: '复制' })).toBeInTheDocument();
  });
});

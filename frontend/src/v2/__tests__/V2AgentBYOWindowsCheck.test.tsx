// @ts-nocheck
// F342: three outside Windows visitors copied the setup command and their token
// never made a call. The CLI works on Windows (CI-verified), so they stop before
// it runs: no Node, Command Prompt instead of PowerShell, or never ran it. The
// page says what to check before the paste, and a minute after the copy it shows the
// short fixes without asking (F847).
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import i18n, { i18nReady } from '../../i18n';
import { recordByoStep } from '../utils/byoTelemetry';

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

const issue = async () => {
  axios.post
    .mockResolvedValueOnce({ data: { ok: true } })
    .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
  render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter><V2AgentBYO /></MemoryRouter>
    </AuthContext.Provider>,
  );
  fireEvent.click(await screen.findByTestId('byo-mode-byo'));
  // With no computer on file, the form waits behind this link (F826).
  fireEvent.click(await screen.findByTestId('byo-single-command'));
  const install = await screen.findByRole('button', { name: /^Get my connect command/ });
  await waitFor(() => expect(install).toBeEnabled());
  fireEvent.click(install);
  return screen.findByTestId('byo-listen');
};

const copyListen = async () => {
  const button = within(screen.getByTestId('byo-listen')).getAllByRole('button', { name: 'Copy' })[0];
  await act(async () => { fireEvent.click(button); });
  await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
};
const { within } = require('@testing-library/react');
const pass = async (ms) => { await act(async () => { jest.advanceTimersByTime(ms); }); };

beforeAll(async () => { await i18nReady; });
beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn().mockResolvedValue(undefined) } });
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/hosted/availability')) return Promise.resolve({ data: { configured: true, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } }] });
    if (url === '/api/machines') return Promise.resolve({ data: { machines: [], offlineAfterMs: 90000 } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    return Promise.resolve({ data: {} });
  });
});
afterEach(async () => {
  jest.useRealTimers();
  jest.clearAllMocks();
  setUserAgent(realUserAgent);
  await act(async () => { await i18n.changeLanguage('en'); });
});

describe('Windows check line before the paste', () => {
  // F773: the command leads on Windows, and the check folds into Before you
  // run it, right under the lines. The same check shows before the click.
  test('shows on the Windows tab, in the Before you run it fold under the lines, with node -v as code', async () => {
    setUserAgent(WINDOWS);
    await issue();
    const check = screen.getByTestId('byo-listen-windows-check');
    expect(check).toHaveTextContent('Use PowerShell, not Command Prompt (cmd)');
    expect(check).toHaveTextContent('v22 or later');
    expect(check.querySelector('code')).toHaveTextContent('node -v');
    const lines = screen.getByTestId('byo-listen').querySelector('.v2-byo__pre');
    expect(lines.compareDocumentPosition(check) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('byo-listen-windows-before')).toContainElement(check);
  });

  test.each([['mac', MAC, 'byo-setup-os-mac'], ['linux', 'Mozilla/5.0 (X11; Linux x86_64)', 'byo-setup-os-linux']])(
    'is absent on %s', async (_os, ua) => {
      setUserAgent(ua);
      await issue();
      expect(screen.queryByTestId('byo-listen-windows-check')).toBeNull();
    });

  test('switching to Windows shows it', async () => {
    setUserAgent(MAC);
    await issue();
    fireEvent.click(screen.getByTestId('byo-setup-os-windows'));
    expect(screen.getByTestId('byo-listen-windows-check')).toBeInTheDocument();
  });

  test('zh-CN reads in Chinese', async () => {
    setUserAgent(WINDOWS);
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    axios.post.mockResolvedValueOnce({ data: { ok: true } }).mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter><V2AgentBYO /></MemoryRouter>
      </AuthContext.Provider>,
    );
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    fireEvent.click(await screen.findByTestId('byo-single-command'));
    const install = await screen.findByRole('button', { name: /^获取/ });
    await waitFor(() => expect(install).toBeEnabled());
    fireEvent.click(install);
    const check = await screen.findByTestId('byo-listen-windows-check');
    expect(check).toHaveTextContent('请用 PowerShell');
    expect(check).toHaveTextContent('v22 或更高');
    expect(check.querySelector('code')).toHaveTextContent('node -v');
  });
});

describe('Copy on the Windows tab', () => {
  test('ends the copied lines with a newline, so the last line runs on paste', async () => {
    setUserAgent(WINDOWS);
    await issue();
    await copyListen();
    const copied = navigator.clipboard.writeText.mock.calls[0][0];
    const shown = screen.getByTestId('byo-listen').querySelector('.v2-byo__pre').textContent;
    expect(copied).toBe(`${shown}\n`);
    expect(copied.split('\n')[2]).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest agent run .* --unsandboxed$/);
    expect(copied.endsWith('\n\n')).toBe(false);
  });

  test('copies the Mac lines as shown, with no newline added', async () => {
    setUserAgent(MAC);
    await issue();
    await copyListen();
    const copied = navigator.clipboard.writeText.mock.calls[0][0];
    expect(copied).toBe(screen.getByTestId('byo-listen').querySelector('.v2-byo__pre').textContent);
    expect(copied.endsWith('\n')).toBe(false);
  });
});

describe('Windows Terminal paste prompt', () => {
  test('on Windows, a line under Copy says to choose Paste anyway', async () => {
    setUserAgent(WINDOWS);
    await issue();
    const hint = screen.getByTestId('byo-listen-windows-paste');
    expect(hint).toHaveTextContent('If Windows Terminal asks before it pastes several lines, choose Paste anyway. Cancel runs none of them.');
    const lines = screen.getByTestId('byo-listen').querySelector('.v2-byo__pre');
    expect(lines.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('is absent on Mac', async () => {
    setUserAgent(MAC);
    await issue();
    expect(screen.queryByTestId('byo-listen-windows-paste')).toBeNull();
  });
});

// F847: nobody ever answered "Why isn't it answering?", so nothing is asked.
describe('the fixes a minute after the copy', () => {
  beforeEach(() => jest.useFakeTimers());
  const fixes = () => screen.queryByTestId('byo-fixes-start');

  test('come up 60 seconds after the copy, not before, and ask nothing', async () => {
    setUserAgent(WINDOWS);
    await issue();
    await pass(120000);
    expect(fixes()).toBeNull(); // not copied yet
    await copyListen();
    await pass(59000);
    expect(fixes()).toBeNull();
    await pass(1500);
    expect(fixes()).toHaveTextContent('Open a new terminal window');
    expect(fixes()).toHaveTextContent('install Node 22 or newer from nodejs.org');
    expect(fixes()).toHaveTextContent('Use PowerShell, not Command Prompt.');
    expect(fixes().querySelector('button')).toBeNull();
    expect(screen.queryByText(/why isn.t it answering/i)).toBeNull();
  });

  test('on Mac they name command not found, and point a Windows reader at the Windows tab', async () => {
    setUserAgent(MAC);
    await issue();
    await copyListen();
    await pass(60500);
    expect(fixes()).toHaveTextContent('command not found');
    expect(fixes()).toHaveTextContent('On Windows? Pick Windows above');
  });

  test('go away once the agent is listening', async () => {
    setUserAgent(WINDOWS);
    await issue();
    await copyListen();
    await pass(60500);
    expect(fixes()).toBeInTheDocument();
    const get = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, ...rest) => (url === '/api/users/me/agent-connection' ? Promise.resolve({
      data: {
        issued: true, connected: true, lastUsedAt: new Date().toISOString(),
        connectedAgent: { agentName: 'sam-claude', instanceId: 'default', podId: 'p1' },
      },
    }) : get(url, ...rest)));
    await pass(4000);
    expect(screen.getByTestId('byo-listen-ok')).toBeInTheDocument();
    expect(fixes()).toBeNull();
  });
});

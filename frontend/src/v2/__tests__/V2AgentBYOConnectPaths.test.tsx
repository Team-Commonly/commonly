// @ts-nocheck
// TASK-645 item 3 and 4: the two connect paths. The run command is the quick
// try and dies with its Terminal; the daemon is the one that keeps an agent
// running. Each state is pinned by its own copy, so a rewording can't drop it.
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import { daemonSetupCommandFor } from '../utils/daemonSetupCommand';
import { DISCORD_INVITE_URL } from '../utils/feedbackLinks';

const mockTrackUsage = jest.fn();
jest.mock('../utils/usageEvents', () => ({
  ...jest.requireActual('../utils/usageEvents'),
  trackUsage: (...args) => mockTrackUsage(...args),
}));

// Keep setup request assertions independent of funnel telemetry.
jest.mock('../utils/byoTelemetry', () => ({ recordByoStep: jest.fn() }));

jest.mock('../components/V2NavRail', () => () => null);
jest.mock('../hooks/useV2PodAttention', () => ({
  ...jest.requireActual('../hooks/useV2PodAttention'),
  useV2PodAttention: () => ({ items: [], count: null, countByPod: {}, refresh: async () => {} }),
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

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const realUserAgent = window.navigator.userAgent;
const setUserAgent = (value) => Object.defineProperty(window.navigator, 'userAgent', { value, configurable: true });

const mockPage = ({ machines = [], hosted = false } = {}) => {
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/hosted/availability')) return Promise.resolve({ data: { configured: hosted, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat' }] });
    if (url === '/api/machines') return Promise.resolve({ data: { machines, offlineAfterMs: 90000 } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    return Promise.resolve({ data: {} });
  });
  axios.post
    .mockResolvedValueOnce({ data: { ok: true } })
    .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
};

const renderPage = () => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2AgentBYO />
    </MemoryRouter>
  </AuthContext.Provider>,
);

// With no computer on file, the form waits behind this link (F826).
const openForm = async () => {
  fireEvent.click(await screen.findByTestId('byo-single-command'));
};

const issueRun = async () => {
  await waitFor(() => expect(screen.getByText('Workspace (chat)')).toBeInTheDocument());
  await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: /get my connect command/i }));
  await screen.findByText(/your connect command for/i);
};

describe('BYO connect paths: run is the quick try, the daemon keeps it running (TASK-645 items 3 and 4)', () => {
  afterEach(() => {
    setUserAgent(realUserAgent);
    delete process.env.REACT_APP_API_URL;
  });
  beforeEach(() => jest.clearAllMocks());

  test('run path on a Mac: the quick-try line names the daemon, and the command says it stops with its Terminal', async () => {
    setUserAgent(MAC);
    mockPage({ machines: [] });
    renderPage();
    await openForm();
    expect(await screen.findByTestId('byo-quick-try')).toHaveTextContent(/stops when that window closes/);
    expect(screen.getByTestId('byo-quick-try')).toHaveTextContent(/add this computer once with the command below/);
    // F507 said what the command needs before the agent exists; F773 moved
    // that into the list above the button, so the quick try says how it runs.
    expect(screen.getByTestId('byo-quick-try')).toHaveTextContent(/^Quick try: you’ll run a command in Terminal, and it stops when that window closes\./);
    expect(screen.getByTestId('byo-quick-try')).not.toHaveTextContent(/Node 22/);
    // The needs list names the harness picked, as the after-create needs line does.
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('Claude Code, signed in on this computer.');
    fireEvent.click(screen.getByRole('button', { name: /^Codex$/ }));
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('Codex, signed in on this computer.');
    fireEvent.click(screen.getByRole('button', { name: /^Claude Code$/ }));
    // F448: the form and its button lead; the daemon block follows the quick
    // try as the next step. In 14 days nobody copied the daemon line from the
    // top, and 4 of 9 openers left before copying anything. It stays out of
    // Other ways to connect (F370).
    const add = screen.getByTestId('byo-add-computer');
    expect(screen.getByTestId('byo-more-ways')).not.toContainElement(add);
    const button = screen.getByRole('button', { name: /get my connect command/i });
    expect(button.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('byo-quick-try').compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByLabelText(/agent name/i).compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await issueRun();
    const stops = screen.getByTestId('byo-listen-stops-on-close');
    expect(stops).toHaveTextContent(/stops when this Terminal window closes/);
    expect(stops).toHaveTextContent(/Other ways to connect/);
    expect(stops).toHaveTextContent(/On my computer/);
    expect(stops).not.toHaveTextContent(/daemon install/);
    // The line points at a block that is actually on this page.
    expect(screen.getByTestId('byo-result-more-ways')).toContainElement(screen.getByTestId('byo-add-computer'));
  });

  test('with hosting offered and no computer: the block follows the mode picker for BYO, and folds into Other ways for hosted', async () => {
    setUserAgent(MAC);
    mockPage({ machines: [], hosted: true });
    renderPage();
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    const add = await screen.findByTestId('byo-add-computer');
    expect(screen.getByTestId('byo-more-ways')).not.toContainElement(add);
    expect(screen.getByTestId('byo-mode-byo').compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await waitFor(() => expect(screen.getByTestId('byo-more-ways')).toContainElement(screen.getByTestId('byo-add-computer')));
  });

  test('setting up a Windows computer from a Mac: choosing Windows in the block gives the Windows command and its note', async () => {
    setUserAgent(MAC);
    mockPage({ machines: [] });
    renderPage();
    const block = await screen.findByTestId('byo-add-computer');
    expect(block).not.toHaveTextContent(/--unsandboxed/);
    expect(screen.queryByTestId('byo-add-computer-windows')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('byo-add-computer-os-windows'));
    expect(screen.getByTestId('byo-add-computer')).toHaveTextContent(/--unsandboxed/);
    expect(screen.getByTestId('byo-add-computer-windows')).toBeInTheDocument();
    expect(screen.getByTestId('byo-add-computer-os-windows')).toHaveAttribute('aria-pressed', 'true');
  });

  // F629: at 390px the browser broke the Windows line at a hyphen, showing
  // `--` on one line and `unsandboxed` on the next. Each space-separated token
  // is its own span, so the line breaks only at a space; the copied text is
  // still the command exactly, with nothing added between the tokens.
  test('the add-computer command is one span per token, and its text is the command exactly, on both systems', async () => {
    setUserAgent(MAC);
    process.env.REACT_APP_API_URL = 'https://api-dev.example.test/';
    mockPage({ machines: [] });
    renderPage();
    const expectTokens = (os) => {
      const expected = daemonSetupCommandFor(os, 'https://api-dev.example.test/');
      const code = screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code');
      expect(code.textContent).toBe(expected);
      const spans = Array.from(code.querySelectorAll('.v2-byo__token'));
      expect(spans.map((s) => s.textContent)).toEqual(expected.split(' '));
      // Only the spans and single-space text nodes between them, nothing else.
      expect(Array.from(code.childNodes).map((n) => (n.nodeType === 3 ? n.textContent : n.className)))
        .toEqual(expected.split(' ').flatMap((_, i) => (i === 0 ? ['v2-byo__token'] : [' ', 'v2-byo__token'])));
    };
    await screen.findByTestId('byo-add-computer');
    expectTokens('unix');
    fireEvent.click(screen.getByTestId('byo-add-computer-os-windows'));
    expectTokens('windows');
    expect(screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code').textContent)
      .toContain(' --unsandboxed');
  });

  test('result page with a computer on file: the add-computer block is not offered again', async () => {
    setUserAgent(MAC);
    mockPage({ machines: [{ machineId: 'm1', name: 'Sams-MacBook', status: 'online', lastSeenAt: new Date().toISOString() }] });
    renderPage();
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/machines', expect.anything()));
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    await issueRun();
    expect(screen.getByTestId('byo-result-more-ways')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
    // The stop-on-close line must not send them to add a computer that is already on file.
    const stops = screen.getByTestId('byo-listen-stops-on-close');
    expect(stops).not.toHaveTextContent(/add this computer/);
    expect(stops).toHaveTextContent(/start another agent and choose On my computer/);
    // The choice the line names is on this page: clicking it opens machine mode.
    fireEvent.click(screen.getByTestId('byo-result-on-my-computer'));
    expect(screen.getByTestId('byo-mode-machine')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText(/your connect command for/i)).toBeNull();
  });

  test('run path on Windows: the listener command, so the stop-on-close line points to the daemon block', async () => {
    setUserAgent(WINDOWS);
    mockPage({ machines: [] });
    renderPage();
    await openForm();
    await issueRun();
    expect(screen.getByTestId('byo-listen-stops-on-close')).toHaveTextContent(/Other ways to connect/);
    expect(screen.getByTestId('byo-result-more-ways')).toContainElement(screen.getByTestId('byo-add-computer'));
  });

  test('daemon path with no computer: marked recommended, and it says the page moves on by itself', async () => {
    setUserAgent(MAC);
    process.env.REACT_APP_API_URL = 'https://api-dev.example.test/';
    mockPage({ machines: [] });
    renderPage();
    const add = await screen.findByTestId('byo-add-computer');
    expect(screen.getByTestId('byo-add-computer-recommended')).toHaveTextContent(/Recommended for an agent that keeps running/);
    expect(add).toHaveTextContent(/When it connects, this page moves on by itself/);
    // F370: one npx line, no global install — `daemon setup` logs in, registers
    // and installs the daemon under $HOME.
    // The page's own instance, never the CLI default (production).
    expect(add.querySelector('.v2-byo__add-computer-row code').textContent).toBe(
      'npx -y @commonlyai/cli@latest daemon setup --instance https://api-dev.example.test',
    );
    expect(add).not.toHaveTextContent('npm i -g');
  });

  // F370: one line through npx, so no `&&` chain to split per OS. On Windows it
  // carries --unsandboxed, forwarded to `daemon setup`'s install step.
  test('on Windows: the quick-try line, and the daemon block as one npx line with --unsandboxed, marked recommended', async () => {
    setUserAgent(WINDOWS);
    process.env.REACT_APP_API_URL = 'https://api-dev.example.test/';
    mockPage({ machines: [] });
    renderPage();
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/machines', expect.anything()));
    // No hosting here, so the page is already on Bring your own.
    await openForm();
    expect(await screen.findByTestId('byo-quick-try')).toBeInTheDocument();
    expect(screen.getByTestId('byo-add-computer-recommended')).toHaveTextContent(/Recommended for an agent that keeps running/);
    const command = screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code');
    // One line now: npx runs it, so there's no global install and no `&&` chain.
    expect(command.textContent).not.toContain('&&');
    expect(command.textContent).not.toContain('\n');
    expect(command.textContent).not.toContain('npm i -g');
    expect(command.textContent).toBe('npx.cmd -y @commonlyai/cli@latest daemon setup --instance https://api-dev.example.test --unsandboxed');
    // The flag is explained under the block it appears in.
    // F773: plain words for --unsandboxed and for connectors.
    expect(screen.getByTestId('byo-add-computer-windows')).toHaveTextContent(
      'On Windows there’s no sandbox. With --unsandboxed you agree to run the agents on this computer without one. Connectors don’t work there, and Claude Code can’t run commands.',
    );
    expect(screen.getByTestId('byo-add-computer-windows')).not.toHaveTextContent(/connector grants|OS level/);
    // The daemon is said in a few words where the block first names it.
    expect(screen.getByTestId('byo-add-computer-recommended')).toHaveTextContent(
      'That sets up the daemon, a background service that starts when you log in, keeps your agents running after you close the window, and brings them back if they stop.',
    );
    // The daemon opt-in reaches Codex too, so a person installing it for Claude Code is told.
    expect(screen.getByTestId('byo-add-computer-windows')).toHaveTextContent(
      'Codex can: in an invite-only pod it runs with your own access to files and commands. On your own login it answers only you. With an API key, anyone in that pod can direct it, people you invite later included.',
    );
  });

  test('on a Mac the daemon block has no Windows line', async () => {
    setUserAgent(MAC);
    mockPage({ machines: [] });
    renderPage();
    await screen.findByTestId('byo-add-computer');
    expect(screen.queryByTestId('byo-add-computer-windows')).toBeNull();
  });

  test('with a computer already added, the quick-try line and the daemon block are both gone', async () => {
    setUserAgent(MAC);
    mockPage({ machines: [{ machineId: 'm1', name: 'Sams-MacBook', status: 'online', lastSeenAt: new Date().toISOString() }] });
    renderPage();
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/machines', expect.anything()));
    // Select Bring your own first: with mode still null the line is absent for
    // a different reason, and the test would pass with the machines guard removed.
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    expect(screen.queryByTestId('byo-quick-try')).toBeNull();
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });
});

describe('BYO setup help', () => {
  afterEach(() => setUserAgent(realUserAgent));
  beforeEach(() => jest.clearAllMocks());

  test('the computer setup block carries the Discord help line, and its click counts as byo', async () => {
    setUserAgent(MAC);
    mockPage({ machines: [] });
    renderPage();
    // The block remounts as the page's reads land: wait for them, then query fresh nodes.
    await screen.findByTestId('byo-single-command');
    await waitFor(() => expect(screen.getByTestId('byo-add-computer')).toContainElement(screen.getByTestId('byo-discord-help')));
    expect(screen.getByTestId('byo-discord-help')).toHaveTextContent('Stuck? Ask in Discord, we answer there.');
    const linkNow = () => within(screen.getByTestId('byo-discord-help')).getByRole('link', { name: 'Discord' });
    expect(linkNow()).toHaveAttribute('href', DISCORD_INVITE_URL);
    expect(linkNow()).toHaveAttribute('target', '_blank');
    fireEvent.click(linkNow());
    expect(mockTrackUsage).toHaveBeenCalledWith('discord-click', { props: { where: 'byo' } });
  });
});

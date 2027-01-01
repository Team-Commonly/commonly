// @ts-nocheck
// F773: the Bring your own agent page meets new users where they are. Both of
// 12-07's signups had a hosted agent that answered, opened this page and left;
// one pressed "Get my connect command" for Codex on Windows and left 66 seconds
// later without copying. On Windows 146 words of caveats sat above the Claude
// Code command (21 on a Mac). So: one line on what bringing your own adds, the
// needs before the click, the command first with the rest folded under
// "Before you run it", the two Windows safety facts never folded, plain words,
// and WSL behind its own fold.
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import i18n, { i18nReady } from '../../i18n';

jest.mock('../utils/byoTelemetry', () => ({ recordByoStep: jest.fn() }));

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

const PRIVATE_POD = { _id: 'p1', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'u1' } };
const HELD = { agentName: 'maya-agent', instanceId: 'default', podId: 'p9', displayName: 'Maya' };
const CATALOG = [
  { id: 'claude', label: 'Claude Code', models: null, efforts: [] },
  { id: 'codex', label: 'Codex', models: null, efforts: [] },
  { id: 'opencode', label: 'OpenCode', models: null, efforts: [] },
  { id: 'dsh', label: 'DeepSeek Harness', models: null, efforts: [] },
];

const mockPage = ({ held = null, hosting = true } = {}) => {
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured: hosting, caps: { agentsPerUser: 1, turnsPerDay: 200 }, held } });
    }
    if (url === '/api/pods') return Promise.resolve({ data: [PRIVATE_POD] });
    if (url === '/api/machines') return Promise.resolve({ data: { machines: [], offlineAfterMs: 90000 } });
    if (url === '/api/registry/harness-catalog') return Promise.resolve({ data: { harnesses: CATALOG } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    return Promise.resolve({ data: {} });
  });
};

const renderPage = (url = '/') => {
  window.history.replaceState({}, '', url);
  return render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter>
        <V2AgentBYO />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
};

const setUserAgent = (value) => Object.defineProperty(window.navigator, 'userAgent', { value, configurable: true });
const realUserAgent = window.navigator.userAgent;
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64)';
const CONNECT_CODE = `cmc_${'A'.repeat(22)}`;

// No computer on file here, so the form waits behind a link until it's opened (F826).
const installButton = async () => {
  if (!screen.queryByTestId('byo-runner')) fireEvent.click(await screen.findByTestId('byo-single-command'));
  return screen.findByRole('button', { name: /^(Get my connect command|获取)/ });
};
const issue = async () => {
  axios.post
    .mockResolvedValueOnce({ data: { ok: true } })
    .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token', connectCode: CONNECT_CODE, connectCodeExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString() } });
  const install = await installButton();
  await waitFor(() => expect(install).toBeEnabled());
  fireEvent.click(install);
  return screen.findByTestId('byo-listen');
};
const follows = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

beforeAll(async () => { await i18nReady; });
beforeEach(() => { jest.clearAllMocks(); sessionStorage.clear(); });
afterEach(async () => {
  setUserAgent(realUserAgent);
  window.history.replaceState({}, '', '/');
  await act(async () => { await i18n.changeLanguage('en'); });
});

describe('F773 point 1: what bringing your own adds, for someone with a hosted agent', () => {
  test('with a hosted agent, one line says what bringing your own adds', async () => {
    setUserAgent(MAC);
    mockPage({ held: HELD });
    renderPage();
    const line = await screen.findByTestId('byo-hosted-byo-adds');
    expect(line).toHaveTextContent('Your hosted agent runs on Commonly. Bring your own to add your Claude Code or Codex, running on your computer with your own sign-in.');
    // It follows the link to the hosted agent and comes before the button.
    expect(follows(screen.getByTestId('byo-hosted-held'), line)).toBe(true);
    expect(follows(line, await installButton())).toBe(true);
  });

  test('without a hosted agent there is no such line', async () => {
    setUserAgent(MAC);
    mockPage({ held: null });
    renderPage();
    fireEvent.click(await screen.findByTestId('byo-mode-byo'));
    await installButton();
    expect(screen.queryByTestId('byo-hosted-byo-adds')).toBeNull();
  });

  test('zh-CN: the line reads in Chinese', async () => {
    setUserAgent(MAC);
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    mockPage({ held: HELD });
    renderPage();
    expect(await screen.findByTestId('byo-hosted-byo-adds')).toHaveTextContent(/^你的托管智能体运行在 Commonly 上。/);
  });
});

describe('F773 point 2: the needs show before "Get my connect command"', () => {
  test('Claude Code: Node 22 with nodejs.org and node -v, then Claude Code signed in, above the button', async () => {
    setUserAgent(MAC);
    mockPage({ hosting: false });
    renderPage();
    const install = await installButton();
    const prereqs = screen.getByTestId('byo-prereqs');
    expect(follows(prereqs, install)).toBe(true);
    expect(prereqs).toHaveTextContent(/^You’ll need:/);
    const node = screen.getByTestId('byo-prereq-node');
    expect(node).toHaveTextContent('Node 22 or newer, from nodejs.org. Check with node -v.');
    expect(within(node).getByRole('link', { name: 'nodejs.org' })).toHaveAttribute('href', 'https://nodejs.org');
    expect(node.querySelector('code')).toHaveTextContent('node -v');
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('Claude Code, signed in on this computer.');
    expect(screen.queryByTestId('byo-prereq-bwrap')).toBeNull();
  });

  test('Codex: Codex signed in', async () => {
    setUserAgent(WINDOWS);
    mockPage({ hosting: false });
    renderPage('/?adapter=codex');
    await installButton();
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('Codex, signed in on this computer.');
  });

  test('Linux adds bubblewrap to the list', async () => {
    setUserAgent(LINUX);
    mockPage({ hosting: false });
    renderPage();
    await installButton();
    expect(screen.getByTestId('byo-prereq-bwrap')).toHaveTextContent('On Linux, install bubblewrap (bwrap) first.');
    // Claude Code can't use the person's own sign-in there.
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('Claude Code installed on this computer, and an Anthropic API key.');
  });

  test('More tools: OpenCode on a Mac lists Node, OpenCode and an Anthropic key; a runner refused here lists nothing', async () => {
    setUserAgent(MAC);
    mockPage({ hosting: false });
    renderPage('/?adapter=opencode');
    await screen.findByTestId('byo-opencode');
    expect(screen.getByTestId('byo-prereq-node')).toBeInTheDocument();
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('OpenCode installed on this Mac, and an Anthropic API key.');
    // The run step no longer repeats the install the list names.
    expect(screen.getByTestId('byo-opencode')).not.toHaveTextContent(/needs OpenCode installed/);
  });

  test('a runner the page refuses has no command, so no list', async () => {
    setUserAgent(MAC);
    mockPage({ hosting: false });
    renderPage('/?adapter=dsh');
    await screen.findByTestId('byo-runner-refused');
    expect(screen.queryByTestId('byo-prereqs')).toBeNull();
  });

  test('zh-CN: the list reads in Chinese', async () => {
    setUserAgent(MAC);
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    mockPage({ hosting: false });
    renderPage('/?adapter=codex');
    await installButton();
    expect(screen.getByTestId('byo-prereqs')).toHaveTextContent(/^你需要：/);
    expect(screen.getByTestId('byo-prereq-node')).toHaveTextContent('Node 22或更高版本，可从 nodejs.org 下载。用 node -v 查看版本。');
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('这台电脑上已登录的 Codex。');
  });
});

describe('F773 point 3: on Windows the command leads, and the safety lines stay out of the fold', () => {
  test.each([
    ['claude', /it can only read files in its own scratch folder, and it can’t edit files or run commands\./],
    ['codex', /it runs with your own access to files and commands\. On your own login, Codex answers only you\. With an API key, anyone in this pod can direct it, people you invite later included\./],
  ])('%s: the safety line, then the command, then a closed Before you run it fold', async (adapter, safety) => {
    setUserAgent(WINDOWS);
    mockPage({ hosting: false });
    renderPage(`/?adapter=${adapter}`);
    const listen = await issue();
    const command = listen.querySelector('.v2-byo__pre');
    const before = screen.getByTestId('byo-listen-windows-before');
    const line = screen.getByTestId('byo-listen-windows');
    expect(line).toHaveTextContent(safety);
    // Never folded: outside the details, visible, read before the paste.
    expect(before).not.toContainElement(line);
    expect(line).toBeVisible();
    expect(follows(line, command)).toBe(true);
    // The command comes before the fold, which starts closed.
    expect(follows(command, before)).toBe(true);
    expect(before).not.toHaveAttribute('open');
    expect(within(before).getByText('Before you run it')).toBeInTheDocument();
    // Everything else Windows needs sits in the fold, out of sight until opened.
    for (const id of ['byo-listen-windows-check', 'byo-listen-windows-more', 'byo-listen-windows-paste']) {
      expect(before).toContainElement(screen.getByTestId(id));
      expect(screen.getByTestId(id)).not.toBeVisible();
    }
    // Above the command: the needs line and the safety line only.
    const above = Array.from(listen.querySelectorAll('p')).filter((p) => follows(p, command) && !before.contains(p));
    expect(above.map((p) => p.getAttribute('data-testid'))).toEqual(['byo-setup-os', 'byo-listen-needs', 'byo-listen-windows']);
  });

  test('Claude Code: the fold names the Commonly CLI 0.1.243 or newer and says what --unsandboxed means', async () => {
    setUserAgent(WINDOWS);
    mockPage({ hosting: false });
    renderPage();
    await issue();
    const more = screen.getByTestId('byo-listen-windows-more');
    expect(more).toHaveTextContent('Commonly CLI 0.1.243 or newer');
    expect(more).toHaveTextContent('--unsandboxed in the command is how you agree to run it without one');
    expect(screen.getByTestId('byo-listen')).not.toHaveTextContent(/with CLI 0\.1\.243/);
  });

  test('Mac keeps the command first, with nothing folded that was a safety line', async () => {
    setUserAgent(MAC);
    mockPage({ hosting: false });
    renderPage();
    const listen = await issue();
    const command = listen.querySelector('.v2-byo__pre');
    const above = Array.from(listen.querySelectorAll('p')).filter((p) => follows(p, command));
    expect(above.map((p) => p.getAttribute('data-testid'))).toEqual(['byo-setup-os', 'byo-listen-needs']);
    expect(screen.queryByTestId('byo-listen-windows-before')).toBeNull();
  });

  test('Linux: the AppArmor and Codex notes follow the command, unfolded', async () => {
    setUserAgent(LINUX);
    mockPage({ hosting: false });
    renderPage('/?adapter=codex');
    const listen = await issue();
    const command = listen.querySelector('.v2-byo__pre');
    for (const id of ['byo-listen-linux-ubuntu', 'byo-listen-linux-codex']) {
      const note = screen.getByTestId(id);
      expect(follows(command, note)).toBe(true);
      expect(note.closest('details')).toBeNull();
    }
  });
});

describe('F773 point 5: WSL stays honest, behind a fold', () => {
  test('Codex on Windows: the WSL way is a closed fold that still says it isn’t run inside WSL yet', async () => {
    setUserAgent(WINDOWS);
    mockPage({ hosting: false });
    renderPage('/?adapter=codex');
    await issue();
    const fold = screen.getByTestId('byo-codex-way-wsl-fold');
    expect(fold.tagName).toBe('DETAILS');
    expect(fold).not.toHaveAttribute('open');
    expect(within(fold).getByText('In a sandbox, in any pod: WSL 2')).toBeVisible();
    expect(fold).toHaveTextContent('We haven’t run it inside WSL yet.');
    expect(within(fold).getByText(/wsl --install -d Ubuntu/)).not.toBeVisible();
    // Opened, its Linux switch still works.
    fold.setAttribute('open', '');
    fireEvent.click(screen.getByTestId('byo-codex-way-wsl-linux'));
    expect(screen.getByTestId('byo-setup-os-linux')).toHaveAttribute('aria-pressed', 'true');
  });

  test('zh-CN: the WSL fold reads in Chinese', async () => {
    setUserAgent(WINDOWS);
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    mockPage({ hosting: false });
    renderPage('/?adapter=codex');
    await issue();
    const fold = screen.getByTestId('byo-codex-way-wsl-fold');
    expect(fold).toHaveTextContent(/^想放在沙箱里、任何 Pod 都能用：WSL 2/);
    expect(fold).toHaveTextContent('我们还没在 WSL 里跑过。');
  });
});

// @ts-nocheck
// ADR-026 Phase 2 slice 3: the "on my computer" path. Pinned: the mode card
// appears only when the user has daemon machines; submit installs with
// runtimeType 'wrapper' and files a placement request (never a binding); the
// result panel watches the daemon's per-agent heartbeat state.
import React from 'react';
import { render, screen, waitFor, fireEvent, act, within, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';

// Keep setup request assertions independent of funnel telemetry.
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

const machineRow = {
  id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [],
};

// The server's harness list, as GET /api/registry/harness-catalog serves it.
const ladder = ['low', 'medium', 'high', 'xhigh', 'max'];
const CATALOG = [
  { id: 'claude', label: 'Claude Code', models: ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], efforts: ladder },
  { id: 'codex', label: 'Codex', models: ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'], efforts: ladder },
  { id: 'opencode', label: 'OpenCode', models: null, efforts: [] },
  { id: 'qwen', label: 'Qwen Code', models: null, efforts: [] },
  { id: 'goose', label: 'Goose', models: null, efforts: [] },
  { id: 'hermes', label: 'Hermes', models: null, efforts: [] },
  { id: 'pi', label: 'pi', models: null, efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'dsh', label: 'DeepSeek Harness', models: null, efforts: ladder },
];

const mockGet = ({ machines = [machineRow], catalog = null } = {}) => {
  axios.get.mockImplementation((url) => {
    if (url === '/api/registry/harness-catalog') return Promise.resolve({ data: catalog ? { harnesses: catalog } : {} });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured: false, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    }
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }] });
    if (url === '/api/machines') return Promise.resolve({ data: { machines, offlineAfterMs: 90000 } });
    return Promise.resolve({ data: {} });
  });
};

const renderPage = () => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2AgentBYO />
    </MemoryRouter>
  </AuthContext.Provider>,
);

afterEach(() => {
  jest.clearAllMocks();
  window.history.pushState({}, '', '/v2/agents/byo');
});

describe('BYO on-my-computer mode', () => {
  test('a registered machine surfaces the mode card and picker', async () => {
    mockGet();
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    expect(screen.getByTestId('byo-machine-select')).toBeInTheDocument();
    expect(screen.getByTestId('byo-machine-select')).toHaveTextContent('Sam’s MacBook');
  });

  // F641: a computer whose key was revoked with a reason says what to do and
  // shows the setup command that fixes it. Unknown or no reason shows nothing new.
  test('a computer revoked with a reason shows the setup command to run again', async () => {
    const revoked = { id: 'm2', machineId: 'mach-b', name: 'Windows PC', status: 'offline', agentStates: [], revokedReason: 'cli_duplicate_daemons' };
    mockGet({ machines: [machineRow, revoked] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    expect(screen.queryByTestId('byo-machine-revoked-reason')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('byo-machine-select'), { target: { value: 'mach-b' } });
    const note = screen.getByTestId('byo-machine-revoked-reason');
    expect(note).toHaveTextContent('This computer was disconnected because of a bug in our CLI. Run this setup command on it again to get the fixed version:');
    expect(note.querySelector('code')).toHaveTextContent(/daemon setup/);
    // Setup registers a NEW computer, and nothing rebinds an agent by itself
    // (adopt takes only an unbound agent), so the notice names the move step.
    expect(note).toHaveTextContent('Setup adds it back as a new computer, and agents that ran on this one stay on it until you move them: open each agent’s settings, choose the new computer under Run on, and select Move agent.');
    expect(note.closest('label')).toBeNull();
    // The add-a-computer block, with the same command, shows for such a computer too.
    expect(screen.getByTestId('byo-add-computer')).toBeInTheDocument();
  });

  // F641: the notice gives the line for THAT computer (its OS, its sandbox
  // choice), not this browser's. The jsdom browser reads as a Mac.
  const revokedPick = async (fields) => {
    const revoked = { id: 'm2', machineId: 'mach-b', name: 'Windows PC', status: 'offline', agentStates: [], revokedReason: 'cli_duplicate_daemons', ...fields };
    mockGet({ machines: [machineRow, revoked] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    fireEvent.change(screen.getByTestId('byo-machine-select'), { target: { value: 'mach-b' } });
    return screen.getByTestId('byo-machine-revoked-reason');
  };
  const KEEPS = 'keeps this computer’s choice to run without a sandbox: agents act with your own access to files and commands, and get no connector grants.';

  test('a revoked Windows computer that opted in gets its Windows line with --unsandboxed, from a Mac browser', async () => {
    const note = await revokedPick({ platform: 'win32', unsandboxedOptIn: true });
    const code = note.querySelector('code').textContent;
    expect(code).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+ --unsandboxed$/);
    expect(note).toHaveTextContent(`--unsandboxed ${KEEPS}`);
  });

  test('a revoked Windows computer that never opted in gets no --unsandboxed and no flag note', async () => {
    const note = await revokedPick({ platform: 'win32', unsandboxedOptIn: false });
    const code = note.querySelector('code').textContent;
    expect(code).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
    expect(note).not.toHaveTextContent('--unsandboxed');
    expect(note).not.toHaveTextContent('If this computer ran agents without a sandbox');
  });

  const UNKNOWN = 'If this computer ran agents without a sandbox, add --unsandboxed to keep that: agents then act with your own access to files and commands, and get no connector grants.';

  test('a revoked Windows computer whose sandbox choice is unknown gets no flag, and the line saying how to keep it', async () => {
    const note = await revokedPick({ platform: 'win32', unsandboxedOptIn: null });
    expect(note.querySelector('code').textContent).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
    expect(note).toHaveTextContent(UNKNOWN);
    expect(note).not.toHaveTextContent(KEEPS);
  });

  test('the notice copies that computer\'s own command, not the page\'s', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn().mockResolvedValue(undefined) } });
    const note = await revokedPick({ platform: 'win32', unsandboxedOptIn: false });
    const shown = note.querySelector('code').textContent;
    fireEvent.click(screen.getByTestId('byo-revoked-setup-copy'));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(shown));
    // The page's own line (a Mac browser) is the Unix one; the notice's is Windows, with no flag.
    expect(shown).toMatch(/^npx\.cmd /);
    expect(shown).not.toContain('--unsandboxed');
    await waitFor(() => expect(screen.getByTestId('byo-revoked-setup-copy')).toHaveTextContent('Copied'));
  });

  test('a revoked computer with no OS on record falls back to the browser line', async () => {
    const note = await revokedPick({ platform: null, unsandboxedOptIn: true });
    expect(note.querySelector('code').textContent).toMatch(/^npx -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
    expect(note).not.toHaveTextContent(KEEPS);
  });

  // F641: arriving from the settings link with a live computer selected, the
  // setup command is on screen without a click: its fold opens for such a computer.
  test('a computer revoked with a reason shows the setup command on arrival, no clicks', async () => {
    const revoked = { id: 'm2', machineId: 'mach-b', name: 'Windows PC', status: 'offline', agentStates: [], revokedReason: 'cli_duplicate_daemons' };
    mockGet({ machines: [machineRow, revoked] });
    renderPage();
    // Before the machines answer, the page shows the block as for no computer; wait for the list.
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/machines', expect.anything()));
    await waitFor(() => expect(screen.getByTestId('byo-more-ways')).toHaveAttribute('open'));
    const block = screen.getByTestId('byo-add-computer');
    expect(block.querySelector('.v2-byo__add-computer-row code')).toHaveTextContent(/daemon setup/);
    expect(block.querySelector('.v2-byo__add-computer-row code')).toBeVisible();
  });

  // F667: the fold opens BECAUSE of the revoked computer, so its line is that
  // computer's: its OS, and --unsandboxed only for a recorded opt-in. The
  // browser's OS and the new-computer default must not turn an opt-out on.
  describe('the add-a-computer line opened for a revoked computer (F667)', () => {
    const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
    const asWindowsBrowser = () => Object.defineProperty(window.navigator, 'platform', { value: 'Win32', configurable: true });
    afterEach(() => {
      if (realPlatform) Object.defineProperty(window.navigator, 'platform', realPlatform);
      else delete window.navigator.platform;
    });
    const revokedRow = (fields) => ({ id: 'm2', machineId: 'mach-b', name: 'Windows PC', status: 'offline', agentStates: [], revokedReason: 'cli_duplicate_daemons', ...fields });
    const shownLine = async (machines) => {
      mockGet({ machines });
      renderPage();
      await waitFor(() => expect(screen.getByTestId('byo-more-ways')).toHaveAttribute('open'));
      return screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code').textContent;
    };

    test('a revoked Windows computer that opted out, on a Windows browser: no --unsandboxed', async () => {
      asWindowsBrowser();
      const line = await shownLine([machineRow, revokedRow({ platform: 'win32', unsandboxedOptIn: false })]);
      expect(line).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
    });

    test('Copy in the block copies exactly the shown line, with no --unsandboxed for an opt-out', async () => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn().mockResolvedValue(undefined) } });
      asWindowsBrowser();
      const line = await shownLine([machineRow, revokedRow({ platform: 'win32', unsandboxedOptIn: false })]);
      expect(line).not.toContain('--unsandboxed');
      fireEvent.click(within(screen.getByTestId('byo-add-computer')).getByRole('button', { name: 'Copy' }));
      await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1));
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(line);
      expect(navigator.clipboard.writeText.mock.calls[0][0]).not.toContain('--unsandboxed');
    });

    test('a revoked Windows computer that opted in keeps --unsandboxed', async () => {
      asWindowsBrowser();
      const line = await shownLine([machineRow, revokedRow({ platform: 'win32', unsandboxedOptIn: true })]);
      expect(line).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+ --unsandboxed$/);
    });

    test('a Mac browser with a revoked Windows record shows the Windows line', async () => {
      const line = await shownLine([machineRow, revokedRow({ platform: 'win32', unsandboxedOptIn: false })]);
      expect(line).toMatch(/^npx\.cmd /);
      expect(screen.getByTestId('byo-add-computer-os-windows')).toHaveAttribute('aria-pressed', 'true');
    });

    test('a revoked record with no OS falls back to a line without --unsandboxed', async () => {
      asWindowsBrowser();
      const line = await shownLine([machineRow, revokedRow({ platform: null, unsandboxedOptIn: true })]);
      expect(line).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
    });

    test('several revoked computers fall back to a line without --unsandboxed', async () => {
      asWindowsBrowser();
      const line = await shownLine([
        machineRow,
        revokedRow({ platform: 'win32', unsandboxedOptIn: true }),
        revokedRow({ id: 'm3', machineId: 'mach-c', name: 'Other PC', platform: 'win32', unsandboxedOptIn: true }),
      ]);
      expect(line).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
    });

    test('picking an OS in the block still switches the line, without the flag', async () => {
      const line = await shownLine([machineRow, revokedRow({ platform: 'win32', unsandboxedOptIn: true })]);
      expect(line).toMatch(/--unsandboxed$/);
      fireEvent.click(screen.getByTestId('byo-add-computer-os-mac'));
      expect(screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code').textContent)
        .toMatch(/^npx -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
      fireEvent.click(screen.getByTestId('byo-add-computer-os-windows'));
      expect(screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code').textContent)
        .toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+$/);
    });

    test('with no revoked computer the new-computer line is unchanged', async () => {
      asWindowsBrowser();
      mockGet({ machines: [] });
      renderPage();
      await screen.findByTestId('byo-single-command');
      const line = screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code').textContent;
      expect(line).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest daemon setup --instance \S+ --unsandboxed$/);
    });
  });

  test('without a revoke reason the other-ways fold stays closed as before', async () => {
    const other = { id: 'm2', machineId: 'mach-b', name: 'Old Mac', status: 'offline', agentStates: [] };
    mockGet({ machines: [machineRow, other] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    expect(screen.getByTestId('byo-more-ways')).not.toHaveAttribute('open');
    expect(screen.queryByTestId('byo-add-computer')).not.toBeInTheDocument();
  });

  test('a computer with an unknown or no reason shows no revoke note', async () => {
    const other = { id: 'm2', machineId: 'mach-b', name: 'Old Mac', status: 'offline', agentStates: [], revokedReason: 'something_else' };
    mockGet({ machines: [machineRow, other] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    fireEvent.change(screen.getByTestId('byo-machine-select'), { target: { value: 'mach-b' } });
    expect(screen.queryByTestId('byo-machine-revoked-reason')).not.toBeInTheDocument();
    expect(screen.queryByTestId('byo-add-computer')).not.toBeInTheDocument();
  });

  test('adapter and model edits do not clear an unrelated field error', async () => {
    mockGet();
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());

    fireEvent.change(screen.getByPlaceholderText('my-mcp-agent'), { target: { value: '   ' } });
    // A typed name re-runs the name lookup once; the button waits for it, as in Bring your own.
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    const nameField = screen.getByPlaceholderText('my-mcp-agent').closest('label');
    expect(nameField).toHaveClass('v2-byo__field--error');

    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
    expect(nameField).toHaveClass('v2-byo__field--error');
    fireEvent.change(screen.getByTestId('byo-model-select'), { target: { value: 'gpt-6-sol' } });
    expect(nameField).toHaveClass('v2-byo__field--error');
  });

  test('the preview stays visual-only when the mode or machine changes', async () => {
    const second = { id: 'm2', machineId: 'mach-b', name: 'Studio', status: 'online', agentStates: [] };
    mockGet({ machines: [machineRow, second] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());

    const preview = screen.getByTestId('byo-preview');
    expect(preview).not.toHaveTextContent('This is how it will appear in the pod. The face follows the name.');

    // On "Bring your own runtime", the token wording is correct.
    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    expect(preview).not.toHaveTextContent('Appears in the pod once the command is running.');

    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    expect(preview).not.toHaveTextContent('Appears in the pod once the daemon on Sam’s MacBook starts it.');

    fireEvent.change(screen.getByTestId('byo-machine-select'), { target: { value: 'mach-b' } });
    expect(preview).not.toHaveTextContent('Appears in the pod once the daemon on Studio starts it.');
  });

  test('no machines — no card, and the one-paste setup panel shows instead', async () => {
    mockGet({ machines: [] });
    renderPage();
    await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/machines', expect.anything()));
    expect(screen.queryByTestId('byo-mode-machine')).toBeNull();
    expect(screen.getByTestId('byo-add-computer')).toBeInTheDocument();
    expect(screen.getByTestId('byo-add-computer')).toHaveTextContent('npx -y @commonlyai/cli@latest daemon setup --instance');
  });

  test('with machines the setup panel is gone', async () => {
    mockGet();
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
  });

  test('picking a pod does not stomp an explicit mode choice', async () => {
    // Caught live 2026-09-06: the mount effect re-runs on pod change and
    // re-asserted the hosted default, flipping "Add to this computer" back
    // into "Run it here" — my submit went down the hosted path.
    mockGet();
    axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
      if (url.startsWith('/api/hosted/availability')) {
        return Promise.resolve({ data: { configured: true, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
      }
      if (url === '/api/pods') {
        return Promise.resolve({
          data: [
            { _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } },
            { _id: 'p2', name: 'Playground', type: 'team', createdBy: { _id: 'u1' } },
          ],
        });
      }
      if (url === '/api/machines') return Promise.resolve({ data: { machines: [machineRow], offlineAfterMs: 90000 } });
      return Promise.resolve({ data: {} });
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    fireEvent.change(screen.getByRole('combobox', { name: /pod it joins/i }), { target: { value: 'p2' } });
    // The effect refetches on podId change; the mode must survive it.
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeInTheDocument());
    expect(screen.getByTestId('byo-mode-machine')).toHaveAttribute('aria-pressed', 'true');
  });

  test('submit installs a wrapper runtime and files the placement request', async () => {
    mockGet();
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    // A computer placement defaults to `<user>-<adapter|local>`, never to the
    // hosted agent's `<user>-agent` (C14 rehearsal, 2026-10-20).
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      agentName: 'sam-local',
      instanceId: 'default',
      podId: 'p1',
      config: expect.objectContaining({ runtime: { runtimeType: 'wrapper' } }),
    }), expect.anything());
    expect(axios.post).toHaveBeenCalledWith('/api/agent-binding/request', {
      agentName: 'sam-local', instanceId: 'default', machineId: 'mach-a',
    }, expect.anything());
    // Honest until the daemon reports it: waiting, not live.
    expect(screen.getByTestId('byo-machine-waiting')).toBeInTheDocument();
  });

  // F642: the field holds the default name until the name lookup answers, and
  // an agent may already have it. A placement under it would bind that agent,
  // so Add waits for the lookup, and the placement uses the unused name.
  test('a placement waits for the name lookup and uses the unused name it returns', async () => {
    mockGet();
    const listOk = axios.get.getMockImplementation();
    let answerName;
    axios.get.mockImplementation((url) => (url.startsWith('/api/registry/agents/next-free-name?')
      ? new Promise((resolve) => { answerName = resolve; }) : listOk(url)));
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(answerName).toBeDefined());
    expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-local');
    const add = screen.getByText('Add to this computer');
    expect(add).toBeDisabled();
    fireEvent.click(add);
    await act(async () => { await Promise.resolve(); });
    expect(axios.post).not.toHaveBeenCalledWith('/api/registry/install', expect.anything(), expect.anything());
    expect(axios.post).not.toHaveBeenCalledWith('/api/agent-binding/request', expect.anything(), expect.anything());

    await act(async () => { answerName({ data: { name: 'sam-local-2' } }); });
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    expect(screen.getByPlaceholderText('my-mcp-agent')).toHaveValue('sam-local-2');
    fireEvent.click(screen.getByText('Add to this computer'));
    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({ agentName: 'sam-local-2' }), expect.anything());
    expect(axios.post).toHaveBeenCalledWith('/api/agent-binding/request', {
      agentName: 'sam-local-2', instanceId: 'default', machineId: 'mach-a',
    }, expect.anything());
  });

  // A failed lookup says so with a retry in this mode too, and Add waits.
  test('a failed name lookup offers a retry and Add waits for it', async () => {
    mockGet();
    const listOk = axios.get.getMockImplementation();
    let failing = true;
    axios.get.mockImplementation((url) => (url.startsWith('/api/registry/agents/next-free-name?') && failing
      ? Promise.reject(new Error('offline')) : listOk(url)));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    expect(await screen.findByText(/Couldn.t check existing agent names/)).toBeInTheDocument();
    expect(screen.getByText('Add to this computer')).toBeDisabled();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry name check' }));
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    expect(screen.queryByText(/Couldn.t check existing agent names/)).not.toBeInTheDocument();
  });

  // A computer removed while the page is open, with nothing else offered: the
  // page falls back to Bring your own, never an empty computer picker with no
  // way out (CodeRabbit on #4448).
  test('the only computer removed while machine mode is open falls back to Bring your own', async () => {
    mockGet();
    const listOk = axios.get.getMockImplementation();
    let machineList = [machineRow];
    let machineReads = 0;
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') {
        return Promise.resolve({ data: [
          { _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } },
          { _id: 'p2', name: 'Launch', type: 'chat', createdBy: { _id: 'u1' } },
        ] });
      }
      if (url === '/api/machines') {
        machineReads += 1;
        return Promise.resolve({ data: { machines: machineList, offlineAfterMs: 90000 } });
      }
      return listOk(url);
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    expect(screen.getByTestId('byo-machine-select')).toBeInTheDocument();

    machineList = [];
    const before = machineReads;
    fireEvent.change(screen.getByRole('combobox', { name: /pod it joins/i }), { target: { value: 'p2' } });
    await waitFor(() => expect(machineReads).toBe(before + 1));

    await waitFor(() => expect(screen.queryByTestId('byo-machine-select')).not.toBeInTheDocument());
    // No computer left: adding one leads, and the form is behind the link (F826).
    expect(screen.getByTestId('byo-add-computer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('byo-single-command'));
    expect(screen.getByRole('button', { name: 'Get my connect command' })).toBeInTheDocument();
  });

  // "Install anyway" while a name lookup is out: the click is refused before
  // anything changes, so the notice stays and nothing is filed. Once the lookup
  // answers, Install anyway places the typed name (CodeRabbit on #4448).
  test('Install anyway waits for a name lookup that is out, and the notice stays', async () => {
    mockGet();
    const listOk = axios.get.getMockImplementation();
    let holdLookups = false;
    let answerName;
    axios.get.mockImplementation((url) => {
      if (url.startsWith('/api/registry/agents/next-free-name?') && holdLookups) {
        return new Promise((resolve) => { answerName = resolve; });
      }
      return listOk(url);
    });
    const narrowing = {
      code: 'outsider_grant_runtime_narrowed',
      losesWrites: [{ podId: 'hq', name: 'Team HQ' }],
      hiddenLosesWritesCount: 0,
      targetWritable: true,
    };
    axios.post.mockImplementation((url, body) => {
      if (url === '/api/registry/install' && !body.confirmNarrowing) {
        return Promise.reject({ response: { status: 409, data: { code: 'outsider_grant_narrowing_confirm_required', narrowing } } });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    fireEvent.change(screen.getByPlaceholderText('my-mcp-agent'), { target: { value: 'review-bot' } });
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));
    expect(await screen.findByTestId('byo-narrowing-pods')).toHaveTextContent('Team HQ');

    // A new adapter asks for names again; hold that lookup.
    holdLookups = true;
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
    await waitFor(() => expect(answerName).toBeDefined());
    const posted = axios.post.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Install anyway' }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('byo-narrowing-pods')).toBeInTheDocument();
    expect(axios.post.mock.calls.slice(posted)).toEqual([]);

    await act(async () => { answerName({ data: { name: 'review-bot' } }); });
    fireEvent.click(screen.getByRole('button', { name: 'Install anyway' }));
    await waitFor(() => expect(axios.post.mock.calls.some(([u]) => u === '/api/agent-binding/request')).toBe(true));
    expect(axios.post.mock.calls.filter(([u]) => u === '/api/registry/install').at(-1)[1])
      .toMatchObject({ agentName: 'review-bot', confirmNarrowing: true });
  });

  // F164: a placement an outside-writable grant would narrow is answered 409
  // first; no placement request is filed until "Install anyway".
  test('an install that would narrow its writes warns first and files no placement until confirmed', async () => {
    mockGet();
    const narrowing = {
      code: 'outsider_grant_runtime_narrowed',
      losesWrites: [{ podId: 'hq', name: 'Team HQ' }],
      hiddenLosesWritesCount: 0,
      targetWritable: true,
    };
    axios.post.mockImplementation((url, body) => {
      if (url === '/api/registry/install' && !body.confirmNarrowing) {
        return Promise.reject({ response: { status: 409, data: { code: 'outsider_grant_narrowing_confirm_required', narrowing } } });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    expect(await screen.findByTestId('byo-narrowing-pods')).toHaveTextContent('Team HQ');
    expect(axios.post.mock.calls.some(([u]) => u === '/api/agent-binding/request')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Install anyway' }));
    await waitFor(() => expect(axios.post.mock.calls.some(([u]) => u === '/api/agent-binding/request')).toBe(true));
    expect(axios.post.mock.calls.filter(([u]) => u === '/api/registry/install')[1][1])
      .toMatchObject({ agentName: 'sam-local', podId: 'p1', confirmNarrowing: true });
  });

  test('a persona hire onto a machine carries the persona sentence too (#1649)', async () => {
    mockGet();
    axios.post.mockResolvedValue({ data: {} });
    window.history.pushState({}, '', '/v2/agents/byo?persona=recorder&pod=p1');
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));
    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      description: "The room's memory. Keeps decisions, corrections and who asked for what.",
      instanceId: 'default',
      config: expect.objectContaining({ persona: 'recorder', runtime: { runtimeType: 'wrapper' } }),
    }), expect.anything());
    window.history.pushState({}, '', '/');
  });

  test('Codex lists full model ids and Other…, and submits the chosen model and effort', async () => {
    mockGet({ catalog: CATALOG });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option')).toHaveLength(9));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
    const modelSelect = screen.getByTestId('byo-model-select');
    expect(Array.from(modelSelect.querySelectorAll('option')).map((option) => option.textContent)).toEqual([
      'Adapter default', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
      'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'Other…',
    ]);
    fireEvent.change(modelSelect, { target: { value: 'gpt-6.1-sol' } });
    fireEvent.change(screen.getByTestId('byo-effort-select'), { target: { value: 'xhigh' } });
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      config: expect.objectContaining({ runtime: { runtimeType: 'wrapper', adapter: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' } }),
    }), expect.anything());
  });

  test('every harness is listed; a reported computer marks each one and puts what it has first', async () => {
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, runtimeInventory: [
      { harness: 'claude', installed: false, version: null, models: null, efforts: [] },
      { harness: 'codex', installed: true, version: '0.162.1', models: null, efforts: [] },
      { harness: 'opencode', installed: true, version: '1.19.4', models: null, efforts: [] },
    ] }] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option')).toHaveLength(9));
    const options = Array.from(screen.getByTestId('byo-adapter-select').querySelectorAll('option'));
    expect(options.map((option) => option.textContent)).toEqual([
      'Auto-detect on that computer', 'Codex · Installed · 0.162.1', 'OpenCode · Installed · 1.19.4',
      'Claude Code · Not on this computer', 'Qwen Code · Not checked here', 'Goose · Not checked here',
      'Hermes · Not checked here', 'pi · Not checked here', 'DeepSeek Harness · Not checked here',
    ]);
    // Not on this computer stays selectable: it may be installed next.
    expect(options.every((option) => !option.disabled)).toBe(true);
    expect(document.body.textContent).not.toMatch(/Tested on a Mac|Not tested yet/);
  });

  // F370 #8: a missing harness says what the daemon tried, and an install made
  // now shows up without a reload; one the daemon doesn't check says so.
  test('a missing harness says why and is rechecked until it shows up', async () => {
    const missing = { ...machineRow, runtimeInventory: [
      { harness: 'claude', installed: true, version: '2.1', models: null, efforts: [] },
      { harness: 'codex', installed: false, version: null, models: null, efforts: [] },
    ] };
    mockGet({ catalog: CATALOG, machines: [missing] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option').length).toBeGreaterThan(2));
    expect(screen.queryByTestId('byo-harness-detail')).toBeNull();
    jest.useFakeTimers();
    try {
      fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
      // F826: an online computer without the tool gets the commands that install
      // it there, and the agent isn't added before it's found.
      const stop = screen.getByTestId('byo-tool-stop');
      expect(stop).toHaveTextContent('Codex isn’t installed on Sam’s MacBook');
      expect(stop).toHaveTextContent('If it’s already installed, put it on the PATH the daemon starts with.');
      expect(screen.queryByTestId('byo-harness-detail')).toBeNull();
      expect(screen.getByText('Add to this computer')).toBeDisabled();
      const reads = () => axios.get.mock.calls.filter(([url]) => url === '/api/machines').length;
      const before = reads();
      mockGet({ catalog: CATALOG, machines: [{ ...missing, runtimeInventory: [missing.runtimeInventory[0],
        { harness: 'codex', installed: true, version: '0.162.1', models: null, efforts: [] }] }] });
      await act(async () => { jest.advanceTimersByTime(10_000); });
      expect(reads()).toBe(before + 1);
      expect(screen.queryByTestId('byo-harness-detail')).toBeNull();
      expect(screen.queryByTestId('byo-tool-stop')).toBeNull();
      expect(screen.getByText('Add to this computer')).toBeEnabled();
      expect(screen.getByTestId('byo-adapter-select')).toHaveTextContent('Codex · Installed · 0.162.1');
      // Found: no more rechecks.
      await act(async () => { jest.advanceTimersByTime(30_000); });
      expect(reads()).toBe(before + 1);
      fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'goose' } });
      expect(screen.getByTestId('byo-harness-detail')).toHaveTextContent(
        'Sam’s MacBook doesn’t check whether Goose is installed. The agent starts if it is.',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test('a harness that can\'t answer here says what can instead, and the add button waits', async () => {
    mockGet({ catalog: CATALOG });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option')).toHaveLength(9));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'hermes' } });
    expect(screen.getByTestId('byo-machine-refused')).toHaveTextContent(
      'Hermes can’t answer as a public agent yet, and agents added here are public. Claude Code, Codex or OpenCode can, or choose “Run it here”.');
    expect(screen.getByText('Add to this computer')).toBeDisabled();
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
    expect(screen.queryByTestId('byo-machine-refused')).toBeNull();
  });

  // F175a: dsh and Hermes can't be sandboxed. pi, Goose and Qwen hold a grant
  // only as a public agent. Neither line hints that some computer would do.
  test('a harness with no sandbox says connectors need one; a public-only one says so', async () => {
    mockGet({ catalog: CATALOG });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option')).toHaveLength(9));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'dsh' } });
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent(
      'Connectors need a sandboxed harness. DeepSeek Harness runs without a sandbox, so it can’t use connectors.');
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'hermes' } });
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('Hermes runs without a sandbox');
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'pi' } });
    // F175c: a machine reports no OS here, so pi's line says where it works.
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('pi can use connectors only as a public agent on a Mac.');
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'goose' } });
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('Goose can use connectors only as a public agent.');
    for (const id of ['claude', 'codex', 'opencode', '']) {
      fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: id } });
      expect(screen.queryByTestId('byo-no-connectors')).toBeNull();
    }
  });

  // CodeRabbit round 2 (#3487): a machine has no OS field, but its daemon
  // reports `hostUnconfined` from native Windows only (hostSandboxReport is
  // 'default' on every other platform), and the CLI withholds the grant broker
  // there. A grant harness on that machine shows the Windows line.
  test('a grant harness on a machine whose daemon reports no sandbox (native Windows) says connectors don’t work there', async () => {
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, hostUnconfined: true }] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option')).toHaveLength(9));
    for (const id of ['claude', 'codex', 'opencode']) {
      fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: id } });
      expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('Connectors are optional, and they don’t work on Windows yet.');
    }
    // A harness that can't be confined anywhere keeps its own reason.
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'dsh' } });
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('runs without a sandbox');
  });

  test('reverse: the same grant harness on a confined machine shows no connector line', async () => {
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, hostUnconfined: false }] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option')).toHaveLength(9));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'claude' } });
    expect(screen.queryByTestId('byo-no-connectors')).toBeNull();
  });

  test('Codex accepts a catalog slug beyond the suggestions', async () => {
    mockGet();
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByTestId('byo-model-select'), { target: { value: 'future-catalog-slug' } });
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      config: expect.objectContaining({ runtime: { runtimeType: 'wrapper', adapter: 'codex', model: 'future-catalog-slug' } }),
    }), expect.anything());
  });

  test('Claude lists full model ids, never aliases, and submits the selected one', async () => {
    mockGet({ catalog: CATALOG });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option')).toHaveLength(9));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'claude' } });
    const modelSelect = screen.getByTestId('byo-model-select');
    expect(modelSelect.tagName).toBe('SELECT');
    expect(Array.from(modelSelect.querySelectorAll('option')).map((option) => option.value)).toEqual([
      '', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', '__other__',
    ]);
    fireEvent.change(modelSelect, { target: { value: 'claude-sonnet-5-5' } });
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      config: expect.objectContaining({ runtime: { runtimeType: 'wrapper', adapter: 'claude', model: 'claude-sonnet-5-5' } }),
    }), expect.anything());
  });

  test('Claude with its default model submits only the adapter', async () => {
    mockGet();
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'claude' } });
    expect(screen.getByTestId('byo-model-select')).toHaveValue('');
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      config: expect.objectContaining({ runtime: { runtimeType: 'wrapper', adapter: 'claude' } }),
    }), expect.anything());
  });

  test('switching from Codex and its model to Claude clears the model', async () => {
    mockGet();
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    const adapterSelect = screen.getByTestId('byo-adapter-select');
    fireEvent.change(adapterSelect, { target: { value: 'codex' } });
    fireEvent.change(screen.getByTestId('byo-model-select'), { target: { value: 'gpt-6-sol' } });
    fireEvent.change(adapterSelect, { target: { value: 'claude' } });
    expect(screen.getByTestId('byo-model-select')).toHaveValue('');
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      config: expect.objectContaining({ runtime: { runtimeType: 'wrapper', adapter: 'claude' } }),
    }), expect.anything());
  });

  test('auto-detect submits neither adapter nor model', async () => {
    mockGet();
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    expect(screen.getByTestId('byo-adapter-select')).toHaveValue('');
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    expect(axios.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      config: expect.objectContaining({ runtime: { runtimeType: 'wrapper' } }),
    }), expect.anything());
  });

  test('every avatar the route renders is under the one carrier the square rule is scoped to (TASK-166 item 7)', async () => {
    // The rule is `.v2-byo__layout .v2-avatar` — a descendant selector, so its
    // correctness is a DOM fact, not a CSS one: it goes silently dead the day an
    // avatar moves outside that div (the TASK-160 shape, a rule that matches
    // nothing). jsdom matches selectors even without a layout engine, so this is
    // testable here; what stays ux-lead's browser gate is the rendered box (the
    // 4px square and the cobalt dot), which jsdom structurally cannot see.
    mockGet();
    const { container } = renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-preview')).toBeInTheDocument());

    const matched = container.querySelectorAll('.v2-byo__layout .v2-avatar');
    const page = container.querySelectorAll('.v2-feature__body .v2-avatar');
    expect(matched.length).toBeGreaterThan(0);
    // Both directions, scoped to the page's own content: an avatar inside the
    // page but outside the carrier keeps the global round radius while its
    // neighbours are square — the defect item 7 exists to prevent.
    expect(page.length).toBe(matched.length);
    // Non-vacuity for that scoping, and the named exception: the rail's account
    // avatar is chrome outside the page body, still round with a green lens. The
    // row leaves it alone on purpose (it is a pre-existing consumer on every
    // route), so this asserts the exclusion is real rather than an empty set.
    expect(container.querySelectorAll('.v2-rail__account .v2-avatar').length).toBe(1);
  });

  // The placement route refuses an agent Commonly runs in-process (the
  // person's hosted agent) with in_process_agent_no_token. The page says so
  // in plain words and shows no "waiting for your computer" result. Matched on
  // the words both the server's message and the page's own copy for that code
  // share, so it holds whichever one renders.
  test("placing the person's hosted agent on a computer is refused in plain words", async () => {
    mockGet();
    axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') {
        return Promise.reject({ response: { status: 400, data: { error: 'Agent already installed in this pod' } } });
      }
      if (url === '/api/agent-binding/request') {
        return Promise.reject({
          response: {
            status: 409,
            data: {
              code: 'in_process_agent_no_token',
              message: "sam-hosted is your hosted agent, and Commonly runs it, so it can't also run on your computer. Choose a different name for an agent you run yourself.",
            },
          },
        });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    fireEvent.change(screen.getByPlaceholderText('my-mcp-agent'), { target: { value: 'sam-hosted' } });
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    fireEvent.click(screen.getByText('Add to this computer'));

    expect(await screen.findByText(/sam-hosted is your hosted agent/)).toBeInTheDocument();
    expect(screen.queryByTestId('byo-machine-result')).toBeNull();
    expect(screen.queryByText(/has no runtime token/)).toBeNull();
  });

  test('two computers with one name get distinct labels and the online one is the default', async () => {
    mockGet({
      machines: [
        { id: 'm2', machineId: 'mach-new', name: 'Sams-MacBook', status: 'online', createdAt: '2026-10-24T09:00:00.000Z', agentStates: [] },
        { id: 'm1', machineId: 'mach-old', name: 'Sams-MacBook', status: 'offline', createdAt: '2026-09-06T09:00:00.000Z', agentStates: [] },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    const select = screen.getByTestId('byo-machine-select');
    const labels = Array.from(select.querySelectorAll('option')).map((option) => option.textContent);
    expect(labels[0]).toMatch(/^Sams-MacBook · added Oct 24, .* \(online\)$/);
    expect(labels[1]).toMatch(/^Sams-MacBook · added Sep 6, .* \(offline\)$/);
    expect(select).toHaveValue('mach-new');
  });

  test('a unique computer name renders without a date', async () => {
    mockGet({
      machines: [
        { id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', createdAt: '2026-09-06T09:00:00.000Z', agentStates: [] },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    const labels = Array.from(screen.getByTestId('byo-machine-select').querySelectorAll('option')).map((option) => option.textContent);
    expect(labels).toEqual(['Sam’s MacBook (online)']);
  });

  test('the default computer is the online one even when an offline one is listed first', async () => {
    mockGet({
      machines: [
        { id: 'm1', machineId: 'mach-off', name: 'Old Mac', status: 'offline', createdAt: '2026-09-06T09:00:00.000Z', agentStates: [] },
        { id: 'm2', machineId: 'mach-on', name: 'Studio', status: 'online', createdAt: '2026-10-01T09:00:00.000Z', agentStates: [] },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    expect(screen.getByTestId('byo-machine-select')).toHaveValue('mach-on');
  });
});

// F826: an agent that can't start (no sandbox on that computer, say) had its
// reason only in a log there, while this page asked whether the daemon ran.
describe('a placed agent that stops right after it started', () => {
  const placeOne = async () => {
    mockGet({ catalog: CATALOG, machines: [machineRow] });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add to this computer')).toBeEnabled());
    jest.useFakeTimers();
    fireEvent.click(screen.getByText('Add to this computer'));
    await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
    return axios.post.mock.calls.find(([u]) => u === '/api/agent-binding/request')[1].agentName;
  };
  const reads = () => axios.get.mock.calls.filter(([url]) => url === '/api/machines').length;
  const report = async (agentName, state, status = 'online', ms = 4_000) => {
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, status, agentStates: [{ agentName, instanceId: 'default', state }] }] });
    await act(async () => { jest.advanceTimersByTime(ms); });
  };
  afterEach(() => jest.useRealTimers());

  test('the page names the command that shows why, and keeps reading until the agent holds', async () => {
    const agentName = await placeOne();
    await report(agentName, 'crashed');
    expect(screen.getByTestId('byo-machine-stopped')).toHaveTextContent(
      'Sam’s MacBook is connected, but your agent stopped right after it started. To see why, run '
      + `npx -y @commonlyai/cli@latest agent logs ${agentName} on that computer. `
      + 'Once that’s fixed, it starts by itself and this page updates.',
    );
    // Long past the time a quiet placement gets.
    await report(agentName, 'crashed', 'online', 600_000);
    expect(screen.getByTestId('byo-machine-stopped')).toBeInTheDocument();
    // One read can fall between a start and the next stop.
    await report(agentName, 'running');
    expect(screen.getByTestId('byo-machine-running')).toBeInTheDocument();
    await report(agentName, 'crashed');
    expect(screen.getByTestId('byo-machine-stopped')).toBeInTheDocument();
    // Running for two minutes is a start that held, so the page stops asking.
    await report(agentName, 'running', 'online', 120_000);
    const before = reads();
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByTestId('byo-machine-running')).toBeInTheDocument();
    expect(reads()).toBe(before);
  });

  test('a stop reported before the computer went offline still asks about the computer', async () => {
    const agentName = await placeOne();
    await report(agentName, 'crashed', 'offline', 120_000);
    expect(screen.queryByTestId('byo-machine-stopped')).toBeNull();
    expect(screen.getByTestId('byo-machine-slow')).toHaveTextContent('check that commonly daemon run is active on Sam’s MacBook');
  });
});

// F458 (F454 walk step 9): a placement whose harness is signed out read
// "Running … say hi" and looked healthy. It now says what's missing, and
// keeps reading the computer until a sign-in clears it.
// F826: a signed-out tool is named before the agent is added, and the agent can
// still be added, since it may get its own API key.
describe('a signed-out harness on the placed computer', () => {
  // CodeRabbit on #3992: auto-detect names no harness, so the check has to use
  // the one the daemon picks (Claude Code when installed, else Codex).
  test('with auto-detect left on, the harness the daemon picks is the one checked', async () => {
    const codexOut = { harness: 'codex', installed: true, version: '0.162.1', models: null, efforts: [], signedIn: false };
    const noClaude = { harness: 'claude', installed: false, version: null, models: null, efforts: [] };
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, runtimeInventory: [noClaude, codexOut] }] });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add it anyway')).toBeEnabled());
    expect(screen.getByText('Add to this computer')).toBeDisabled();
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByText('Add it anyway'));
      await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
      const { agentName } = axios.post.mock.calls.find(([u]) => u === '/api/agent-binding/request')[1];
      const seat = { agentName, instanceId: 'default', state: 'running' };
      mockGet({ catalog: CATALOG, machines: [{ ...machineRow, agentStates: [seat], runtimeInventory: [noClaude, codexOut] }] });
      await act(async () => { jest.advanceTimersByTime(4_000); });
      expect(screen.getByTestId('byo-machine-signed-out')).toHaveTextContent(
        'Running on Sam’s MacBook, but Codex isn’t signed in there, so it can’t answer yet. On Sam’s MacBook, run codex once and sign in.',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  // F706: the seat names the harness it runs. An agent moved here from its
  // window keeps the one it listened with, so a guess from auto-detect named
  // the wrong harness and called a seat that answers signed out.
  test("the seat's own adapter is the one checked, not the daemon's pick", async () => {
    const claudeOut = { harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: false };
    const codexIn = { harness: 'codex', installed: true, version: '0.162.1', models: null, efforts: [], signedIn: true };
    const codexOut = { ...codexIn, signedIn: false };
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, runtimeInventory: [claudeOut, codexIn] }] });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add it anyway')).toBeEnabled());
    expect(screen.getByText('Add to this computer')).toBeDisabled();
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByText('Add it anyway'));
      await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
      const { agentName } = axios.post.mock.calls.find(([u]) => u === '/api/agent-binding/request')[1];
      const seat = { agentName, instanceId: 'default', state: 'running', adapter: 'codex' };
      // Auto-detect would pick the signed-out Claude Code; the seat runs Codex.
      mockGet({ catalog: CATALOG, machines: [{ ...machineRow, agentStates: [seat], runtimeInventory: [claudeOut, codexIn] }] });
      await act(async () => { jest.advanceTimersByTime(4_000); });
      expect(screen.getByTestId('byo-machine-running')).toHaveTextContent('Running on Sam’s MacBook');
      expect(screen.queryByTestId('byo-machine-signed-out')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
    // And when the seat's own harness is the signed-out one, that one is named.
    cleanup();
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, runtimeInventory: [claudeOut, codexOut] }] });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add it anyway')).toBeEnabled());
    expect(screen.getByText('Add to this computer')).toBeDisabled();
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByText('Add it anyway'));
      await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
      const { agentName } = axios.post.mock.calls.filter(([u]) => u === '/api/agent-binding/request').at(-1)[1];
      const seat = { agentName, instanceId: 'default', state: 'running', adapter: 'codex' };
      mockGet({ catalog: CATALOG, machines: [{ ...machineRow, agentStates: [seat], runtimeInventory: [claudeOut, codexOut] }] });
      await act(async () => { jest.advanceTimersByTime(4_000); });
      expect(screen.getByTestId('byo-machine-signed-out')).toHaveTextContent('Codex isn’t signed in there');
    } finally {
      jest.useRealTimers();
    }
  });

  // F826: there, an agent never runs on the person's own sign-in, so a sign-in
  // line would send them to do something that doesn't help.
  test.each([false, true])('on Linux an agent on Claude Code is told about the key, signed in or not (%s)', async (signedIn) => {
    const claude = { harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn };
    const linux = { ...machineRow, platform: 'linux', runtimeInventory: [claude] };
    mockGet({ catalog: CATALOG, machines: [linux] });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByText('Add it anyway')).toBeEnabled());
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByText('Add it anyway'));
      await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
      const { agentName } = axios.post.mock.calls.find(([u]) => u === '/api/agent-binding/request')[1];
      const seat = { agentName, instanceId: 'default', state: 'running', adapter: 'claude' };
      mockGet({ catalog: CATALOG, machines: [{ ...linux, agentStates: [seat] }] });
      await act(async () => { jest.advanceTimersByTime(4_000); });
      const line = screen.getByTestId('byo-machine-needs-key');
      expect(line).toHaveTextContent('Running on Sam’s MacBook. On Linux, an agent on Claude Code needs an API key to answer, '
        + 'because it can’t use your own sign-in. If it doesn’t have one yet, give it a key file on that computer.');
      expect(line.querySelector('a')).toHaveAttribute('href', expect.stringContaining('#give-one-agent-its-own-api-key'));
      expect(screen.queryByTestId('byo-machine-signed-out')).toBeNull();
      expect(screen.queryByTestId('byo-machine-running')).toBeNull();
      // No report would change the line, so the page stops asking.
      const reads = () => axios.get.mock.calls.filter(([url]) => url === '/api/machines').length;
      const before = reads();
      await act(async () => { jest.advanceTimersByTime(20_000); });
      expect(reads()).toBe(before);
    } finally {
      jest.useRealTimers();
    }
  });

  test('the picker and the running line say so, and a sign-in clears it', async () => {
    const out = { harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: false };
    mockGet({ catalog: CATALOG, machines: [{ ...machineRow, runtimeInventory: [out] }] });
    axios.post.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('byo-mode-machine')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-machine'));
    await waitFor(() => expect(screen.getByTestId('byo-adapter-select').querySelectorAll('option').length).toBeGreaterThan(2));
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'claude' } });
    expect(screen.getByTestId('byo-adapter-select')).toHaveTextContent('Claude Code · Installed · not signed in');
    await waitFor(() => expect(screen.getByText('Add it anyway')).toBeEnabled());
    expect(screen.getByText('Add to this computer')).toBeDisabled();
    // Fake before the click, so the placement watch runs on these timers.
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByText('Add it anyway'));
      await waitFor(() => expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument());
      const { agentName } = axios.post.mock.calls.find(([u]) => u === '/api/agent-binding/request')[1];
      const seat = { agentName, instanceId: 'default', state: 'running' };
      mockGet({ catalog: CATALOG, machines: [{ ...machineRow, agentStates: [seat], runtimeInventory: [out] }] });
      await act(async () => { jest.advanceTimersByTime(4_000); });
      expect(screen.getByTestId('byo-machine-signed-out')).toHaveTextContent(
        'Running on Sam’s MacBook, but Claude Code isn’t signed in there, so it can’t answer yet. On Sam’s MacBook, run claude once and sign in.',
      );
      expect(screen.queryByTestId('byo-machine-running')).toBeNull();
      mockGet({ catalog: CATALOG, machines: [{ ...machineRow, agentStates: [seat], runtimeInventory: [{ ...out, signedIn: true }] }] });
      await act(async () => { jest.advanceTimersByTime(4_000); });
      expect(screen.getByTestId('byo-machine-running')).toBeInTheDocument();
      expect(screen.queryByTestId('byo-machine-signed-out')).toBeNull();
      // Signed in: the watch stops.
      const reads = () => axios.get.mock.calls.filter(([url]) => url === '/api/machines').length;
      const before = reads();
      await act(async () => { jest.advanceTimersByTime(20_000); });
      expect(reads()).toBe(before);
    } finally {
      jest.useRealTimers();
    }
  });
});

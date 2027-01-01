// @ts-nocheck
// F826: someone with no computer on file adds one before anything is created.
// The page used to create the agent and its key first, and most people who went
// that way never used the key. Once the computer connects, the page moves on by
// itself; what that computer lacks is said before the agent is created.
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

const claude = (over = {}) => ({ harness: 'claude', installed: true, version: '2.1', models: null, efforts: [], signedIn: true, ...over });
const codex = (over = {}) => ({ harness: 'codex', installed: true, version: '0.164.0', models: null, efforts: [], signedIn: true, ...over });
const gone = (row) => ({ ...row, installed: false, version: null, signedIn: undefined });
const computer = (over = {}) => ({
  id: 'm1', machineId: 'mach-a', name: 'Studio Mac', status: 'online', platform: 'darwin', cliVersion: '0.1.450',
  agentStates: [], runtimeInventory: [claude(), codex()], ...over,
});

let machines;
let hosted;
let machinesFail;

beforeEach(() => {
  jest.useFakeTimers();
  machines = [];
  hosted = false;
  machinesFail = false;
  window.history.pushState({}, '', '/v2/agents/byo');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn().mockResolvedValue(undefined) } });
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) {
      return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    }
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured: hosted, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    }
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'abc123', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }] });
    if (url === '/api/machines') {
      return machinesFail ? Promise.reject(new Error('502')) : Promise.resolve({ data: { machines, offlineAfterMs: 90000 } });
    }
    return Promise.resolve({ data: {} });
  });
  axios.post.mockResolvedValue({ data: { ok: true } });
});

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => { await Promise.resolve(); });
  }
};
const advance = async (ms) => {
  await act(async () => { jest.advanceTimersByTime(ms); });
  await settle();
};
const open = async (search = '') => {
  window.history.pushState({}, '', `/v2/agents/byo${search}`);
  render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter>
        <V2AgentBYO />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
  await settle();
};
const copyLine = async () => {
  await act(async () => { fireEvent.click(screen.getByTestId('byo-add-computer').querySelector('button.v2-byo__copy')); });
};
const arrive = async (row = computer()) => {
  machines = [row];
  await advance(5000);
};
const singleAgentButton = () => screen.queryByRole('button', { name: 'Get my connect command' });
const addButton = () => screen.getByRole('button', { name: 'Add to this computer' });
const posted = (url) => axios.post.mock.calls.filter(([to]) => to === url).map(([, body]) => body);
const before = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('with no computer on file', () => {
  test('adding the computer comes first, and the single-agent form waits behind a link', async () => {
    await open();
    const block = screen.getByTestId('byo-add-computer');
    expect(block).toHaveTextContent('daemon setup --instance');
    expect(singleAgentButton()).toBeNull();
    expect(screen.queryByTestId('byo-runner')).toBeNull();
    expect(screen.queryByTestId('byo-prereqs')).toBeNull();
    expect(screen.queryByLabelText(/agent name/i)).toBeNull();
    expect(block).toHaveTextContent('When it connects, this page moves on by itself');

    await act(async () => { fireEvent.click(screen.getByTestId('byo-single-command')); });
    expect(singleAgentButton()).toBeEnabled();
    expect(screen.getByTestId('byo-runner')).toBeInTheDocument();
    // The line that keeps an agent running stays on the page, after the form.
    expect(before(singleAgentButton(), screen.getByTestId('byo-add-computer'))).toBe(true);
    expect(screen.queryByTestId('byo-single-command')).toBeNull();
    expect(axios.post).not.toHaveBeenCalledWith('/api/registry/install', expect.anything(), expect.anything());
  });

  test('before the line, it says a background service starts at login and how to remove it', async () => {
    await open();
    const line = screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row');
    const what = screen.getByTestId('byo-add-computer-recommended');
    const remove = screen.getByTestId('byo-add-computer-remove');
    expect(what).toHaveTextContent('a background service that starts when you log in');
    expect(remove).toHaveTextContent('npx -y @commonlyai/cli@latest daemon uninstall');
    expect(before(what, line)).toBe(true);
    expect(before(remove, line)).toBe(true);

    // PowerShell refuses a bare npx, so the Windows line names npx.cmd.
    fireEvent.click(screen.getByTestId('byo-add-computer-os-windows'));
    expect(screen.getByTestId('byo-add-computer-remove')).toHaveTextContent('npx.cmd -y @commonlyai/cli@latest daemon uninstall');
  });

  test('on Linux, what an agent needs there is said before the line is run', async () => {
    await open('?os=linux');
    expect(screen.getByTestId('byo-add-computer-linux')).toHaveTextContent('install bubblewrap (bwrap) first');
    expect(screen.getByTestId('byo-add-computer-linux')).toHaveTextContent('An agent on Claude Code also needs an API key there');
    await act(async () => { fireEvent.click(screen.getByTestId('byo-add-computer-os-mac')); });
    expect(screen.queryByTestId('byo-add-computer-linux')).toBeNull();
  });

  test('Run it here still leads: the computer comes first only once they pick their own agent', async () => {
    hosted = true;
    await open();
    expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-single-command')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-byo')); });
    expect(screen.getByTestId('byo-single-command')).toBeInTheDocument();
    expect(singleAgentButton()).toBeNull();
  });

  test('the thread’s ?mode=own link opens on it too', async () => {
    hosted = true;
    await open('?mode=own');
    expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('byo-single-command')).toBeInTheDocument();
  });

  test.each([
    ['a named agent', '?pod=abc123&name=nova'],
    ['a reconnect', '?pod=abc123&name=nova&reconnect=1'],
    ['a memory handoff', '?pod=abc123&memoryFrom=nova'],
    ['a persona', '?persona=scout'],
  ])('a link for %s opens the form as before', async (_, search) => {
    await open(search);
    expect(screen.queryByTestId('byo-single-command')).toBeNull();
    expect(screen.getByTestId('byo-runner')).toBeInTheDocument();
  });

  test('a computer list that could not be read is not taken as no computer', async () => {
    machinesFail = true;
    await open();
    expect(screen.queryByTestId('byo-single-command')).toBeNull();
    expect(singleAgentButton()).toBeEnabled();
  });

  test('nor is an answer that holds no list', async () => {
    machines = undefined;
    await open();
    expect(screen.queryByTestId('byo-single-command')).toBeNull();
    expect(singleAgentButton()).toBeEnabled();
  });
});

// The page reads the computers again when the pod changes. What someone typed
// must not vanish because that read found none.
describe('a form someone is filling in stays when a later read finds no computer', () => {
  const pickSecondPod = async () => {
    await act(async () => { fireEvent.change(screen.getByDisplayValue(/Workspace/), { target: { value: 'def456' } }); });
    await settle();
  };
  beforeEach(() => {
    const answers = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => (url === '/api/pods' ? Promise.resolve({
      data: [{ _id: 'abc123', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }, { _id: 'def456', name: 'Second', type: 'chat' }],
    }) : answers(url)));
  });

  test('the computer on file was removed', async () => {
    machines = [computer()];
    await open();
    await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-byo')); });
    machines = [];
    await pickSecondPod();
    expect(screen.getByTestId('byo-add-computer')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-single-command')).toBeNull();
    expect(singleAgentButton()).toBeEnabled();
  });

  test('the first read had failed', async () => {
    machinesFail = true;
    await open();
    machinesFail = false;
    await pickSecondPod();
    expect(screen.queryByTestId('byo-single-command')).toBeNull();
    expect(singleAgentButton()).toBeEnabled();
  });
});

test('someone with a computer on file sees no extra step', async () => {
  machines = [computer()];
  await open();
  expect(screen.queryByTestId('byo-single-command')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByTestId('byo-mode-byo')); });
  expect(screen.queryByTestId('byo-single-command')).toBeNull();
  expect(singleAgentButton()).toBeEnabled();
  expect(screen.queryByTestId('byo-computer-arrived')).toBeNull();
});

describe('once the computer connects', () => {
  test('the page moves on by itself, and the agent is created only when they start it', async () => {
    await open();
    await copyLine();
    await arrive();
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
    expect(screen.getByTestId('byo-mode-machine')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('byo-computer-arrived')).toHaveTextContent('Studio Mac is connected');
    expect(screen.getByTestId('byo-machine-select')).toHaveValue('mach-a');
    expect(screen.getByTestId('byo-adapter-select')).toHaveValue('claude');
    expect(posted('/api/registry/install')).toEqual([]);

    await act(async () => { fireEvent.click(addButton()); });
    await settle();
    expect(posted('/api/registry/install')).toEqual([expect.objectContaining({
      config: expect.objectContaining({ runtime: expect.objectContaining({ runtimeType: 'wrapper', adapter: 'claude' }) }),
    })]);
    expect(posted('/api/agent-binding/request')).toEqual([expect.objectContaining({ machineId: 'mach-a' })]);
    expect(screen.getByTestId('byo-machine-result')).toBeInTheDocument();
  });

  test('the computer that just connected is the one chosen, not the first in the list', async () => {
    machinesFail = true;
    await open();
    await copyLine();
    machinesFail = false;
    const old = computer({ id: 'm0', machineId: 'mach-old', name: 'Old box' });
    machines = [old];
    await advance(5000);
    machines = [old, computer()];
    await advance(5000);
    expect(screen.getByTestId('byo-machine-select')).toHaveValue('mach-a');
  });

  test.each([
    ['only Codex is installed', [gone(claude()), codex()], 'codex'],
    ['Claude Code is installed but signed out, and Codex is ready', [claude({ signedIn: false }), codex()], 'codex'],
    ['Claude Code is the only one there, signed out', [claude({ signedIn: false }), gone(codex())], 'claude'],
    ['it says nothing about a sign-in', [claude({ signedIn: undefined }), codex()], 'claude'],
  ])('when %s, it picks the one that can run', async (_, runtimeInventory, picked) => {
    await open();
    await copyLine();
    await arrive(computer({ runtimeInventory }));
    expect(screen.getByTestId('byo-adapter-select')).toHaveValue(picked);
  });

  test('a link that names Codex keeps Codex when both are ready', async () => {
    await open('?adapter=codex');
    await copyLine();
    await arrive();
    expect(screen.getByTestId('byo-adapter-select')).toHaveValue('codex');
  });

  test('someone who opened the single-agent form but created nothing is moved on too', async () => {
    await open();
    await act(async () => { fireEvent.click(screen.getByTestId('byo-single-command')); });
    fireEvent.change(screen.getByLabelText(/agent name/i), { target: { value: 'my-helper' } });
    await copyLine();
    await arrive();
    expect(screen.getByTestId('byo-mode-machine')).toHaveAttribute('aria-pressed', 'true');
    // The name they typed is theirs.
    expect(screen.getByLabelText(/agent name/i)).toHaveValue('my-helper');
  });
});

describe('what the computer lacks is said before the agent is created', () => {
  const stop = () => screen.queryByTestId('byo-tool-stop');

  test('neither tool installed: both install and sign-in commands, and no way to create the agent yet', async () => {
    await open();
    await copyLine();
    await arrive(computer({ runtimeInventory: [gone(claude()), gone(codex())] }));
    expect(stop()).toHaveTextContent('Studio Mac');
    ['curl -fsSL https://claude.ai/install.sh | bash', 'claude', 'npm i -g @openai/codex', 'codex login']
      .forEach((command) => expect(Array.from(stop().querySelectorAll('code')).map((c) => c.textContent)).toContain(command));
    expect(addButton()).toBeDisabled();

    // The page reads the computer again, and an install clears it.
    machines = [computer({ runtimeInventory: [gone(claude()), codex()] })];
    await advance(10_000);
    expect(stop()).toBeNull();
    expect(addButton()).toBeEnabled();
    await act(async () => { fireEvent.click(addButton()); });
    await settle();
    expect(posted('/api/agent-binding/request')).toHaveLength(1);
  });

  test('the picked tool is not installed: its own commands, and the other one still works', async () => {
    machines = [computer({ runtimeInventory: [claude(), gone(codex())] })];
    await open('?mode=machine');
    expect(stop()).toBeNull();
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
    expect(stop()).toHaveTextContent('npm i -g @openai/codex');
    expect(stop()).toHaveTextContent('codex login');
    expect(stop()).not.toHaveTextContent('claude');
    expect(addButton()).toBeDisabled();
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'claude' } });
    expect(stop()).toBeNull();
    await settle();
    expect(addButton()).toBeEnabled();
  });

  test('a Windows computer gets npm.cmd, which PowerShell runs under any policy', async () => {
    machines = [computer({ platform: 'win32', runtimeInventory: [claude(), gone(codex())] })];
    await open('?mode=machine');
    fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value: 'codex' } });
    expect(stop()).toHaveTextContent('npm.cmd i -g @openai/codex');
  });

  test('the picked tool is signed out: the command that signs in, then the button once it has', async () => {
    await open();
    await copyLine();
    await arrive(computer({ runtimeInventory: [gone(claude()), codex({ signedIn: false })] }));
    expect(stop()).toHaveTextContent('Codex is installed on Studio Mac but not signed in');
    expect(stop()).toHaveTextContent('codex login');
    expect(addButton()).toBeDisabled();

    machines = [computer({ runtimeInventory: [gone(claude()), codex()] })];
    await advance(10_000);
    expect(stop()).toBeNull();
    expect(addButton()).toBeEnabled();
  });

  test('auto-detect is held to the tool it would run', async () => {
    machines = [computer({ runtimeInventory: [claude({ signedIn: false }), codex()] })];
    await open('?mode=machine');
    expect(screen.getByTestId('byo-adapter-select')).toHaveValue('');
    expect(stop()).toHaveTextContent('Claude Code is installed on Studio Mac but not signed in');
    expect(addButton()).toBeDisabled();
  });

  // `agent config --key-file` puts one agent on its own key, and needs the
  // agent to exist first, so a signed-out tool can't be the end of the road.
  test('an agent that gets its own API key can still be added to a signed-out tool', async () => {
    machines = [computer({ runtimeInventory: [claude({ signedIn: false }), gone(codex())] })];
    await open('?mode=machine');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add it anyway' })); });
    await settle();
    expect(posted('/api/agent-binding/request')).toHaveLength(1);
  });

  // F661: there, an agent the daemon starts on Claude Code never runs on the
  // person's own sign-in.
  describe('on a Linux computer', () => {
    const linux = (over = {}) => computer({ platform: 'linux', name: 'Dev Box', ...over });

    test('Codex is picked when both are ready', async () => {
      await open();
      await copyLine();
      await arrive(linux());
      expect(screen.getByTestId('byo-adapter-select')).toHaveValue('codex');
      expect(stop()).toBeNull();
      expect(addButton()).toBeEnabled();
    });

    test.each([['', 'auto-detect, which would run it'], ['claude', 'picked']])(
      'Claude Code needs an API key, signed in or not (%j: %s), and can be added to get one', async (value) => {
        machines = [linux()];
        await open('?mode=machine');
        fireEvent.change(screen.getByTestId('byo-adapter-select'), { target: { value } });
        expect(stop()).toHaveTextContent('On Linux, an agent on Claude Code needs an API key');
        expect(stop()).toHaveTextContent('on Dev Box');
        expect(screen.getByRole('link', { name: 'give it a key file' })).toHaveAttribute('href', expect.stringContaining('#give-one-agent-its-own-api-key'));
        expect(stop()).not.toHaveTextContent('checks again');
        expect(addButton()).toBeDisabled();
        await settle();
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add it anyway' })); });
        await settle();
        expect(posted('/api/agent-binding/request')).toHaveLength(1);
      },
    );

    test('with neither tool there, it names Codex, which needs only a sign-in', async () => {
      machines = [linux({ runtimeInventory: [gone(claude()), gone(codex())] })];
      await open('?mode=machine');
      expect(stop()).toHaveTextContent('Codex isn’t installed on Dev Box');
      expect(stop()).toHaveTextContent('npm i -g @openai/codex');
      expect(stop()).not.toHaveTextContent('Claude Code');
    });
  });

  test.each([
    ['is offline, so its report may be old', { status: 'offline', runtimeInventory: [gone(claude()), gone(codex())] }],
    ['has reported nothing', { runtimeInventory: undefined }],
    ['never checked for Claude Code', { runtimeInventory: [gone(codex())] }],
  ])('a computer that %s holds nothing back', async (_, over) => {
    machines = [computer(over)];
    await open('?mode=machine');
    expect(stop()).toBeNull();
    expect(addButton()).toBeEnabled();
  });
});

describe('opening the page', () => {
  const asked = (url) => axios.get.mock.calls.filter(([to]) => to.split('?')[0] === url).length;

  test('asks for the pods, hosting and computers once each, though it picks the pod itself', async () => {
    await open();
    await act(async () => { fireEvent.click(screen.getByTestId('byo-single-command')); });
    expect(screen.getByDisplayValue(/Workspace/)).toHaveValue('abc123');
    expect(asked('/api/pods')).toBe(1);
    expect(asked('/api/hosted/availability')).toBe(1);
    expect(asked('/api/machines')).toBe(1);
  });

  test('a slow pod list holds back neither of the other two', async () => {
    const answers = axios.get.getMockImplementation();
    let podsAnswer;
    axios.get.mockImplementation((url) => (url === '/api/pods'
      ? new Promise((resolve) => { podsAnswer = () => resolve(answers(url)); }) : answers(url)));
    await open();
    expect(asked('/api/hosted/availability')).toBe(1);
    expect(asked('/api/machines')).toBe(1);
    await act(async () => { podsAnswer(); });
    await settle();
    expect(screen.getByTestId('byo-add-computer')).toBeInTheDocument();
    expect(asked('/api/pods')).toBe(1);
  });

  test('a pod the person picks is read afresh', async () => {
    const answers = axios.get.getMockImplementation();
    axios.get.mockImplementation((url) => (url === '/api/pods' ? Promise.resolve({
      data: [{ _id: 'abc123', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }, { _id: 'def456', name: 'Second', type: 'chat' }],
    }) : answers(url)));
    await open();
    await act(async () => { fireEvent.click(screen.getByTestId('byo-single-command')); });
    await act(async () => { fireEvent.change(screen.getByDisplayValue(/Workspace/), { target: { value: 'def456' } }); });
    await settle();
    expect(asked('/api/pods')).toBe(2);
    expect(asked('/api/machines')).toBe(2);
  });
});

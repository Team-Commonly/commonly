// @ts-nocheck
// The add page offers every harness `commonly agent run --adapter`
// accepts, lets the person pick model and effort, and says plainly what works
// for each one. Claude Code and Codex keep their listener command; OpenCode
// gets its own Mac lines; the rest say what can answer instead.
import React from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import i18n, { i18nReady } from '../../i18n';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO, { opencodeKeySnippet, opencodeSnippet } from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';

jest.mock('../utils/byoTelemetry', () => ({ recordByoStep: jest.fn() }));

jest.mock('../components/V2NavRail', () => () => null);
jest.mock('axios', () => {
  const mock = {
    get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: { request: { use: jest.fn(), eject: jest.fn() }, response: { use: jest.fn(), eject: jest.fn() } },
  };
  return { __esModule: true, default: mock, ...mock };
});
const axios = jest.requireMock('axios').default;

const authValue = {
  currentUser: { _id: 'u1', username: 'sam' }, user: { _id: 'u1', username: 'sam' },
  token: 'user-jwt', loading: false, error: null, isAuthenticated: true,
  register: jest.fn(), login: jest.fn(), logout: jest.fn(), updateProfile: jest.fn(),
};
const ladder = ['low', 'medium', 'high', 'xhigh', 'max'];
const CATALOG = [
  { id: 'claude', label: 'Claude Code', models: ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], efforts: ladder },
  { id: 'codex', label: 'Codex', models: ['gpt-6.1-sol', 'gpt-6-sol'], efforts: ladder },
  { id: 'opencode', label: 'OpenCode', models: null, efforts: [] },
  { id: 'qwen', label: 'Qwen Code', models: null, efforts: [] },
  { id: 'goose', label: 'Goose', models: null, efforts: [] },
  { id: 'hermes', label: 'Hermes', models: null, efforts: [] },
  { id: 'pi', label: 'pi', models: null, efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'dsh', label: 'DeepSeek Harness', models: null, efforts: ladder },
];
const INSTALL_BUTTON = /get my connect command/i;

// Most tests here pick a tool behind "More tools" (F574), so the helper opens
// it unless a test is about the row before that.
const renderPage = async ({ more = true, url = '/v2/agents/byo' } = {}) => {
  window.history.pushState({}, '', url);
  axios.get.mockImplementation((url) => {
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat' }] });
    if (url.startsWith('/api/hosted/availability')) return Promise.resolve({ data: { configured: false, caps: { agentsPerUser: 3, turnsPerDay: 20 } } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    if (url === '/api/registry/harness-catalog') return Promise.resolve({ data: { harnesses: CATALOG } });
    return Promise.resolve({ data: {} });
  });
  render(<AuthContext.Provider value={authValue}><MemoryRouter><V2AgentBYO /></MemoryRouter></AuthContext.Provider>);
  await waitFor(() => expect(screen.getByText('Workspace (chat)')).toBeInTheDocument());
  const moreTools = await screen.findByTestId('byo-runner-more');
  if (!more) return;
  fireEvent.click(moreTools);
  await waitFor(() => expect(screen.getByTestId('byo-runner-dsh')).toBeInTheDocument());
};

afterEach(() => { jest.clearAllMocks(); axios.get.mockReset(); axios.post.mockReset(); axios.patch.mockReset(); window.history.pushState({}, '', '/'); });

describe('every harness on the add page', () => {
  // F574 (first-run walk): eight tools up front read as a form to fill in.
  // Claude Code and Codex lead; the rest wait behind "More tools".
  test('the runner row leads with Claude Code and Codex, and More tools shows the rest in order', async () => {
    await renderPage({ more: false });
    const row = () => Array.from(screen.getByTestId('byo-runner').querySelectorAll('button')).map((b) => b.textContent);
    expect(row()).toEqual(['Claude Code', 'Codex', 'More tools']);
    expect(screen.getByTestId('byo-runner-more')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByTestId('byo-runner-more'));
    expect(row()).toEqual(['Claude Code', 'Codex', 'OpenCode', 'Qwen Code', 'Goose', 'Hermes', 'pi', 'DeepSeek Harness']);
  });

  test('a link that names another tool (?adapter=) shows that tool picked, next to the two', async () => {
    await renderPage({ more: false, url: '/v2/agents/byo?adapter=opencode' });
    const row = Array.from(screen.getByTestId('byo-runner').querySelectorAll('button')).map((b) => b.textContent);
    expect(row).toEqual(['Claude Code', 'Codex', 'OpenCode', 'More tools']);
    expect(screen.getByTestId('byo-runner-opencode')).toHaveAttribute('aria-pressed', 'true');
  });

  // F574: the name, pod and model have working defaults, so they sit behind one
  // line that says what they are now.
  test('the name, pod and model sit behind one closed Options line that shows the name and pod', async () => {
    await renderPage({ more: false });
    const options = screen.getByTestId('byo-options');
    expect(options).not.toHaveAttribute('open');
    expect(options.querySelector('summary')).toHaveTextContent(/^Name, pod and model/);
    await waitFor(() => expect(screen.getByTestId('byo-options-current')).toHaveTextContent(/^sam-claude · Workspace$/));
    expect(within(options).getByRole('combobox', { name: /Pod it joins/ })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('byo-runner-codex'));
    await waitFor(() => expect(screen.getByTestId('byo-options-current')).toHaveTextContent(/^sam-codex · Workspace$/));
  });

  test('More tools moves keyboard focus to the first tool it shows', async () => {
    await renderPage({ more: false });
    fireEvent.click(screen.getByTestId('byo-runner-more'));
    await waitFor(() => expect(screen.getByTestId('byo-runner-opencode')).toHaveFocus());
  });

  // F574 review: the replace-key prompt's other way out is a new name, so the
  // name field must not stay folded away under Options.
  test('when the name already has a key, Options opens so another name is one field away', async () => {
    await renderPage({ more: false });
    expect(screen.getByTestId('byo-options')).not.toHaveAttribute('open');
    await waitFor(() => expect(screen.getByRole('button', { name: INSTALL_BUTTON })).toBeEnabled());
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } })
      .mockResolvedValueOnce({ data: { existing: true } });
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    await waitFor(() => expect(screen.getByTestId('byo-options')).toHaveAttribute('open'));
  });

  test('a link that already chose the name (?name=) opens Options', async () => {
    await renderPage({ more: false, url: '/v2/agents/byo?name=growth-claude' });
    expect(screen.getByTestId('byo-options')).toHaveAttribute('open');
  });

  test('the runner choice lists every harness, Claude Code and Codex first, with no tested marks', async () => {
    await renderPage();
    const runners = Array.from(screen.getByTestId('byo-runner').querySelectorAll('button')).map((b) => b.textContent);
    expect(runners).toEqual(['Claude Code', 'Codex', 'OpenCode', 'Qwen Code', 'Goose', 'Hermes', 'pi', 'DeepSeek Harness']);
    expect(document.body.textContent).not.toMatch(/Tested on a Mac|Not tested yet/);
  });

  test('Codex: the picked model and effort are saved with the agent', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('byo-runner-codex'));
    await waitFor(() => expect(screen.getByRole('button', { name: INSTALL_BUTTON })).toBeEnabled());
    fireEvent.change(screen.getByTestId('byo-model-select'), { target: { value: 'gpt-6.1-sol' } });
    fireEvent.change(screen.getByTestId('byo-effort-select'), { target: { value: 'high' } });
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } })
      .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    await screen.findByText(/your connect command for/i);
    expect(axios.post.mock.calls[0][0]).toBe('/api/registry/install');
    expect(axios.post.mock.calls[0][1].config.runtime).toEqual({
      runtimeType: 'webhook', adapter: 'codex', model: 'gpt-6.1-sol', effort: 'high',
    });
    // The listener line itself is unchanged.
    expect(document.body.textContent).toContain('npx -y @commonlyai/cli@latest agent run sam-codex --adapter codex');
  });

  // F354: an existing seat ignores the install body, so a reconnect saves the
  // picked model where Settings does, on the agent's runtime source pod.
  const pickCodexModelOnExistingSeat = async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('byo-runner-codex'));
    await waitFor(() => expect(screen.getByRole('button', { name: INSTALL_BUTTON })).toBeEnabled());
    fireEvent.change(screen.getByTestId('byo-model-select'), { target: { value: 'gpt-6.1-sol' } });
    axios.post.mockImplementation((url) => (url === '/api/registry/install'
      ? Promise.reject({ response: { data: { error: 'Agent already installed in this pod' } } })
      : Promise.resolve({ data: { token: 'cm_agent_test_token' } })));
  };

  test('reconnecting an existing seat saves the picked model on its runtime source pod', async () => {
    await pickCodexModelOnExistingSeat();
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, config) => (url === '/api/registry/agents/sam-codex/manage-settings'
      ? Promise.resolve({ data: { runtimeEditable: true, runtimeSourcePodId: 'p0', runtimeControls: { runtimeType: 'webhook', adapter: 'codex' } } }) : base(url, config)));
    axios.patch.mockResolvedValue({ data: {} });
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    await screen.findByText(/your connect command for/i);
    expect(axios.patch).toHaveBeenCalledWith('/api/registry/pods/p0/agents/sam-codex',
      { config: { environment: { model: 'gpt-6.1-sol' } }, instanceId: 'default' }, expect.anything());
    expect(axios.get).toHaveBeenCalledWith('/api/registry/agents/sam-codex/manage-settings',
      expect.objectContaining({ params: { instanceId: 'default' } }));
  });

  test('a reconnect on another runner than the seat runs saves nothing and says which one it runs', async () => {
    await pickCodexModelOnExistingSeat();
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, config) => (url === '/api/registry/agents/sam-codex/manage-settings'
      ? Promise.resolve({ data: { runtimeEditable: true, runtimeSourcePodId: 'p0', runtimeControls: { runtimeType: 'webhook', adapter: 'claude' } } })
      : base(url, config)));
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    expect(await screen.findByText(/sam-codex runs Claude Code, so a model for another runner/)).toBeInTheDocument();
    expect(axios.patch).not.toHaveBeenCalled();
    expect(axios.post.mock.calls.some(([url]) => /runtime-tokens/.test(url))).toBe(false);
  });

  test('a settings lookup that fails reads as a failed save, not as a permission problem', async () => {
    await pickCodexModelOnExistingSeat();
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, config) => (url === '/api/registry/agents/sam-codex/manage-settings'
      ? Promise.reject({ response: { status: 500 } }) : base(url, config)));
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    expect(await screen.findByText(/Couldn’t save the model and effort for sam-codex/)).toBeInTheDocument();
    expect(screen.queryByText(/Only the person who installed/)).toBeNull();
    expect(axios.patch).not.toHaveBeenCalled();
    expect(axios.post.mock.calls.some(([url]) => /runtime-tokens/.test(url))).toBe(false);
  });

  test('a seat whose harness isn’t on record is changed in Settings, not here', async () => {
    await pickCodexModelOnExistingSeat();
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, config) => (url === '/api/registry/agents/sam-codex/manage-settings'
      ? Promise.resolve({ data: { runtimeEditable: true, runtimeSourcePodId: 'p0', runtimeControls: { runtimeType: 'wrapper' } } })
      : base(url, config)));
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    expect(await screen.findByText(/The model and effort for sam-codex can’t be saved from this page/)).toBeInTheDocument();
    expect(axios.patch).not.toHaveBeenCalled();
    expect(axios.post.mock.calls.some(([url]) => /runtime-tokens/.test(url))).toBe(false);
  });

  test('a link naming another instance never reaches that seat\'s settings', async () => {
    axios.get.mockImplementation((url) => {
      if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat' }] });
      if (url.startsWith('/api/hosted/availability')) return Promise.resolve({ data: { configured: false, caps: { agentsPerUser: 3, turnsPerDay: 20 } } });
      if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
      if (url === '/api/registry/harness-catalog') return Promise.resolve({ data: { harnesses: CATALOG } });
      return Promise.resolve({ data: {} });
    });
    // The page reads its prefill from window.location, not the router.
    window.history.pushState({}, '', '/v2/agents/byo?pod=p1&instanceId=foo');
    render(<AuthContext.Provider value={authValue}><MemoryRouter><V2AgentBYO /></MemoryRouter></AuthContext.Provider>);
    await waitFor(() => expect(screen.getByTestId('byo-runner-codex')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-runner-codex'));
    await waitFor(() => expect(screen.getByRole('button', { name: INSTALL_BUTTON })).toBeEnabled());
    fireEvent.change(screen.getByTestId('byo-model-select'), { target: { value: 'gpt-6.1-sol' } });
    axios.post.mockImplementation((url) => (url === '/api/registry/install'
      ? Promise.reject({ response: { data: { error: 'Agent already installed in this pod' } } })
      : Promise.resolve({ data: { token: 'cm_agent_test_token' } })));
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    expect(await screen.findByText(/can’t be saved from this page/)).toBeInTheDocument();
    expect(axios.get.mock.calls.some(([url]) => /manage-settings/.test(url))).toBe(false);
    expect(axios.patch).not.toHaveBeenCalled();
  });

  test('a legacy seat stored only as runtimeType codex counts as Codex', async () => {
    await pickCodexModelOnExistingSeat();
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, config) => (url === '/api/registry/agents/sam-codex/manage-settings'
      ? Promise.resolve({ data: { runtimeEditable: true, runtimeSourcePodId: 'p0', runtimeControls: { runtimeType: 'codex' } } })
      : base(url, config)));
    axios.patch.mockResolvedValue({ data: {} });
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    await screen.findByText(/your connect command for/i);
    expect(axios.patch).toHaveBeenCalledWith('/api/registry/pods/p0/agents/sam-codex',
      { config: { environment: { model: 'gpt-6.1-sol' } }, instanceId: 'default' }, expect.anything());
  });

  test('a reconnect of a seat this person can’t edit says so and issues no key', async () => {
    await pickCodexModelOnExistingSeat();
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, config) => (url === '/api/registry/agents/sam-codex/manage-settings'
      ? Promise.resolve({ data: { runtimeEditable: false, runtimeSourcePodId: null } }) : base(url, config)));
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    expect(await screen.findByText(/Only the person who installed sam-codex, or an admin, can change its model/)).toBeInTheDocument();
    expect(axios.patch).not.toHaveBeenCalled();
    expect(axios.post.mock.calls.some(([url]) => /runtime-tokens/.test(url))).toBe(false);
  });

  test('a reconnect whose model can’t be saved stops with an error and issues no key', async () => {
    await pickCodexModelOnExistingSeat();
    axios.patch.mockRejectedValue({ response: { status: 422, data: { error: 'The requested model is not reported by this harness' } } });
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, config) => (url === '/api/registry/agents/sam-codex/manage-settings'
      ? Promise.resolve({ data: { runtimeEditable: true, runtimeSourcePodId: 'p0', runtimeControls: { runtimeType: 'webhook', adapter: 'codex' } } }) : base(url, config)));
    fireEvent.click(screen.getByRole('button', { name: INSTALL_BUTTON }));
    expect(await screen.findByText(/Couldn’t save the model and effort for sam-codex.*\(The requested model is not reported by this harness\)/)).toBeInTheDocument();
    expect(axios.post.mock.calls.some(([url]) => /runtime-tokens/.test(url))).toBe(false);
  });

  test('OpenCode on a Mac shows its own lines, pinned, and creates nothing from the page', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('byo-runner-opencode'));
    await waitFor(() => expect(screen.getByTestId('byo-opencode-lines')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: INSTALL_BUTTON })).toBeNull();
    expect(screen.getByTestId('byo-opencode-key').textContent).toBe(
      "(umask 077; mkdir -p ~/.config/commonly; printf 'Anthropic API key: '; stty -echo; IFS= read -r KEY; stty echo; echo;"
      + " printf '%s' \"$KEY\" > ~/.config/commonly/anthropic-key)",
    );
    expect(screen.getByTestId('byo-opencode-lines').textContent).toBe([
      'npx -y @commonlyai/cli@latest login',
      'cat > ~/.config/commonly/sam-opencode.json <<EOF',
      '{"provider":{"id":"anthropic-compat","baseURL":"https://api.anthropic.com/v1","keyFile":"$HOME/.config/commonly/anthropic-key"},"model":"claude-haiku-5-5","sandbox":{"trust":"public"}}',
      'EOF',
      'npx -y @commonlyai/cli@latest agent attach opencode --pod p1 --name sam-opencode --env ~/.config/commonly/sam-opencode.json',
      'npx -y @commonlyai/cli@latest agent run sam-opencode',
    ].join('\n'));
    // F582: nothing is installed globally; OpenCode comes from its own docs,
    // as Claude Code and Codex do, and the needs list above says it's needed
    // (F773: with Node, since the Commonly lines run through npx).
    expect(screen.getByTestId('byo-opencode-lines').textContent).not.toMatch(/npm i -g|^commonly /m);
    expect(screen.getByTestId('byo-prereq-tool')).toHaveTextContent('OpenCode installed on this Mac, and an Anthropic API key.');
    expect(screen.getByTestId('byo-prereq-node')).toHaveTextContent('Node 22 or newer');
    expect(screen.getByTestId('byo-prereqs').compareDocumentPosition(screen.getByTestId('byo-opencode')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(screen.getByTestId('byo-model-select'), { target: { value: 'claude-sonnet-5-5' } });
    expect(screen.getByTestId('byo-opencode-lines').textContent).toContain('"model":"claude-sonnet-5-5"');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('an OpenCode model id that could break the file falls back to the walked default', () => {
    expect(opencodeSnippet({ agentName: 'a', podId: 'p', model: 'x","sandbox":{}' })).toContain('"model":"claude-haiku-5-5"');
    expect(opencodeKeySnippet()).not.toContain('pbpaste');
  });

  test.each([
    ['qwen', 'Qwen Code works as a public agent, but it’s set up from Terminal, not from this page yet. Claude Code, Codex or OpenCode can answer from here, or choose “Run it here”.'],
    ['dsh', 'DeepSeek Harness runs only as a private agent you set up from Terminal, and agents added here are public. Claude Code, Codex or OpenCode can answer from here, or choose “Run it here”.'],
    ['pi', 'pi can’t answer as a public agent yet, and agents added here are public. Claude Code, Codex or OpenCode can, or choose “Run it here”.'],
    ['goose', 'Goose works in open pods only on version 1.59.0, and it’s set up from Terminal, not from this page yet. Claude Code, Codex or OpenCode can answer from here, or choose “Run it here”.'],
  ])('%s says in plain words what works instead, with no install button', async (runner, line) => {
    await renderPage();
    fireEvent.click(screen.getByTestId(`byo-runner-${runner}`));
    expect(screen.getByTestId('byo-runner-refused')).toHaveTextContent(line);
    expect(screen.getByTestId('byo-runner-refused').textContent).not.toMatch(/--|sandbox|trust|Error/);
    expect(screen.queryByRole('button', { name: INSTALL_BUTTON })).toBeNull();
  });
});

// F175a: a harness that can't be sandboxed says so, plainly, instead of the
// page leaving connectors unmentioned.
describe('the connector line for a harness with no sandbox', () => {
  const asBrowser = (userAgent) => jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36';
  const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36';
  const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
  afterEach(async () => {
    jest.restoreAllMocks();
    await act(async () => { await i18n.changeLanguage('en'); });
  });

  test.each([
    ['dsh', 'Connectors need a sandboxed harness. DeepSeek Harness runs without a sandbox, so it can’t use connectors.'],
    ['hermes', 'Connectors need a sandboxed harness. Hermes runs without a sandbox, so it can’t use connectors.'],
  ])('%s gets the line on any computer', async (runner, line) => {
    asBrowser(MAC);
    await renderPage();
    fireEvent.click(screen.getByTestId(`byo-runner-${runner}`));
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent(line);
  });

  // F175c: pi holds a grant as a public agent on a Mac, and has no sandbox on
  // Linux, so its line follows the computer.
  test.each([
    [MAC, 'pi can use connectors only as a public agent on a Mac.'],
    [LINUX, 'Connectors need a sandboxed harness. pi runs without a sandbox, so it can’t use connectors.'],
  ])('pi says when it can use connectors (%s)', async (ua, line) => {
    asBrowser(ua);
    await renderPage();
    fireEvent.click(screen.getByTestId('byo-runner-pi'));
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent(line);
  });

  test.each([MAC, LINUX])('Goose and Qwen say connectors need a public agent, on any computer (%s)', async (ua) => {
    asBrowser(ua);
    await renderPage();
    for (const [runner, line] of [
      ['goose', 'Goose can use connectors only as a public agent.'],
      ['qwen', 'Qwen Code can use connectors only as a public agent, on version 0.26.2.'],
    ]) {
      fireEvent.click(screen.getByTestId(`byo-runner-${runner}`));
      expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent(line);
    }
  });

  test('reverse: every harness that can hold a grant gets no line', async () => {
    asBrowser(MAC);
    await renderPage();
    for (const runner of ['claude', 'codex', 'opencode']) {
      fireEvent.click(screen.getByTestId(`byo-runner-${runner}`));
      expect(screen.queryByTestId('byo-no-connectors')).toBeNull();
    }
  });

  // CodeRabbit (#3487): on native Windows the CLI gives no seat a grant
  // broker, Claude Code and Codex included, so the page says so there.
  test('on Windows, Claude Code and Codex say connectors don\'t work there yet; not on a Mac', async () => {
    asBrowser(WINDOWS);
    await renderPage();
    for (const runner of ['claude', 'codex']) {
      fireEvent.click(screen.getByTestId(`byo-runner-${runner}`));
      expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('Connectors are optional, and they don’t work on Windows yet.');
    }
    fireEvent.click(screen.getByTestId('byo-runner-goose'));
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('Connectors are optional, and they don’t work on Windows yet.');
    fireEvent.click(screen.getByTestId('byo-runner-hermes'));
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('Hermes runs without a sandbox');
  });

  test('reads in Chinese under zh-CN', async () => {
    await i18nReady;
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    asBrowser(LINUX);
    await renderPage();
    fireEvent.click(screen.getByTestId('byo-runner-hermes'));
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('连接器需要带沙箱的运行器。Hermes 运行时没有沙箱，所以用不了连接器。');
    fireEvent.click(screen.getByTestId('byo-runner-pi'));
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('连接器需要带沙箱的运行器。pi 运行时没有沙箱，所以用不了连接器。');
    fireEvent.click(screen.getByTestId('byo-runner-goose'));
    expect(screen.getByTestId('byo-no-connectors')).toHaveTextContent('Goose 只有作为公开智能体时才能用连接器。');
  });
});

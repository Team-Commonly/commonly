// @ts-nocheck
// The listener snippet is what a stranger pastes to make the agent answer
// @mentions. Every line of it has to execute: the CLI-install line was a shell
// comment until 2026-10-09, so a whole-snippet paste on a machine without the
// CLI skipped the install and failed on the last line with "command not found"
// (the #887 class the snippet was moved here to prevent).
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';

// Keep setup request assertions independent of funnel telemetry.
jest.mock('../utils/byoTelemetry', () => ({ recordByoStep: jest.fn() }));

// The page names the Node floor the CLI declares. Read it from cli/package.json
// rather than copying the number, so a CLI engines bump fails this test.
const CLI_NODE_FLOOR = Number(require('../../../../cli/package.json').engines.node.match(/\d+/)[0]);

jest.mock('../components/V2NavRail', () => () => null);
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

let hostedConfigured = false;

const issueToken = async (runner?: 'codex', pod = {}) => {
  axios.get.mockImplementation((url) => {
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat', ...pod }] });
    if (url.startsWith('/api/hosted/availability')) return Promise.resolve({ data: { configured: hostedConfigured, caps: { agentsPerUser: 3, turnsPerDay: 20 } } });
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    return Promise.resolve({ data: {} });
  });
  axios.post
    .mockResolvedValueOnce({ data: { ok: true } }) // /api/registry/install
    .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } }); // runtime-tokens
  render(
    <AuthContext.Provider value={authValue}>
      <MemoryRouter>
        <V2AgentBYO />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
  await waitFor(() => expect(screen.getByText('Workspace (chat)')).toBeInTheDocument());
  if (hostedConfigured) fireEvent.click(await screen.findByTestId('byo-mode-byo'));
  await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
  if (runner) fireEvent.click(screen.getByTestId(`byo-runner-${runner}`));
  // The runner sets the default name, which re-checks it, so wait for the button again.
  if (runner) await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: /get my connect command/i }));
  await screen.findByText(/your connect command for/i);
};

describe('BYO listener snippet', () => {
  test('connect commands use the configured staging API instead of production', async () => {
    const previousApiUrl = process.env.REACT_APP_API_URL;
    process.env.REACT_APP_API_URL = 'https://api-staging.commonly.me/';
    try {
      await issueToken();
      const commands = Array.from(document.querySelectorAll('.v2-byo__pre'))
        .map((el) => el.textContent || '')
        .filter((text) => text.includes('COMMONLY_API_URL='));
      expect(commands).toHaveLength(2);
      commands.forEach((command) => {
        expect(command).toContain('COMMONLY_API_URL=https://api-staging.commonly.me');
        expect(command).not.toContain('api.commonly.me');
      });
      const cursorConfig = Array.from(document.querySelectorAll('.v2-byo__pre'))
        .map((el) => el.textContent || '')
        .find((text) => text.includes('mcpServers'));
      expect(JSON.parse(cursorConfig || '').mcpServers.commonly.env.COMMONLY_API_URL)
        .toBe('https://api-staging.commonly.me');
    } finally {
      if (previousApiUrl === undefined) delete process.env.REACT_APP_API_URL;
      else process.env.REACT_APP_API_URL = previousApiUrl;
    }
  });

  test('the Cursor install link uses this instance without putting the issued key in its URL', async () => {
    const previousApiUrl = process.env.REACT_APP_API_URL;
    process.env.REACT_APP_API_URL = 'https://api.example.test/';
    try {
      await issueToken();
      const href = screen.getByRole('link', { name: 'Add to Cursor', hidden: true }).getAttribute('href') || '';
      const config = JSON.parse(atob(decodeURIComponent(href.split('config=')[1])));
      expect(config.env).toEqual({
        COMMONLY_API_URL: 'https://api.example.test',
        COMMONLY_AGENT_TOKEN: 'PASTE_AGENT_TOKEN_HERE',
      });
      expect(href).not.toContain('cm_agent_test_token');
      expect(href).not.toContain('api.commonly.me');
    } finally {
      if (previousApiUrl === undefined) delete process.env.REACT_APP_API_URL;
      else process.env.REACT_APP_API_URL = previousApiUrl;
    }
  });

  test('the Cursor link leads its guidance, while the JSON still names its destination', async () => {
    await issueToken();
    const link = screen.getByRole('link', { name: 'Add to Cursor', hidden: true });
    const hint = link.nextElementSibling;
    expect(hint).toHaveClass('v2-byo__hint');
    expect(hint).toHaveTextContent('Nothing in Commonly can wake it. The link adds a placeholder key');
    expect(link.closest('.v2-byo__snippet')).toHaveTextContent('~/.cursor/mcp.json');
  });

  // QA BYO walk 1 (2026-10-16): four equal Copy boxes, and the one titled
  // "Claude Code" was the MCP line, which does not make the agent answer. The
  // command that does is THE box: first, and the only one not marked optional
  // or folded away.
  test('with a listener the MCP block is folded under it and says it is tools only', async () => {
    await issueToken();
    const details = screen.getByTestId('byo-mcp-details');
    expect(details.tagName).toBe('DETAILS');
    expect(details).not.toHaveAttribute('open');
    expect(details.querySelector('summary')).toHaveTextContent(/^Tools only.*doesn’t connect your agent/);
    expect(details).toContainElement(screen.getByTestId('byo-mcp-claude'));
    expect(screen.queryByTestId('byo-listen-wont-answer')).toBeNull();
  });

  test('the connect command is the first box; the MCP line is tools only; the bare key is folded away', async () => {
    await issueToken();
    const pres = Array.from(document.querySelectorAll('.v2-byo__pre')).map((el) => el.textContent || '');
    const listener = pres.findIndex((txt) => /@commonlyai\/cli@latest agent run /.test(txt));
    const claudeMcp = pres.findIndex((txt) => /claude mcp add commonly/.test(txt));
    expect(listener).toBe(0);
    expect(claudeMcp).toBeGreaterThan(listener);
    expect(screen.getByTestId('byo-mcp-claude')).toHaveTextContent(/^Tools only:.*Nothing in Commonly can wake them/);
    const more = screen.getByTestId('byo-result-more-ways');
    expect(Array.from(more.querySelectorAll('.v2-byo__pre')).map((el) => el.textContent))
      .toContain('cm_agent_test_token');
  });

  // sprint-review on #2287: one test carried four properties, so a break named
  // the wrong one. One property per test.
  const listenCommand = () => Array.from(document.querySelectorAll('.v2-byo__pre'))
    .find((el) => /@commonlyai\/cli@latest agent run /.test(el.textContent || ''));

  test('what it needs is said before the command it is about', async () => {
    await issueToken();
    const needs = screen.getByTestId('byo-listen-needs');
    expect(needs).toHaveTextContent(new RegExp(`Needs Node ${CLI_NODE_FLOOR}\\+ with npm and Claude Code signed in`));
    // eslint-disable-next-line no-bitwise
    expect(needs.compareDocumentPosition(listenCommand()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The page renders in English here, so the English test above never reads the
  // zh-CN copy. Read the zh-CN string straight from the locale file.
  test('the zh-CN "needs" line names the same Node floor', () => {
    const zhNeeds: string = require('../../i18n/locales/zh-CN.json').agentByo.listen.needs;
    expect(zhNeeds).toMatch(new RegExp(`需要 Node ${CLI_NODE_FLOOR}\\+`));
  });

  // F570: the line runs the CLI through npx, so there is no global install
  // to stop with EACCES, and no advice about one.
  // A teammate's @mention runs on the owner's Claude Code sign-in, so the page
  // says whose plan pays. On a Mac it also says how to bill a key instead
  // (adapters/claude.js proxies ANTHROPIC_API_KEY there); the Windows case,
  // where the key is dropped, is in the Windows block below. Claude Code
  // only: nothing here has checked how another harness bills.
  // On the sign-in the seat answers only its owner (account-use-guard.js),
  // so the note never says a teammate's @mention runs on the owner's plan.
  test('Claude Code on a Mac: says it answers only you on your sign-in, and that a key lets your team @mention it', async () => {
    await issueToken();
    const note = screen.getByTestId('byo-listen-plan-note');
    expect(note).toHaveTextContent(/On this computer’s Claude Code sign-in, \S+ answers only you, and its replies count toward your Claude plan\. A teammate who @mentions it gets a one-line notice\./);
    expect(note).toHaveTextContent(/To let your team @mention it, set ANTHROPIC_API_KEY before you run the command, and unset CLAUDE_CODE_OAUTH_TOKEN if your shell sets it, because that sign-in wins over the key\. Every turn then runs on that key, and in public or listed pods it still answers only you\./);
    expect(note).not.toHaveTextContent(/When teammates @mention|bill an API key instead/);
  });

  test('Codex: no Claude plan note', async () => {
    await issueToken('codex');
    expect(listenCommand()).toBeDefined();
    expect(screen.queryByTestId('byo-listen-plan-note')).toBeNull();
  });

  test('no npm EACCES advice: the command installs nothing globally', async () => {
    await issueToken();
    expect(screen.queryByTestId('byo-listen-npm-hint')).toBeNull();
    expect(listenCommand().textContent).not.toMatch(/npm i -g|sudo/);
    expect(document.body.textContent).not.toMatch(/EACCES/);
  });

  test('picking Codex before the install gives a Codex command named for Codex, and no runner switch after issue', async () => {
    await issueToken('codex');
    expect((listenCommand().textContent || '').split('\n')[2]).toMatch(/^npx -y @commonlyai\/cli@latest agent run sam-codex --adapter codex$/);
    expect(screen.getByTestId('byo-listen-needs')).toHaveTextContent(/the Codex CLI signed in/);
    expect(screen.queryByTestId('byo-runner')).toBeNull();
  });

  test('issue as Claude, go back, pick Codex, issue again: the second install is <user>-codex on --adapter codex', async () => {
    await issueToken();
    expect(axios.post.mock.calls.find(([url]) => url === '/api/registry/install')[1].agentName).toBe('sam-claude');
    fireEvent.click(screen.getByTestId('byo-use-different-runner'));
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } })
      .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token_codex' } });
    fireEvent.click(screen.getByTestId('byo-runner-codex'));
    await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /get my connect command/i }));
    await screen.findByText(/your connect command for/i);
    const installs = axios.post.mock.calls.filter(([url]) => url === '/api/registry/install');
    expect(installs[installs.length - 1][1].agentName).toBe('sam-codex');
    expect((listenCommand().textContent || '').split('\n')[2]).toMatch(/^npx -y @commonlyai\/cli@latest agent run sam-codex --adapter codex$/);
  });

  test('after issue, the way back returns to the start and leaves the install alone', async () => {
    await issueToken();
    const postsBefore = axios.post.mock.calls.length;
    fireEvent.click(screen.getByTestId('byo-use-different-runner'));
    expect(screen.getByTestId('byo-runner-claude')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-listen-needs')).toBeNull();
    expect(axios.post.mock.calls.length).toBe(postsBefore);
    expect(axios.delete).not.toHaveBeenCalled();
  });

  test('a Claude Code listener says what it can reach and how --allow widens it; Codex gets its own note only', async () => {
    await issueToken();
    const reach = screen.getByTestId('byo-listen-reach');
    expect(screen.queryByTestId('byo-listen-reach-codex')).toBeNull();
    expect(reach).toHaveTextContent(/By default, on macOS, when every pod it's in is private, invite-only and not listed in Community, .+ reads only the folder you run this from\. Otherwise, or when you run it from your home folder, it works in its own scratch folder\./);
    // The folder bound is the default only: write's commands read past it.
    expect(reach).toHaveTextContent(/add --allow write to the last line\. Those commands can read beyond the folder\./);
    expect(reach).toHaveTextContent(/To let it fetch web pages, add --allow web\./);
    expect(reach).toHaveTextContent(/send what it reads off this computer/);
  });

  test('a Codex listener shows no Claude folder note', async () => {
    await issueToken('codex');
    expect(screen.queryByTestId('byo-listen-reach')).toBeNull();
    // Codex gets its own note: it runs in its scratch folder, and --allow is refused for it.
    expect(screen.getByTestId('byo-listen-reach-codex')).toHaveTextContent(/its own scratch folder under your temp directory/);
    expect(screen.getByTestId('byo-listen-reach-codex')).toHaveTextContent(/--allow does not apply to Codex/);
  });

  test('the Claude Code MCP line shows for Claude Code only', async () => {
    await issueToken();
    expect(screen.getByTestId('byo-mcp-claude')).toBeInTheDocument();
  });

  test('a Codex install shows no Claude Code MCP line', async () => {
    await issueToken('codex');
    expect(screen.queryByTestId('byo-mcp-claude')).toBeNull();
  });

  test('every line executes: the CLI install is a command, not a comment, and the run line is last', async () => {
    await issueToken();
    // Several <pre class="v2-byo__pre"> render on the issued screen (the token,
    // the MCP add command, the Cursor config, the listener); pick the listener.
    const pre = Array.from(document.querySelectorAll('.v2-byo__pre'))
      .find((el) => /@commonlyai\/cli@latest agent run /.test(el.textContent || ''));
    expect(pre).toBeDefined();
    const lines = (pre.textContent || '').split('\n');
    expect(lines).toHaveLength(3);
    // Every line must run when the whole snippet is pasted, in stock
    // interactive zsh too: no trailing comment, since zsh passes it to the
    // command as arguments unless `interactivecomments` is set (off by default
    // on macOS).
    expect(pre.textContent).not.toContain('#');
    expect(lines[0]).toMatch(/^export COMMONLY_API_URL=/);
    expect(lines[1]).toBe('export COMMONLY_AGENT_TOKEN=cm_agent_test_token');
    // The run line fetches the CLI through npx (F570) and names its tool, so a
    // missing Claude Code is an error, not a quiet switch to Codex (QA BYO walk 1).
    expect(lines[2]).toMatch(/^npx -y @commonlyai\/cli@latest agent run \S+ --adapter claude$/);
    // No line in the snippet is a bare comment.
    expect(lines.filter((l) => l.trimStart().startsWith('#'))).toHaveLength(0);
  });

  // Where the listener runs: Mac and Linux with either CLI, in any pod (F96,
  // #3395: a public Claude Code seat runs in the bubblewrap jail, on an API key
  // since F661; Codex on Linux walked on prod 11-05, run 41994906534,
  // with an API key through a model gateway). Native Windows has no sandbox, so the
  // listener runs unconfined there and the page says so beside the PowerShell
  // lines. The Windows MCP command goes through cmd /c (windows-latest).
  describe('where the listener runs', () => {
    const realUserAgent = window.navigator.userAgent;
    const setUserAgent = (value) => Object.defineProperty(window.navigator, 'userAgent', { value, configurable: true });
    afterEach(() => setUserAgent(realUserAgent));
    const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
    const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
    const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
    const listener = () => Array.from(document.querySelectorAll('.v2-byo__pre'))
      .find((el) => /@commonlyai\/cli@latest agent run /.test(el.textContent || ''));
    const mcpBox = () => screen.getByTestId('byo-mcp-claude').querySelector('.v2-byo__pre').textContent || '';

    // jsdom puts its host's process.platform in the user agent, lower case. On
    // a Linux CI host that reads "(linux)", which must not flip the page; only
    // a browser's own spellings (X11, Linux x86_64, CrOS) mean Linux. Pinned
    // here so it holds on any host (sprint-review on #2289).
    test('jsdom\'s lower-case "(linux)" user agent is not a Linux browser: the page starts on Mac', async () => {
      setUserAgent('Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/20.0.3');
      await issueToken();
      expect(screen.getByTestId('byo-setup-os-mac')).toHaveAttribute('aria-pressed', 'true');
      expect(listener()).toBeDefined();
    });

    test('a Mac browser starts on Mac with the listener command', async () => {
      setUserAgent(MAC);
      await issueToken();
      expect(screen.getByTestId('byo-setup-os-mac')).toHaveAttribute('aria-pressed', 'true');
      expect(listener()).toBeDefined();
      expect(screen.getByTestId('byo-listen-needs')).toBeInTheDocument();
      expect(mcpBox()).toMatch(/-- npx -y @commonlyai\/mcp$/);
    });

    test('Windows: the PowerShell listener command, the unsandboxed note, and the PowerShell MCP lines', async () => {
      setUserAgent(WINDOWS);
      await issueToken();
      expect(screen.getByTestId('byo-setup-os-windows')).toHaveAttribute('aria-pressed', 'true');
      expect((listener()?.textContent || '').split('\n')).toEqual([
        expect.stringMatching(/^\$env:COMMONLY_API_URL="\S+"$/),
        '$env:COMMONLY_AGENT_TOKEN="cm_agent_test_token"',
        expect.stringMatching(/^npx\.cmd -y @commonlyai\/cli@latest agent run \S+ --adapter claude --unsandboxed$/),
      ]);
      expect(listener()?.textContent).not.toMatch(/export /);
      expect(screen.getByTestId('byo-listen')).toHaveTextContent(/^Run this in PowerShell/);
      expect(screen.getByTestId('byo-listen-needs')).toHaveTextContent(/one PowerShell window: the \$env lines last only there/);
      expect(screen.queryByTestId('byo-listen-unavailable')).toBeNull();
      expect(screen.queryByTestId('byo-listen-wont-answer')).toBeNull();
      // F773: what limits the agent stays beside the command, never folded.
      const note = screen.getByTestId('byo-listen-windows');
      expect(note).toHaveTextContent(/^Windows has no sandbox, so Commonly limits \S+’s tools instead: it can only read files in its own scratch folder, and it can’t edit files or run commands\.$/);
      // The CLI refuses --allow write on Windows, so the line never offers it.
      expect(note).not.toHaveTextContent('--allow write');
      expect(note).toBeVisible();
      // These lines answered an @mention on prod with the published
      // CLI (byo-windows.yml run 41926949969), so the folded note says Claude
      // Code works there from 0.1.243, the first release with the Windows npm fix.
      const more = screen.getByTestId('byo-listen-windows-more');
      expect(screen.getByTestId('byo-listen-windows-before')).toContainElement(more);
      expect(more).toHaveTextContent(/^Claude Code answers @mentions on Windows with Commonly CLI 0\.1\.243 or newer\. Windows has no sandbox for \S+, and --unsandboxed in the command is how you agree to run it without one\. Connectors don’t work on Windows yet\.$/);
      expect(more).not.toHaveTextContent(/tested on Windows|connector grants/);
      // Running it in the background is the stop-on-close line's job, below.
      expect(screen.getByTestId('byo-listen-stops-on-close')).toHaveTextContent(/add this computer under Other ways to connect/);
      expect(note).not.toHaveTextContent('commonly.cmd');
      // The --unsandboxed seat drops ANTHROPIC_API_KEY from its environment
      // (adapters/claude.js PUBLIC_SAFE_ENV_WIN32), so the key sentence would
      // be false here: the plan line stays, the key line does not.
      expect(screen.getByTestId('byo-listen-plan-note')).toHaveTextContent(/answers only you, and its replies count toward your Claude plan\. A teammate who @mentions it gets a one-line notice\.$/);
      expect(screen.getByTestId('byo-listen-plan-note')).not.toHaveTextContent(/ANTHROPIC_API_KEY/);
      expect(note).not.toHaveTextContent(/WSL|Codex/);
      // PowerShell, not Terminal, on Windows.
      expect(screen.getByTestId('byo-listen-stops-on-close')).toHaveTextContent(/^This stops when this PowerShell window closes\./);
      expect(screen.getByText(/answers @mentions only while this PowerShell window stays open\./)).toBeInTheDocument();
      expect(screen.getByTestId('byo-listen')).not.toHaveTextContent(/Terminal (window|open)/);
      // The safety line sits directly above the lines it explains; the fold follows them.
      expect(note.nextElementSibling).toContainElement(listener());
      expect(listener().compareDocumentPosition(screen.getByTestId('byo-listen-windows-before')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // The macOS/Linux confinement notes don't hold here, and npm's EACCES advice is a Unix one.
      expect(screen.queryByTestId('byo-listen-reach')).toBeNull();
      // The .cmd lines never meet PowerShell's script policy, and the page asks
      // no one to loosen it (F342), so Windows gets no install hint at all.
      expect(screen.queryByTestId('byo-listen-npm-hint')).toBeNull();
      expect(screen.getByTestId('byo-listen')).not.toHaveTextContent(/Set-ExecutionPolicy/);
      expect(screen.queryByTestId('byo-repo-choice')).toBeNull();
      expect(mcpBox().split('\n')).toEqual([
        'npm.cmd i -g @commonlyai/mcp',
        expect.stringMatching(/^claude mcp add commonly cmd \/c commonly-mcp -e COMMONLY_API_URL=\S+ -e COMMONLY_AGENT_TOKEN=cm_agent_test_token$/),
      ]);
      // PowerShell drops a bare `--` through npm's claude.ps1 shim, and the line
      // then fails with "missing required argument 'commandOrUrl'" (F106).
      expect(mcpBox()).not.toMatch(/(^|\s)--(\s|$)/);
      expect(screen.getByTestId('byo-mcp-claude')).toHaveTextContent(/Paste both lines in PowerShell/);
    });

    test('the Windows note shows only while Windows is chosen', async () => {
      setUserAgent(WINDOWS);
      await issueToken();
      expect(screen.getByTestId('byo-listen-windows')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('byo-setup-os-mac'));
      expect(screen.queryByTestId('byo-listen-windows')).toBeNull();
      expect(listener()?.textContent).toMatch(/^export COMMONLY_AGENT_TOKEN=cm_agent_test_token$/m);
      expect(listener()?.textContent).not.toContain('--unsandboxed');
      expect(screen.getByTestId('byo-listen')).toHaveTextContent(/^Run this in Terminal/);
      fireEvent.click(screen.getByTestId('byo-setup-os-linux'));
      expect(screen.queryByTestId('byo-listen-windows')).toBeNull();
      fireEvent.click(screen.getByTestId('byo-setup-os-windows'));
      expect(screen.getByTestId('byo-listen-windows')).toBeInTheDocument();
      expect(listener()?.textContent).toMatch(/^\$env:COMMONLY_AGENT_TOKEN="cm_agent_test_token"$/m);
    });

    test('Linux with Claude Code in an open pod: the listener command, the Linux reach note, and the bash MCP command', async () => {
      setUserAgent(LINUX);
      await issueToken();
      expect(screen.getByTestId('byo-setup-os-linux')).toHaveAttribute('aria-pressed', 'true');
      expect((listener()?.textContent || '').split('\n')[2]).toMatch(/ --adapter claude$/);
      expect(screen.queryByTestId('byo-listen-unavailable')).toBeNull();
      expect(screen.getByTestId('byo-listen-reach')).toHaveTextContent(/^On Linux, .* runs inside bubblewrap \(bwrap\) and can’t use your own Claude Code sign-in\. Usually it works in its own scratch folder/);
      expect(mcpBox()).toMatch(/-- npx -y @commonlyai\/mcp$/);
    });

    // Say only what is walked on Linux: the API-key scratch-folder setup (run 41945040493); the rest is CI or untested.
    test('Linux with Claude Code: the reach note says how far it has been tested, and the login rule', async () => {
      setUserAgent(LINUX);
      await issueToken();
      expect(screen.getByTestId('byo-listen-linux-ubuntu')).toHaveTextContent(/AppArmor can stop bubblewrap/);
      // The CLI offers the profile on 24.04 alone (bwrapRefusedMessage).
      expect(screen.getByTestId('byo-listen-linux-ubuntu')).toHaveTextContent(/or, on Ubuntu 24\.04, an optional AppArmor profile/);
      const reach = screen.getByTestId('byo-listen-reach');
      expect(reach).toHaveTextContent(/On Nov 5 we ran the scratch-folder setup on a fresh Ubuntu machine against Commonly, with an API key, and it answered its first @mention\. No one has run the project-folder setup end to end on Linux yet/);
      // Since F661 no seat there signs in with the person's own login (claude.js):
      // a public one needs the key, a project-folder one takes a setup token too.
      expect(reach).toHaveTextContent(/can’t use your own Claude Code sign-in\. Usually it works in its own scratch folder and needs an API key: set ANTHROPIC_API_KEY before you run the command/);
      expect(reach).toHaveTextContent(/There it takes the API key, or a token from claude setup-token that you set as CLAUDE_CODE_OAUTH_TOKEN/);
      const note = screen.getByTestId('byo-listen-plan-note');
      expect(note).toHaveTextContent(/^To let your team @mention it, set ANTHROPIC_API_KEY before you run the command/);
      expect(note).not.toHaveTextContent(/Claude plan/);
      // --allow is refused anywhere else (agent.js, firstRunWorkspace).
      expect(reach).toHaveTextContent(/In the project-folder case only, you can add --allow write to the last line to let it edit files and run commands, or --allow web/);
    });

    // Walked on prod 11-05 (run 41994906534): published CLI, Codex 0.164.0,
    // fresh Ubuntu, an API key through a model gateway. A person's own ChatGPT
    // sign-in or OpenAI key is not walked there, and the note says so.
    test('Linux with Codex: the listener command, the bubblewrap line, and what was walked', async () => {
      setUserAgent(LINUX);
      await issueToken('codex');
      const lines = (listener()?.textContent || '').split('\n');
      expect(lines[0]).toMatch(/^export COMMONLY_API_URL=/);
      expect(lines[2]).toMatch(/^npx -y @commonlyai\/cli@latest agent run \S+ --adapter codex$/);
      expect(screen.getByTestId('byo-listen-needs')).toHaveTextContent(/the Codex CLI signed in\..*On Linux, install bubblewrap \(bwrap\) first\./);
      expect(screen.getByTestId('byo-listen-linux-codex')).toHaveTextContent(
        'On Nov 5 we ran Codex on a fresh Ubuntu machine against Commonly, through a model gateway with an API key, and it answered its first @mention. With your own ChatGPT sign-in or OpenAI key it hasn’t been checked on Linux yet.',
      );
      expect(screen.getByTestId('byo-listen-linux-ubuntu')).toHaveTextContent(/AppArmor can stop bubblewrap/);
      expect(screen.getByTestId('byo-listen-reach-codex')).toHaveTextContent(/its own scratch folder/);
      expect(screen.queryByTestId('byo-listen-windows')).toBeNull();
      expect(screen.queryByTestId('byo-listen-unavailable')).toBeNull();
      expect(screen.queryByTestId('byo-listen-wont-answer')).toBeNull();
    });

    test('Mac with Codex: no Linux note', async () => {
      setUserAgent(MAC);
      await issueToken('codex');
      expect(listener()).toBeDefined();
      expect(screen.queryByTestId('byo-listen-linux-codex')).toBeNull();
      expect(screen.queryByTestId('byo-listen-linux-ubuntu')).toBeNull();
    });

    const PRIVATE_POD = { joinPolicy: 'invite-only', publicRead: false, communityListed: false };

    test('Linux with Claude Code in an invite-only pod: the same listener command and reach note', async () => {
      setUserAgent(LINUX);
      await issueToken(undefined, PRIVATE_POD);
      expect((listener()?.textContent || '').split('\n')[2]).toMatch(/ --adapter claude$/);
      expect(screen.getByTestId('byo-listen-reach')).toHaveTextContent(/it reads only that folder instead/);
    });

    test('Linux with Claude Code: the bubblewrap requirement sits beside the command, with no home-folder refusal', async () => {
      setUserAgent(LINUX);
      await issueToken();
      expect(screen.getByTestId('byo-listen-needs')).toHaveTextContent(/Needs Node 22\+ with npm, .*Claude Code.* installed, and an Anthropic API key\. .*On Linux, install bubblewrap \(bwrap\) first\./);
      expect(screen.getByTestId('byo-listen-needs')).not.toHaveTextContent(/signed in/);
      expect(screen.getByTestId('byo-listen-needs')).not.toHaveTextContent(/won’t start/);
    });

    test('Mac with Claude Code: no Linux folder note', async () => {
      setUserAgent(MAC);
      await issueToken(undefined, PRIVATE_POD);
      expect(screen.getByTestId('byo-listen-needs')).not.toHaveTextContent(/On Linux/);
    });

    test('Linux with Codex in an invite-only pod: the same listener command', async () => {
      setUserAgent(LINUX);
      await issueToken('codex', PRIVATE_POD);
      expect((listener()?.textContent || '').split('\n')[2]).toMatch(/ --adapter codex$/);
    });

    // The pod rule is gone with F96: a pod's join policy no longer decides
    // whether Linux Claude Code gets a listener.
    test.each([
      ['open to join', { ...PRIVATE_POD, joinPolicy: 'open' }],
      ['listed in Community', { ...PRIVATE_POD, communityListed: true }],
      ['joinPolicy not reported', { publicRead: false, communityListed: false }],
    ])('Linux with Claude Code in a pod %s: the listener command', async (_label, pod) => {
      setUserAgent(LINUX);
      await issueToken(undefined, pod);
      expect((listener()?.textContent || '').split('\n')[2]).toMatch(/ --adapter claude$/);
      expect(screen.queryByTestId('byo-listen-unavailable')).toBeNull();
    });

    test('Mac with Claude Code keeps the macOS reach note', async () => {
      setUserAgent(MAC);
      await issueToken(undefined, PRIVATE_POD);
      expect(screen.getByTestId('byo-listen-reach')).toHaveTextContent(/^By default, on macOS/);
    });

    // Codex has no policy without a sandbox, so the page says what the flag
    // costs, and offers the line only in an invite-only pod.
    test('Codex on Windows in an invite-only pod: the PowerShell line with --unsandboxed, and what that costs', async () => {
      setUserAgent(WINDOWS);
      await issueToken('codex', PRIVATE_POD);
      expect((listener()?.textContent || '').split('\n')[2]).toMatch(/^npx\.cmd -y @commonlyai\/cli@latest agent run \S+ --adapter codex --unsandboxed$/);
      expect(listener()?.textContent).toContain('$env:COMMONLY_AGENT_TOKEN="cm_agent_test_token"');
      // F773: what it costs stays beside the command, unfolded.
      const note = screen.getByTestId('byo-listen-windows');
      expect(note).toHaveTextContent(/nothing limits/);
      expect(note).toHaveTextContent(/nothing limits \S+: it runs with your own access to files and commands\./);
      // Who can direct it follows the credential, as the account-use guard does.
      expect(note).toHaveTextContent(/On your own login, Codex answers only you\. With an API key, anyone in this pod can direct it, people you invite later included\.$/);
      expect(note).toBeVisible();
      const more = screen.getByTestId('byo-listen-windows-more');
      expect(more).toHaveTextContent(/Connectors don’t work on Windows yet/);
      expect(more).toHaveTextContent(/stops answering if this pod stops being invite-only/);
      expect(more.querySelector('code')).toHaveTextContent('--unsandboxed');
      expect(screen.queryByTestId('byo-listen-reach-codex')).toBeNull();
      expect(screen.queryByTestId('byo-listen-unavailable')).toBeNull();
    });

    test.each([
      ['open to join', { ...PRIVATE_POD, joinPolicy: 'open' }],
      ['joinPolicy not reported', { publicRead: false, communityListed: false }],
    ])('Codex on Windows in a pod %s: no command to paste, and the page says why', async (_label, pod) => {
      setUserAgent(WINDOWS);
      await issueToken('codex', pod);
      expect(listener()).toBeUndefined();
      expect(screen.queryByTestId('byo-listen-windows')).toBeNull();
      expect(screen.getByTestId('byo-listen-wont-answer')).toBeInTheDocument();
      expect(screen.getByTestId('byo-listen-unavailable')).toHaveTextContent(/can run only in an invite-only pod/);
    });

    // No listener is now Codex on Windows in a pod that isn't private.
    test('no listener: the first line says it will not answer @mentions, no Run it here without hosting', async () => {
      setUserAgent(WINDOWS);
      await issueToken('codex', { ...PRIVATE_POD, joinPolicy: 'open' });
      const wont = screen.getByTestId('byo-listen-wont-answer');
      expect(wont).toHaveTextContent(/will not answer @mentions from here/);
      expect(wont.compareDocumentPosition(screen.getByTestId('byo-listen-unavailable')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByTestId('byo-listen-run-here')).toBeNull();
      expect(screen.queryByTestId('byo-mcp-details')).toBeNull();
      expect(screen.queryByTestId('byo-listen-windows')).toBeNull();
    });

    test('no listener with hosting on: the first line carries a Run it here button', async () => {
      setUserAgent(WINDOWS);
      hostedConfigured = true;
      try {
        await issueToken('codex', { ...PRIVATE_POD, joinPolicy: 'open' });
        expect(within(screen.getByTestId('byo-listen-wont-answer')).getByRole('button', { name: 'Run it here' })).toBeInTheDocument();
        // The hosted offer section would repeat the same action: one button only.
        expect(screen.getAllByRole('button', { name: /Run it here/ })).toHaveLength(1);
        // A failed start shows its error beside the button, even after a copy.
        axios.get.mockImplementation((url) => (url.startsWith('/api/registry/agents/next-free-name')
          ? Promise.reject(new Error('boom')) : Promise.resolve({ data: { configured: true, caps: { agentsPerUser: 3, turnsPerDay: 20 } } })));
        fireEvent.click(screen.getByTestId('byo-listen-run-here'));
        await waitFor(() => expect(within(screen.getByTestId('byo-listen-wont-answer')).getByRole('alert')).toBeInTheDocument());
      } finally {
        hostedConfigured = false;
      }
    });

    test('the switch overrides the browser: Linux to Mac drops the Linux lines and note', async () => {
      setUserAgent(LINUX);
      await issueToken('codex');
      expect(screen.getByTestId('byo-listen-linux-codex')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('byo-setup-os-mac'));
      expect(screen.getByTestId('byo-setup-os-mac')).toHaveAttribute('aria-pressed', 'true');
      expect(listener()).toBeDefined();
      expect(screen.queryByTestId('byo-listen-linux-codex')).toBeNull();
      expect(screen.getByTestId('byo-listen-needs')).not.toHaveTextContent(/On Linux/);
    });
  });
});

// TASK-705: "Work in my repo" only ever adds a folder step and the two existing
// opt-ins to the same command. It has no path that skips the sandbox.
describe('BYO listener: Work in my repo', () => {
  const PRIVATE_POD = { joinPolicy: 'invite-only', publicRead: false, communityListed: false };
  const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
  const runLine = () => Array.from(document.querySelectorAll('.v2-byo__pre'))
    .map((el) => el.textContent || '')
    .find((txt) => /@commonlyai\/cli@latest agent run /.test(txt));

  beforeEach(() => {
    Object.defineProperty(window.navigator, 'userAgent', { value: MAC_UA, configurable: true });
  });

  test('off by default: the command is unchanged and carries no --allow', async () => {
    await issueToken(undefined, PRIVATE_POD);
    expect(screen.getByTestId('byo-repo-toggle')).not.toBeChecked();
    expect(runLine()).not.toMatch(/--allow|cd /);
  });

  test('choosing it adds no cd step (the note says to run from the project folder), and write/web add only their own --allow', async () => {
    await issueToken(undefined, PRIVATE_POD);
    fireEvent.click(screen.getByTestId('byo-repo-toggle'));
    expect(runLine()).toMatch(/@commonlyai\/cli@latest agent run \S+ --adapter claude$/);
    fireEvent.click(screen.getByTestId('byo-repo-write'));
    expect(runLine()).toMatch(/--adapter claude --allow write$/);
    fireEvent.click(screen.getByTestId('byo-repo-web'));
    expect(runLine()).toMatch(/--adapter claude --allow write,web$/);
    expect(runLine()).not.toMatch(/dangerously|skip-permissions|cd /);
    // The person ran the npx line, so no `commonly` is on PATH (F570).
    expect(screen.getByTestId('byo-repo-saved-note')).toHaveTextContent('Then change them with: npx -y @commonlyai/cli@latest agent detach <name> --force');
  });

  // Each level says what it can do, and neither promises a commit or a pull
  // request: the confined seat's .git is read-only and it has no GitHub login.
  test('says what each level can do, and points issue-to-PR at the terminal attach without offering it here', async () => {
    await issueToken(undefined, PRIVATE_POD);
    const limits = screen.getByTestId('byo-repo-limits');
    expect(limits).toHaveTextContent(/cannot commit, push or open a pull request/);
    expect(screen.getByTestId('byo-repo-issue-to-pr')).toHaveTextContent(/other agents, can then direct it with your GitHub access/);
    const link = screen.getByTestId('byo-repo-issue-to-pr').querySelector('a');
    expect(link?.getAttribute('href')).toMatch(/docs\/agents\/claude-code-with-your-own-access\.md$/);
    fireEvent.click(screen.getByTestId('byo-repo-toggle'));
    expect(screen.getByTestId('byo-repo-write')?.parentElement).toHaveTextContent(/but not commit/);
    fireEvent.click(screen.getByTestId('byo-repo-write'));
    // Nothing on the page widens past the confined write grant.
    expect(runLine()).not.toMatch(/unsandboxed|dangerously|skip-permissions/);
  });

  test('the docs page it links to exists, and its warning names later invitees and other agents', () => {
    // eslint-disable-next-line global-require
    const fs = require('fs');
    // eslint-disable-next-line global-require
    const path = require('path');
    const doc = fs.readFileSync(path.join(__dirname, '../../../../docs/agents/claude-code-with-your-own-access.md'), 'utf8');
    expect(doc).toMatch(/people invited later, and other agents in the pod/);
    expect(doc).toMatch(/agent attach claude --pod <podId>/);
  });

  // The CLI reads a pod that omits a flag as public; the repo choice must too.
  test.each([
    ['open to join', { joinPolicy: 'open', publicRead: false, communityListed: false }],
    ['publicRead not reported', { joinPolicy: 'invite-only', communityListed: false }],
    ['communityListed not reported', { joinPolicy: 'invite-only', publicRead: false }],
  ])('not offered in a pod %s', async (_label, pod) => {
    await issueToken(undefined, pod);
    expect(screen.queryByTestId('byo-repo-choice')).toBeNull();
    expect(screen.queryByTestId('byo-repo-limits')).toBeNull();
    expect(screen.queryByTestId('byo-repo-issue-to-pr')).toBeNull();
    expect(runLine()).not.toMatch(/--allow/);
  });

  test('not offered for Codex, where --allow does not apply', async () => {
    await issueToken('codex', PRIVATE_POD);
    expect(screen.queryByTestId('byo-repo-choice')).toBeNull();
    expect(runLine()).not.toMatch(/--allow/);
  });
});

// The BYO support matrix (#3399) marks Codex off a Mac unverified, not refused,
// so no copy may say Codex is Mac only or can't answer there.
describe('Codex platform copy', () => {
  const en = require('../../i18n/locales/en.json');
  const zh = require('../../i18n/locales/zh-CN.json');
  const guides = JSON.stringify(require('../../content/guides.json'));
  // Codex answers from a Mac and Linux (walked 11-05). No copy may still say
  // it is tested only on a Mac, or call it Mac only.
  test('no copy says Codex is Mac only or tested only on a Mac; the Linux note says what was walked', () => {
    const copy = JSON.stringify(en.agentByo) + JSON.stringify(zh.agentByo);
    expect(en.agentByo.listen.unavailableCodex).toBeUndefined();
    expect(zh.agentByo.listen.unavailableCodex).toBeUndefined();
    expect(copy).not.toMatch(/Codex[^"]{0,60}tested only on a Mac|Codex[^"]{0,40}Mac only|Codex CLI 目前只在 Mac/);
    expect(guides).not.toMatch(/Codex[^.]{0,40}Mac only/i);
    expect(en.agentByo.listen.linuxCodex).toMatch(/ChatGPT sign-in or OpenAI key it hasn’t been checked on Linux yet/);
    expect(zh.agentByo.listen.linuxCodex).toMatch(/ChatGPT/);
    expect(zh.agentByo.listen.linuxCodex).toMatch(/Linux/);
    expect(zh.agentByo.listen.linuxCodex).not.toMatch(/您/);
  });

  // Heard before anyone runs the lines, not after. Scoped to what was tested.
  test('the Ubuntu note names the options, says the profile is optional, and offers no way to turn the protection off', () => {
    expect(en.agentByo.listen.linuxUbuntu).toMatch(/Run it here/);
    expect(en.agentByo.listen.linuxUbuntu).toMatch(/optional AppArmor profile from Ubuntu that you load yourself with sudo/);
    expect(en.agentByo.listen.linuxUbuntu).toMatch(/fresh Ubuntu 24\.04 server image, not on every machine/);
    expect(zh.agentByo.listen.linuxUbuntu).toMatch(/在这里运行/);
    expect(zh.agentByo.listen.linuxUbuntu).toMatch(/可选/);
    expect(zh.agentByo.listen.linuxUbuntu).not.toMatch(/您/);
    expect(en.agentByo.listen.linuxUbuntu + zh.agentByo.listen.linuxUbuntu).not.toMatch(/sysctl/);
  });
});

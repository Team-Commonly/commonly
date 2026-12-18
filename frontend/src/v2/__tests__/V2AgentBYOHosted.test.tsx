// @ts-nocheck
// ADR-023 W2 "Run it here" on the BYO page. The instance reports whether it
// can host; when it can, the page asks where the agent should run with
// nothing preselected (ruled 2026-10-14), and choosing "Run it here" installs
// with runtimeType 'hosted', asks the kernel to provision, and never renders a
// token. When it cannot, the page is exactly the BYO page it was.
import React from 'react';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import { toOtherWays } from '../__testkit__/byoHostedDefault';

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

const pods = [{ _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }];

const mockGet = ({ configured, status }) => {
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    }
    if (url.startsWith('/api/hosted/status')) return Promise.resolve({ data: status || { runtime: {} } });
    if (url === '/api/pods') return Promise.resolve({ data: pods });
    return Promise.resolve({ data: {} });
  });
};

// The hosted mode card is titled "Run it here" too, so the act button is the
// "Run it here" button that is not a mode toggle (no aria-pressed).
const actButton = () => screen.queryAllByRole('button', { name: /^run it here$/i })
  .find((b) => !b.hasAttribute('aria-pressed')) ?? null;
// Run waits for the page's name lookup, in hosted mode too (F749): on a
// connect link the field holds the link's agent until the lookup answers.
const pressRun = async () => {
  await waitFor(() => expect(actButton()).toBeEnabled());
  fireEvent.click(actButton());
};

const renderPage = () => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2AgentBYO />
    </MemoryRouter>
  </AuthContext.Provider>,
);

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

describe('V2AgentBYO — Run it here', () => {
  test('with hosting available a plain visit opens on Run it here, and Other ways shows the cards with nothing picked', async () => {
    // F630 (2026-12-07): two equal choices left people on the first screen, so
    // a plain visit opens on the one act. Until the instance answers, neither
    // the form nor the cards paint.
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    renderPage();
    expect(screen.getByTestId('byo-pending')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('byo-mode-hosted')).not.toBeInTheDocument();
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
    // Nor does either page's title: the head stays blank, so it fills once
    // instead of reading "Bring your own agent" and then changing. A screen
    // reader still gets the page's name, and hears what the page is doing.
    const head = screen.getByRole('heading', { level: 1 });
    expect(head.querySelector('[aria-hidden="true"]')?.textContent?.trim()).toBe('');
    expect(head).toHaveAccessibleName('Bring your own agent');
    expect(screen.getByRole('main')).toHaveAccessibleName('Bring your own agent');
    expect(screen.getByRole('status')).toHaveTextContent('Checking where your agent can run');

    const compact = await screen.findByTestId('byo-hosted-compact');
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Run an agent here' })).toBeInTheDocument();
    await waitFor(() => expect(compact).toHaveTextContent('It joins Workspace as sam-agent.'));
    await waitFor(() => expect(within(compact).getByRole('button', { name: 'Run it here' })).toBeEnabled());
    expect(screen.queryByTestId('byo-mode-byo')).not.toBeInTheDocument();

    // The other ways are one click away, as a plain visit showed them before.
    fireEvent.click(within(compact).getByTestId('byo-other-ways'));
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    expect(screen.getByRole('group', { name: 'Where should it run?' })).toBeInTheDocument();
    expect(screen.getByText('Nothing to install. Live in a few seconds. Beta: 200 turns a day.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('{{');
    expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('byo-mode-unchosen')).toHaveTextContent('Choose where it runs first');
    expect(actButton()).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /get my connect command/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    expect(screen.queryByTestId('byo-mode-unchosen')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /get my connect command/i })).toBeInTheDocument();
  });

  // The pod list loads before availability and enables the act. Until the
  // instance has said whether it can host, the page must not offer an act at
  // all: an enabled "Install + generate token" there chose a runtime for the
  // person (Sprint Review's measurement on #2190).
  // Only a BYO install may be handed back its own unkeyed webhook name. A
  // hosted install given that name would hit "already installed".
  test('asks for a name in the pod only once bring-your-own is chosen', async () => {
    mockGet({ configured: true });
    renderPage();
    await toOtherWays();
    const lookups = () => axios.get.mock.calls.map(([url]) => url)
      .filter((url) => url.startsWith('/api/registry/agents/next-free-name?'));

    fireEvent.click(await screen.findByTestId('byo-mode-hosted'));
    await waitFor(() => expect(lookups().length).toBeGreaterThan(0));
    expect(lookups().some((url) => url.includes('podId='))).toBe(false);

    fireEvent.click(screen.getByTestId('byo-mode-byo'));
    await waitFor(() => expect(lookups().some((url) => url.includes('podId=p1'))).toBe(true));
  });

  test('a plain visit offers no act while it is not yet known whether there is a choice, then falls back to the page as before', async () => {
    // The reads run again once the pod list picks a pod, so an answer goes to
    // every request still out and to any that comes after it.
    const held = { availability: [], machines: [] };
    const answers = {};
    const answer = (key) => (value) => { answers[key] = value; held[key].splice(0).forEach((resolve) => resolve(value)); };
    const answerAvailability = answer('availability');
    const answerMachines = answer('machines');
    const heldRead = (key) => new Promise((resolve) => {
      if (key in answers) resolve(answers[key]);
      else held[key].push(resolve);
    });
    axios.get.mockImplementation((url) => {
      if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
      if (url.startsWith('/api/hosted/availability')) return heldRead('availability');
      if (url === '/api/machines') return heldRead('machines');
      if (url === '/api/pods') return Promise.resolve({ data: pods });
      return Promise.resolve({ data: {} });
    });
    renderPage();

    // The pod list answers first; the pending block holds the place, with no act.
    await waitFor(() => expect(held.availability.length).toBeGreaterThan(0));
    expect(screen.getByTestId('byo-pending')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /get my connect command/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run it here' })).not.toBeInTheDocument();

    // This instance cannot host. Still no act until the machines list answers,
    // because a registered computer would make it a choice.
    await act(async () => { answerAvailability({ data: { configured: false, caps: { agentsPerUser: 0, turnsPerDay: 0 } } }); });
    expect(screen.getByTestId('byo-pending')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 }).querySelector('[aria-hidden="true"]')?.textContent?.trim()).toBe('');
    expect(screen.queryByRole('button', { name: /get my connect command/i })).not.toBeInTheDocument();

    // No computers either: bringing your own runtime is the only path, on the page as before.
    await act(async () => { answerMachines({ data: { machines: [] } }); });
    await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Bring your own agent');
    expect(screen.queryByTestId('byo-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
    expect(screen.queryByTestId('byo-mode-unchosen')).not.toBeInTheDocument();
  });

  test('choosing hosted: install hosted → provision → live screen, no token shown', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    axios.post.mockResolvedValue({ data: { ok: true } });
    renderPage();
    await toOtherWays();

    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    expect(screen.getAllByText(/beta: 200 turns a day/i)).toHaveLength(1);
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();

    await screen.findByTestId('byo-hosted-result');
    const installCall = axios.post.mock.calls.find(([url]) => url === '/api/registry/install');
    expect(installCall[1]).toMatchObject({ agentName: 'sam-agent', podId: 'p1', config: { runtime: { runtimeType: 'hosted' } } });
    expect(axios.post).toHaveBeenCalledWith('/api/hosted/provision', { agentName: 'sam-agent' }, expect.anything());
    expect(axios.post.mock.calls.some(([url]) => /runtime-tokens/.test(url))).toBe(false);
    expect(screen.queryByText(/cm_agent/)).not.toBeInTheDocument();
    expect(screen.getByText(/sam-agent is live in Workspace/i)).toBeInTheDocument();
  });

  // QA 2026-10-16: with "Run it here" chosen at 1440x900, the act's top edge
  // sat at y=882, under the "Add a computer" box, so a stranger saw a selected
  // card and no button. The act now comes straight after the fields it acts on.
  // jsdom has no layout, so this pins the order; the fold itself was checked
  // in a real browser at 1440x900 (see the PR).
  test('the act comes before the "Add a computer" box', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    renderPage();
    await toOtherWays();

    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    const act = actButton();
    const addComputer = await screen.findByTestId('byo-add-computer');
    // eslint-disable-next-line no-bitwise
    expect(act.compareDocumentPosition(addComputer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('a connect-card deep link (?name=) keeps "Bring your own runtime" selected even when hosting is available', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    // Scout's connect_local_agent card lands here with the seat it proposed: the
    // user asked to connect their OWN agent, so hosted must not be preselected.
    window.history.pushState({}, '', '/v2/agents/byo?pod=p1&name=growth-claude');
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter initialEntries={['/v2/agents/byo?pod=p1&name=growth-claude']}>
          <V2AgentBYO />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    // let the availability effect settle, then assert it did not stomp the mode
    await waitFor(() => expect(axios.get.mock.calls.some(([url]) => url.startsWith('/api/hosted/availability'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'false');
    window.history.pushState({}, '', '/');
  });

  // F575: the "Open Bring your own" button under a person's "Connect an agent
  // I already use" links here with ?mode=own. They already said they bring
  // their own, so the page must not ask "Where should it run?" again.
  test('the connect start\'s button (?mode=own) opens on "Bring your own runtime" even when hosting is available', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    window.history.pushState({}, '', '/v2/agents/byo?pod=p1&mode=own');
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter initialEntries={['/v2/agents/byo?pod=p1&mode=own']}>
          <V2AgentBYO />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    await waitFor(() => expect(axios.get.mock.calls.some(([url]) => url.startsWith('/api/hosted/availability'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('byo-mode-byo')).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('byo-mode-unchosen')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /get my connect command/i })).toBeInTheDocument();
    window.history.pushState({}, '', '/');
  });

  // Scout's hosted offer links here with ?mode=hosted: the person asked
  // Commonly to host their agent, so the page opens on "Run it here" and its
  // act is the next click (QA 2026-10-16: the hand-off was text only).
  const renderAt = (url) => {
    window.history.pushState({}, '', url);
    return render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter initialEntries={[url]}>
          <V2AgentBYO />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
  };

  // Walk 4 (2026-10-16): arriving from a "Run it here" button, a stranger read
  // 130 words before reaching it. The link has already chosen hosting, so the
  // page is just the act, where it lands and the limits.
  test('a hosted offer link (?mode=hosted) opens the compact page, one click from live', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    axios.post.mockResolvedValue({ data: { ok: true } });
    renderAt('/v2/agents/byo?pod=p1&mode=hosted');

    const compact = await screen.findByTestId('byo-hosted-compact');
    expect(screen.getByRole('heading', { name: 'Run an agent here' })).toBeInTheDocument();
    await waitFor(() => expect(compact).toHaveTextContent('It joins Workspace as sam-agent.'));
    // The beta cap lives in the page-head (i), not in the body.
    expect(screen.getByText(/Beta: 1 hosted agent per account, 200 turns a day\./)).toBeInTheDocument();
    // None of the full page's choice and setup copy is in the way.
    expect(screen.queryByTestId('byo-mode-hosted')).not.toBeInTheDocument();
    expect(screen.queryByTestId('byo-add-computer')).not.toBeInTheDocument();

    const act = actButton();
    await waitFor(() => expect(act).toBeEnabled());
    fireEvent.click(act);
    await screen.findByTestId('byo-hosted-result');
    const installCall = axios.post.mock.calls.find(([url]) => url === '/api/registry/install');
    expect(installCall[1]).toMatchObject({ agentName: 'sam-agent', podId: 'p1', config: { runtime: { runtimeType: 'hosted' } } });
    window.history.pushState({}, '', '/');
  });

  // Before availability resolves, or when hosting is not configured, the lead
  // must not interpolate caps: the (i) would read "Beta: undefined ...".
  test('the compact hosted lead never shows undefined caps when hosting is not configured', async () => {
    mockGet({ configured: false, status: { runtime: { lastPollAt: 1 } } });
    renderAt('/v2/agents/byo?pod=p1&mode=hosted');

    await screen.findByTestId('byo-hosted-compact');
    expect(screen.queryByText(/undefined/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Beta:/)).not.toBeInTheDocument();
    window.history.pushState({}, '', '/');
  });

  test('"Other ways to connect" opens the full page with Run it here still chosen', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    renderAt('/v2/agents/byo?pod=p1&mode=hosted');

    fireEvent.click(await screen.findByTestId('byo-other-ways'));
    expect(screen.queryByTestId('byo-hosted-compact')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Bring your own agent' })).toBeInTheDocument();
    expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'true');
    window.history.pushState({}, '', '/');
  });

  // Walk 4: typing the agent's handle cost 9.6s. "Go to your pod" hands the
  // composer "@<agent> " through navigation state.
  test('Go to your pod opens the pod with the composer addressed to the new agent', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    axios.post.mockResolvedValue({ data: { provisioned: true, ready: true } });
    let landed;
    const Probe = () => { landed = useLocation(); return null; };
    window.history.pushState({}, '', '/v2/agents/byo?pod=p1&mode=hosted');
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter initialEntries={['/v2/agents/byo?pod=p1&mode=hosted']}>
          <Routes>
            <Route path="/v2/agents/byo" element={<V2AgentBYO />} />
            <Route path="/v2/pods/:podId" element={<Probe />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(actButton()).not.toBeNull());
    const act = actButton();
    await waitFor(() => expect(act).toBeEnabled());
    fireEvent.click(act);
    fireEvent.click(await screen.findByRole('button', { name: /go to your pod/i }));
    expect(landed.pathname).toBe('/v2/pods/p1');
    expect(landed.state).toEqual({ composeDraft: '@sam-agent ' });
    window.history.pushState({}, '', '/');
  });

  test('a hosted offer link offers no act until the instance says it can host', async () => {
    // Availability waits for the instance's answer. The page asks again once
    // it has one (the pod read re-runs), and that request is answered too.
    const waiting = [];
    let answered = null;
    const answerAvailability = (answer) => { answered = answer; waiting.splice(0).forEach((resolve) => resolve(answer)); };
    axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
      if (url.startsWith('/api/hosted/availability')) {
        return answered ? Promise.resolve(answered) : new Promise((resolve) => { waiting.push(resolve); });
      }
      if (url === '/api/pods') return Promise.resolve({ data: pods });
      return Promise.resolve({ data: {} });
    });
    renderAt('/v2/agents/byo?pod=p1&mode=hosted');

    // The compact page shows at once, with the act disabled until the
    // instance answers that it can host.
    expect(await screen.findByTestId('byo-hosted-compact')).toBeInTheDocument();
    expect(actButton()).toBeDisabled();

    await act(async () => { answerAvailability({ data: { configured: true, caps: { agentsPerUser: 1, turnsPerDay: 30 } } }); });
    await waitFor(() => expect(actButton()).toBeEnabled());
    window.history.pushState({}, '', '/');
  });

  test('a hosted offer link on an instance that cannot host is the plain BYO page', async () => {
    mockGet({ configured: false });
    renderAt('/v2/agents/byo?pod=p1&mode=hosted');

    await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
    expect(screen.queryByTestId('byo-mode-hosted')).not.toBeInTheDocument();
    expect(actButton()).not.toBeInTheDocument();
    window.history.pushState({}, '', '/');
  });

  test('a persona hire sends the persona\'s card sentence as the seat description (#1649)', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
    axios.post.mockResolvedValue({ data: { ok: true } });
    // The page reads its deep-link prefill from window.location, not the router.
    window.history.pushState({}, '', '/v2/agents/byo?persona=scout&pod=p1');
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter initialEntries={['/v2/agents/byo?persona=scout&pod=p1']}>
          <V2AgentBYO />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    // A persona link says what to hire, not where it runs.
    expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();
    await screen.findByTestId('byo-hosted-result');
    const installCall = axios.post.mock.calls.find(([url]) => url === '/api/registry/install');
    expect(installCall[1]).toMatchObject({
      displayName: 'Scout',
      description: 'Your first teammate. Answers how things work here, sets up agents, keeps what you decide.',
      config: { persona: 'scout', runtime: { runtimeType: 'hosted' } },
    });
    window.history.pushState({}, '', '/');
  });

  test('flips from starting to listening once the runtime reports a poll', async () => {
    jest.useFakeTimers();
    mockGet({ configured: true, status: { runtime: { lastPollAt: null } } });
    axios.post.mockResolvedValue({ data: { ok: true } });
    renderPage();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();
    await screen.findByTestId('byo-hosted-starting');

    await act(async () => { jest.advanceTimersByTime(4000); });
    expect(screen.getByTestId('byo-hosted-starting')).toBeInTheDocument();

    mockGet({ configured: true, status: { runtime: { lastPollAt: 123 } } });
    await act(async () => { jest.advanceTimersByTime(4000); });
    expect(screen.getByTestId('byo-hosted-running')).toBeInTheDocument();
  });

  // QA walk 3 (2026-10-16): the first status check waited 4s, so the panel
  // said "is live" and "Starting…" together. A provision that answers ready is
  // running at once, with no status call at all.
  test('a provision that answers ready shows running at once, without asking status', async () => {
    mockGet({ configured: true, status: { runtime: {} } });
    axios.post.mockResolvedValue({ data: { provisioned: true, ready: true } });
    renderPage();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();

    expect(await screen.findByTestId('byo-hosted-running')).toBeInTheDocument();
    expect(screen.queryByTestId('byo-hosted-starting')).not.toBeInTheDocument();
    expect(axios.get.mock.calls.some(([url]) => url.startsWith('/api/hosted/status'))).toBe(false);
  });

  test('without ready from provision, status is checked at once, not after the first interval', async () => {
    jest.useFakeTimers();
    mockGet({ configured: true, status: { runtime: { lastPollAt: 123 } } });
    axios.post.mockResolvedValue({ data: { ok: true } });
    renderPage();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();

    // No timer advanced: the first check runs on its own.
    expect(await screen.findByTestId('byo-hosted-running')).toBeInTheDocument();
  });

  // The native engine has no loop to poll: it reports ready once provisioned.
  test('flips to listening when the native engine reports ready, with no poll ever', async () => {
    jest.useFakeTimers();
    mockGet({ configured: true, status: { runtime: { engine: 'native', ready: false } } });
    axios.post.mockResolvedValue({ data: { ok: true } });
    renderPage();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();
    await screen.findByTestId('byo-hosted-starting');

    await act(async () => { jest.advanceTimersByTime(4000); });
    expect(screen.getByTestId('byo-hosted-starting')).toBeInTheDocument();

    mockGet({ configured: true, status: { runtime: { engine: 'native', ready: true } } });
    await act(async () => { jest.advanceTimersByTime(4000); });
    expect(screen.getByTestId('byo-hosted-running')).toBeInTheDocument();
  });

  test('a provision refused for a name Commonly already runs says so in the app\'s words', async () => {
    mockGet({ configured: true });
    axios.post.mockImplementation((url) => {
      if (url === '/api/hosted/provision') {
        return Promise.reject({
          response: { data: { code: 'in_process_agent_no_token', message: 'server text about runtime tokens' } },
        });
      }
      return Promise.resolve({ data: { ok: true } });
    });
    renderPage();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();
    await screen.findByText(/Commonly already runs an agent called .+ Choose a different name\./);
    expect(screen.queryByText(/server text about runtime tokens/)).not.toBeInTheDocument();
    expect(screen.queryByText(/the agent you run yourself/i)).not.toBeInTheDocument();
  });

  test('surfaces the beta cap from the install gate instead of a generic failure', async () => {
    mockGet({ configured: true });
    axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') {
        return Promise.reject({ response: { data: { code: 'hosted_cap_reached', used: 1, cap: 1 } } });
      }
      return Promise.resolve({ data: { ok: true } });
    });
    renderPage();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();
    await screen.findByText(/already have a hosted agent \(beta allows 1\)/i);
    expect(axios.post.mock.calls.some(([url]) => url === '/api/hosted/provision')).toBe(false);
  });

  test('a refusal that holds the slot names the agent that holds it and the next step', async () => {
    mockGet({ configured: true });
    axios.post.mockImplementation((url) => {
      if (url === '/api/registry/install') {
        return Promise.reject({ response: { data: { code: 'hosted_cap_reached', used: 1, cap: 1, holders: [{ agentName: 'maya-agent', instanceId: 'default', podId: 'pod-1' }] } } });
      }
      return Promise.resolve({ data: { ok: true } });
    });
    renderPage();
    await toOtherWays();
    await waitFor(() => expect(screen.getByTestId('byo-mode-hosted')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('byo-mode-hosted'));
    await pressRun();
    await screen.findByText(/maya-agent already holds your hosted agent slot \(beta allows 1\)/i);
    expect(axios.post.mock.calls.some(([url]) => url === '/api/hosted/provision')).toBe(false);
  });

  test('a persona hired as a webhook seat carries the sentence too (#1649)', async () => {
    mockGet({ configured: false });
    axios.post.mockResolvedValue({ data: { token: 'cm_agent_x', agentName: 'planner-1' } });
    window.history.pushState({}, '', '/v2/agents/byo?persona=planner&pod=p1');
    renderPage();
    await waitFor(() => expect(screen.getByText('Workspace (chat)')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /get my connect command/i }));
    await waitFor(() => expect(axios.post.mock.calls.some(([url]) => url === '/api/registry/install')).toBe(true));
    const installCall = axios.post.mock.calls.find(([url]) => url === '/api/registry/install');
    expect(installCall[1]).toMatchObject({
      description: 'Sequences the board. What runs in parallel, what blocks what, who is waiting on whom.',
      config: { persona: 'planner', runtime: { runtimeType: 'webhook' } },
    });
    window.history.pushState({}, '', '/');
  });

  test('without hosting the page is the BYO page: no mode picker, webhook install', async () => {
    mockGet({ configured: false });
    axios.post
      .mockResolvedValueOnce({ data: { ok: true } })
      .mockResolvedValueOnce({ data: { token: 'cm_agent_test_token' } });
    renderPage();
    await waitFor(() => expect(screen.getByText('Workspace (chat)')).toBeInTheDocument());
    expect(screen.queryByTestId('byo-mode-hosted')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /get my connect command/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /get my connect command/i }));
    await screen.findByText(/your connect command for/i);
    expect(axios.post.mock.calls[0][1]).toMatchObject({ config: { runtime: { runtimeType: 'webhook' } } });
  });
});

// The page's load request carries the OS it detected, for the server's
// first-open mark (User.onboarding.byoOpenedOs). Unlike the setup tabs, an
// OS it can't place is reported as 'other', never as a Mac.
describe('V2AgentBYO — detected OS on the availability request', () => {
  const availabilityUrl = () => axios.get.mock.calls
    .map(([url]) => url)
    .find((url) => url.startsWith('/api/hosted/availability'));

  const withPlatform = async (platform, userAgent, touchPoints = 0) => {
    const uaData = Object.getOwnPropertyDescriptor(window.navigator, 'userAgentData');
    const ua = jest.spyOn(window.navigator, 'userAgent', 'get');
    if (userAgent) ua.mockReturnValue(userAgent);
    const touch = Object.getOwnPropertyDescriptor(window.navigator, 'maxTouchPoints');
    Object.defineProperty(window.navigator, 'maxTouchPoints', { value: touchPoints, configurable: true });
    Object.defineProperty(window.navigator, 'userAgentData', {
      value: platform === undefined ? undefined : { platform }, configurable: true,
    });
    try {
      mockGet({ configured: true });
      renderPage();
      await waitFor(() => expect(availabilityUrl()).toBeDefined());
      return availabilityUrl();
    } finally {
      ua.mockRestore();
      if (touch) Object.defineProperty(window.navigator, 'maxTouchPoints', touch);
      else delete window.navigator.maxTouchPoints;
      if (uaData) Object.defineProperty(window.navigator, 'userAgentData', uaData);
      else delete window.navigator.userAgentData;
    }
  };

  test.each([
    ['macOS', undefined, 'mac'],
    ['Windows', undefined, 'windows'],
    ['Linux', undefined, 'linux'],
    ['Android', undefined, 'other'],
    [undefined, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 'other'],
    [undefined, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'mac'],
    [undefined, 'Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/20.0.3', 'other'],
  ])('platform %p / UA %p reports os=%s', async (platform, userAgent, os) => {
    expect(await withPlatform(platform, userAgent)).toBe(`/api/hosted/availability?os=${os}`);
  });

  test('an iPad in desktop mode (Mac UA, touch) reports os=other', async () => {
    expect(await withPlatform(undefined, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5))
      .toBe('/api/hosted/availability?os=other');
  });
});

// F164: an install that an outside-writable grant would narrow is answered 409
// first. "Run it here" must stop there (nothing provisioned) and confirm only on
// "Install anyway".
describe('V2AgentBYO — Run it here with the outsider-grant narrowing warning', () => {
  afterEach(() => window.history.pushState({}, '', '/'));

  test('shows the warning, provisions nothing, and confirms on the second press', async () => {
    mockGet({ configured: true, status: { runtime: { lastPollAt: 1 } } });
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
      return Promise.resolve({ data: { ok: true, ready: true } });
    });
    const url = '/v2/agents/byo?pod=p1&mode=hosted';
    window.history.pushState({}, '', url);
    render(
      <AuthContext.Provider value={authValue}>
        <MemoryRouter initialEntries={[url]}>
          <V2AgentBYO />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await screen.findByTestId('byo-hosted-compact');
    const act = actButton();
    await waitFor(() => expect(act).toBeEnabled());
    fireEvent.click(act);

    expect(await screen.findByTestId('byo-narrowing-pods')).toHaveTextContent('Team HQ');
    expect(axios.post.mock.calls.some(([u]) => u === '/api/hosted/provision')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Install anyway' }));
    await waitFor(() => expect(axios.post.mock.calls.filter(([u]) => u === '/api/registry/install')).toHaveLength(2));
    expect(axios.post.mock.calls.filter(([u]) => u === '/api/registry/install')[1][1])
      .toMatchObject({ podId: 'p1', confirmNarrowing: true, config: { runtime: { runtimeType: 'hosted' } } });
    await waitFor(() => expect(axios.post.mock.calls.some(([u]) => u === '/api/hosted/provision')).toBe(true));
  });
});

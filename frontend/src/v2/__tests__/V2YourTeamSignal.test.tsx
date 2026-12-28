// @ts-nocheck
// Your Team, direction C (YourTeam.dc.html) — ux-lead rulings 66163–66165.
import React from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axios from 'axios';
import i18n, { i18nReady } from '../../i18n';
import V2YourTeamPage from '../components/V2YourTeamPage';
import { AuthContext } from '../../context/AuthContext';

jest.mock('axios', () => {
  const mock = { get: jest.fn(), post: jest.fn(), defaults: { baseURL: '', headers: { common: {} } }, interceptors: { request: { use: jest.fn(), eject: jest.fn() }, response: { use: jest.fn(), eject: jest.fn() } } };
  return { __esModule: true, default: mock, ...mock };
});
const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({ ...jest.requireActual('react-router-dom'), useNavigate: () => mockNavigate }));

const authValue = {
  currentUser: { _id: 'u1', username: 'sam', role: 'user' }, user: { _id: 'u1', username: 'sam', role: 'user' },
  token: 't', loading: false, error: null, isAuthenticated: true, register: jest.fn(), login: jest.fn(), logout: jest.fn(), updateProfile: jest.fn(),
};
const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

const agents = {
  p1: [
    { name: 'wren', instanceId: 'default', displayName: 'Wren', userId: 'wren-user', lastActiveAt: minutesAgo(3), description: 'Connectors. Presses PRs, watches deploys.' },
    { name: 'kai', instanceId: 'default', displayName: 'Kai', userId: 'kai-user', iconUrl: 'https://x/kai.png', lastActiveAt: minutesAgo(2), description: 'Fixes. Small PRs with a test each.' },
    { name: 'sage', instanceId: 'default', displayName: 'Sage', userId: 'sage-user', lastActiveAt: minutesAgo(41), description: null },
    { name: 'hosted-smoke', instanceId: 'default', displayName: 'Hosted Smoke', lastActiveAt: minutesAgo(1), internal: true },
  ],
  p2: [
    { name: 'wren', instanceId: 'default', displayName: 'Wren', userId: 'wren-user', lastActiveAt: minutesAgo(30) },
  ],
};

const renderPage = (over = {}) => {
  const queue = over.queue ?? [{ id: 'd-1', kind: 'decision', title: 'Slack defaults', podId: 'p2', messageId: '900', actorUserId: 'wren-user' }];
  const podList = over.pods ?? [{ _id: 'p1', name: 'Sharpen — pod model, attention routing, hardening' }, { _id: 'p2', name: 'Connectors v2 — channel routing' }];
  const agentRows = over.agents ?? agents;
  axios.get.mockImplementation((url) => {
    if (url === '/api/pods') return Promise.resolve({ data: podList });
    if (url.startsWith('/api/registry/pods/p1/agents')) return Promise.resolve({ data: { agents: over.p1Agents || agentRows.p1 } });
    if (url.startsWith('/api/registry/pods/p2/agents')) return Promise.resolve({ data: { agents: agentRows.p2 } });
    if (url.startsWith('/api/registry/pods/p3/agents')) return Promise.resolve({ data: { agents: agentRows.p3 || [] } });
    // `claimedBy` is the claimer's User id (never a name); `assignee` is a name
    // written by PATCH and is not a claim.
    if (url.startsWith('/api/v1/tasks/p1')) return Promise.resolve({ data: { tasks: [{ taskId: 'TASK-131', status: 'claimed', claimedBy: 'kai-user' }, { taskId: 'TASK-140', status: 'claimed', claimedBy: null, assignee: 'sage' }] } });
    if (url.startsWith('/api/v1/tasks/p2')) return Promise.resolve({ data: { tasks: [{ status: 'claimed', claimedBy: 'wren-user' }, { taskId: 'TASK-999', status: 'claimed', claimedBy: 'nobody-on-the-page' }] } });
    if (url.startsWith('/api/activity/decision-queue')) return Promise.resolve({ data: { items: queue } });
    return Promise.resolve({ data: {} });
  });
  return render(
    <AuthContext.Provider value={over.auth ?? authValue}>
      <MemoryRouter><V2YourTeamPage /></MemoryRouter>
    </AuthContext.Provider>,
  );
};
const cardOf = (name) => screen.getByText(name).closest('[data-testid="team-card"]');

afterEach(() => { jest.clearAllMocks(); window.localStorage.clear(); });

describe('Your Team (direction C)', () => {
  test('entitled Hire opens the hosted v2 setup', async () => {
    renderPage({ auth: { ...authValue, currentUser: { ...authValue.currentUser, role: 'admin' }, user: { ...authValue.user, role: 'admin' } } });
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Hire an agent' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents/byo?mode=hosted');
  });

  test('a revoked BYO card shows the reason and one Reconnect action', async () => {
    renderPage({ p1Agents: [{
      name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user',
      installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state: 'revoked', lastSeenAt: null },
    }] });
    await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
    const card = cardOf('Local');
    expect(card).toHaveTextContent('Disconnected: key revoked');
    expect(card).toHaveClass('v2-team-card--idle');
    expect(card.querySelector('.v2-team-card__status--working')).toBeNull();
    expect(within(card).queryByRole('button', { name: /Talk to/ })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Reconnect' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents/byo?pod=p1&name=local&instanceId=default&reconnect=1');
  });

  test('a never-connected agent is offered the normal Talk path, not Reconnect', async () => {
    renderPage({ p1Agents: [{
      name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user',
      installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state: 'never', lastSeenAt: null },
    }] });
    await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
    expect(cardOf('Local')).toHaveTextContent('Not connected yet');
    expect(within(cardOf('Local')).queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(within(cardOf('Local')).getByRole('button', { name: 'Talk to Local one-to-one' })).toBeInTheDocument();
  });

  test('from a Windows browser, the card\'s run command is the line PowerShell runs (F342)', async () => {
    const realUserAgent = window.navigator.userAgent;
    Object.defineProperty(window.navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', configurable: true });
    try {
      renderPage({ p1Agents: [
        { name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null },
          fixCommand: 'commonly agent run local' },
      ] });
      await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
      expect(within(cardOf('Local')).getByTestId('team-card-fix-command')).toHaveTextContent('commonly.cmd agent run local');
      // Connect still shows: it keys off the server's command, not the rewritten line.
      expect(within(cardOf('Local')).getByTestId('team-card-connect')).toBeInTheDocument();
    } finally {
      Object.defineProperty(window.navigator, 'userAgent', { value: realUserAgent, configurable: true });
    }
  });

  test('the server\'s npx run line keeps Connect, and a Windows browser gets npx.cmd (F582)', async () => {
    const realUserAgent = window.navigator.userAgent;
    Object.defineProperty(window.navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', configurable: true });
    try {
      renderPage({ p1Agents: [
        { name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user', installedBy: 'u1',
          runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null },
          fixCommand: 'npx -y @commonlyai/cli@latest agent run local' },
      ] });
      await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
      expect(within(cardOf('Local')).getByTestId('team-card-fix-command')).toHaveTextContent('npx.cmd -y @commonlyai/cli@latest agent run local');
      expect(within(cardOf('Local')).getByTestId('team-card-connect')).toBeInTheDocument();
    } finally {
      Object.defineProperty(window.navigator, 'userAgent', { value: realUserAgent, configurable: true });
    }
  });

  test('a never-connected card shows the run command when the server sends one, and not otherwise', async () => {
    renderPage({ p1Agents: [
      { name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user', installedBy: 'u1',
        runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null },
        fixCommand: 'commonly agent run local' },
      { name: 'mate', instanceId: 'default', displayName: 'Mate', userId: 'mate-user', installedBy: 'u2',
        runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null } },
    ] });
    await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
    expect(within(cardOf('Local')).getByTestId('team-card-fix-command')).toHaveTextContent('commonly agent run local');
    expect(within(cardOf('Mate')).queryByTestId('team-card-fix-command')).toBeNull();
  });

  test('with its key on no computer, a never-connected card shows only Connect, not a command that can\'t start it', async () => {
    renderPage({ p1Agents: [
      { name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user', installedBy: 'u1', podId: 'p1',
        runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null },
        fixCommand: 'npx -y @commonlyai/cli@latest agent run local', noSavedKey: true, connectPodId: 'shared-pod' },
    ] });
    await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
    expect(within(cardOf('Local')).queryByTestId('team-card-fix-command')).toBeNull();
    fireEvent.click(within(cardOf('Local')).getByTestId('team-card-connect'));
    // The row can come from a DM, where Connect can't work: open the pod the server named.
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents/byo?pod=shared-pod&name=local&instanceId=default&reconnect=1');
  });

  test('a never-connected card links to the page that hands out its key, keeping the agent\'s name', async () => {
    renderPage({ p1Agents: [
      { name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user', installedBy: 'u1', podId: 'p1',
        runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null },
        fixCommand: 'commonly agent run local' },
      { name: 'bound', instanceId: 'default', displayName: 'Bound', userId: 'bound-user', installedBy: 'u1', podId: 'p1',
        runtime: { runtimeType: 'wrapper' }, connection: { state: 'never', lastSeenAt: null },
        fixCommand: 'commonly agent run bound' },
      { name: 'hook', instanceId: 'default', displayName: 'Hook', userId: 'hook-user', installedBy: 'u1', podId: 'p1',
        runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null },
        fixCommand: 'Start your webhook service.' },
    ] });
    await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
    // A wrapper's Reconnect refuses an agent never bound to a computer, and a webhook has no command.
    expect(within(cardOf('Bound')).queryByTestId('team-card-connect')).toBeNull();
    expect(within(cardOf('Hook')).queryByTestId('team-card-connect')).toBeNull();
    fireEvent.click(within(cardOf('Local')).getByTestId('team-card-connect'));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents/byo?pod=p1&name=local&instanceId=default&reconnect=1');
  });

  test('a second instance gets Connect for itself, not a sibling (F306)', async () => {
    renderPage({ p1Agents: [
      { name: 'local', instanceId: 'nova', displayName: 'Nova', userId: 'nova-user', installedBy: 'u1', podId: 'p1',
        runtime: { runtimeType: 'webhook' }, connection: { state: 'never', lastSeenAt: null },
        fixCommand: 'commonly agent run local --instance-id nova' },
    ] });
    await waitFor(() => expect(screen.getByText('Nova')).toBeInTheDocument());
    expect(within(cardOf('Nova')).getByTestId('team-card-fix-command')).toHaveTextContent('commonly agent run local --instance-id nova');
    fireEvent.click(within(cardOf('Nova')).getByTestId('team-card-connect'));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents/byo?pod=p1&name=local&instanceId=nova&reconnect=1');
  });

  test('a stale BYO listener shows elapsed minutes and Reconnect', async () => {
    renderPage({ p1Agents: [{
      name: 'local', instanceId: 'default', displayName: 'Local', userId: 'local-user',
      installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state: 'stale', lastSeenAt: minutesAgo(8) },
    }] });
    await waitFor(() => expect(screen.getByText('Local')).toBeInTheDocument());
    expect(cardOf('Local')).toHaveTextContent('Not seen in 8 min');
    expect(within(cardOf('Local')).getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
  });
  test('head: display title, one mono meta line with agents · working · needs you, Bring your own bordered + Hire an agent ink', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Your team');
    // 3 visible agents (internal excluded); Kai working (2m); Wren needs you.
    expect(screen.getByText('3 agents · 1 working · 1 needs you')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bring your own' })).toHaveClass('v2-team__byo');
    expect(screen.getByRole('button', { name: 'Hire an agent' })).toHaveClass('v2-team__hire');
    expect(screen.queryByRole('button', { name: 'Add a computer' })).toBeNull();
  });

  test('an agent that dropped off with an ask waiting keeps the ring and Answer, so the head count can be acted on', async () => {
    renderPage({ p1Agents: [{
      name: 'wren', instanceId: 'default', displayName: 'Wren', userId: 'wren-user',
      installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state: 'stale', lastSeenAt: minutesAgo(420) },
    }] });
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    const card = cardOf('Wren');
    expect(screen.getByText(/1 needs you/)).toBeInTheDocument();
    expect(card).toHaveClass('v2-team-card--needsYou');
    // The ask stays readable, and the connection is a separate, unaccented line.
    expect(card.querySelector('.v2-team-card__status--needsYou')).toHaveTextContent('● needs you · Slack defaults');
    const offline = within(card).getByTestId('team-card-offline');
    expect(offline).toHaveClass('v2-team-card__status');
    expect(offline).not.toHaveClass('v2-team-card__status--needsYou');
    expect(offline.textContent).not.toBe('');
    const answer = within(card).getByRole('button', { name: 'Answer' });
    const reconnect = within(card).getByRole('button', { name: 'Reconnect' });
    // One filled button on a card: the ask comes first, and Reconnect steps back.
    expect(answer).toHaveClass('v2p-b-p');
    expect(reconnect).toHaveClass('v2p-b-s');
    expect(reconnect).not.toHaveClass('v2p-b-p');
    expect(answer.compareDocumentPosition(reconnect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test.each([['stale'], ['revoked']])('a %s agent with nothing to ask stays idle, and Reconnect stays bordered', async (state) => {
    renderPage({ queue: [], p1Agents: [{
      name: 'wren', instanceId: 'default', displayName: 'Wren', userId: 'wren-user',
      installedBy: 'u1', runtime: { runtimeType: 'webhook' },
      connection: { state, lastSeenAt: minutesAgo(420) },
    }] });
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    const card = cardOf('Wren');
    expect(card).toHaveClass('v2-team-card--idle');
    expect(within(card).queryByRole('button', { name: 'Answer' })).toBeNull();
    expect(within(card).queryByTestId('team-card-offline')).toBeNull();
    // Ink on a team card is for an ask, so a run of dropped seats doesn't outweigh one.
    const reconnect = within(card).getByRole('button', { name: 'Reconnect' });
    expect(reconnect).toHaveClass('v2p-b-s');
    expect(reconnect).not.toHaveClass('v2p-b-p');
  });

  test('the agent waiting on you: ring, cobalt mark, `● needs you · <ask>`, Answer ink + Talk bordered — keyed on actorUserId, not a name', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    const card = cardOf('Wren');
    expect(card).toHaveAttribute('data-state', 'needsYou');
    expect(card).toHaveClass('v2-team-card--needsYou');
    expect(card.querySelector('.v2-team-card__mark--needsYou')).not.toBeNull();
    expect(card.querySelector('.v2-team-card__status')).toHaveTextContent('● needs you · Slack defaults');
    expect(within(card).getByRole('button', { name: 'Answer' })).toHaveClass('v2-team-card__answer');
    expect(within(card).getByRole('button', { name: 'Talk to Wren one-to-one' })).toHaveClass('v2-team-card__talk');
    fireEvent.click(within(card).getByRole('button', { name: 'Answer' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/pods/p2#message-900');
    // Wren sits in two pods → two chips, lowercase mono.
    expect(card.querySelectorAll('.v2-team-card__pod')).toHaveLength(2);
    expect(card.querySelector('.v2-team-card__pods')).toHaveTextContent('sharpen');
  });

  test('working: ink mark and `● working · TASK-nnn` from the claimed task; no Answer', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Kai')).toBeInTheDocument());
    const card = cardOf('Kai');
    expect(card).toHaveAttribute('data-state', 'working');
    expect(card.querySelector('.v2-team-card__mark--working')).not.toBeNull();
    expect(card.querySelector('.v2-team-card__status')).toHaveTextContent('● working · TASK-131');
    expect(within(card).queryByRole('button', { name: 'Answer' })).toBeNull();
    expect(card.querySelector('.v2-team-card__desc')).toHaveTextContent('Fixes. Small PRs with a test each.');
  });

  test('hides template descriptions and folds extra pods into a +N chip', async () => {
    renderPage({
      pods: [
        { _id: 'p1', name: 'Sharpen — pod model, attention routing, hardening' },
        { _id: 'p2', name: 'Connectors v2 — channel routing' },
        { _id: 'p3', name: 'Growth — signup traces' },
      ],
      agents: {
        ...agents,
        p1: [...agents.p1, {
          name: 'template-agent', instanceId: 'default', displayName: 'Template', userId: 'template-user',
          lastActiveAt: minutesAgo(4), description: 'Your friendly AI assistant powered by Claude…',
        }],
        p3: [{ name: 'wren', instanceId: 'default', displayName: 'Wren', userId: 'wren-user', lastActiveAt: minutesAgo(30) }],
      },
    });
    await waitFor(() => expect(screen.getByText('Template')).toBeInTheDocument());

    expect(cardOf('Template').querySelector('.v2-team-card__desc')).toBeNull();
    const wren = cardOf('Wren');
    expect(wren.querySelectorAll('.v2-team-card__pod')).toHaveLength(3);
    expect(wren.querySelector('.v2-team-card__pod--more')).toHaveTextContent('+1');
    expect(wren.querySelector('.v2-team-card__pod--more')).toHaveAttribute('aria-label', '1 more pods');
  });

  test('idle: divider mark, muted `idle · 41m`, and NO description line when the listing has none — never a quote', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Sage')).toBeInTheDocument());
    const card = cardOf('Sage');
    expect(card).toHaveAttribute('data-state', 'idle');
    expect(card.querySelector('.v2-team-card__mark--idle')).not.toBeNull();
    expect(card.querySelector('.v2-team-card__status')).toHaveTextContent('idle · 41m');
    expect(card.querySelector('.v2-team-card__status')).not.toHaveTextContent('●');
    expect(card.querySelector('.v2-team-card__desc')).toBeNull();
    expect(card.textContent).not.toMatch(/[“”]/);
  });

  test('a refused Talk reads from the code, so it follows the app language', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Kai')).toBeInTheDocument());
    axios.post.mockRejectedValue({ response: { status: 403, data: { code: 'hosted_no_shared_owner', message: 'server text' } } });
    fireEvent.click(within(cardOf('Kai')).getByRole('button', { name: 'Talk to Kai one-to-one' }));
    expect(await screen.findByText(/Join a pod where someone hosts it to talk to it\./)).toBeInTheDocument();
    expect(screen.queryByText('server text')).not.toBeInTheDocument();
  });

  test("the needs-you line doesn't repeat the name on the card", async () => {
    renderPage({ queue: [{ id: 'm-1', kind: 'mention', title: 'Wren mentioned you', actorName: 'Wren', podId: 'p2', messageId: '900', actorUserId: 'wren-user' }] });
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    expect(cardOf('Wren').querySelector('.v2-team-card__status--needsYou')).toHaveTextContent('● needs you · mentioned you');
  });

  test('the mention line follows the app language', async () => {
    await i18nReady;
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      renderPage({ queue: [{ id: 'm-1', kind: 'mention', title: 'Wren mentioned you', actorName: 'Wren', podId: 'p2', messageId: '900', actorUserId: 'wren-user' }] });
      await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
      expect(cardOf('Wren').querySelector('.v2-team-card__status--needsYou')).toHaveTextContent('提及了你');
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  test.each([['blocked', 'Wren is blocked'], ['approval', 'Wren requests approval']])('a %s title keeps its subject', async (kind, title) => {
    renderPage({ queue: [{ id: 'k-1', kind, title, actorName: 'Wren', podId: 'p2', messageId: '900', actorUserId: 'wren-user' }] });
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    expect(cardOf('Wren').querySelector('.v2-team-card__status--needsYou')).toHaveTextContent(`● needs you · ${title}`);
  });

  // F704: a server-written title renders from its key; the stored English is the fallback.
  test('a keyed title renders from its key', async () => {
    renderPage({ queue: [{
      id: 'k-2', kind: 'blocked', title: 'stored English', i18n: { title: { key: 'blocked', params: { name: 'Wren' } } },
      actorName: 'Wren', podId: 'p2', messageId: '900', actorUserId: 'wren-user',
    }] });
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    expect(cardOf('Wren').querySelector('.v2-team-card__status--needsYou')).toHaveTextContent('● needs you · Wren is blocked');
  });

  test('without a matching actorUserId nobody needs you, even if a name would match', async () => {
    renderPage({ queue: [{ id: 'm-1', kind: 'mention', title: 'Wren mentioned you', actorName: 'Wren', podId: 'p1' }] });
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    // Wren holds a claim without a task id: working, `working · <pod>`; Sage is only
    // ASSIGNED (never claimed) and stays idle — assignment is not work.
    expect(cardOf('Wren')).toHaveAttribute('data-state', 'working');
    expect(cardOf('Wren').querySelector('.v2-team-card__status')).toHaveTextContent('working · Connectors v2');
    expect(cardOf('Sage')).toHaveAttribute('data-state', 'idle');
    expect(screen.getByText('3 agents · 2 working · 0 needs you')).toBeInTheDocument();
  });

  test('cards order needs-you → working → idle; the Your-own-agent card closes the grid and points at the setup page', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    const names = screen.getAllByTestId('team-card').map((c) => c.querySelector('.v2-team-card__name').textContent);
    expect(names).toEqual(['Wren', 'Kai', 'Sage']);
    // Chips carry the pod's short name, never the subtitle after the em-dash.
    expect(cardOf('Kai').querySelector('.v2-team-card__pods')).toHaveTextContent('sharpen');
    expect(cardOf('Kai').textContent).not.toMatch(/pod model, attention/);
    const own = screen.getByTestId('team-own-card');
    // The card once showed a bare `npx @commonlyai/cli agent attach claude`,
    // which exits 1 on a clean machine (it needs --pod and --name). It points at
    // the walked setup page instead and carries no command of its own.
    expect(own.textContent).not.toMatch(/agent attach|npx |commonly agent/);
    expect(own.querySelector('code, pre')).toBeNull();
    fireEvent.click(within(own).getByRole('button', { name: 'Set it up' }));
    expect(mockNavigate).toHaveBeenCalledWith('/v2/agents/byo');
  });

  test('claims match on the User id only — a name never matches, and a claim by someone off the page lights no card', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Kai')).toBeInTheDocument());
    expect(cardOf('Kai').querySelector('.v2-team-card__status')).toHaveTextContent('working · TASK-131');
    expect(cardOf('Sage')).toHaveAttribute('data-state', 'idle');
    expect(screen.queryByText(/TASK-999/)).toBeNull();
  });

  test('cards preserve uploaded avatars and generate Big Smile faces for other agents', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Kai')).toBeInTheDocument());
    const mark = cardOf('Kai').querySelector('.v2-team-card__mark');
    expect(mark.querySelector('img')).toHaveAttribute('src', 'https://x/kai.png');
    expect(cardOf('Wren').querySelector('.v2-team-card__mark img')).toHaveAttribute('src', expect.stringMatching(/^data:image\/svg\+xml/));
  });

  test('internal seats stay behind the mono disclosure and out of the counts', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Wren')).toBeInTheDocument());
    expect(screen.queryByText('Hosted Smoke')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('team-internal-toggle'));
    expect(screen.getByText('Hosted Smoke')).toBeInTheDocument();
  });

  test('Talk opens the agent-room endpoint directly; Hire an agent opens the invite line while not entitled', async () => {
    axios.post.mockResolvedValue({ data: { room: { _id: 'room-kai' } } });
    window.localStorage.setItem('token', 'jwt');
    renderPage();
    await waitFor(() => expect(screen.getByText('Kai')).toBeInTheDocument());
    fireEvent.click(within(cardOf('Kai')).getByRole('button', { name: 'Talk to Kai one-to-one' }));
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/agents/runtime/room', { agentName: 'kai', instanceId: 'default', podId: 'p1' }, { headers: { Authorization: 'Bearer jwt' } }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/v2/pods/room-kai'));
    expect(screen.getByText('Hiring an agent from the catalog needs an invitation code during beta. Bringing your own agent doesn’t need one.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hire an agent' }));
    expect(screen.getByPlaceholderText('Invitation code')).toBeInTheDocument();
  });
});

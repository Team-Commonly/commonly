// @ts-nocheck
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentRuntimeBody, { V2AgentConnectorsRow, describeRuntime } from '../components/V2AgentRuntimeGrants';
import { AuthContext } from '../../context/AuthContext';
import { daemonSetupCommand, daemonSetupCommandFor } from '../utils/daemonSetupCommand';

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(), post: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: { request: { use: jest.fn(), eject: jest.fn() }, response: { use: jest.fn(), eject: jest.fn() } },
  };
  return { __esModule: true, default: mock, ...mock };
});
const axios = jest.requireMock('axios').default;
const saveRuntime = jest.fn();
const authValue = {
  currentUser: { _id: 'owner', username: 'owner' }, user: { _id: 'owner', username: 'owner' }, token: 'user-jwt',
  loading: false, error: null, isAuthenticated: true,
  register: jest.fn(), login: jest.fn(), logout: jest.fn(), updateProfile: jest.fn(),
};
const response = {
  grants: [{
    grantId: 'grant-1', connector: 'linear', tools: ['linear.list_issues'], podName: 'Work',
    grantedBy: 'Owner', createdAt: '2026-10-01T00:00:00Z', expiresAt: '2099-11-01T00:00:00Z',
    revokedAt: null, canRevoke: true,
  }],
};

// The settings page renders the two halves apart: the Connectors row in the
// Identity & access list, the runtime body inside How it runs.
// managed: true is only what prod sends when the agent is bound to a computer
// (manage-settings: runtimeManaged = Boolean(botMetadata.machineId)), so the
// default placement below is bound too.
const renderSection = (runtime = { runtimeType: 'wrapper', adapter: 'claude', model: 'sonnet' }) => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <div className="list"><V2AgentConnectorsRow name="nib" instanceId="default" /></div>
      <V2AgentRuntimeBody name="nib" instanceId="default" runtime={{ managed: true, inventory: ['claude', 'codex'].map((harness) => ({ harness, installed: true, version: '1', models: null, efforts: ['low', 'medium', 'high', 'xhigh'] })), ...runtime }} onSaveRuntime={saveRuntime} />
    </MemoryRouter>
  </AuthContext.Provider>,
);
// The grants list sits behind the Connectors row's toggle.
const openGrants = () => fireEvent.click(screen.getByRole('button', { name: 'Connector grants' }));
const grantsRegion = () => screen.getByRole('region', { name: 'Connector grants' });

beforeEach(() => {
  jest.clearAllMocks();
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, activeMachines: [] }
    : response }));
  axios.post.mockResolvedValue({ data: { revoked: 1 } });
  saveRuntime.mockResolvedValue(undefined);
});

test('runtime labels only recognize walked adapters and distinguish daemon from a single CLI', () => {
  expect(describeRuntime({ runtimeType: 'wrapper', adapter: 'claude' })).toEqual({ mode: 'daemon', adapter: 'Claude Code' });
  expect(describeRuntime({ runtimeType: 'wrapper', adapter: 'claude', managed: false }))
    .toEqual({ mode: 'cli', adapter: 'Claude Code' });
  expect(describeRuntime({ runtimeType: 'webhook', host: 'byo', adapter: 'dsh' })).toEqual({ mode: 'cli', adapter: 'DeepSeek Harness' });
  expect(describeRuntime({ runtimeType: 'wrapper', adapter: 'unwalked' })).toEqual({ mode: 'daemon', adapter: null });
  expect(describeRuntime({ runtimeType: 'hosted' })).toEqual({ mode: 'hosted', adapter: null });
  expect(describeRuntime({ runtimeType: 'native', host: 'cloud' })).toEqual({ mode: 'native', adapter: null });
  expect(describeRuntime({ runtimeType: 'webhook', host: 'byo' })).toEqual({ mode: 'unknown', adapter: null });
});

test('shows the native engine for a native agent', async () => {
  renderSection({ runtimeType: 'native' });
  expect(await screen.findByText('read only · runs on commonly')).toBeInTheDocument();
  expect(screen.queryByText('Hosted')).not.toBeInTheDocument();
});

test('revoked Runtime row offers an active computer and moves in one request', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true,
      activeMachines: [{ machineId: 'new', name: 'New Mac' }] } : response }));
  renderSection();
  expect(await screen.findByText('This computer’s key was revoked. Choose another computer to run this agent.')).toBeInTheDocument();
  expect(screen.getByLabelText('Run on')).toHaveValue('new');
  fireEvent.click(screen.getByRole('button', { name: 'Move agent' }));
  await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/agent-binding/move',
    { agentName: 'nib', instanceId: 'default', machineId: 'new', fromMachineId: 'old' }, expect.anything()));
  expect(axios.post).toHaveBeenCalledTimes(1);
});

// F641: a key revoked with a reason tells the person what to do. The line sits
// in the panel body, never inside <summary>. It names that computer's OWN setup
// line, shown right below from the placement record (its OS, its sandbox
// choice), never a link to the generic add-a-computer page: that page builds the
// line from the browser's OS with default options, so on Windows it would add
// --unsandboxed for an owner who opted out (review of #4356).
const revokedWithLiveComputer = (host) => axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
  ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, boundMachineRevokedReason: 'cli_duplicate_daemons',
    boundMachineHost: host, activeMachines: [{ machineId: 'new', name: 'New Mac' }] } : response }));

test('a computer revoked because of a CLI bug shows its own setup line below, with no generic link', async () => {
  revokedWithLiveComputer({ platform: 'darwin', unsandboxedOptIn: false });
  renderSection();
  const line = await screen.findByTestId('agent-machine-revoked-reason');
  expect(line).toHaveTextContent('This computer was disconnected because of a bug in our CLI. Run the computer setup command below on it again to get the fixed version.');
  expect(line).toHaveTextContent('Setup adds it as a new computer, and this agent stays on the old one until you move it: then choose the new computer under Run on and select Move agent.');
  expect(within(screen.getByTestId('agent-machine-placement')).queryByRole('link')).not.toBeInTheDocument();
  expect(line.closest('summary')).toBeNull();
  expect(screen.getByTestId('agent-machine-revoked-setup').querySelector('code').textContent).toBe(daemonSetupCommandFor('unix'));
  // The move step stays on offer beside it.
  expect(screen.getByLabelText('Run on')).toBeInTheDocument();
  expect(screen.getByTestId('agent-machine-placement').querySelector('summary'))
    .toHaveTextContent('This computer’s key was revoked. Choose another computer to run this agent.');
});

test('a revoked Windows computer that opted out never gets --unsandboxed, even from a Windows browser', async () => {
  const platform = jest.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
  try {
    revokedWithLiveComputer({ platform: 'win32', unsandboxedOptIn: false });
    renderSection();
    const setup = await screen.findByTestId('agent-machine-revoked-setup');
    expect(setup.querySelector('code').textContent).toBe(daemonSetupCommandFor('windows', undefined, { unsandboxed: false }));
    expect(screen.getByTestId('agent-machine-placement')).not.toHaveTextContent('--unsandboxed');
  } finally {
    platform.mockRestore();
  }
});

test('the revoked computer\'s OS follows the record, not the browser', async () => {
  // A Mac browser, a Windows computer: the Windows line.
  revokedWithLiveComputer({ platform: 'win32', unsandboxedOptIn: true });
  const { unmount } = renderSection();
  const win = await screen.findByTestId('agent-machine-revoked-setup');
  expect(win.querySelector('code').textContent).toBe(daemonSetupCommandFor('windows'));
  unmount();

  // A Windows browser, a Mac computer: the Unix line.
  const platform = jest.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
  try {
    revokedWithLiveComputer({ platform: 'darwin', unsandboxedOptIn: null });
    renderSection();
    const mac = await screen.findByTestId('agent-machine-revoked-setup');
    expect(mac.querySelector('code').textContent).toBe(daemonSetupCommandFor('unix'));
  } finally {
    platform.mockRestore();
  }
});

test('with no computer left, the reason points at the setup command the panel already shows', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, boundMachineRevokedReason: 'cli_duplicate_daemons',
      activeMachines: [] } : response }));
  renderSection();
  const line = await screen.findByTestId('agent-machine-revoked-reason');
  expect(line).toHaveTextContent('This computer was disconnected because of a bug in our CLI. Run the computer setup command below on it again to get the fixed version.');
  expect(line).toHaveTextContent('Setup adds it as a new computer, and this agent stays on the old one until you move it: then choose the new computer under Run on and select Move agent.');
  expect(within(line).queryByRole('link')).not.toBeInTheDocument();
  expect(screen.getByTestId('agent-machine-placement')).toHaveTextContent(daemonSetupCommandFor('unix'));
});

test('with no computer left, the line below is the revoked computer\'s own, keeping its opt-in', async () => {
  const placement = (host) => axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, boundMachineRevokedReason: 'cli_duplicate_daemons',
      boundMachineHost: host, activeMachines: [] } : response }));
  placement({ platform: 'win32', unsandboxedOptIn: true });
  const { unmount } = renderSection();
  const opted = await screen.findByTestId('agent-machine-revoked-setup');
  expect(opted.querySelector('code')).toHaveTextContent(daemonSetupCommandFor('windows'));
  expect(opted).toHaveTextContent('--unsandboxed keeps this computer’s choice to run without a sandbox: agents act with your own access to files and commands, and get no connector grants.');
  unmount();

  placement({ platform: 'win32', unsandboxedOptIn: false });
  renderSection();
  const plain = await screen.findByTestId('agent-machine-revoked-setup');
  expect(plain.querySelector('code').textContent).toBe(daemonSetupCommandFor('windows', undefined, { unsandboxed: false }));
  expect(plain).not.toHaveTextContent('--unsandboxed');
});

test('with no computer left and an unknown sandbox choice, the line has no flag and says how to keep one', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, boundMachineRevokedReason: 'cli_duplicate_daemons',
      boundMachineHost: { platform: 'win32', unsandboxedOptIn: null }, activeMachines: [] } : response }));
  renderSection();
  const line = await screen.findByTestId('agent-machine-revoked-setup');
  expect(line.querySelector('code').textContent).toBe(daemonSetupCommandFor('windows', undefined, { unsandboxed: false }));
  expect(line).toHaveTextContent('If this computer ran agents without a sandbox, add --unsandboxed to keep that: agents then act with your own access to files and commands, and get no connector grants.');
});

// F641: the owner runs the shown line in a terminal with settings still open.
// Coming back to the page reads placement again, so the computer it just set up
// joins the Run on picker without reopening settings.
test.each([
  ['the page becomes visible again', () => fireEvent(document, new Event('visibilitychange'))],
  ['the window regains focus', () => fireEvent(window, new Event('focus'))],
])('while the setup line is shown, a newly set-up computer joins Run on when %s', async (_label, comeBack) => {
  let activeMachines = [];
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, boundMachineRevokedReason: 'cli_duplicate_daemons',
      boundMachineHost: { platform: 'darwin', unsandboxedOptIn: false }, activeMachines } : response }));
  renderSection();
  await screen.findByTestId('agent-machine-revoked-setup');
  expect(screen.queryByLabelText('Run on')).not.toBeInTheDocument();
  const placementReads = () => axios.get.mock.calls.filter(([url]) => url.includes('/agent-binding/placement')).length;
  const before = placementReads();

  activeMachines = [{ machineId: 'new', name: 'New Mac' }];
  comeBack();
  await waitFor(() => expect(placementReads()).toBe(before + 1));
  const select = await screen.findByLabelText('Run on');
  expect(Array.from(select.querySelectorAll('option')).map((option) => option.value)).toEqual(['new']);
  expect(select).toHaveValue('new');
});

// Placement reads overlap and aren't ordered, so an older one finishing late
// must not replace a newer snapshot: only the newest read writes the page.
test('an older placement read that finishes after a newer one does not take back the newly added computer', async () => {
  const revoked = (activeMachines) => ({
    boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, boundMachineRevokedReason: 'cli_duplicate_daemons',
    boundMachineHost: { platform: 'darwin', unsandboxedOptIn: false }, activeMachines,
  });
  const held = [];
  let reads = 0;
  axios.get.mockImplementation((url) => {
    if (!url.includes('/agent-binding/placement')) return Promise.resolve({ data: response });
    reads += 1;
    if (reads === 1) return Promise.resolve({ data: revoked([]) });
    // Each later read waits until the test releases it.
    return new Promise((resolve) => { held.push(resolve); });
  });
  renderSection();
  await screen.findByTestId('agent-machine-revoked-setup');

  fireEvent(window, new Event('focus')); // older read
  fireEvent(window, new Event('focus')); // newer read
  await waitFor(() => expect(held).toHaveLength(2));
  held[1]({ data: revoked([{ machineId: 'new', name: 'New Mac' }]) });
  const select = await screen.findByLabelText('Run on');
  expect(select).toHaveValue('new');

  // act flushes whatever the late read would write before the check.
  await act(async () => {
    held[0]({ data: revoked([]) });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  });
  expect(screen.getByLabelText('Run on')).toHaveValue('new');
});

test('a revoke without a reason keeps the generic line and no connect link', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true, boundMachineRevokedReason: null,
      activeMachines: [{ machineId: 'new', name: 'New Mac' }] } : response }));
  renderSection();
  const row = await screen.findByTestId('agent-machine-placement');
  await waitFor(() => expect(row).toHaveTextContent('This computer’s key was revoked. Choose another computer to run this agent.'));
  expect(row).not.toHaveTextContent('bug in our CLI');
  expect(screen.queryByTestId('agent-machine-revoked-reason')).not.toBeInTheDocument();
  expect(screen.queryByTestId('agent-machine-revoked-setup')).not.toBeInTheDocument();
  expect(within(row).queryByRole('link')).not.toBeInTheDocument();
});

test('a revoked machine tells the page the body needs attention; a healthy one does not', async () => {
  const runtime = { runtimeType: 'wrapper', adapter: 'claude', model: 'sonnet', managed: true };
  const renderBody = (onNeedsAttention) => render(
    <AuthContext.Provider value={authValue}><MemoryRouter>
      <V2AgentRuntimeBody name="nib" instanceId="default" runtime={runtime} onNeedsAttention={onNeedsAttention} />
    </MemoryRouter></AuthContext.Provider>,
  );
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true,
      activeMachines: [{ machineId: 'new', name: 'New Mac' }] } : response }));
  const revoked = jest.fn();
  const { unmount } = renderBody(revoked);
  await waitFor(() => expect(revoked).toHaveBeenLastCalledWith(true));
  unmount();

  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: false,
      activeMachines: [{ machineId: 'old', name: 'Old Mac' }] } : response }));
  const healthy = jest.fn();
  renderBody(healthy);
  expect(await screen.findByText(/Old Mac/)).toBeInTheDocument();
  expect(healthy).not.toHaveBeenCalledWith(true);
});

test('two computers with one name are told apart by when each was added', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true,
      activeMachines: [
        { machineId: 'new', name: 'Sams-MacBook', createdAt: '2026-10-24T09:00:00.000Z' },
        { machineId: 'older', name: 'Sams-MacBook', createdAt: '2026-09-06T09:00:00.000Z' },
        { machineId: 'solo', name: 'Studio', createdAt: '2026-09-01T09:00:00.000Z' },
      ] } : response }));
  renderSection();
  const select = await screen.findByLabelText('Run on');
  const labels = Array.from(select.querySelectorAll('option')).map((option) => option.textContent);
  expect(labels[0]).toMatch(/^Sams-MacBook · added Oct 24, /);
  expect(labels[1]).toMatch(/^Sams-MacBook · added Sep 6, /);
  expect(labels[2]).toBe('Studio');
});

test('without an active computer, the setup hint includes daemon installation', async () => {
  renderSection();
  expect(await screen.findByText(/Register another computer to move this agent/)).toBeInTheDocument();
  expect(screen.getByText(daemonSetupCommand())).toBeInTheDocument();
});

// F467: a bare `npx` is npx.ps1 in PowerShell, which Windows 11's default
// script policy refuses (F342), so a Windows visitor gets the page's Windows form.
test('on a Windows browser, the setup hint is the npx.cmd line with --unsandboxed', async () => {
  const platform = jest.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
  try {
    renderSection();
    expect(await screen.findByText(/Register another computer to move this agent/)).toBeInTheDocument();
    expect(screen.getByText(daemonSetupCommandFor('windows'))).toBeInTheDocument();
    expect(daemonSetupCommandFor('windows')).toMatch(/^npx\.cmd -y .* --unsandboxed$/);
  } finally {
    platform.mockRestore();
  }
});

// An agent with no computer bound arrives as managed: false. A `commonly agent
// run` listener gets no computer row and no hint; a removed computer is F476's case below.
test('an agent with no computer bound shows no computer row and no setup hint', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] }
    : response }));
  renderSection({ runtimeType: 'wrapper', adapter: 'claude', model: 'sonnet', managed: false });
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/agent-binding/placement', expect.anything()));
  await screen.findByRole('button', { name: 'Connector grants' });
  expect(screen.queryByTestId('agent-machine-placement')).not.toBeInTheDocument();
  expect(screen.queryByText(/daemon setup/)).not.toBeInTheDocument();
});

// F476: removing a computer unbinds its agents, which then arrive managed: false.
// The placement read names the removed computer, so the row says so and offers
// the way back: another live computer to move to, or the setup line.
test('an agent whose computer was removed names it and offers another computer', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false,
      removedMachine: { name: 'Studio Mac', at: '2026-11-13T10:00:00Z' }, activeMachines: [{ machineId: 'new', name: 'New Mac' }] }
    : response }));
  renderSection({ runtimeType: 'wrapper', adapter: 'claude', model: 'sonnet', managed: false });
  const row = await screen.findByTestId('agent-machine-placement');
  expect(row).toHaveTextContent('Studio Mac was removed. Choose another computer to run this agent.');
  expect(screen.getByRole('button', { name: 'Move agent' })).toBeInTheDocument();
});

test('an agent whose computer was removed keeps its row after a move, waiting for the new computer', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: 'new', boundMachineRevoked: false,
      removedMachine: { name: 'Studio Mac', at: '2026-11-13T10:00:00Z' }, activeMachines: [{ machineId: 'new', name: 'New Mac' }] }
    : response }));
  renderSection({ runtimeType: 'wrapper', adapter: 'claude', model: 'sonnet', managed: false });
  const row = await screen.findByTestId('agent-machine-placement');
  expect(row).toHaveTextContent('Waiting for New Mac to start this agent');
  expect(row).not.toHaveTextContent('Studio Mac was removed');
});

test('an agent whose computer was removed, with no other computer, shows the setup line', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false,
      removedMachine: { name: 'Studio Mac', at: '2026-11-13T10:00:00Z' }, activeMachines: [] }
    : response }));
  renderSection({ runtimeType: 'wrapper', adapter: 'claude', model: 'sonnet', managed: false });
  expect(await screen.findByTestId('agent-machine-placement')).toHaveTextContent('Studio Mac was removed.');
  expect(screen.getByText(/daemon setup/)).toBeInTheDocument();
});

test('a changed installer refuses the move before release and explains the blocking installation', async () => {
  let placementReads = 0;
  axios.get.mockImplementation((url) => {
    if (!url.includes('/agent-binding/placement')) return Promise.resolve({ data: response });
    placementReads += 1;
    if (placementReads > 1) return Promise.reject({ response: { data: {
      code: 'another_installer', blockers: [{ podName: 'Other human pod', installerName: 'alex' }],
    } } });
    return Promise.resolve({ data: { boundMachineId: 'old', requestedMachineId: null,
      boundMachineRevoked: true, activeMachines: [{ machineId: 'new', name: 'New Mac' }] } });
  });
  renderSection();
  fireEvent.click(await screen.findByRole('button', { name: 'Move agent' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Other human pod (alex)');
  expect(axios.post).not.toHaveBeenCalled();
});

test('a revoked target after preflight keeps the old placement visible and shows localized error', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: 'old', requestedMachineId: null, boundMachineRevoked: true,
      activeMachines: [{ machineId: 'new', name: 'New Mac' }] } : response }));
  axios.post.mockRejectedValue({ response: { data: { code: 'target_revoked', message: 'Machine access revoked' } } });
  renderSection();
  fireEvent.click(await screen.findByRole('button', { name: 'Move agent' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That computer is no longer available.');
  expect(screen.getByText('This computer’s key was revoked. Choose another computer to run this agent.')).toBeInTheDocument();
  expect(axios.post).toHaveBeenCalledTimes(1);
});

test('shows this agent grant and requires a second click to revoke through the existing route', async () => {
  renderSection();
  expect(await screen.findByText('changes apply on the next spawn')).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Claude Code · Installed · 1' })).toBeInTheDocument();
  openGrants();
  expect(await screen.findByText(/Work · Granted by Owner/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  expect(axios.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
  await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/grants/grant-1/revoke', undefined, expect.anything()));
});

// Whether a viewer may save is the server's call (runtimeEditable →
// onSaveRuntime). Without it the controls are read-only; with it a listener
// agent is as editable as a daemon one.
test('model changes delegate to the shared settings hook; without a save the controls are read-only', async () => {
  const { rerender } = renderSection();
  const input = await screen.findByLabelText('model');
  fireEvent.change(input, { target: { value: 'opus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save runtime' }));
  await waitFor(() => expect(saveRuntime).toHaveBeenCalledWith({ adapter: 'claude', model: 'opus' }));
  expect(axios.post).not.toHaveBeenCalled();

  rerender(<AuthContext.Provider value={authValue}><MemoryRouter><V2AgentRuntimeBody name="other" instanceId="default" runtime={{ runtimeType: 'webhook', host: 'byo', adapter: 'hermes' }} /></MemoryRouter></AuthContext.Provider>);
  expect(await screen.findByText('read only · this seat runs from the cli')).toBeInTheDocument();
  expect(screen.getByLabelText('model')).toBeDisabled();
});

test('daemon effort changes are passed to the shared settings callback', async () => {
  renderSection({ runtimeType: 'wrapper', adapter: 'codex', model: 'gpt-6-sol', effort: 'medium' });
  const input = screen.getByLabelText('effort');
  fireEvent.change(input, { target: { value: 'high' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save runtime' }));
  await waitFor(() => expect(saveRuntime).toHaveBeenCalledWith({ adapter: 'codex', effort: 'high' }));
});

test('the unset effort option clears a saved effort', async () => {
  renderSection({ runtimeType: 'wrapper', adapter: 'codex', model: 'gpt-6-sol', effort: 'medium' });
  fireEvent.change(screen.getByLabelText('effort'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save runtime' }));
  await waitFor(() => expect(saveRuntime).toHaveBeenCalledWith({ adapter: 'codex', effort: '' }));
});

test('a failed runtime save reports next to the editor', async () => {
  saveRuntime.mockRejectedValue(new Error('unavailable'));
  renderSection();
  fireEvent.change(screen.getByLabelText('model'), { target: { value: 'opus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save runtime' }));
  const runtimeSection = screen.getByRole('region', { name: 'How it runs' });
  expect(await within(runtimeSection).findByRole('alert')).toHaveTextContent('Could not save runtime settings.');
});

test('a successful revoke stays ended if the grant reload fails', async () => {
  renderSection();
  openGrants();
  await screen.findByText(/Work · Granted by Owner/);
  axios.get.mockRejectedValue(new Error('reload failed'));
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  fireEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
  const grantsSection = grantsRegion();
  expect(await within(grantsSection).findByRole('alert')).toHaveTextContent('Could not load connector grants.');
  expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
});

test('a pod grant whose name the server withholds reads as another pod, not as a grant to the agent', async () => {
  axios.get.mockResolvedValue({ data: { grants: [
    { ...response.grants[0], grantId: 'grant-1', podId: 'pod-1', podName: null },
    { ...response.grants[0], grantId: 'grant-2', podId: null, podName: null },
  ] } });
  renderSection();
  openGrants();
  expect(await screen.findByText(/another pod · Granted by Owner/)).toBeInTheDocument();
  expect(screen.getAllByText(/Direct to this agent · Granted by Owner/)).toHaveLength(1);
});

test('does not offer revoke when the server says this viewer cannot revoke', async () => {
  axios.get.mockResolvedValue({ data: { ...response, grants: [{ ...response.grants[0], canRevoke: false }] } });
  renderSection();
  openGrants();
  expect(await screen.findByText(/Work · Granted by Owner/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
});

test('grants this viewer may not see read as owner-only, with no alert and no retry', async () => {
  axios.get.mockImplementation((url) => {
    if (url.includes('/agent-binding/placement')) return Promise.resolve({ data: { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] } });
    if (url.includes('/grants')) return Promise.reject({ response: { status: 403, data: { error: 'Forbidden' } } });
    return Promise.resolve({ data: response });
  });
  renderSection();
  expect(await screen.findByText('Owner and admins only')).toBeInTheDocument();
  // Not a failure: the list stays closed and nothing offers a retry.
  expect(screen.queryByRole('region', { name: 'Connector grants' })).toBeNull();
  expect(screen.queryByText('Could not load connector grants.')).toBeNull();
  expect(screen.queryByText('None')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  // Nothing to list, so no toggle that would open an empty panel.
  expect(screen.queryByRole('button', { name: 'Connector grants' })).toBeNull();
});

test('a failed grant load is one row with Try again, which reloads the list', async () => {
  let fail = true;
  axios.get.mockImplementation((url) => {
    if (url.includes('/agent-binding/placement')) return Promise.resolve({ data: { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] } });
    if (url.includes('/grants') && fail) return Promise.reject(new Error('offline'));
    return Promise.resolve({ data: response });
  });
  renderSection();
  // A failed load opens the list by itself, so the alert and Try again are in view.
  const grantsSection = await screen.findByRole('region', { name: 'Connector grants' });
  expect(await within(grantsSection).findByRole('alert')).toHaveTextContent('Could not load connector grants.');
  fail = false;
  fireEvent.click(within(grantsSection).getByRole('button', { name: 'Try again' }));
  expect(await within(grantsSection).findByText(/Work · Granted by Owner/)).toBeInTheDocument();
  expect(within(grantsSection).queryByRole('alert')).toBeNull();
  // Try again is gone once the list loads, so focus lands on the row's toggle, not the page.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connector grants' })).toHaveFocus());
});

test('a revoke whose reload is forbidden leaves no grant rows or revoke controls behind', async () => {
  let forbid = false;
  axios.get.mockImplementation((url) => {
    if (url.includes('/agent-binding/placement')) return Promise.resolve({ data: { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] } });
    if (url.includes('/grants') && forbid) return Promise.reject({ response: { status: 403, data: { error: 'Forbidden' } } });
    return Promise.resolve({ data: response });
  });
  renderSection();
  openGrants();
  expect(await screen.findByText(/Work · Granted by Owner/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  forbid = true;
  fireEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
  expect(await screen.findByText('Owner and admins only')).toBeInTheDocument();
  expect(screen.queryByText(/Work · Granted by Owner/)).toBeNull();
  expect(screen.queryByRole('button', { name: /Revoke/ })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Connector grants' })).toBeNull();
});

test('a pending revoke error and confirm do not survive losing access and getting it back', async () => {
  // The revoke fails, so its error and the held confirm both stay up. Access
  // is then lost (a 403 reload) and restored (a clean reload); the list comes
  // back with neither. A new token recreates the api client, which reruns the
  // load, the way a session change would.
  let forbid = false;
  axios.post.mockRejectedValue(new Error('denied'));
  axios.get.mockImplementation((url) => {
    if (url.includes('/agent-binding/placement')) return Promise.resolve({ data: { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] } });
    if (url.includes('/grants') && forbid) return Promise.reject({ response: { status: 403, data: { error: 'Forbidden' } } });
    return Promise.resolve({ data: response });
  });
  const tree = (token) => (
    <AuthContext.Provider value={{ ...authValue, token }}>
      <MemoryRouter>
        <div className="list"><V2AgentConnectorsRow name="nib" instanceId="default" /></div>
      </MemoryRouter>
    </AuthContext.Provider>
  );
  const { rerender } = render(tree('jwt-1'));
  openGrants();
  await screen.findByText(/Work · Granted by Owner/);
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  fireEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
  expect(await within(grantsRegion()).findByRole('alert')).toHaveTextContent('Could not revoke the grant.');
  expect(screen.getByRole('button', { name: 'Yes, revoke it' })).toBeInTheDocument();

  forbid = true;
  rerender(tree('jwt-2'));
  expect(await screen.findByText('Owner and admins only')).toBeInTheDocument();

  forbid = false;
  rerender(tree('jwt-3'));
  const grantsSection = await screen.findByRole('region', { name: 'Connector grants' });
  expect(await within(grantsSection).findByText(/Work · Granted by Owner/)).toBeInTheDocument();
  expect(within(grantsSection).queryByRole('alert')).toBeNull();
  expect(within(grantsSection).queryByRole('button', { name: 'Yes, revoke it' })).toBeNull();
  expect(within(grantsSection).getByRole('button', { name: 'Revoke' })).toBeEnabled();
});

test('a failed grant load opens the list, and its toggle still closes it', async () => {
  axios.get.mockImplementation((url) => {
    if (url.includes('/agent-binding/placement')) return Promise.resolve({ data: { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] } });
    if (url.includes('/grants')) return Promise.reject(new Error('offline'));
    return Promise.resolve({ data: response });
  });
  renderSection();
  expect(await screen.findByRole('region', { name: 'Connector grants' })).toBeInTheDocument();
  const toggle = screen.getByRole('button', { name: 'Connector grants' });
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('region', { name: 'Connector grants' })).toBeNull();
});

test('a failed revoke says so above the rows, keeps the grant revocable and offers no reload', async () => {
  axios.post.mockRejectedValue(new Error('denied'));
  renderSection();
  openGrants();
  await screen.findByText(/Work · Granted by Owner/);
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  fireEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
  const grantsSection = grantsRegion();
  expect(await within(grantsSection).findByRole('alert')).toHaveTextContent('Could not revoke the grant.');
  expect(within(grantsSection).queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(within(grantsSection).getByRole('button', { name: 'Yes, revoke it' })).toBeEnabled();
});

test('the inline confirm swaps back to Revoke on Cancel, and the title counts active and ended grants', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] }
    : { grants: [...response.grants, { ...response.grants[0], grantId: 'grant-2', connector: 'sentry', revokedAt: '2026-10-20T00:00:00Z' }] } }));
  renderSection();
  expect(await screen.findByText('1 active · 1 ended')).toBeInTheDocument();
  openGrants();
  expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Yes, revoke it' })).toBeNull();
  expect(axios.post).not.toHaveBeenCalled();
});

test('names a grant by its connector brand, not its id', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] }
    : { grants: [{ ...response.grants[0], connector: 'github', tools: ['github.list_issues'] }] } }));
  renderSection();
  openGrants();
  expect(await screen.findByText('GitHub')).toBeInTheDocument();
});

test('Connectors is a row with no heading of its own; its grants list is closed until the toggle opens it', async () => {
  renderSection();
  await screen.findByText('1 active');
  expect(screen.queryAllByRole('heading').filter((node) => node.textContent.includes('Connector grants'))).toHaveLength(0);
  const toggle = screen.getByRole('button', { name: 'Connector grants' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('region', { name: 'Connector grants' })).toBeNull();
  expect(screen.queryByText(/Work · Granted by Owner/)).toBeNull();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(within(grantsRegion()).getByText(/Work · Granted by Owner/)).toBeInTheDocument();
  fireEvent.click(toggle);
  expect(screen.queryByRole('region', { name: 'Connector grants' })).toBeNull();
});

test('an agent without grants reads None, and the grant link goes to the Connectors page', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] }
    : { grants: [] } }));
  renderSection();
  expect(await screen.findByText('None')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Grant a connector' })).toHaveAttribute('href', '/v2/connectors');
});

test('each grant shows its tools as text, so two grants for one connector are told apart', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] }
    : { grants: [response.grants[0], { ...response.grants[0], grantId: 'grant-2', tools: ['linear.create_issue', 'linear.update_issue'] }] } }));
  renderSection();
  openGrants();
  expect(await screen.findByText('linear.list_issues')).toBeVisible();
  expect(screen.getByText('linear.create_issue, linear.update_issue')).toBeVisible();
});

test('a revoke error clears on Cancel and when a new confirm opens', async () => {
  axios.post.mockRejectedValue(new Error('denied'));
  renderSection();
  openGrants();
  await screen.findByText(/Work · Granted by Owner/);
  const grantsSection = grantsRegion();
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  fireEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
  expect(await within(grantsSection).findByRole('alert')).toHaveTextContent('Could not revoke the grant.');
  fireEvent.click(within(grantsSection).getByRole('button', { name: 'Cancel' }));
  expect(within(grantsSection).queryByRole('alert')).toBeNull();
});

test('opening another grant\'s confirm clears the last revoke error', async () => {
  axios.post.mockRejectedValue(new Error('denied'));
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: null, boundMachineRevoked: false, activeMachines: [] }
    : { grants: [response.grants[0], { ...response.grants[0], grantId: 'grant-2', connector: 'sentry', tools: ['sentry.list_issues'] }] } }));
  renderSection();
  openGrants();
  await screen.findByText('sentry.list_issues');
  const grantsSection = grantsRegion();
  fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
  expect(await within(grantsSection).findByRole('alert')).toHaveTextContent('Could not revoke the grant.');
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  expect(within(grantsSection).queryByRole('alert')).toBeNull();
});

test('a revoked machine and a requested one both show', async () => {
  axios.get.mockImplementation((url) => Promise.resolve({ data: url.includes('/agent-binding/placement')
    ? { boundMachineId: null, requestedMachineId: 'new', boundMachineRevoked: true,
      activeMachines: [{ machineId: 'new', name: 'New Mac' }] } : response }));
  renderSection();
  expect(await screen.findByText('This computer’s key was revoked. Choose another computer to run this agent.')).toBeInTheDocument();
  expect(screen.getByText('Waiting for New Mac to start this agent')).toBeInTheDocument();
});

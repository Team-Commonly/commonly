// @ts-nocheck
/**
 * F782: the owner moves an agent to another computer from How it runs: one of
 * their computers, or a new one, which gets the line to start it there. The
 * confirm copy says what the move costs before anything is sent.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n';
import V2AgentRuntimeBody from '../components/V2AgentRuntimeGrants';
import { AuthContext } from '../../context/AuthContext';

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(), post: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: { request: { use: jest.fn(), eject: jest.fn() }, response: { use: jest.fn(), eject: jest.fn() } },
  };
  return { __esModule: true, default: mock, ...mock };
});
const axios = jest.requireMock('axios').default;
const authValue = {
  currentUser: { _id: 'owner', username: 'owner' }, user: { _id: 'owner', username: 'owner' }, token: 'user-jwt',
  loading: false, error: null, isAuthenticated: true,
  register: jest.fn(), login: jest.fn(), logout: jest.fn(), updateProfile: jest.fn(),
};
const CODE = 'cmc_abcdefghijklmnopqrstuv';
const KEY = 'cm_agent_test_key';
const CONFIRM = "The copy that's running now loses access the moment you move it, and stops the next time it reaches Commonly. If it's partway through a reply, the new copy answers that message again, so the pod may see two answers. Its memory and pods move with it. Sessions saved on the old computer don't.";

const placementIs = (placement) => axios.get.mockImplementation((url) => (url.includes('/agent-binding/placement')
  ? Promise.resolve({ data: placement })
  : Promise.resolve({ data: { grants: [] } })));
const bound = {
  boundMachineId: 'mac-a', requestedMachineId: null, boundMachineRevoked: false,
  activeMachines: [{ machineId: 'mac-a', name: 'Studio Mac' }, { machineId: 'mac-b', name: 'Laptop' }],
};
const renderBody = (runtime = { runtimeType: 'wrapper', adapter: 'claude', managed: true }) => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2AgentRuntimeBody name="nib" instanceId="default" runtime={runtime} />
    </MemoryRouter>
  </AuthContext.Provider>,
);
const openMove = async () => {
  const move = await screen.findByTestId('agent-move-seat');
  fireEvent.click(move.querySelector('summary'));
  return move;
};

beforeEach(() => {
  jest.clearAllMocks();
  placementIs(bound);
});
afterEach(async () => {
  await act(async () => { await i18n.changeLanguage('en'); });
});

test('an agent on a live computer offers the other computers and a new one, with what the move costs', async () => {
  renderBody();
  await openMove();
  expect(screen.getByText(CONFIRM)).toBeInTheDocument();
  const target = screen.getByLabelText('Move to');
  const options = [...target.querySelectorAll('option')].map((option) => option.textContent);
  expect(options).toEqual(['Laptop', 'A new computer']);
  expect(target).toHaveValue('mac-b');
});

test('moving to one of the owner\'s computers sends one request and says where it starts', async () => {
  axios.post.mockResolvedValue({ data: { moved: true, to: 'machine', machineId: 'mac-b', podsTold: 1 } });
  renderBody();
  await openMove();
  fireEvent.click(screen.getByRole('button', { name: 'Move agent' }));
  expect(await screen.findByText('Moved. It starts on Laptop once that computer picks it up.')).toBeInTheDocument();
  expect(axios.post).toHaveBeenCalledTimes(1);
  expect(axios.post).toHaveBeenCalledWith('/api/agent-binding/move-agent',
    { agentName: 'nib', instanceId: 'default', to: 'machine', machineId: 'mac-b' }, expect.anything());
});

test('moving to a new computer shows the one line with its code, and never the key', async () => {
  axios.post.mockResolvedValue({ data: { moved: true, to: 'new', token: KEY, connectCode: CODE, connectCodeExpiresAt: '2099-01-01T00:00:00Z' } });
  renderBody();
  await openMove();
  fireEvent.change(screen.getByLabelText('Move to'), { target: { value: 'new' } });
  fireEvent.click(screen.getByRole('button', { name: 'Move agent' }));
  const command = await screen.findByTestId('agent-move-seat-command');
  expect(command.textContent).toContain(`--connect ${CODE}`);
  expect(command.textContent).toContain('agent run nib --adapter claude');
  expect(command.textContent).not.toContain(KEY);
  expect(screen.getByText('Run this on the new computer to start the agent there. The code stops working once the agent connects, or after 30 minutes.')).toBeInTheDocument();
  expect(axios.post).toHaveBeenCalledWith('/api/agent-binding/move-agent',
    { agentName: 'nib', instanceId: 'default', to: 'new' }, expect.anything());
});

test('where codes aren\'t issued, the new computer gets the key lines and is told to keep them private', async () => {
  axios.post.mockResolvedValue({ data: { moved: true, to: 'new', token: KEY } });
  renderBody();
  await openMove();
  fireEvent.change(screen.getByLabelText('Move to'), { target: { value: 'new' } });
  fireEvent.click(screen.getByRole('button', { name: 'Move agent' }));
  const command = await screen.findByTestId('agent-move-seat-command');
  expect(command.textContent).toContain(`COMMONLY_AGENT_TOKEN=${KEY}`);
  expect(screen.getByText("Run these lines on the new computer to start the agent there. They hold the agent's key, so keep them to yourself.")).toBeInTheDocument();
});

test('an agent run from a terminal is offered the move too, onto any of the owner\'s computers', async () => {
  placementIs({ ...bound, boundMachineId: null });
  renderBody({ runtimeType: 'wrapper', adapter: 'codex', managed: false });
  await openMove();
  const options = [...screen.getByLabelText('Move to').querySelectorAll('option')].map((option) => option.textContent);
  expect(options).toEqual(['Studio Mac', 'Laptop', 'A new computer']);
});

test('someone the agent isn\'t theirs to move sees no move and no error', async () => {
  axios.get.mockImplementation((url) => (url.includes('/agent-binding/placement')
    ? Promise.reject({ response: { status: 403, data: { code: 'another_installer' } } })
    : Promise.resolve({ data: { grants: [] } })));
  renderBody({ runtimeType: 'webhook', host: 'byo', adapter: 'dsh' });
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/agent-binding/placement', expect.anything()));
  expect(screen.queryByTestId('agent-move-seat')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('a computer gone or failing leaves the failover move alone, with no second move beside it', async () => {
  placementIs({ ...bound, boundMachineRevoked: true });
  renderBody();
  expect(await screen.findByLabelText('Run on')).toBeInTheDocument();
  expect(screen.queryByTestId('agent-move-seat')).not.toBeInTheDocument();
});

test.each([
  ['same_target', 'The agent already runs on that computer.'],
  ['move_in_progress', 'This agent is already being moved. Try again in a minute.'],
  ['agent_moving', 'This agent is already being moved. Try again in a minute.'],
  ['target_revoked', 'That computer is no longer available. Choose another computer.'],
])('a %s refusal says so in words', async (code, words) => {
  axios.post.mockRejectedValue({ response: { status: 409, data: { code } } });
  renderBody();
  await openMove();
  fireEvent.click(screen.getByRole('button', { name: 'Move agent' }));
  expect(await screen.findByText(words)).toBeInTheDocument();
});

test('the move reads in zh-CN', async () => {
  await act(async () => { await i18n.changeLanguage('zh-CN'); });
  renderBody();
  await openMove();
  expect(screen.getByText('迁移这个智能体')).toBeInTheDocument();
  expect(screen.getByLabelText('迁移到')).toBeInTheDocument();
  expect(screen.getByRole('option', { name: '新电脑' })).toBeInTheDocument();
  expect(screen.getByText(/所以 Pod 里可能出现两条回复/)).toBeInTheDocument();
});

// A dsh agent can't start from the new-computer line: its first run needs the
// provider settings that only `attach --env` gives it, so the move would stop
// the agent and hand the owner a line that can't bring it back.
test('a dsh agent is offered only the owner\'s other computers, never a new one', async () => {
  renderBody({ runtimeType: 'wrapper', adapter: 'dsh', managed: true });
  await openMove();
  const target = screen.getByLabelText('Move to');
  expect(target.querySelector('option[value="new"]')).toBeNull();
  expect([...target.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Laptop']);
});

test('a dsh agent with no other computer is offered no move at all', async () => {
  placementIs({ ...bound, activeMachines: [{ machineId: 'mac-a', name: 'Studio Mac' }] });
  renderBody({ runtimeType: 'wrapper', adapter: 'dsh', managed: true });
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/agent-binding/placement', expect.anything()));
  await act(async () => {});
  expect(screen.queryByTestId('agent-move-seat')).not.toBeInTheDocument();
});

// OpenCode can't either: on a clean computer `agent run` starts it as a public
// seat, which refuses every turn until `attach --env` names a provider.
test('an OpenCode agent is offered only the owner\'s other computers, never a new one', async () => {
  renderBody({ runtimeType: 'wrapper', adapter: 'opencode', managed: true });
  await openMove();
  const target = screen.getByLabelText('Move to');
  expect(target.querySelector('option[value="new"]')).toBeNull();
  expect([...target.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Laptop']);
});

test('an OpenCode agent with no other computer is offered no move at all', async () => {
  placementIs({ ...bound, activeMachines: [{ machineId: 'mac-a', name: 'Studio Mac' }] });
  renderBody({ runtimeType: 'wrapper', adapter: 'opencode', managed: true });
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith('/api/agent-binding/placement', expect.anything()));
  await act(async () => {});
  expect(screen.queryByTestId('agent-move-seat')).not.toBeInTheDocument();
});

test('a computer that went away while picked isn\'t posted again: the move goes where the list now shows', async () => {
  placementIs({
    ...bound,
    activeMachines: [...bound.activeMachines, { machineId: 'mac-c', name: 'Desk PC' }],
  });
  axios.post.mockRejectedValueOnce({ response: { status: 409, data: { code: 'target_revoked' } } });
  renderBody();
  await openMove();
  fireEvent.change(screen.getByLabelText('Move to'), { target: { value: 'mac-c' } });
  // The refusal reads the placement again, which no longer lists that computer.
  placementIs(bound);
  fireEvent.click(screen.getByRole('button', { name: 'Move agent' }));
  await screen.findByText('That computer is no longer available. Choose another computer.');
  await waitFor(() => expect(screen.getByLabelText('Move to').querySelectorAll('option[value="mac-c"]')).toHaveLength(0));
  expect(screen.getByLabelText('Move to')).toHaveValue('mac-b');

  axios.post.mockResolvedValueOnce({ data: { moved: true, to: 'machine', machineId: 'mac-b', podsTold: 1 } });
  fireEvent.click(screen.getByRole('button', { name: 'Move agent' }));
  await screen.findByTestId('agent-move-seat-result');
  expect(axios.post).toHaveBeenLastCalledWith('/api/agent-binding/move-agent',
    { agentName: 'nib', instanceId: 'default', to: 'machine', machineId: 'mac-b' }, expect.anything());
});

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2BringTeammate, { resetTeammateDismissalForTest } from '../components/V2BringTeammate';

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockWrite = jest.fn();
const mockApi = { get: mockGet, post: mockPost };
jest.mock('../hooks/useV2Api', () => ({ useV2Api: () => mockApi }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const mockRecord = jest.fn();
const mockRecordOnce = jest.fn();
const mockTrack = jest.fn();
const mockTrackOnce = jest.fn();
jest.mock('../utils/usageEvents', () => ({
  trackUsage: (...args: unknown[]) => mockTrack(...args),
  trackUsageOnce: (...args: unknown[]) => mockTrackOnce(...args),
}));
jest.mock('../utils/byoTelemetry', () => ({
  recordByoStep: (...args: unknown[]) => mockRecord(...args),
  recordByoStepOnce: (...args: unknown[]) => mockRecordOnce(...args),
}));
const token = 'a'.repeat(32);
const props = { podId: 'pod', podName: 'Work', userId: 'person', source: 'solo-pod' as const };
const press = () => fireEvent.click(screen.getByRole('button', { name: 'teammate.act' }));
beforeEach(() => {
  localStorage.clear();
  resetTeammateDismissalForTest();
  jest.resetAllMocks();
  mockGet.mockResolvedValue([]);
  mockPost.mockResolvedValue({ token });
  mockWrite.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mockWrite } });
});
test('the list read names the card\'s placement and its highlight, so only links it could reuse take a re-check', async () => {
  // A card that names no work says so: none of its highlighted links is one it reuses.
  render(<V2BringTeammate {...props} />);
  await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/pods/pod/invites?source=solo-pod&highlight=none'));
});
test('render only reads; a press creates one seven-day link and copies it', async () => {
  render(<V2BringTeammate {...props} />);
  await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
  expect(mockPost).not.toHaveBeenCalled();
  const button = screen.getByRole('button', { name: 'teammate.act' });
  fireEvent.click(button); fireEvent.click(button);
  await screen.findByText('teammate.live');
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(mockPost).toHaveBeenCalledWith('/api/pods/pod/invites', { expiresInHours: 168, maxUses: null, source: 'solo-pod' });
  expect(mockWrite).toHaveBeenCalledWith(`${window.location.origin}/v2/invite/${token}`);
});
test('returning reuses only this user’s usable link from this placement without claiming it was copied', async () => {
  mockGet.mockResolvedValue([
    { token: 'b'.repeat(32), source: 'solo-pod', createdBy: { _id: 'other' } },
    { token: 'c'.repeat(32), source: 'solo-pod', createdBy: 'person', maxUses: 0, uses: 0 },
    { token: 'd'.repeat(32), source: 'solo-pod', createdBy: 'person', expiresAt: '2020-01-01T00:00:00Z' },
    { token, source: 'solo-pod', createdBy: { _id: 'person' }, expiresAt: new Date(Date.now() + 60000).toISOString() },
  ]);
  render(<V2BringTeammate {...props} />);
  await screen.findByDisplayValue(`${window.location.origin}/v2/invite/${token}`);
  expect(mockWrite).not.toHaveBeenCalled();
  expect(screen.queryByText('teammate.copied')).not.toBeInTheDocument();
  press();
  await screen.findByText('teammate.live');
  expect(mockPost).not.toHaveBeenCalled();
});
test('clipboard refusal selects the retained link, and retry never mints again', async () => {
  mockWrite.mockRejectedValue(new Error('clipboard denied'));
  render(<V2BringTeammate {...props} />);
  press();
  const field = await screen.findByRole('textbox');
  await waitFor(() => expect(field).toHaveFocus());
  expect((field as HTMLInputElement).selectionEnd).toBe((field as HTMLInputElement).value.length);
  mockWrite.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole('button', { name: 'teammate.copyRetry' }));
  await screen.findByText('teammate.live');
  expect(mockPost).toHaveBeenCalledTimes(1);
});
test('failed POST is explicit; retry recovers an accepted link through GET', async () => {
  mockPost.mockRejectedValue(new Error('lost response'));
  render(<V2BringTeammate {...props} />);
  press();
  await screen.findByRole('alert');
  mockGet.mockResolvedValue([{ token, source: 'solo-pod', createdBy: 'person' }]);
  fireEvent.click(screen.getByRole('button', { name: 'teammate.retry' }));
  await screen.findByText('teammate.live');
  expect(mockPost).toHaveBeenCalledTimes(1);
});
test('a failed existing-link read does not permit blind minting', async () => {
  mockGet.mockRejectedValue(new Error('offline'));
  render(<V2BringTeammate {...props} />);
  press();
  await screen.findByRole('alert');
  expect(mockPost).not.toHaveBeenCalled();
});
test('dismissal is scoped to pod and placement and cancels a pending pre-mint lookup', async () => {
  let resolve!: (rows: unknown[]) => void;
  mockGet.mockReturnValue(new Promise((done) => { resolve = done; }));
  const { unmount } = render(<V2BringTeammate {...props} />);
  press();
  fireEvent.click(screen.getByRole('button', { name: 'teammate.dismiss' }));
  await act(async () => { resolve([]); });
  expect(mockPost).not.toHaveBeenCalled();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  unmount();
  render(<V2BringTeammate {...props} />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});


test('changing pods cannot carry a prior invite or late clipboard result into the next pod', async () => {
  let finish!: () => void;
  mockWrite.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
  const view = render(<V2BringTeammate {...props} />);
  press();
  await waitFor(() => expect(mockWrite).toHaveBeenCalledTimes(1));
  view.rerender(<V2BringTeammate {...props} podId="different" />);
  await act(async () => { finish(); });
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.queryByText('teammate.live')).not.toBeInTheDocument();
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(mockGet).toHaveBeenCalledWith('/api/pods/different/invites?source=solo-pod&highlight=none');
});

test('a retry shares its read across visibility changes and retains the new link', async () => {
  let finish!: (rows: unknown[]) => void;
  mockGet.mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const view = render(<V2BringTeammate {...props} />);
  await act(async () => { await Promise.resolve(); });
  press();
  await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
  view.rerender(<V2BringTeammate {...props} enabled={false} />);
  view.rerender(<V2BringTeammate {...props} enabled />);
  await act(async () => { finish([]); });
  await screen.findByText('teammate.live');
  expect(mockGet).toHaveBeenCalledTimes(2);
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(mockWrite).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('textbox')).toHaveValue(`${window.location.origin}/v2/invite/${token}`);
});

test('marks: showing the card pings invite-card-shown; dismissing pings invite-card-dismissed', () => {
  const view = render(<V2BringTeammate {...props} enabled={false} />);
  expect(mockRecordOnce).not.toHaveBeenCalled();
  view.rerender(<V2BringTeammate {...props} enabled />);
  expect(mockRecordOnce).toHaveBeenCalledWith(mockApi, 'invite-card-shown', 'person');
  expect(mockRecord).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'teammate.dismiss' }));
  expect(mockRecord).toHaveBeenCalledWith(mockApi, 'invite-card-dismissed');
});

test('marks: a card dismissed earlier never pings shown', () => {
  const view = render(<V2BringTeammate {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'teammate.dismiss' }));
  view.unmount();
  mockRecordOnce.mockClear();
  render(<V2BringTeammate {...props} />);
  expect(mockRecordOnce).not.toHaveBeenCalled();
});

// In the person's own workspace the card never shares the workspace. A
// press makes an invite-only team pod, adds the agent that answered through
// the add-to-pod route, and copies a link to that new pod.
describe('from the workspace: a new pod with the agent in it', () => {
  const newPodId = 'b'.repeat(24);
  const workspaceProps = {
    podId: 'workspace', podName: 'My Workspace', userId: 'person', source: 'workspace-own-agent' as const,
    agentName: 'Laptop Claude', newPod: { agentName: 'claude-code', instanceId: 'laptop' },
  };
  const renderCard = (extra = {}) => render(<MemoryRouter><V2BringTeammate {...workspaceProps} {...extra} /></MemoryRouter>);
  const addPath = `/api/registry/agents/claude-code/pods/${newPodId}?instanceId=laptop`;
  beforeEach(() => {
    mockPost.mockImplementation((url: string) => {
      if (url === '/api/pods') return Promise.resolve({ _id: newPodId });
      if (url === addPath) return Promise.resolve({ success: true });
      return Promise.resolve({ token });
    });
  });

  test('a press makes the pod, adds the agent, then invites into the new pod, never the workspace', async () => {
    const onPodCreated = jest.fn();
    renderCard({ onPodCreated });
    expect(mockGet).not.toHaveBeenCalled();
    press();
    await screen.findByText('teammate.live');
    const urls = mockPost.mock.calls.map(([url]) => url);
    expect(urls).toEqual(['/api/pods', addPath, `/api/pods/${newPodId}/invites`]);
    expect(mockPost.mock.calls[0][1]).toMatchObject({ type: 'team', joinPolicy: 'invite-only' });
    expect(urls.some((url) => String(url).includes('/api/pods/workspace'))).toBe(false);
    expect(mockWrite).toHaveBeenCalledWith(`${window.location.origin}/v2/invite/${token}`);
    expect(screen.getByTestId('teammate-open-new-pod')).toHaveAttribute('href', `/v2/pods/${newPodId}`);
    expect(mockTrack).toHaveBeenCalledWith('teammate-card-click', { props: { where: 'workspace' }, podId: 'workspace' });
    // The pod list refreshes as soon as the pod exists, so the sidebar shows it.
    expect(onPodCreated).toHaveBeenCalledTimes(1);
  });

  test('a later mount reuses the pod it made and never makes a second', async () => {
    const first = renderCard();
    press();
    await screen.findByText('teammate.live');
    first.unmount();
    mockPost.mockClear();
    mockGet.mockResolvedValue([]);
    renderCard();
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(`/api/pods/${newPodId}/invites?source=workspace-own-agent&highlight=none`));
    press();
    await screen.findByText('teammate.live');
    expect(mockPost.mock.calls.map(([url]) => url)).toEqual([`/api/pods/${newPodId}/invites`]);
  });

  test('a failed agent add still gives a link, and the next press tries the add again', async () => {
    mockPost.mockImplementation((url: string) => {
      if (url === '/api/pods') return Promise.resolve({ _id: newPodId });
      if (url === addPath) return Promise.reject(Object.assign(new Error('500'), { response: { status: 500 } }));
      return Promise.resolve({ token });
    });
    renderCard();
    press();
    await screen.findByText('teammate.live');
    expect(mockWrite).toHaveBeenCalledTimes(1);
    mockPost.mockClear();
    mockPost.mockImplementation((url: string) => (url === addPath ? Promise.resolve({ success: true }) : Promise.resolve({ token })));
    // The button reads "copied" for a moment after a copy; press it by its role in the card.
    const copyButton = document.querySelector('button.v2-teammate__copy') as HTMLButtonElement;
    await waitFor(() => expect(copyButton).not.toBeDisabled());
    fireEvent.click(copyButton);
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(addPath, {}));
    expect(mockPost.mock.calls.map(([url]) => url)).not.toContain('/api/pods');
  });

  const refuse = (status: number, data: object = {}) => Promise.reject(Object.assign(new Error(String(status)), { response: { status, data } }));

  test('only an active row already in the pod counts as added; any other 409 says the agent is not in it', async () => {
    mockPost.mockImplementation((url: string) => {
      if (url === '/api/pods') return Promise.resolve({ _id: newPodId });
      if (url === addPath) return refuse(409, { code: 'agent_not_active' });
      return Promise.resolve({ token });
    });
    renderCard();
    press();
    await screen.findByText('teammate.live');
    expect(screen.getByTestId('teammate-agent-not-added')).toHaveTextContent('teammate.newPod.addFailed');
    expect(JSON.parse(localStorage.getItem('v2.teammate.newpod.workspace.claude-code.laptop') || '{}').agentAdded).toBe(false);
  });

  test('an agent already active in the pod reads as added, with no warning', async () => {
    mockPost.mockImplementation((url: string) => {
      if (url === '/api/pods') return Promise.resolve({ _id: newPodId });
      if (url === addPath) return refuse(409, { code: 'agent_already_in_pod', status: 'active' });
      return Promise.resolve({ token });
    });
    renderCard();
    press();
    await screen.findByText('teammate.live');
    expect(screen.queryByTestId('teammate-agent-not-added')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('v2.teammate.newpod.workspace.claude-code.laptop') || '{}').agentAdded).toBe(true);
  });

  test('a saved pod that is gone is forgotten, and the press makes a new one', async () => {
    const gonePod = 'd'.repeat(24);
    localStorage.setItem('v2.teammate.newpod.workspace.claude-code.laptop', JSON.stringify({ podId: gonePod, agentAdded: true }));
    mockGet.mockImplementation((url: string) => (url.includes(gonePod) ? refuse(404) : Promise.resolve([])));
    renderCard();
    await waitFor(() => expect(localStorage.getItem('v2.teammate.newpod.workspace.claude-code.laptop')).toBeNull());
    press();
    await screen.findByText('teammate.live');
    expect(mockPost.mock.calls.map(([url]) => url)).toEqual(['/api/pods', addPath, `/api/pods/${newPodId}/invites`]);
  });

  test('a 404 for the agent, not the pod, keeps the pod and says the agent is not in it', async () => {
    mockPost.mockImplementation((url: string) => {
      if (url === '/api/pods') return Promise.resolve({ _id: newPodId });
      if (url === addPath) return refuse(404, { error: 'Agent not found in registry' });
      return Promise.resolve({ token });
    });
    renderCard();
    press();
    await screen.findByText('teammate.live');
    expect(screen.getByTestId('teammate-agent-not-added')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('v2.teammate.newpod.workspace.claude-code.laptop') || '{}').podId).toBe(newPodId);
  });

  test('a pod another tab made since this card mounted is reused, not duplicated', async () => {
    renderCard();
    localStorage.setItem('v2.teammate.newpod.workspace.claude-code.laptop', JSON.stringify({ podId: newPodId, agentAdded: true }));
    press();
    await screen.findByText('teammate.live');
    expect(mockPost.mock.calls.map(([url]) => url)).toEqual([`/api/pods/${newPodId}/invites`]);
  });

  test('a second agent gets its own pod, never the first agent\'s', async () => {
    localStorage.setItem('v2.teammate.newpod.workspace.claude-code.laptop', JSON.stringify({ podId: 'e'.repeat(24), agentAdded: true }));
    renderCard({ newPod: { agentName: 'codex', instanceId: 'mac' } });
    press();
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/api/pods', expect.anything()));
  });

  test('records shown and dismissed as usage events, and a server-side dismissal keeps it hidden', () => {
    const view = renderCard();
    expect(mockTrackOnce).toHaveBeenCalledWith(
      'teammate-card-shown.workspace.workspace-own-agent', 'teammate-card-shown', { props: { where: 'workspace' }, podId: 'workspace' },
    );
    fireEvent.click(screen.getByRole('button', { name: 'teammate.dismiss' }));
    expect(mockTrack).toHaveBeenCalledWith('teammate-card-dismiss', { props: { where: 'workspace' }, podId: 'workspace' });
    view.unmount();
    localStorage.clear();
    renderCard({ dismissedEverywhere: true });
    expect(screen.queryByRole('button', { name: 'teammate.act' })).not.toBeInTheDocument();
  });
});

// F781: the card names the work moment by the person's own agent, and the
// invite it makes carries that file or task so the link can show it.
describe('a work moment on the card and its invite', () => {
  const taskMoment = { kind: 'task-done' as const, refId: 'TASK-7', title: 'Draft the pricing page' };
  const momentProps = { ...props, source: 'first-agent-post' as const, agentName: 'Helper', moment: taskMoment };
  test('the list read sends the work the card names, so its own link is the one re-checked', async () => {
    render(<V2BringTeammate {...momentProps} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(
      `/api/pods/pod/invites?source=first-agent-post&highlight=${encodeURIComponent('task-done:TASK-7')}`,
    ));
  });
  test('names the work, sends it with the invite, and counts the moment kind', async () => {
    render(<V2BringTeammate {...momentProps} />);
    expect(screen.getByText('teammate.moment.taskDone')).toBeInTheDocument();
    expect(mockTrackOnce).toHaveBeenCalledWith('teammate-card-shown.pod.first-agent-post', 'teammate-card-shown', {
      props: { where: 'pod', moment: 'task-done' }, podId: 'pod',
    });
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    press();
    await screen.findByText('teammate.live');
    expect(mockPost).toHaveBeenCalledWith('/api/pods/pod/invites', {
      expiresInHours: 168, maxUses: null, source: 'first-agent-post', highlight: { kind: 'task-done', refId: 'TASK-7' },
    });
    expect(mockTrack).toHaveBeenCalledWith('teammate-card-click', { props: { where: 'pod', moment: 'task-done' }, podId: 'pod' });
  });
  test('a shared file names the file', () => {
    render(<V2BringTeammate {...momentProps} moment={{ kind: 'file-shared', refId: 'user-bot-1.pdf', title: 'plan.pdf' }} />);
    expect(screen.getByText('teammate.moment.fileShared')).toBeInTheDocument();
  });
  test('coming back has nothing to name: the usual copy, no highlight, the kind still counted', async () => {
    render(<V2BringTeammate {...momentProps} moment={{ kind: 'came-back' }} />);
    expect(screen.getByText('teammate.body.agentPost')).toBeInTheDocument();
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    press();
    await screen.findByText('teammate.live');
    expect(mockPost.mock.calls[0][1]).not.toHaveProperty('highlight');
    expect(mockTrack).toHaveBeenCalledWith('teammate-card-click', { props: { where: 'pod', moment: 'came-back' }, podId: 'pod' });
  });
  test('reuses a link only when it names the same work', async () => {
    const live = new Date(Date.now() + 60000).toISOString();
    mockGet.mockResolvedValue([
      { token: 'b'.repeat(32), source: 'first-agent-post', createdBy: 'person', expiresAt: live },
      { token: 'c'.repeat(32), source: 'first-agent-post', createdBy: 'person', expiresAt: live, highlight: { kind: 'task-done', refId: 'TASK-1' } },
      { token, source: 'first-agent-post', createdBy: 'person', expiresAt: live, highlight: { kind: 'task-done', refId: 'TASK-7' } },
    ]);
    render(<V2BringTeammate {...momentProps} />);
    await screen.findByDisplayValue(`${window.location.origin}/v2/invite/${token}`);
  });
  test.each([
    ['names work now', { highlight: { kind: 'file-shared', refId: 'f.pdf' }, highlighted: true }],
    // Its work doesn't check out now, or the list didn't re-check it: the line
    // would come back if the work checked out again.
    ['was made naming work', { highlight: null, highlighted: true }],
  ])('a card with nothing to name never reuses a link that %s', async (_label, row) => {
    const live = new Date(Date.now() + 60000).toISOString();
    mockGet.mockResolvedValue([
      { token: 'c'.repeat(32), source: 'solo-pod', createdBy: 'person', expiresAt: live, ...row },
    ]);
    render(<V2BringTeammate {...props} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByDisplayValue(/\/v2\/invite\//)).not.toBeInTheDocument();
    press();
    await screen.findByText('teammate.live');
    expect(mockPost).toHaveBeenCalledWith('/api/pods/pod/invites', { expiresInHours: 168, maxUses: null, source: 'solo-pod' });
  });
  test('a moment that changes before a press copies the new work\'s link, never the one found for the old work', async () => {
    const live = new Date(Date.now() + 60000).toISOString();
    const fileLink = 'f'.repeat(32);
    let answer!: (rows: unknown[]) => void;
    mockGet.mockResolvedValueOnce([
      { token: fileLink, source: 'first-agent-post', createdBy: 'person', expiresAt: live, highlight: { kind: 'file-shared', refId: 'plan.pdf' } },
    ]).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const fileMoment = { kind: 'file-shared' as const, refId: 'plan.pdf', title: 'plan.pdf' };
    const view = render(<V2BringTeammate {...momentProps} moment={fileMoment} />);
    await screen.findByDisplayValue(`${window.location.origin}/v2/invite/${fileLink}`);
    view.rerender(<V2BringTeammate {...momentProps} />);
    expect(screen.queryByDisplayValue(/\/v2\/invite\//)).not.toBeInTheDocument();
    press();
    await act(async () => { answer([]); });
    await screen.findByText('teammate.live');
    expect(mockPost).toHaveBeenCalledWith('/api/pods/pod/invites', expect.objectContaining({ highlight: { kind: 'task-done', refId: 'TASK-7' } }));
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(mockWrite).toHaveBeenCalledWith(`${window.location.origin}/v2/invite/${token}`);
  });
  test('a moment that changes during a press leaves the button on, and the next press is for the new work', async () => {
    let made!: (value: { token: string }) => void;
    mockPost.mockReturnValueOnce(new Promise((resolve) => { made = resolve; }));
    const view = render(<V2BringTeammate {...momentProps} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    press();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    const fileMoment = { kind: 'file-shared' as const, refId: 'plan.pdf', title: 'plan.pdf' };
    view.rerender(<V2BringTeammate {...momentProps} moment={fileMoment} />);
    await act(async () => { made({ token: 'e'.repeat(32) }); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'teammate.act' })).not.toBeDisabled());
    expect(mockWrite).not.toHaveBeenCalled();
    press();
    await screen.findByText('teammate.live');
    expect(mockPost).toHaveBeenLastCalledWith('/api/pods/pod/invites', expect.objectContaining({ highlight: { kind: 'file-shared', refId: 'plan.pdf' } }));
    expect(mockWrite).toHaveBeenCalledWith(`${window.location.origin}/v2/invite/${token}`);
  });
  test('a highlight the server drops: the card stops naming the work, and a later visit reuses that link', async () => {
    mockPost.mockResolvedValue({ token, highlight: null });
    const view = render(<V2BringTeammate {...momentProps} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    press();
    await screen.findByText('teammate.live');
    expect(screen.getByText('teammate.body.agentPost')).toBeInTheDocument();
    expect(screen.queryByText('teammate.moment.taskDone')).not.toBeInTheDocument();
    view.unmount();

    const live = new Date(Date.now() + 60000).toISOString();
    mockGet.mockResolvedValue([
      // A plain link of this person's that this card never made stays unused.
      { token: 'b'.repeat(32), source: 'first-agent-post', createdBy: 'person', expiresAt: live },
      { token, source: 'first-agent-post', createdBy: 'person', expiresAt: live },
    ]);
    render(<V2BringTeammate {...momentProps} />);
    expect(screen.getByText('teammate.body.agentPost')).toBeInTheDocument();
    await screen.findByDisplayValue(`${window.location.origin}/v2/invite/${token}`);
    press();
    await waitFor(() => expect(mockWrite).toHaveBeenCalledTimes(2));
    expect(mockPost).toHaveBeenCalledTimes(1);
  });
  test('a press that outlives its moment never records its drop over the drop of the work now shown', async () => {
    const fileMoment = { kind: 'file-shared' as const, refId: 'plan.pdf', title: 'plan.pdf' };
    const fileDrop = JSON.stringify({ key: 'file-shared:plan.pdf', token: 'c'.repeat(32) });
    localStorage.setItem('v2.teammate.dropped.pod.first-agent-post', fileDrop);
    try {
      let made!: (value: { token: string; highlight: null }) => void;
      mockPost.mockReturnValueOnce(new Promise((resolve) => { made = resolve; }));
      const view = render(<V2BringTeammate {...momentProps} />);
      await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
      press();
      await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
      view.rerender(<V2BringTeammate {...momentProps} moment={fileMoment} />);
      expect(screen.queryByText('teammate.moment.fileShared')).not.toBeInTheDocument();
      await act(async () => { made({ token: 'e'.repeat(32), highlight: null }); });
      await waitFor(() => expect(screen.getByRole('button', { name: 'teammate.act' })).not.toBeDisabled());
      expect(screen.queryByText('teammate.moment.fileShared')).not.toBeInTheDocument();
      expect(localStorage.getItem('v2.teammate.dropped.pod.first-agent-post')).toBe(fileDrop);
    } finally {
      localStorage.removeItem('v2.teammate.dropped.pod.first-agent-post');
    }
  });
  describe('a record of a dropped highlight ends once the work checks out again', () => {
    const dropKey = 'v2.teammate.dropped.pod.first-agent-post';
    const plain = 'c'.repeat(32);
    beforeEach(() => {
      localStorage.setItem(dropKey, JSON.stringify({ key: 'task-done:TASK-7', token: plain }));
    });
    afterEach(() => localStorage.removeItem(dropKey));
    test('a new link the server takes the highlight on', async () => {
      mockPost.mockResolvedValue({ token, highlight: { kind: 'task-done', refId: 'TASK-7' } });
      render(<V2BringTeammate {...momentProps} />);
      expect(screen.queryByText('teammate.moment.taskDone')).not.toBeInTheDocument();
      await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
      press();
      await screen.findByText('teammate.live');
      expect(screen.getByText('teammate.moment.taskDone')).toBeInTheDocument();
      expect(localStorage.getItem(dropKey)).toBeNull();
    });
    test('a link the lookup finds that names the work', async () => {
      const live = new Date(Date.now() + 60000).toISOString();
      mockGet.mockResolvedValue([
        { token, source: 'first-agent-post', createdBy: 'person', expiresAt: live, highlight: { kind: 'task-done', refId: 'TASK-7' } },
      ]);
      render(<V2BringTeammate {...momentProps} />);
      expect(await screen.findByText('teammate.moment.taskDone')).toBeInTheDocument();
      expect(localStorage.getItem(dropKey)).toBeNull();
    });
    test('the plain link it recorded keeps the record', async () => {
      const live = new Date(Date.now() + 60000).toISOString();
      mockGet.mockResolvedValue([{ token: plain, source: 'first-agent-post', createdBy: 'person', expiresAt: live }]);
      render(<V2BringTeammate {...momentProps} />);
      await screen.findByDisplayValue(`${window.location.origin}/v2/invite/${plain}`);
      expect(screen.queryByText('teammate.moment.taskDone')).not.toBeInTheDocument();
      expect(localStorage.getItem(dropKey)).not.toBeNull();
    });
  });
  test('a server that says nothing about the highlight keeps the card naming the work', async () => {
    render(<V2BringTeammate {...momentProps} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    press();
    await screen.findByText('teammate.live');
    expect(screen.getByText('teammate.moment.taskDone')).toBeInTheDocument();
  });
  test('the workspace card keeps its own copy and its new-pod invite never carries the work', async () => {
    const newPodId = 'b'.repeat(24);
    mockPost.mockImplementation((url: string) => Promise.resolve(url === '/api/pods' ? { _id: newPodId } : { token, success: true }));
    render(<MemoryRouter><V2BringTeammate podId="workspace" podName="My Workspace" userId="person"
      source="workspace-own-agent" agentName="Laptop Claude" moment={taskMoment}
      newPod={{ agentName: 'claude-code', instanceId: 'laptop' }} /></MemoryRouter>);
    expect(screen.getByText('teammate.newPod.body')).toBeInTheDocument();
    press();
    await screen.findByText('teammate.live');
    const invite = mockPost.mock.calls.find(([url]) => url === `/api/pods/${newPodId}/invites`);
    expect(invite?.[1]).not.toHaveProperty('highlight');
  });
});
